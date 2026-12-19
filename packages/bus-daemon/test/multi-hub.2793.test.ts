// #2793 S3: one daemon, several hubs. Two fake hubs in process; a scratch home
// holds the added instance. Plain vitest, no host dependencies.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADAPTER_CAPS, daemonLinkProof, daemonStatus } from "@oa/bus-ipc";
import { BUS_CAPS, PING, PONG } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { writeFolders } from "../src/folders.ts";
import { credentialsFor } from "../src/instances.ts";
import { writeApprovals } from "../src/namespaces.ts";
import {
  daemonHarness,
  deliverFrame,
  PROBE,
  probeWs,
  stopAll,
  wsServer,
} from "./helpers.ts";

afterEach(stopAll);

const TOKEN_A = "oa_machine_SECRETSECRETSECRET";
const TOKEN_B = `oa_machine_${"b".repeat(28)}7f3a`;
/** A valid message id: sixteen base58 characters. */
const M = (c: string) => c.repeat(16);
const FUTURE = "2999-01-01T07:00:00Z";

/** A hub that records every upgrade header and every frame the daemon writes. */
async function fakeHub() {
  const { wss, url, upgradeAttempts, rejectUpgrades } = await wsServer();
  const upgrades: (string | undefined)[] = [];
  const raw: string[] = [];
  let sock: WebSocket | undefined;
  wss.on("connection", (ws, req) => {
    if (req.url === PROBE) return;
    upgrades.push(req.headers.authorization);
    sock = ws;
    ws.on("message", (d) => {
      const text = String(d);
      if (text === PING) ws.send(PONG);
      else raw.push(text);
    });
  });
  const frames = () =>
    raw.map((t) => JSON.parse(t) as { type: string; [k: string]: unknown });
  return {
    origin: url.replace(/\/hub$/, ""),
    url,
    upgrades,
    upgradeAttempts,
    raw,
    frames,
    of: (type: string) => frames().filter((f) => f.type === type),
    send: (f: object) =>
      (sock as WebSocket).send(JSON.stringify({ v: 1, ...f })),
    close: (code: number, reason?: string) =>
      (sock as WebSocket).close(code, reason),
    rejectUpgrades,
    revoke: (code = 4403, reason = "revoked") => {
      rejectUpgrades(401);
      (sock as WebSocket).close(code, reason);
    },
    everything: () => [...upgrades, ...raw].join("\n"),
  };
}

/**
 * Frames on one link are read in order: once a delivery sent after them is
 * acked, every earlier frame has been handled. A signal, not a sleep.
 */
let marks = 0;
async function settled(hub: Awaited<ReturnType<typeof fakeHub>>) {
  const before = hub.of("ack").length;
  hub.send(deliverFrame(`mark${++marks}`.padEnd(16, "k"), "refB"));
  await vi.waitFor(() => expect(hub.of("ack")).toHaveLength(before + 1));
}

const helloOk = (over: object = {}) => ({
  id: "w",
  type: "hello_ok",
  machine_id: "1".repeat(16),
  machine_label: "laptop",
  server_version: "1.2.0",
  ...over,
});

const byFolder = (cwd: string) =>
  cwd.startsWith("/b/")
    ? { instance: "b" }
    : cwd.startsWith("/u/")
      ? { unmapped: true as const }
      : { instance: "main" };

async function setup(over: Parameters<typeof daemonHarness>[0] = {}) {
  const hubB = await fakeHub();
  const home = mkdtempSync(join(tmpdir(), "ob-2793-"));
  mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, "instances", "b.json"),
    JSON.stringify({
      name: "b",
      hub: hubB.origin,
      machine_id: "",
      label: "laptop",
      machine_token: TOKEN_B,
    }),
    { mode: 0o600 },
  );
  const mail: { ref: string; body: string }[] = [];
  const logs: string[] = [];
  const h = await daemonHarness({
    instancesHome: home,
    homeLookup: byFolder,
    statusRosterMs: 10,
    log: (m) => logs.push(m),
    transports: {
      "claude-code": async (a, m) => {
        mail.push({ ref: a.ref, body: m.body });
        return { ok: true };
      },
    },
    ...over,
  });
  const hubB2 = h.daemon.hubs.get("b");
  await vi.waitFor(() => expect(hubB2?.open).toBe(true));
  await vi.waitFor(() => expect(hubB.upgrades).toHaveLength(1));
  const a = await h.adapter("refA", { cwd: "/a/proj" });
  const b = await h.adapter("refB", { cwd: "/b/proj" });
  return { h, hubB, home, mail, logs, a, b };
}

