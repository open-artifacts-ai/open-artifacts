import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const doc = read("../src/content/docs/move-from-claude.md");
const setup = read("../src/content/docs/claude-and-chatgpt.md");
const llms = read("../src/lib/llms.ts");

describe("move-from-claude.md (#4263, #1972)", () => {
  it("tells the user the prompt, what moves and what does not", () => {
    expect(doc).toContain("/skill/import.md");
    expect(doc).toContain("window.openArtifacts.storage");
    expect(doc).toContain("Files you attached to a chat");
    expect(doc).toContain("never publishes a half copy");
    expect(doc).toContain("any AI agent");
  });

  it("uses plain words: no em dashes, no Cloudflare lead", () => {
    expect(doc).not.toContain("—");
    expect(doc).not.toMatch(/cloudflare/i);
  });

  it("is linked from the Claude setup doc and pointed to by llms.txt", () => {
    expect(setup).toContain("](/docs/move-from-claude/)");
    expect(llms).toContain("/skill/import.md");
    expect(llms).toContain('docsUrl("move-from-claude", { md: true })');
  });
});
