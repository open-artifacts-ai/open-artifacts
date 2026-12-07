// #3389: hub-initiated `renamed` frame (role assigned or handed over in the UI)
// updates `oa_bus self`, adapter hello, and reconnect announcements without
// bouncing a stale rename back to the harness's unchanged session file title.
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { daemonHarness, eventCounter, stopAll } from "./helpers.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(async () => {
  await stopAll();
  vi.useRealTimers();
});

const writeSession = (
  dir: string,
  pid: number,
  sessionId: string,
  name: string,
) =>
  writeFileSync(
    join(dir, `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId,
      procStart: "t0",
      name,
      nameSource: "user",
      messagingSocketPath: "",
      cwd: "/repo",
    }),
  );

describe("hub-initiated role rename in bus-daemon (#3389)", () => {
  it("updates self, adapter hello, and reconnect agent_up without bouncing back to the old file title", async () => {
    const syncs = eventCounter();
    const dir = mkdtempSync("/tmp/oa-rr-");
    const sessionTitle = "Café (Planning) for the next product release";
    const normalizedTitle = "Cafe Planning for the next product release";
    writeSession(dir, process.pid, "s-mgr", sessionTitle);
    const h = await daemonHarness({
      claude: {
        sessionsDir: dir,
        socketsDir: join(dir, "r"),
        syncMs: 20,
        onSync: () => syncs.hook(),
        procStart: () => "t0",
        isRunning: () => true,
      },
    });
    h.toDaemon({
      id: "w1",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.mailbox, BUS_CAPS.nameChosen],
    });
    await vi.waitFor(() =>
      expect(h.of("agent_up").some((u) => u.agent_ref === "s-mgr")).toBe(true),
    );
    const up1 = h.of("agent_up").find((u) => u.agent_ref === "s-mgr");
    if (!up1) throw new Error("missing agent_up");
    h.toDaemon({
      v: 1,
      id: up1.id,
      type: "agent_ok",
      agent_ref: "s-mgr",
      bus_name: normalizedTitle,
    });

    // Adapter joins and sees initial name.
    const a1 = await h.adapter("s-mgr", {
      kind: "claude-code",
      pid: process.pid,
    });
    expect(a1.welcome.bus_name).toBe(normalizedTitle);
    const self1 = await a1.request({ type: "self" });
    expect(self1.type === "agent" && self1.agent?.name).toBe(normalizedTitle);

    // Hub pushes an unsolicited `renamed` frame when "Manager" is assigned in the UI.
    h.toDaemon({
      v: 1,
      id: "hub-role-rename-1",
      type: "renamed",
      agent_ref: "s-mgr",
      bus_name: "Manager",
      former: normalizedTitle,
    });

    // `self` and a new adapter `hello` both immediately return "Manager".
    await vi.waitFor(async () => {
      const s = await a1.request({ type: "self" });
      expect(s.type === "agent" && s.agent?.name).toBe("Manager");
    });
    const a2 = await h.adapter("s-mgr", {
      kind: "claude-code",
      pid: process.pid,
    });
    expect(a2.welcome.bus_name).toBe("Manager");

    // Unchanged local session file must NOT bounce a rename back.
    const beforeSyncs = syncs.count;
    await vi.advanceTimersByTimeAsync(100);
    expect(syncs.count - beforeSyncs).toBeGreaterThanOrEqual(4);
    await h.quiet();
    expect(h.of("rename")).toHaveLength(0);

    // The reconnect keeps the role address even on a hub without session-name support.
    const upsBefore = h.of("agent_up").length;
    h.hubSock()?.close();
    await vi.waitFor(() =>
      expect(h.of("agent_up").length).toBeGreaterThan(upsBefore),
    );
    const reup = h
      .of("agent_up")
      .slice(upsBefore)
      .find((u) => u.agent_ref === "s-mgr");
    expect(reup?.proposed_name).toBe("Manager");
    expect(reup).not.toHaveProperty("session_name");

    // Acknowledge reconnect and verify a later explicit /rename in Claude still works.
    h.toDaemon({
      id: "w2",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: [
        BUS_CAPS.ids,
        BUS_CAPS.mailbox,
        BUS_CAPS.nameChosen,
        BUS_CAPS.sessionName,
      ],
    });
    await vi.waitFor(() =>
      expect(h.of("agent_up").at(-1)).toMatchObject({
        proposed_name: "Manager",
        session_name: normalizedTitle,
      }),
    );
    if (!reup) throw new Error("missing reconnect agent_up");
    h.toDaemon({
      v: 1,
      id: reup.id,
      type: "agent_ok",
      agent_ref: "s-mgr",
      bus_name: "Manager",
    });
    // Hub-initiated move to a minted fallback route (e.g. displaced holder on
    // handover) does NOT mark nameChosen = true on reconnect (#3389 review #9).
    h.toDaemon({
      v: 1,
      id: "hub-rn-fallback",
      type: "renamed",
      agent_ref: "s-mgr",
      bus_name: "claude-code-ab12",
    });
    await vi.waitFor(async () => {
      const s = await a1.request({ type: "self" });
      expect(s.type === "agent" && s.agent?.name).toBe("claude-code-ab12");
    });
    const upsBeforeFallback = h.of("agent_up").length;
    h.hubSock()?.close();
    await vi.waitFor(() =>
      expect(h.of("agent_up").length).toBeGreaterThan(upsBeforeFallback),
    );
    const reupFallback = h
      .of("agent_up")
      .slice(upsBeforeFallback)
      .find((u) => u.agent_ref === "s-mgr");
    expect(reupFallback?.proposed_name).toBe("claude-code-ab12");
    expect(reupFallback?.name_chosen).not.toBe(true);
    // Acknowledge fallback reconnect, then verify explicit /rename still works.
    h.toDaemon({
      id: "w3",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.mailbox, BUS_CAPS.nameChosen],
    });
    if (!reupFallback) throw new Error("missing fallback reconnect agent_up");
    h.toDaemon({
      v: 1,
      id: reupFallback.id,
      type: "agent_ok",
      agent_ref: "s-mgr",
      bus_name: "claude-code-ab12",
    });

    writeSession(dir, process.pid, "s-mgr", "Director");
    await vi.advanceTimersByTimeAsync(40);
    await vi.waitFor(() => expect(h.of("rename")).toHaveLength(1));
    expect(h.of("rename")[0]).toMatchObject({
      agent_ref: "s-mgr",
      proposed_name: "Director",
      name_chosen: true,
    });
  });
});