describe("one daemon, two hubs (#2793 S3)", () => {
  it("adds a newly enrolled Desktop instance without restarting or moving a live session", async () => {
    const home = mkdtempSync(join(tmpdir(), "ob-4847-"));
    const dir = join(home, "instances");
    const h = await daemonHarness({
      instancesHome: home,
      homeLookup: byFolder,
      statusRosterMs: 10,
    });
    const hubB = await fakeHub();
    await h.adapter("refA", { cwd: "/a/work" });
    await h.next("agent_up");
    const status = (attachInstance?: string) =>
      daemonStatus({ path: h.socketPath, attachInstance, timeoutMs: 3000 });
    const live = h.daemon.hub;
    mkdirSync(dir, { mode: 0o700 });
    const file = join(dir, "b.json");
    writeFileSync(file, "{", { mode: 0o600 });
    expect((await status("b")).instances).toBeUndefined();
    writeFileSync(
      file,
      JSON.stringify({
        name: "b",
        hub: hubB.origin,
        label: "laptop",
        machine_id: M("B"),
        machine_token: TOKEN_B,
      }),
    );
    expect((await status()).instances).toBeUndefined();
    expect((await status("main")).instances).toBeUndefined();
    await status("b");
    await vi.waitFor(() => expect(h.daemon.hubs.get("b")?.open).toBe(true));
    const reply = await status("b");
    expect(reply.instances?.find((i) => i.name === "b")).toMatchObject({
      machine_id: M("B"),
      link: "connected",
    });
    expect(JSON.stringify(reply)).not.toContain(TOKEN_B);
    await h.adapter("refB", { cwd: "/b/work" });
    await vi.waitFor(() => expect(hubB.of("agent_up")).toHaveLength(1));
    expect(hubB.of("agent_up")[0]).toMatchObject({ agent_ref: "refB" });
    expect(h.daemon.agents.byRef("refA")?.instance).toBe("main");
    expect(h.daemon.hub).toBe(live);
    expect(h.upgrades).toHaveLength(1);
    expect(hubB.upgrades).toEqual([`Bearer ${TOKEN_B}`]);
    expect(hubB.everything()).not.toContain(TOKEN_A);
    expect(h.raw.join("\n")).not.toContain(TOKEN_B);
  });

  it("each key goes only to its own hub, in every upgrade header and every frame", async () => {
    const { h, hubB } = await setup();
    await h.next("agent_up");
    await vi.waitFor(() => expect(hubB.of("agent_up")).toHaveLength(1));
    expect(h.upgrades.map((u) => u.auth)).toEqual([`Bearer ${TOKEN_A}`]);
    expect(hubB.upgrades).toEqual([`Bearer ${TOKEN_B}`]);
    expect(h.raw.join("\n")).not.toContain(TOKEN_B);
    expect(hubB.everything()).not.toContain(TOKEN_A);
    expect(h.raw.join("\n")).not.toContain("b".repeat(28));
  });

  it("a session registers on its folder's hub only", async () => {
    const { h, hubB } = await setup();
    await vi.waitFor(() => expect(hubB.of("agent_up")).toHaveLength(1));
    expect(h.of("agent_up").map((f) => f.agent_ref)).toEqual(["refA"]);
    expect(hubB.of("agent_up").map((f) => f.agent_ref)).toEqual(["refB"]);
    const listed = (frames: { open?: unknown }[]) =>
      frames.flatMap((f) => (f.open as string[]) ?? []);
    expect(listed(h.of("sessions"))).not.toContain("refB");
    expect(listed(hubB.of("sessions") as { open?: unknown }[])).not.toContain(
      "refA",
    );
    expect(h.daemon.agents.byRef("refB")?.instance).toBe("b");
  });

  it("a folder with no mapping registers on no hub, and is noted once", async () => {
    const { h, hubB, logs } = await setup();
    const u = await h.adapter("refU", { cwd: "/u/proj" });
    await h.adapter("refU2", { cwd: "/u/proj" });
    expect(u.welcome.bus_name).toBeDefined();
    await vi.waitFor(() => expect(hubB.of("agent_up")).toHaveLength(1));
    const everyone = [...h.frames, ...hubB.frames()].map(
      (f) => (f as { agent_ref?: string }).agent_ref,
    );
    expect(everyone).not.toContain("refU");
    expect(everyone).not.toContain("refU2");
    expect(logs.filter((l) => l.includes("/u/proj"))).toHaveLength(1);
  });

  it("delivers on the hub its agent is on, and acks there", async () => {
    const { h, hubB, mail } = await setup();
    await vi.waitFor(() => expect(hubB.of("agent_up")).toHaveLength(1));
    hubB.send(deliverFrame(M("b"), "refB"));
    await vi.waitFor(() => expect(hubB.of("ack")).toHaveLength(1));
    h.toDaemon(deliverFrame(M("a"), "refA"));
    await vi.waitFor(() => expect(h.of("ack")).toHaveLength(1));
    expect(mail.map((m) => m.ref)).toEqual(["refB", "refA"]);
    expect(h.of("ack").map((f) => f.msg_id)).toEqual([M("a")]);
    expect(hubB.of("ack").map((f) => f.msg_id)).toEqual([M("b")]);
  });

  it("drops a frame from hub B that names an agent of hub A, or of none", async () => {
    const { h, hubB, mail, logs } = await setup();
    await h.adapter("refU", { cwd: "/u/proj" });
    hubB.send(deliverFrame(M("x"), "refA"));
    hubB.send(deliverFrame(M("y"), "refU"));
    hubB.send(deliverFrame(M("z"), "nobody"));
    // A frame that does arrive after them proves the others were read.
    hubB.send(deliverFrame(M("k"), "refB"));
    await vi.waitFor(() => expect(hubB.of("ack")).toHaveLength(1));
    expect(mail.map((m) => m.ref)).toEqual(["refB"]);
    expect(hubB.of("ack").map((f) => f.msg_id)).toEqual([M("k")]);
    // A ref nobody registered is refused on the link that asked, as with one hub.
    expect(hubB.of("refuse").map((f) => f.msg_id)).toEqual([M("z")]);
    expect(h.of("ack")).toEqual([]);
    expect(h.of("refuse")).toEqual([]);
    expect(logs.some((l) => l.includes("dropped a deliver frame from b"))).toBe(
      true,
    );
    // And the same the other way round.
    h.toDaemon(deliverFrame(M("c"), "refB"));
    h.toDaemon(deliverFrame(M("d"), "refA"));
    await vi.waitFor(() => expect(h.of("ack")).toHaveLength(1));
    expect(h.of("ack").map((f) => f.msg_id)).toEqual([M("d")]);
    expect(mail.map((m) => m.ref)).toEqual(["refB", "refA"]);
  });

  it("an answer on hub B to a request made on hub A is dropped", async () => {
    const { h, hubB, a } = await setup();
    const call = a.request({ type: "list" } as never).catch(() => undefined);
    const req = (await h.next("list")) as { id: string };
    hubB.send({
      id: req.id,
      type: "roster",
      agents: [{ name: "from-b" }],
    });
    // B's frame was dropped: the request still waits for A.
    await settled(hubB);
    h.toDaemon({ id: req.id, type: "roster", agents: [] });
    const r = (await call) as { type?: string; agents?: unknown[] } | undefined;
    expect(r?.type).toBe("roster");
    expect(JSON.stringify(r)).not.toContain("from-b");
  });

  it("revoking hub B closes B only, writes its marker, and A still delivers", async () => {
    const { h, hubB, home, mail, b } = await setup();
    const bHub = h.daemon.hubs.get("b");
    hubB.revoke();
    await vi.waitFor(() =>
      expect(existsSync(join(home, "instances", "b.revoked"))).toBe(true),
    );
    expect(bHub?.open).toBe(false);
    expect(h.daemon.hub.open).toBe(true);
    for (const type of ["self", "list", "set_status", "following"] as const) {
      const reply = await b.request({ type, row: true, state: "working" });
      expect(reply).toMatchObject({
        type: "error",
        code: "instance_revoked",
        message:
          "This instance revoked this machine's access. Ask the user to run `oa-bus login --instance <url>` with that instance's address to re-approve it.",
      });
      expect(JSON.stringify(reply)).not.toContain(TOKEN_B);
    }
    h.toDaemon(deliverFrame(M("e"), "refA"));
    await vi.waitFor(() => expect(h.of("ack")).toHaveLength(1));
    expect(mail.map((m) => m.ref)).toEqual(["refA"]);
    // The marker holds a hash, never the token.
    const marker = (await import("node:fs")).readFileSync(
      join(home, "instances", "b.revoked"),
      "utf8",
    );
    expect(marker).not.toContain(TOKEN_B);
  });

  it("a revoke of main keeps today's behaviour (the daemon is told, B is not closed by it)", async () => {
    const onRevoked = vi.fn();
    const revokedFile = join(
      mkdtempSync(join(tmpdir(), "ob-2793-rv-")),
      "revoked",
    );
    const { h, hubB, a } = await setup({ onRevoked, revokedFile });
    h.revoke();
    await vi.waitFor(() => expect(onRevoked).toHaveBeenCalled());
    process.exitCode = 0;
    expect(await a.request({ type: "self", row: true })).toMatchObject({
      type: "error",
      code: "machine_revoked",
      message:
        "This machine's access to Open Artifacts was revoked. Ask the user to run `oa-bus install` to re-approve it.",
    });
    expect(h.daemon.hubs.get("b")?.open).toBe(true);
    expect(hubB.upgrades).toHaveLength(1);
  });

  it("PAT revocation (closeAll 1012 or legacy 4403) reconnects main and secondary instance without writing .revoked markers (#4833)", async () => {
    const onRevoked = vi.fn();
    const revokedFile = join(
      mkdtempSync(join(tmpdir(), "ob-4833-rv-")),
      "revoked",
    );
    const { h, hubB, home, mail } = await setup({ onRevoked, revokedFile });
    const bRevokedFile = join(home, "instances", "b.revoked");

    // 1. Upgraded server closes both main and secondary with 1012 ("access changed").
    h.hubSock()?.close(1012, "access changed");
    hubB.close(1012, "access changed");
    await h.next("hello", 2);
    await vi.waitFor(() => expect(hubB.of("hello")).toHaveLength(2));
    expect(h.daemon.hub.open).toBe(true);
    expect(h.daemon.hubs.get("b")?.open).toBe(true);
    expect(onRevoked).not.toHaveBeenCalled();
    expect(existsSync(revokedFile)).toBe(false);
    expect(existsSync(bRevokedFile)).toBe(false);

    // 2. Legacy server closing with 4403 ("access changed") also reconnects
    // without writing .revoked when /bus/connect still accepts the machine token.
    h.hubSock()?.close(4403, "access changed");
    hubB.close(4403, "access changed");
    await h.next("hello", 3);
    await vi.waitFor(() => expect(hubB.of("hello")).toHaveLength(3));
    expect(h.daemon.hub.open).toBe(true);
    expect(h.daemon.hubs.get("b")?.open).toBe(true);
    expect(onRevoked).not.toHaveBeenCalled();
    expect(existsSync(revokedFile)).toBe(false);
    expect(existsSync(bRevokedFile)).toBe(false);

    // Neither instance reports revoked in status, and both still deliver.
    const st = await daemonStatus({ path: h.socketPath, timeoutMs: 3000 });
    expect(st.instances?.every((i) => !i.revoked)).toBe(true);
    h.toDaemon(deliverFrame(M("a"), "refA"));
    hubB.send(deliverFrame(M("b"), "refB"));
    await vi.waitFor(() => expect(h.of("ack")).toHaveLength(1));
    await vi.waitFor(() => expect(hubB.of("ack")).toHaveLength(1));
    expect(mail.map((m) => m.ref).sort()).toEqual(["refA", "refB"]);

    // 3. Real machine revocation (HTTP 401 on reconnect) still writes .revoked.
    hubB.revoke();
    await vi.waitFor(() => expect(existsSync(bRevokedFile)).toBe(true));
    const stAfterB = await daemonStatus({
      path: h.socketPath,
      timeoutMs: 3000,
    });
    expect(stAfterB.instances?.find((i) => i.name === "b")?.revoked).toBe(true);
    expect(stAfterB.instances?.find((i) => i.name === "main")?.revoked).toBe(
      false,
    );

    h.revoke();
    await vi.waitFor(() => expect(onRevoked).toHaveBeenCalledOnce());
    process.exitCode = 0;
    expect(existsSync(revokedFile)).toBe(true);

    // Fence both hubs and confirm each saw 3 accepted upgrades + at most 1 rejected 401.
    await probeWs(hubB.url);
    await probeWs(
      `ws://127.0.0.1:${(h.wss.address() as { port: number }).port}/hub`,
    );
    expect(hubB.upgradeAttempts.map((a) => a.status)).toEqual([
      101, 101, 101, 401,
    ]);
    expect(h.upgradeAttempts.map((a) => a.status)).toEqual([
      101, 101, 101, 401,
    ]);
  });

  it("an owner_away command from B is ignored; from main it works", async () => {
    const { h, hubB } = await setup({ statusRosterMs: 10 });
    const away = async () =>
      (await daemonStatus({ path: h.socketPath, timeoutMs: 3000 }))
        .owner_away_until;
    hubB.send({ id: "o1", type: "owner_away", until: FUTURE });
    hubB.send(helloOk({ owner_away_until: FUTURE }));
    await settled(hubB);
    expect(await away()).toBeUndefined();
    h.toDaemon({ id: "o2", type: "owner_away", until: FUTURE });
    await vi.waitFor(async () => expect(await away()).toBe(FUTURE));
  });

  it("an update instruction from B never reaches the updater; from main it does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-2793-up-"));
    const prevHome = process.env.OA_BUS_HOME;
    process.env.OA_BUS_HOME = dir;
    try {
      const { h, hubB } = await setup({
        update: {
          entryFile: join(dir, "bin/dist/index.js"),
          exit: vi.fn(),
          defaultHome: true,
          every: () => () => {},
        },
      });
      const spy = vi
        .spyOn(
          h.daemon.updater as never as {
            instructFromInstance: () => Promise<unknown>;
          },
          "instructFromInstance",
        )
        .mockResolvedValue({ kind: "disabled" });
      hubB.send(helloOk({ caps: ["run_version"], run_version: "1.1.0" }));
      hubB.send({ id: "p0", type: "run_version", run_version: "1.1.0" });
      hubB.send({ id: "p1", type: "install_now" });
      await settled(hubB);
      expect(spy).not.toHaveBeenCalled();
      h.toDaemon(helloOk({ caps: ["run_version"], run_version: "1.3.0" }));
      await vi.waitFor(() => expect(spy).toHaveBeenCalledWith("1.3.0"));
    } finally {
      process.env.OA_BUS_HOME = prevHome;
    }
  });
});

