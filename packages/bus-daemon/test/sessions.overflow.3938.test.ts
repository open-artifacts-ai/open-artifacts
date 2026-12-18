// #3938: a machine that runs more than LIMITS.maxRosterAgents short-lived
// sessions used to let its closed set grow without bound, so the next
// `sessions` frame exceeded the hub's cap and was refused (bad_frame), and
// every close in it was lost silently. The daemon must bound the frame and
// log a hub rejection of it instead of swallowing it.
import { ClientFrameSchema, LIMITS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(async () => {
  vi.useRealTimers();
  await stopAll();
});

const closedRec = (ref: string) => ({
  ref,
  kind: "pi" as const,
  proposedName: "",
  busName: "",
  namespace: "ns",
  global: false,
  instance: "main",
  pid: 0,
  cwd: "/",
  live: false,
  closedBy: "liveness" as const,
});

describe("sessions frame stays within the roster cap (#3938)", () => {
  it("bounds open and closed, prunes the table, and never sends an invalid frame", async () => {
    const h = await daemonHarness();
    // Far more closed agents than the hub's roster cap.
    for (let i = 0; i < 1200; i++) h.daemon.agents.up(closedRec(`closed-${i}`));
    // A close runs announceSessions, which prunes and sends a fresh frame.
    const a = await h.adapter("A");
    await h.next("agent_up");
    a.close();
    await h.next("sessions", 2);
    const frame = h.of("sessions").at(-1) as Extract<
      (typeof h.frames)[number],
      { type: "sessions" }
    >;
    expect(frame.open.length).toBeLessThanOrEqual(LIMITS.maxRosterAgents);
    expect(frame.closed.length).toBeLessThanOrEqual(LIMITS.maxRosterAgents);
    expect(ClientFrameSchema.safeParse(frame).success).toBe(true);
    // The just-closed agent is reported; the table itself is bounded too.
    expect(frame.closed).toContain("A");
    expect(h.daemon.agents.closedRefs().length).toBeLessThanOrEqual(
      LIMITS.maxRosterAgents,
    );
    expect(h.daemon.hub.open).toBe(true);
  });

  it("logs a hub rejection of a sessions frame, never swallowing it", async () => {
    const logs: string[] = [];
    const h = await daemonHarness({ log: (m) => logs.push(m) });
    const a = await h.adapter("A");
    await h.next("agent_up");
    a.close();
    const sf = await h.next("sessions", 2);
    h.toDaemon({
      id: sf.id,
      type: "error",
      code: "bad_frame",
      message: "too many closed sessions",
    });
    await vi.waitFor(() =>
      expect(
        logs.some((m) =>
          m.includes(`the hub refused a sessions frame (${sf.id})`),
        ),
      ).toBe(true),
    );
  });
});
