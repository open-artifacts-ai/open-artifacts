// #3649 (Leo, 2026-12-03): "If you respond in the artifact don't reply here as well."
// The output style every Claude Code agent gets must not ask for a chat line
// after a comment was answered in its thread.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const style = readFileSync(
  join(import.meta.dirname, "../output-style/artifacts-teammate.md"),
  "utf8",
);

describe("#3649: thread answers stay out of chat", () => {
  it("exempts a turn that answered a comment from the one-line rule", () => {
    expect(style).toContain(
      "**Exception:** when the turn answered a comment in its thread, print nothing about it in chat, not even a link.",
    );
  });
  it("never asks to repeat a thread answer in chat", () => {
    expect(style).toContain("Never repeat it in chat.");
    expect(style).not.toContain("Don't answer only in chat");
  });
});

describe("terse chat, artifact-for-detail, and 140-char background rules", () => {
  it("keeps direct replies terse and routes long answers to an Open Artifacts page", () => {
    expect(style).toContain("always keep chat terse.");
    expect(style).toContain("Keep chat replies short (1 to 3 sentences)");
    expect(style).toContain(
      "publish an Open Artifacts page and link it in chat instead of writing a long reply in the terminal.",
    );
    expect(style).not.toMatch(/answer fully/i);
  });

  it("keeps non-user-reply output to one line of at most 140 characters and avoids em dashes", () => {
    expect(style).toContain("**one line of at most 140 characters**");
    expect(style).toContain("No em dashes in copy people read.");
    expect(style).not.toContain("\u2014");
  });
});