describe("a session's reach call goes to its own hub (#2793 S3)", () => {
  it("uses the instance key and address, and fails closed for an unmapped folder", async () => {
    const calls: { url: string; auth?: string }[] = [];
    const fetchStub = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({
        url: String(url),
        auth: (init?.headers as Record<string, string> | undefined)
          ?.authorization,
      });
      return new Response("{}", { status: 500 });
    }) as unknown as typeof fetch;
    const s = await setup({ fetch: fetchStub });
    const portB = new URL(s.hubB.origin.replace(/^ws/, "http")).port;
    const portA = String((s.h.wss.address() as { port: number }).port);
    const ask = async (ref: string, cwd: string) => {
      const c = await s.h.adapter(ref, { cwd, caps: [ADAPTER_CAPS.reach] });
      return c.request({ type: "propose_reach", namespaces: ["a"] } as never);
    };
    await ask("rB", "/b/x");
    await ask("rA", "/a/x");
    const un = (await ask("rU", "/u/x")) as { code?: string };
    expect(calls).toHaveLength(2);
    expect(calls[0]?.auth).toBe(`Bearer ${TOKEN_B}`);
    expect(calls[0]?.url).toContain(`:${portB}/`);
    expect(calls[1]?.auth).toBe(`Bearer ${TOKEN_A}`);
    expect(calls[1]?.url).toContain(`:${portA}/`);
    expect(un.code).toBe("hub_unavailable");
  });
});

