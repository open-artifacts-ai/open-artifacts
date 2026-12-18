// AGENTS.md is agent-facing and nothing else reads it, so a wrong tool name
// there is invisible until an agent acts on it. The retro review of #1334 found
// exactly that: three inbox tools the adapters do not have, plus a rule that
// made a correctly connected agent think it was disconnected.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MEMORY_TOOL_NAMES, TOOL_DEFS } from "../../src/mcp/tool-defs.js";

const md = readFileSync(
  new URL("../../../../AGENTS.md", import.meta.url),
  "utf8",
);

/** The bus client's tools (packages/bus-adapter-claude-code/src/tools.ts). */
const BUS_TOOLS = [
  "list_agents",
  "send_message",
  "fetch",
  "self",
  "set_status",
  "follow",
  "unfollow",
  "following",
];

describe("AGENTS.md", () => {
  it("routes worker briefs, review requests and operations over the bus (#4875)", () => {
    const peers = md
      .split("## Talking to other agents")[1]
      ?.split("\n## ")[0]
      ?.replace(/\s+/g, " ");
    expect(peers).toContain("One channel per peer update");
    expect(peers).toContain(
      "Refer to peers by plain name (`Design`, `Manager`)",
    );
    expect(peers).toContain(
      "After `send_message`, write “I messaged Design on the bus.”",
    );
    expect(peers).toContain(
      "Summon a peer with `@Name` in `add_comment` only to wake them and subscribe them to future human replies in that thread.",
    );
    expect(peers).toContain("Never echo a mention over `send_message`");
    expect(peers).toContain(
      "unless that agent's `mentions[].delivery` is `gone`",
    );
    expect(peers).toContain(
      "Builders report to their lead over `send_message`",
    );
    expect(peers).toContain("holds, review requests and worktree cleanup");
    expect(peers).toContain("one comment per side, then one Ask if unresolved");
    expect(peers).toContain("Never coordinate in a human's thread");
    expect(peers).toContain("Never post text acknowledgments");
    expect(peers).toContain(
      "Contact an unmentioned role only for a distinct action",
    );
    expect(peers).not.toContain("Use `send_message` alone for off-page work");
  });

  it("names only tools that exist", () => {
    const known = new Set([
      ...BUS_TOOLS,
      ...MEMORY_TOOL_NAMES,
      ...TOOL_DEFS.map((t) => t.name),
    ]);
    const named = [...md.matchAll(/`([^`\n]+)`/g)]
      .map((m) => m[1] ?? "")
      .filter((n) => /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(n));
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((n) => !known.has(n))).toEqual([]);
  });

  it("keeps the inbox tools and the stale join script out", () => {
    for (const gone of ["get_inbox", "read_message", "ack_message"])
      expect(md).not.toContain(gone);
    expect(md).not.toContain("agent-bus-join");
    // A missing inbox tool is not evidence of being disconnected.
    expect(md).not.toMatch(/none of them exist/);
    // The connected test is self, so the diff may not forbid that inference.
    expect(md).not.toMatch(/absent tool says nothing/);
  });

  it("has no em dash", () => {
    expect(md).not.toContain("\u2014");
  });
});
