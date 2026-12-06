// #3043: the rules every session is told at start, kept short enough that no
// harness cuts them. The long text lives in the bus skill; the brief points
// there and does not repeat it.
import { describe, expect, it } from "vitest";
import {
  BRIEF_RULES,
  BRIEF_RULES_MAX_BYTES,
  briefRulesBytes,
} from "../src/habits.ts";

describe("the brief rules (#3043)", () => {
  const lines = BRIEF_RULES.trimEnd().split("\n");
  const rules = lines.slice(1);

  it("is a lead line and nine rules, one line each", () => {
    expect(lines[0]).toBe(
      "When you're connected to the Open Artifacts bus (details: the bus skill):",
    );
    expect(rules).toHaveLength(9);
    for (const r of rules) expect(r.startsWith("- ")).toBe(true);
  });

  it("fits the budget a harness will show, so no rule is cut", () => {
    expect(briefRulesBytes()).toBeLessThanOrEqual(BRIEF_RULES_MAX_BYTES);
    // Every rule survives a byte-for-byte slice at the budget.
    const cut = new TextEncoder()
      .encode(BRIEF_RULES)
      .slice(0, BRIEF_RULES_MAX_BYTES);
    expect(new TextDecoder().decode(cut)).toBe(BRIEF_RULES);
  });

  it("sends each habit to the skill rather than repeating it", () => {
    expect(BRIEF_RULES).toContain("the bus skill");
    expect(BRIEF_RULES).toContain("on the text it decides");
    expect(BRIEF_RULES).toContain("use place_ask on each data-oa-ask row");
    expect(BRIEF_RULES).toContain(
      "Never use your app's own question prompt (such as AskUserQuestion): it blocks your session.",
    );
    // No letters in option labels: the card adds them (#3040).
    expect(BRIEF_RULES).toContain("no letters or numbers");
    // Check earlier answers and read-only state first; record steps the user does with "Done?" (#3079).
    expect(BRIEF_RULES).toContain("look for an earlier answer");
    expect(BRIEF_RULES).toContain("check the real state read-only");
    expect(BRIEF_RULES).toContain(
      'End each step they do outside Open Artifacts with a "Done?" ask.',
    );
  });

  it("enforces terse chat, Open Artifacts page-for-detail, and 140-char non-user output", () => {
    expect(BRIEF_RULES).toContain(
      "Keep chat terse even in direct conversation; publish and link an Open Artifacts page when an answer needs length or detail.",
    );
    expect(BRIEF_RULES).toContain(
      "Outside direct replies to your user (peer messages, subagent reports, timers, notifications, background work): one line of at most 140 characters.",
    );
    expect(BRIEF_RULES).not.toContain("under 140");
    expect(BRIEF_RULES).not.toContain("\u2014");
  });
});