describe("a single instance behaves as before (#2793 S3)", () => {
  it("one link, every session on main, no routing marks", async () => {
    const h = await daemonHarness({
      transports: { "claude-code": async () => ({ ok: true }) },
    });
    const c = await h.adapter("only", { cwd: "/anywhere" });
    expect(c.welcome.bus_name).toBeDefined();
    expect(await h.next("agent_up")).toMatchObject({ agent_ref: "only" });
    expect([...h.daemon.hubs.keys()]).toEqual(["main"]);
    expect(h.daemon.hubs.get("main")).toBe(h.daemon.hub);
    expect(h.daemon.agents.byRef("only")?.instance).toBe("main");
    expect(h.upgrades.map((u) => u.auth)).toEqual([`Bearer ${TOKEN_A}`]);
    expect(h.of("sessions").at(-1)).toMatchObject({ open: [], closed: [] });
    h.toDaemon(deliverFrame(M("m"), "only"));
    await vi.waitFor(() => expect(h.of("ack")).toHaveLength(1));
  });

  it("an added instance whose file cannot be used is skipped, and main carries on", async () => {
    const home = mkdtempSync(join(tmpdir(), "ob-2793-bad-"));
    mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "instances", "bad.json"), "{", { mode: 0o600 });
    const logs: string[] = [];
    const h = await daemonHarness({
      instancesHome: home,
      homeLookup: () => ({ instance: "main" }),
      log: (m) => logs.push(m),
    });
    await h.adapter("only", { cwd: "/anywhere" });
    expect(await h.next("agent_up")).toMatchObject({ agent_ref: "only" });
    expect([...h.daemon.hubs.keys()]).toEqual(["main"]);
    expect(logs.some((l) => l.includes("bad is not connected"))).toBe(true);
    expect(logs.join("\n")).not.toContain("machine_token");
  });
});

