// #3242: hub-side cap limit negotiation and backward compatibility across
// pre-#2759 (16-cap), 0.289.0 (32-cap), and new (128-cap) daemons. Zero sleeps.
import { runInDurableObject } from "cloudflare:test";
import {
  BUS_CAPS,
  BUS_MAX_CAPS_HEADER,
  type ClientFrame,
  decodeServerFrame,
  LEGACY_MAX_CAPS,
  MAX_CAPS,
  PRIOR_MAX_CAPS,
  WAITING_PERMISSION_HEADER,
} from "@oa/bus-protocol";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  daemon,
  hello,
  hubOf,
  machine,
  member,
  ns,
  trackSocket,
  up,
  upgrade,
  waitFor,
  waitForId,
} from "./helpers.js";

describe("hub hello cap limit negotiation (#3242)", () => {
  it("101 upgrade response advertises x-oa-bus-max-caps with MAX_CAPS (128)", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const res = await upgrade(mach.token, {
      [BUS_MAX_CAPS_HEADER]: String(MAX_CAPS),
    });
    expect(res.status).toBe(101);
    expect(res.headers.get(BUS_MAX_CAPS_HEADER)).toBe(String(MAX_CAPS));
    if (res.webSocket) {
      res.webSocket.accept();
      trackSocket(res.webSocket);
    }
  });

  it("new daemon sending >16 caps (incl. waiting_permission without upgrade header) gets hello_ok.max_caps and full negotiated caps", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token, {
      [BUS_MAX_CAPS_HEADER]: String(MAX_CAPS),
    });
    const future = Array.from({ length: 23 }, (_, i) => `future_cap_${i}`);
    const caps = [
      BUS_CAPS.ids,
      BUS_CAPS.mailbox,
      BUS_CAPS.links,
      BUS_CAPS.follow,
      BUS_CAPS.link,
      BUS_CAPS.waiting,
      BUS_CAPS.waitingQuery,
      BUS_CAPS.noticeAck,
      BUS_CAPS.ackConfirm,
      BUS_CAPS.runVersion,
      BUS_CAPS.noticeMeta,
      BUS_CAPS.ownerAway,
      BUS_CAPS.guest,
      BUS_CAPS.mailExpiry,
      BUS_CAPS.sessionsGone,
      BUS_CAPS.codexCheck,
      BUS_CAPS.waitingPermission,
      ...future,
    ];
    expect(caps.length).toBe(40);
    d.send({ ...hello("h1"), caps } as ClientFrame);
    const ok = await waitFor(d, "hello_ok");
    expect(ok.max_caps).toBe(MAX_CAPS);
    expect(ok.caps).toContain(BUS_CAPS.waitingPermission);
    expect(ok.caps).toContain(BUS_CAPS.codexCheck);

    // waiting_permission works purely from hello.caps without WAITING_PERMISSION_HEADER.
    d.send(up("u1", "ref1", "Lead", ns("caps3242")));
    await waitFor(d, "agent_ok");
    d.send({
      v: 1,
      id: "w1",
      type: "agent_waiting",
      from_ref: "ref1",
      waiting: { kind: "permission", label: "run a command" },
    } as ClientFrame);
    d.send({ v: 1, id: "l1", type: "list", from_ref: "ref1" } as ClientFrame);
    const roster = await waitFor(d, "roster");
    expect(roster.agents[0]?.waiting_permission?.kind).toBe("permission");
  });

  it("sends Claude name origin only on rosters that requested it", async () => {
    const m = await member();
    const mach = await machine("Laptop", m.userId);
    const d = await daemon(mach.token);
    d.send({ ...hello(), caps: [BUS_CAPS.rosterNameChosen] } as ClientFrame);
    await waitFor(d, "hello_ok");
    const project = ns("origin");
    for (const [ref, name, chosen] of [
      ["auto", "proj-43", false],
      ["named", "claude-2", true],
    ] as const) {
      d.send({
        ...up(ref, ref, name, project),
        kind: "claude-code",
        ...(chosen ? { name_chosen: true } : {}),
      } as ClientFrame);
      await waitFor(d, "agent_ok");
    }
    const list = { v: 1, id: "l", type: "list", from_ref: "named" } as const;
    d.send(list);
    expect((await waitFor(d, "roster")).agents).toEqual([
      expect.objectContaining({ bus_name: "claude-2", name_chosen: true }),
      expect.objectContaining({ bus_name: "proj-43", name_chosen: false }),
    ]);
    d.send(hello("legacy"));
    await waitFor(d, "hello_ok");
    d.send({ ...list, id: "legacy-list" });
    for (const row of (await waitFor(d, "roster")).agents)
      expect(row).not.toHaveProperty("name_chosen");
  });

  it("preserves strict backward compatibility for pre-#2759 (16-cap) and 0.289.0 (32-cap) daemons without x-oa-bus-max-caps", async () => {
    const m = await member();

    // 1. Pre-#2759 strict 16-cap decoder (no max_caps key, max 16 caps).
    const Strict16HelloOk = z.strictObject({
      v: z.literal(1),
      id: z.string(),
      type: z.literal("hello_ok"),
      machine_id: z.string(),
      machine_label: z.string(),
      server_version: z.string(),
      caps: z.array(z.string()).max(LEGACY_MAX_CAPS).optional(),
      run_version: z.string().nullable().optional(),
    });
    const m16 = await machine("Old16", m.userId);
    const d16 = await daemon(m16.token);
    d16.send({
      ...hello("h16"),
      caps: [BUS_CAPS.ids, BUS_CAPS.mailbox, BUS_CAPS.links],
    } as ClientFrame);
    await waitFor(d16, "hello_ok");
    const raw16 = JSON.parse(
      d16.raw.find((t) => t.includes('"hello_ok"')) ?? "{}",
    );
    expect(Strict16HelloOk.safeParse(raw16).success).toBe(true);
    expect(raw16.max_caps).toBeUndefined();
    expect(raw16.caps.length).toBeLessThanOrEqual(LEGACY_MAX_CAPS);

    // 2. 0.289.0 strict 32-cap decoder (no max_caps key, max 32 caps, WAITING_PERMISSION_HEADER).
    const Strict32HelloOk = z.strictObject({
      v: z.literal(1),
      id: z.string(),
      type: z.literal("hello_ok"),
      machine_id: z.string(),
      machine_label: z.string(),
      server_version: z.string(),
      caps: z.array(z.string()).max(PRIOR_MAX_CAPS).optional(),
      run_version: z.string().nullable().optional(),
      owner_away_until: z.string().nullable().optional(),
    });
    const m32 = await machine("Current32", m.userId);
    const d32 = await daemon(m32.token, { [WAITING_PERMISSION_HEADER]: "1" });
    d32.send({
      ...hello("h32"),
      caps: [
        BUS_CAPS.ids,
        BUS_CAPS.mailbox,
        BUS_CAPS.ownerAway,
        BUS_CAPS.codexCheck,
      ],
    } as ClientFrame);
    await waitFor(d32, "hello_ok");
    const raw32 = JSON.parse(
      d32.raw.find((t) => t.includes('"hello_ok"')) ?? "{}",
    );
    expect(Strict32HelloOk.safeParse(raw32).success).toBe(true);
    expect(raw32.max_caps).toBeUndefined();
    expect(raw32.caps).toContain(BUS_CAPS.waitingPermission);
    expect(raw32.caps.length).toBeLessThanOrEqual(PRIOR_MAX_CAPS);
  });

  it("respects a smaller client x-oa-bus-max-caps ceiling and ignores malformed header values safely", async () => {
    const m = await member();

    // Small explicit client ceiling: 18 caps -> hub clamps hello_ok.caps to <= 18.
    const mSmall = await machine("Small18", m.userId);
    const dSmall = await daemon(mSmall.token, { [BUS_MAX_CAPS_HEADER]: "18" });
    dSmall.send({
      ...hello("hs"),
      caps: [
        BUS_CAPS.ids,
        BUS_CAPS.ownerAway,
        BUS_CAPS.guest,
        BUS_CAPS.mailExpiry,
        BUS_CAPS.sessionsGone,
        BUS_CAPS.codexCheck,
        BUS_CAPS.waitingPermission,
      ],
    } as ClientFrame);
    const okSmall = await waitFor(dSmall, "hello_ok");
    expect(okSmall.max_caps).toBe(MAX_CAPS);
    expect(okSmall.caps?.length).toBeLessThanOrEqual(18);
    expect(
      decodeServerFrame(dSmall.raw.find((t) => t.includes('"hello_ok"')) ?? "")
        .ok,
    ).toBe(true);

    // Malformed upgrade header -> treated as legacy (no max_caps on hello_ok).
    const mBad = await machine("BadHdr", m.userId);
    const dBad = await daemon(mBad.token, { [BUS_MAX_CAPS_HEADER]: "not-num" });
    dBad.send({ ...hello("hb"), caps: [BUS_CAPS.ids] } as ClientFrame);
    const okBad = await waitFor(dBad, "hello_ok");
    expect(okBad.max_caps).toBeUndefined();
    expect(okBad.caps?.length).toBeLessThanOrEqual(LEGACY_MAX_CAPS);

    // Pre-ids strict client (no header, no caps / rename-only) -> neither caps nor max_caps sent.
    const mPre = await machine("PreIds", m.userId);
    const dPre = await daemon(mPre.token);
    dPre.send({ ...hello("hp"), caps: [BUS_CAPS.rename] } as ClientFrame);
    const okPre = await waitFor(dPre, "hello_ok");
    expect(okPre.caps).toBeUndefined();
    expect(okPre.max_caps).toBeUndefined();
  });

  it("supports 1-RTT re-hello cap upgrade on the same socket while preserving clientMaxCaps", async () => {
    const m = await member();
    const mach = await machine("Proxy1RTT", m.userId);
    // Client sent x-oa-bus-max-caps on upgrade, but simulates a proxy that stripped
    // the 101 response header so initial hello sends only 16 legacy caps.
    const d = await daemon(mach.token, {
      [BUS_MAX_CAPS_HEADER]: String(MAX_CAPS),
    });
    const core16 = [
      BUS_CAPS.ids,
      BUS_CAPS.mailbox,
      BUS_CAPS.links,
      BUS_CAPS.follow,
      BUS_CAPS.link,
      BUS_CAPS.waiting,
      BUS_CAPS.waitingQuery,
      BUS_CAPS.noticeAck,
      BUS_CAPS.ackConfirm,
      BUS_CAPS.runVersion,
      BUS_CAPS.noticeMeta,
      BUS_CAPS.ownerAway,
      BUS_CAPS.guest,
      BUS_CAPS.mailExpiry,
      BUS_CAPS.sessionsGone,
      BUS_CAPS.codexCheck,
    ];
    d.send({ ...hello("h1"), caps: core16 } as ClientFrame);
    const ok1 = await waitForId(d, "hello_ok", "h1");
    expect(ok1.max_caps).toBe(MAX_CAPS);
    expect(ok1.caps).not.toContain(BUS_CAPS.waitingPermission);

    // Follow-up hello on the same socket upgrades caps to >16 (no WAITING_PERMISSION_HEADER).
    const expanded = [
      ...core16,
      BUS_CAPS.waitingPermission,
      ...Array.from({ length: 10 }, (_, i) => `extra_cap_${i}`),
    ];
    d.send({ ...hello("h2"), caps: expanded } as ClientFrame);
    const ok2 = await waitForId(d, "hello_ok", "h2");
    expect(ok2.max_caps).toBe(MAX_CAPS);
    expect(ok2.caps).toContain(BUS_CAPS.waitingPermission);

    d.send(up("u1", "ref1", "Lead", ns("caps3242rtt")));
    await waitForId(d, "agent_ok", "u1");
    d.send({
      v: 1,
      id: "w1",
      type: "agent_waiting",
      from_ref: "ref1",
      waiting: { kind: "permission", label: "edit a file" },
    } as ClientFrame);
    d.send({ v: 1, id: "l1", type: "list", from_ref: "ref1" } as ClientFrame);
    const roster = await waitForId(d, "roster", "l1");
    expect(d.raw.filter((t) => t.includes('"error"'))).toEqual([]);
    expect(roster.agents[0]?.waiting_permission?.kind).toBe("permission");
  });

  it("handles MAX_CAPS (128) max-length cap tokens without exceeding DO WebSocket attachment size limit", async () => {
    const m = await member();
    const mach = await machine("Max128", m.userId);
    const d = await daemon(mach.token, {
      [BUS_MAX_CAPS_HEADER]: String(MAX_CAPS),
    });
    const known = [BUS_CAPS.ids, BUS_CAPS.waitingPermission];
    const unknown = Array.from(
      { length: MAX_CAPS - known.length },
      (_, i) => `c${String(i).padStart(3, "0")}_${"x".repeat(27)}`,
    );
    const all128 = [...known, ...unknown];
    expect(all128).toHaveLength(MAX_CAPS);
    expect(all128.every((c) => c.length <= 32)).toBe(true);
    d.send({ ...hello("h128"), caps: all128 } as ClientFrame);
    const ok = await waitForId(d, "hello_ok", "h128");
    expect(ok.max_caps).toBe(MAX_CAPS);
    expect(ok.caps).toContain(BUS_CAPS.waitingPermission);

    // Unknown tokens must not be persisted into the DO WebSocket attachment (2 KiB ceiling).
    const hub = await hubOf(m.userId);
    const attBytes = await runInDurableObject(hub, (_, state) => {
      const ws = state.getWebSockets(mach.id)[0];
      return ws ? JSON.stringify(ws.deserializeAttachment()).length : -1;
    });
    expect(attBytes).toBeGreaterThan(0);
    expect(attBytes).toBeLessThan(1024);
  });
});
