import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MEMORY_TOOL_NAMES } from "../../server/src/mcp/tool-defs";

// The generated manifest covers /mcp. /memory/mcp has a separate registry.
const manifest: { name: string }[] = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL("../../server/src/mcp/tool-manifest.json", import.meta.url),
    ),
    "utf8",
  ),
);
const doc = readFileSync(
  fileURLToPath(new URL("../src/content/docs/mcp-tools.md", import.meta.url)),
  "utf8",
);

const namedTools = (text: string) =>
  new Set([...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map(([, n]) => n));

describe("mcp-tools docs match both connections", () => {
  it("names every tool, and only those", () => {
    expect(namedTools(doc)).toEqual(
      new Set([...manifest.map((t) => t.name), ...MEMORY_TOOL_NAMES]),
    );
    expect(manifest).toHaveLength(63);
  });

  it("keeps the private Memory tools together in the agent index", () => {
    const memory = doc.split("## Shared memory\n")[1]?.split("\n## ")[0] ?? "";
    expect(namedTools(memory)).toEqual(new Set(MEMORY_TOOL_NAMES));
    const index = readFileSync(
      new URL("../dist/llms.txt", import.meta.url),
      "utf8",
    );
    const tools = index.split("## Tools\n")[1]?.split("\n## ")[0] ?? "";
    expect(tools).toContain("`/memory/mcp`");
    for (const name of MEMORY_TOOL_NAMES)
      expect(tools).toContain(`\`${name}\``);
  });
});