describe("routing fails closed when an added instance has no link (#2793 S3)", () => {
  it("a folder mapped to it, and an unmapped one, never register on main", async () => {
    const home = mkdtempSync(join(tmpdir(), "ob-2793-open-"));
    mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "instances", "b.json"),
      JSON.stringify({
        name: "b",
        hub: "https://b.example.test",
        machine_id: "",
        label: "laptop",
        machine_token: TOKEN_B,
      }),
      { mode: 0o644 },
    );
    const logs: string[] = [];
    const h = await daemonHarness({
      instancesHome: home,
      homeLookup: byFolder,
      log: (m) => logs.push(m),
    });
    expect([...h.daemon.hubs.keys()]).toEqual(["main"]);
    await h.adapter("refB", { cwd: "/b/proj" });
    await h.adapter("refU", { cwd: "/u/proj" });
    const refA = await h.adapter("refA", { cwd: "/a/proj" });
    expect(refA.welcome.bus_name).toBeDefined();
    expect(await h.next("agent_up")).toMatchObject({ agent_ref: "refA" });
    expect(h.of("agent_up").map((f) => f.agent_ref)).toEqual(["refA"]);
    expect(h.daemon.agents.byRef("refB")?.instance).toBeUndefined();
    expect(h.daemon.agents.byRef("refU")?.instance).toBeUndefined();
  });
});

