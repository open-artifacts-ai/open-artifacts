// #3661: the daemon answers a hub's native_check only on a link whose hello_ok
// listed the cap, and yes only for a live session record of that kind and ref.
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRecord } from "../src/agents.ts";
import { daemonHarness, hello, stopAll } from "./helpers.ts";

afterEach(stopAll);

const helloOk = (caps: string[]) => ({
  id: "w",
  type: "hello_ok",
  machine_id: "1".repeat(16),
  machine_label: "laptop",
  server_version: "1.2.0",
  caps,
});
const check = (id: string, kind: string, native_ref: string) => ({
  id,
  type: "native_check",
  kind,
  native_ref,
});
const CAPS = [BUS_CAPS.ids, BUS_CAPS.nativeCheck];

/** A registered CyberStrike session, and a way to seed records of other kinds beside it. */
async function scene() {
  const h = await daemonHarness();
  await h.adapter("cs-1", hello({ kind: "cyberstrike", agent_ref: "cs-1" }));
  const base = h.daemon.agents.byRef("cs-1") as AgentRecord;
  const seed = (over: Partial<AgentRecord> & Pick<AgentRecord, "ref">) =>
    h.daemon.agents.up({ ...base, busName: over.ref, ...over });
  return { h, seed };
}

describe("native_check frame (#3661)", () => {
  it("is ignored until the hub lists the cap", async () => {
    const { h } = await scene();
    h.toDaemon(helloOk([BUS_CAPS.ids]));
    h.toDaemon(check("c1", "cyberstrike", "cs-1"));
    h.toDaemon(helloOk(CAPS));
    h.toDaemon(check("c2", "cyberstrike", "cs-1"));
    await h.next("native_checked");
    expect(h.of("native_checked").map((f) => [f.re, f.ok])).toEqual([
      ["c2", true],
    ]);
  });

  it("says yes for a live record of every kind, no for unknown, closed, starting or another kind", async () => {
    const { h, seed } = await scene();
    for (const kind of ["antigravity", "opencode", "codex"] as const)
      seed({ ref: `ref-${kind}`, kind });
    seed({ ref: "ref-closed", kind: "codex", live: false });
    seed({ ref: "ref-starting", kind: "antigravity", starting: true });
    seed({ ref: "ref-elsewhere", kind: "codex", instance: "other" });
    h.toDaemon(helloOk(CAPS));
    const cases: [string, string, string, boolean][] = [
      ["cs", "cyberstrike", "cs-1", true],
      ["ag", "antigravity", "ref-antigravity", true],
      ["oc", "opencode", "ref-opencode", true],
      ["cx", "codex", "ref-codex", true],
      ["unknown", "codex", "ref-nobody", false],
      ["closed", "codex", "ref-closed", false],
      ["starting", "antigravity", "ref-starting", false],
      ["mismatch", "opencode", "ref-codex", false],
      ["other-instance", "codex", "ref-elsewhere", false],
    ];
    for (const [id, kind, ref] of cases) h.toDaemon(check(id, kind, ref));
    await h.next("native_checked", cases.length);
    expect(h.of("native_checked").map((f) => [f.re, f.ok])).toEqual(
      cases.map(([id, , , ok]) => [id, ok]),
    );
  });
});
