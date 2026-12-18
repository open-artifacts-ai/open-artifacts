import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = fileURLToPath(
  new URL("../src/content/docs/claude-and-chatgpt.md", import.meta.url),
);
const doc = readFileSync(src, "utf8");

describe("claude-and-chatgpt.md (Visual Onboarding v3)", () => {
  it("explains Claude Desktop </> Code mode, picking Documents, paired v3 cards, and the 2-icon toggle", () => {
    expect(doc).toContain("Claude Desktop (`</>` Code)");
    expect(doc).toContain("Claude (Web / Mobile Chat)");
    expect(doc).toContain('class="doc-setup-grid"');
    expect(doc).toContain('class="doc-setup-card doc-setup-card-rec"');
    expect(doc).toContain('class="doc-cd-toggle"');
    expect(doc).toContain(
      "click the **`</>`** icon in the top-left sidebar bar",
    );
    expect(doc).toContain("not the speech-bubble Chat icon");
    expect(doc).toContain("**Documents**");
    expect(doc).toContain("Auto-reply to @comments");
  });

  it("replaces the old dead-end prompt with the starter-page first prompt", () => {
    const prompt =
      "Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.";
    expect(doc.split(prompt).length - 1).toBeGreaterThanOrEqual(2);
    expect(doc).not.toContain("List my Open Artifacts pages.");
  });

  it("uses zero Chat Connector jargon and zero em dashes", () => {
    expect(doc).not.toMatch(/chat connector/i);
    expect(doc).not.toContain("\u2014");
  });
});