describe("review fixes (#2793 S3)", () => {
  it("update_ack and install_now from B are dropped: updates come from main only", async () => {
    const { hubB, logs } = await setup();
    hubB.send({ id: "u1", type: "update_ack", ok: true });
    hubB.send({ id: "u2", type: "install_now" });
    await settled(hubB);
    expect(
      logs.some((l) => l.includes("dropped a update_ack frame from b")),
    ).toBe(true);
    expect(
      logs.some((l) => l.includes("dropped a install_now frame from b")),
    ).toBe(true);
  });

  it("a run_version, a null one and an install_now from B are dropped and touch no updater (#2552)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-2552-lane-"));
    const prevHome = process.env.OA_BUS_HOME;
    process.env.OA_BUS_HOME = dir;
    try {
      const { h, hubB, logs } = await setup({
        update: {
          entryFile: join(dir, "bin/dist/index.js"),
          exit: vi.fn(),
          defaultHome: true,
          every: () => () => {},
        },
      });
      const u = h.daemon.updater as never as {
        instructFromInstance: () => Promise<unknown>;
        installNowFromInstance: () => Promise<unknown>;
        clearNamed: () => void;
      };
      const instruct = vi
        .spyOn(u, "instructFromInstance")
        .mockResolvedValue({ kind: "disabled" });
      const installNow = vi
        .spyOn(u, "installNowFromInstance")
        .mockResolvedValue({ kind: "disabled" });
      const clear = vi.spyOn(u, "clearNamed").mockImplementation(() => {});
      hubB.send(helloOk({ caps: ["run_version"], run_version: null }));
      hubB.send({ id: "r1", type: "run_version", run_version: "9.9.9" });
      hubB.send({ id: "r2", type: "run_version", run_version: null });
      hubB.send({ id: "r3", type: "install_now" });
      await settled(hubB);
      expect(instruct).not.toHaveBeenCalled();
      expect(installNow).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
      // The drop is logged once per lane and type.
      expect(
        logs.some((l) => l.includes("dropped a run_version frame from b")),
      ).toBe(true);
    } finally {
      process.env.OA_BUS_HOME = prevHome;
    }
  });

  it("a receipt_update from B for a message of main is ignored", async () => {
    const { h, hubB, logs } = await setup();
    h.toDaemon(deliverFrame(M("a"), "refA"));
    await vi.waitFor(() => expect(h.of("ack")).toHaveLength(1));
    hubB.send({
      id: "r1",
      type: "receipt_update",
      msg_id: M("a"),
      state: "delivered",
    });
    await settled(hubB);
    expect(
      logs.some((l) => l.includes("dropped a receipt_update frame from b")),
    ).toBe(true);
  });

  it("a msg_id that hub B reuses from main does not re-point it", async () => {
    const { h, hubB, mail, logs } = await setup();
    h.toDaemon(deliverFrame(M("a"), "refA"));
    await vi.waitFor(() => expect(h.of("ack")).toHaveLength(1));
    hubB.send(deliverFrame(M("a"), "refB"));
    await settled(hubB);
    // B's copy was neither delivered nor acked under that id.
    expect(mail.filter((m) => m.ref === "refB")).toHaveLength(1);
    expect(hubB.of("ack").map((f) => f.msg_id)).not.toContain(M("a"));
    expect(logs.some((l) => l.includes("msg_id is another instance's"))).toBe(
      true,
    );
  });

  it("a restart after B's revoke does not dial B with the revoked key", async () => {
    const hubB = await fakeHub();
    const home = mkdtempSync(join(tmpdir(), "ob-2793-rv-"));
    mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "instances", "b.json"),
      JSON.stringify({
        name: "b",
        hub: hubB.origin,
        machine_id: "",
        label: "laptop",
        machine_token: TOKEN_B,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(home, "instances", "b.revoked"),
      JSON.stringify({
        at: new Date().toISOString(),
        token_sha256: createHash("sha256").update(TOKEN_B).digest("hex"),
      }),
    );
    const logs: string[] = [];
    const h = await daemonHarness({
      instancesHome: home,
      homeLookup: byFolder,
      log: (m) => logs.push(m),
    });
    await h.adapter("refA", { cwd: "/a/proj" });
    await h.next("agent_up");
    expect(h.daemon.hubs.get("b")).toBeUndefined();
    expect(hubB.upgrades).toEqual([]);
    const client = await h.adapter("revoked", { cwd: "/b/proj" });
    expect(await client.request({ type: "self", row: true })).toMatchObject({
      type: "error",
      code: "instance_revoked",
    });
    expect(logs.some((l) => l.includes("revoked by its hub"))).toBe(true);
    // A marker for an older key is stale: a newer key is used.
    writeFileSync(
      join(home, "instances", "b.revoked"),
      JSON.stringify({ at: "x", token_sha256: "0".repeat(64) }),
    );
    expect(credentialsFor("b", home).machine_token).toBe(TOKEN_B);
  });

  it("with no homeLookup given, the daemon reads the folder map", async () => {
    const { h, hubB, home } = await setup({ homeLookup: undefined });
    // No map yet: neither session is tied to an instance, so none registers.
    expect(h.of("agent_up")).toEqual([]);
    expect(hubB.of("agent_up")).toEqual([]);
    writeFolders({ map: { "/a": "main", "/b": "b" }, no: {}, seen: {} }, home);
    await h.adapter("refC", { cwd: "/b/other" });
    await vi.waitFor(() =>
      expect(hubB.of("agent_up").map((f) => f.agent_ref)).toEqual(["refC"]),
    );
    expect(h.of("agent_up")).toEqual([]);
  });

  it("a Codex ack is replayed on the link that owns it only", async () => {
    const takenFile = join(mkdtempSync(join(tmpdir(), "ob-ct-")), "p.json");
    writeFileSync(
      takenFile,
      JSON.stringify({
        [M("c")]: {
          state: "taken",
          thread: "019a0000-0000-7000-8000-000000000001",
          at: Date.now(),
          head: "[oa-bus] from peer",
        },
      }),
    );
    const { h, hubB } = await setup({ codex: { takenFile } as never });
    // The mail came in on main: main owns its id.
    h.toDaemon(deliverFrame(M("c"), "refA"));
    await vi.waitFor(() => expect(h.of("ack")).toHaveLength(1));
    // B's hello_ok lists ack_confirm: main's record is not B's to replay,
    // and B's link must not make main send it again either.
    hubB.send(helloOk({ caps: [BUS_CAPS.ackConfirm] }));
    await settled(hubB);
    expect(hubB.of("ack").map((f) => f.msg_id)).not.toContain(M("c"));
    expect(h.of("ack")).toHaveLength(1);
    h.toDaemon(helloOk({ caps: [BUS_CAPS.ackConfirm] }));
    await vi.waitFor(() => expect(h.of("ack").length).toBeGreaterThan(1), {
      timeout: 15_000,
    });
    expect(h.of("ack").every((f) => f.msg_id === M("c"))).toBe(true);
  }, 30_000);

  it("link_bind goes only on the session's own hub", async () => {
    const d = mkdtempSync(join(tmpdir(), "ob-lb-"));
    writeFileSync(
      join(d, "4242.json"),
      JSON.stringify({
        pid: 4242,
        sessionId: "s-b",
        procStart: "t0",
        name: "b-session",
        messagingSocketPath: "",
        cwd: "/b/proj",
      }),
    );
    const { h, hubB } = await setup({
      claude: {
        sessionsDir: d,
        socketsDir: join(d, "r"),
        syncMs: 20,
        procStart: () => "t0",
        isRunning: () => true,
      },
    });
    const caps = [BUS_CAPS.ids, BUS_CAPS.link];
    hubB.send(helloOk({ caps }));
    h.toDaemon(helloOk({ caps }));
    await vi.waitFor(() =>
      expect(hubB.of("agent_up").map((f) => f.agent_ref)).toContain("s-b"),
    );
    const up = hubB.of("agent_up").find((f) => f.agent_ref === "s-b");
    hubB.send({
      id: up?.id,
      type: "agent_ok",
      agent_ref: "s-b",
      bus_name: "b-session",
    });
    await daemonLinkProof({
      path: h.socketPath,
      pid: 4242,
      hash: "a".repeat(64),
      instance: "b",
    });
    await vi.waitFor(() => expect(hubB.of("link_bind")).toHaveLength(1));
    expect(h.of("link_bind")).toEqual([]);
  });
});

