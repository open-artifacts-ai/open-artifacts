// #3593: the refusal of a proof-less must-link write works from an explicit
// list of write tools. Every TOOL_POLICY key must be classified, so a new
// tool cannot slip through unrefused (or a read be refused).
import { AGY_READ_TOOLS } from "@oa/bus-adapter-claude-code/agy-read-tools";
import { describe, expect, it } from "vitest";
import { TOOL_POLICY } from "../src/auth/route-policy.js";
import { READ_TOOLS, WRITE_TOOLS } from "../src/mcp/write-tools.js";

describe("write tool classification (#3593)", () => {
  it("every TOOL_POLICY tool is in WRITE_TOOLS or READ_TOOLS, never both", () => {
    const unclassified = Object.keys(TOOL_POLICY).filter(
      (k) => !WRITE_TOOLS.has(k) && !READ_TOOLS.has(k),
    );
    expect(unclassified).toEqual([]);
    expect([...WRITE_TOOLS].filter((k) => READ_TOOLS.has(k))).toEqual([]);
  });

  it("neither set names a tool that does not exist", () => {
    const known = new Set(Object.keys(TOOL_POLICY));
    expect(
      [...WRITE_TOOLS, ...READ_TOOLS].filter((k) => !known.has(k)),
    ).toEqual([]);
  });

  it("a split-brain agy copy is let through exactly the read tools, plus shared memory's (#3520)", () => {
    expect([...AGY_READ_TOOLS].sort()).toEqual(
      [...new Set([...READ_TOOLS, "load_memory"])].sort(),
    );
  });
});
