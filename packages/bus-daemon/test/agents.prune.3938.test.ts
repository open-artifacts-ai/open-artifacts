// #3938: closed agent records must not accumulate without bound. A machine that
// runs thousands of short-lived sessions would otherwise overflow the
// AgentTable and the `sessions` frame built from it (the hub refuses a frame
// whose `open` or `closed` list passes LIMITS.maxRosterAgents, and then every
// close in it is lost).
import { describe, expect, it } from "vitest";
import { type AgentRecord, AgentTable } from "../src/agents.ts";

const rec = (ref: string, over: Partial<AgentRecord> = {}): AgentRecord => ({
  ref,
  kind: "pi",
  proposedName: "",
  busName: "",
  namespace: "ns",
  global: false,
  pid: 0,
  cwd: "/",
  live: false,
  closedBy: "liveness",
  ...over,
});

describe("AgentTable.pruneClosed (#3938)", () => {
  it("bounds closed records, dropping the oldest first", () => {
    const t = new AgentTable();
    for (let i = 0; i < 1200; i++) t.up(rec(`closed-${i}`));
    const dropped = t.pruneClosed(1000, (ref) => Number(ref.split("-")[1]));
    expect(dropped).toHaveLength(200);
    expect(t.closedRefs()).toHaveLength(1000);
    // The oldest (lowest order) go first; the newest stay.
    expect(t.byRef("closed-0")).toBeUndefined();
    expect(t.byRef("closed-199")).toBeUndefined();
    expect(t.byRef("closed-200")).toBeDefined();
    expect(t.byRef("closed-1199")).toBeDefined();
  });

  it("keeps gone records over plain closes of the same age", () => {
    const t = new AgentTable();
    for (let i = 0; i < 1000; i++) t.up(rec(`plain-${i}`));
    for (let i = 0; i < 100; i++) t.up(rec(`gone-${i}`, { gone: true }));
    const dropped = t.pruneClosed(
      1000,
      () => 1,
      (a) => a.gone === true,
    );
    expect(dropped).toHaveLength(100);
    expect(t.closedRefs()).toHaveLength(1000);
    // Every plain close was droppable and went first; gone records all stay.
    expect(dropped.every((a) => a.gone !== true)).toBe(true);
    for (let i = 0; i < 100; i++) expect(t.byRef(`gone-${i}`)).toBeDefined();
  });

  it("still applies the hard bound when gone records alone exceed it", () => {
    const t = new AgentTable();
    for (let i = 0; i < 1100; i++) t.up(rec(`gone-${i}`, { gone: true }));
    const dropped = t.pruneClosed(
      1000,
      (ref) => Number(ref.split("-")[1]),
      (a) => a.gone === true,
    );
    expect(dropped).toHaveLength(100);
    expect(t.closedRefs()).toHaveLength(1000);
    expect(t.byRef("gone-0")).toBeUndefined();
    expect(t.byRef("gone-1099")).toBeDefined();
  });

  it("never drops a live record", () => {
    const t = new AgentTable();
    t.up(rec("live", { live: true }));
    for (let i = 0; i < 1200; i++) t.up(rec(`closed-${i}`));
    t.pruneClosed(1000, (ref) => Number(ref.split("-")[1] ?? 0));
    expect(t.byRef("live")).toBeDefined();
    expect(t.openRefs()).toEqual(["live"]);
    expect(t.closedRefs()).toHaveLength(1000);
  });
});