describe("a reopened session keeps its instance and its approvals (#2793 S6)", () => {
  it("an approval on b is none for a session that stays on main after the folder is remapped", async () => {
    const hubB = await fakeHub();
    const home = mkdtempSync(join(tmpdir(), "ob-2793-"));
    mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "instances", "b.json"),
      JSON.stringify({
        name: "b",
        hub: hubB.origin,
        machine_id: "",
        label: "laptop",
        machine_token: TOKEN_B,
      }),
      { mode: 0o600 },
    );
    const sessions = mkdtempSync(join(tmpdir(), "ob-cs-2793-"));
    const repo = mkdtempSync(join(tmpdir(), "ob-repo-2793-"));
    writeFileSync(join(repo, ".oa-bus.json"), '{"namespace":"team"}', {
      mode: 0o600,
    });
    writeFileSync(
      join(sessions, "4242.json"),
      JSON.stringify({
        pid: 4242,
        sessionId: "s4242",
        procStart: "t0",
        name: "npm-test",
        messagingSocketPath: "/tmp/cc-socks/4242.sock",
        cwd: repo,
      }),
    );
    let answer: { instance: string } = { instance: "main" };
    const running = new Set([4242]);
    const h = await daemonHarness({
      instancesHome: home,
      homeLookup: () => answer,
      resolveNamespace: undefined,
      claude: {
        sessionsDir: sessions,
        socketsDir: join(sessions, "sinks"),
        syncMs: 20,
        procStart: (pid: number) => (running.has(pid) ? "t0" : null),
        isRunning: (pid: number) => running.has(pid),
      },
    });
    await h.next("agent_up");
    const first = h.daemon.agents.byRef("s4242");
    expect(first?.instance).toBe("main");
    expect(first?.namespace).not.toBe("team");
    // The folder is remapped to b and b approves "team"; main never did.
    answer = { instance: "b" };
    writeApprovals([{ dir: repo, namespace: "team" }], home, "b");
    const rec = first;
    if (!rec) throw new Error("no record");
    rec.live = false;
    rec.closedBy = "liveness";
    await h.next("agent_up", 2);
    const again = h.daemon.agents.byRef("s4242");
    expect(again).toMatchObject({ live: true, instance: "main" });
    expect(again?.namespace).not.toBe("team");
  });
});

