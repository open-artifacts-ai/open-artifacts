// #3533 option C / #3663: two files in one folder whose names differ only by
// case are a macOS bug waiting to happen. `agentRail.ts` (plain data) sat
// beside `AgentRail.tsx` (the component); on a case-insensitive filesystem
// `./AgentRail` resolved to the helper, so `/agents` rendered blank there and
// nowhere else. This test reads the folder back and fails on any such pair, so
// the next one cannot land.
//
// The guard is on the name without its extension, because that is what a
// bundler resolves: `./AgentRail` tries `AgentRail.ts` and `AgentRail.tsx`
// alike. Repo-wide, the same question is answered by
//   git ls-files | tr A-Z a-z | sort | uniq -d
// (full paths, extension included) and, for stems, by listing every directory.
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dir = new URL("../src/bus/", import.meta.url);

/** "AgentRail.tsx" is "agentrail"; a name with no dot is its own stem. */
const stem = (name: string) => name.replace(/\.[^.]*$/, "").toLowerCase();

describe("the bus folder on a case-insensitive filesystem", () => {
  it("has no two files whose names differ only by case", () => {
    const names = readdirSync(dir).filter((n) => !n.startsWith("."));
    const byStem = new Map<string, string[]>();
    for (const name of names)
      byStem.set(stem(name), [...(byStem.get(stem(name)) ?? []), name]);
    const clashes = [...byStem.entries()]
      .filter(([, files]) => files.length > 1)
      .map(([s, files]) => `${s}: ${files.join(" + ")}`);
    expect(clashes).toEqual([]);
  });

  it("reads the folder it means to read", () => {
    // A guard against a test that passes because it looked at nothing.
    expect(readdirSync(dir)).toContain("AgentRail.tsx");
    expect(readdirSync(dir)).toContain("agentRailModel.ts");
  });
});