describe("a live session on no instance moves once its folder is tied (#3073)", () => {
  async function world() {
    const hubB = await fakeHub();
    const home = mkdtempSync(join(tmpdir(), "ob-3073-"));
    mkdirSync(join(home, "instances"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "instances", "b.json"),
      JSON.stringify({
        name: "b",
        hub: hubB.origin,
        machine_id: "",
        label: "laptop",
        machine_token: TOKEN_B,
      }),
      { mode: 0o600 },
    );
    const sessions = mkdtempSync(join(tmpdir(), "ob-cs-3073-"));
    const repo = mkdtempSync(join(tmpdir(), "ob-repo-3073-"));
    writeFileSync(
      join(sessions, "4343.json"),
      JSON.stringify({
        pid: 4343,
        sessionId: "s4343",
        procStart: "t0",
        name: "untied",
        messagingSocketPath: "/tmp/cc-socks/4343.sock",
        cwd: repo,
      }),
    );
    const map: {
      answer: { instance: string } | { unmapped: true };
      late?: string;
    } = { answer: { unmapped: true } };
    const running = new Set([4343, 4444]);
    const h = await daemonHarness({
      instancesHome: home,
      homeLookup: (cwd) => (cwd === map.late ? { instance: "b" } : map.answer),
      resolveNamespace: undefined,
      claude: {
        sessionsDir: sessions,
        socketsDir: join(sessions, "sinks"),
        syncMs: 20,
        procStart: (pid: number) => (running.has(pid) ? "t0" : null),
        isRunning: (pid: number) => running.has(pid),
      },
    });
    await vi.waitFor(() =>
      expect(h.daemon.agents.byRef("s4343")?.live).toBe(true),
    );
    /** Starts a second session in a folder on b: its agent_up there shows a sync ran. */
    const later = async () => {
      const dir = mkdtempSync(join(tmpdir(), "ob-late-3073-"));
      map.late = dir;
      writeFileSync(
        join(sessions, "4444.json"),
        JSON.stringify({
          pid: 4444,
          sessionId: "s4444",
          procStart: "t0",
          name: "later",
          messagingSocketPath: "/tmp/cc-socks/4444.sock",
          cwd: dir,
        }),
      );
      await vi.waitFor(() =>
        expect(hubB.of("agent_up").map((f) => f.agent_ref)).toContain("s4444"),
      );
    };
    return { h, hubB, map, later };
  }

  it("tying the folder to main registers it on main, with no restart", async () => {
    const { h, hubB, map } = await world();
    expect(h.daemon.agents.byRef("s4343")?.instance).toBeUndefined();
    expect(h.of("agent_up").map((f) => f.agent_ref)).not.toContain("s4343");
    map.answer = { instance: "main" };
    await vi.waitFor(() =>
      expect(h.of("agent_up").map((f) => f.agent_ref)).toContain("s4343"),
    );
    expect(h.daemon.agents.byRef("s4343")).toMatchObject({
      live: true,
      instance: "main",
      busName: expect.any(String),
    });
    expect(hubB.of("agent_up").map((f) => f.agent_ref)).not.toContain("s4343");
  });

  it("a session already on an instance stays there when its folder is remapped", async () => {
    const { h, hubB, map, later } = await world();
    map.answer = { instance: "main" };
    await vi.waitFor(() =>
      expect(h.daemon.agents.byRef("s4343")?.instance).toBe("main"),
    );
    const ups = h.of("agent_up").length;
    map.answer = { instance: "b" };
    // A sync ran after the remap: a new session there registered on b.
    await later();
    expect(h.daemon.agents.byRef("s4343")?.instance).toBe("main");
    expect(h.of("agent_up")).toHaveLength(ups);
    expect(hubB.of("agent_up").map((f) => f.agent_ref)).not.toContain("s4343");
  });

  it("rebinds an open non-Claude session after oa-bus use instead of trapping it on hub_unavailable", async () => {
    const { h, hubB, map } = await world();
    await vi.waitFor(() => expect(h.daemon.hubs.get("b")?.open).toBe(true));
    const dir = mkdtempSync(join(tmpdir(), "ob-pi-unmapped-"));
    // Session starts while its folder is unmapped (`instance === undefined`).
    const pi = await h.adapter("pi-unmapped", { kind: "pi", cwd: dir });
    expect(h.daemon.agents.byRef("pi-unmapped")?.instance).toBeUndefined();
    const unmappedErr = await pi.request({ type: "list" });
    expect(unmappedErr).toMatchObject({
      type: "error",
      code: "hub_unavailable",
      unmapped: { cwd: dir },
    });
    // User runs `oa-bus use b` without restarting the open session.
    map.answer = { instance: "b" };
    const listReq = pi.request({ type: "list" });
    await vi.waitFor(() =>
      expect(hubB.of("agent_up").map((f) => f.agent_ref)).toContain(
        "pi-unmapped",
      ),
    );
    const listFrame = await vi.waitFor(() => {
      const f = hubB.of("list").find((x) => x.from_ref === "pi-unmapped");
      expect(f).toBeDefined();
      return f!;
    });
    hubB.send({ id: listFrame.id, type: "roster", agents: [] });
    expect(await listReq).toMatchObject({ type: "roster", agents: [] });
    expect(h.daemon.agents.byRef("pi-unmapped")?.instance).toBe("b");
    expect(h.of("agent_up").map((f) => f.agent_ref)).not.toContain(
      "pi-unmapped",
    );
  });

  it("rebinds a live unbound session on hello reconnect after oa-bus use", async () => {
    const { h, hubB, map } = await world();
    await vi.waitFor(() => expect(h.daemon.hubs.get("b")?.open).toBe(true));
    const dir = mkdtempSync(join(tmpdir(), "ob-rehello-unmapped-"));
    const first = await h.adapter("rehello-1", { kind: "pi", cwd: dir });
    expect(h.daemon.agents.byRef("rehello-1")?.instance).toBeUndefined();
    map.answer = { instance: "b" };
    // Second connection for the same live session hits `if (prev?.live)` in onHello.
    const second = await h.adapter("rehello-1", { kind: "pi", cwd: dir });
    await vi.waitFor(() =>
      expect(hubB.of("agent_up").map((f) => f.agent_ref)).toContain(
        "rehello-1",
      ),
    );
    expect(h.daemon.agents.byRef("rehello-1")?.instance).toBe("b");
    first.close();
    second.close();
  });
});
