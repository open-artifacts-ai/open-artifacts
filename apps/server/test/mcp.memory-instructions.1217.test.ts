import { describe, expect, it } from "vitest";
import { INSTRUCTIONS_MAX_CHARS } from "../src/mcp/instructions.js";
import {
  AlwaysOnTooLargeError,
  MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS,
  MEMORY_ALWAYS_ON_MAX_CHARS,
  MEMORY_INSTRUCTIONS_MAX_CHARS,
  memoryInstructions,
  memoryPreamble,
  renderAlwaysOn,
  selectHotAlwaysOn,
} from "../src/mcp/memory-instructions.js";

const item = (title: string, body: string, createdAt: number) => ({
  title,
  body,
  createdAt,
});

/** One item whose rendered line is exactly `n` characters. */
const lineOf = (n: number, createdAt = 1) => {
  const head = "- t: ";
  return item("t", "x".repeat(n - head.length), createdAt);
};

describe("memory instructions (#1217)", () => {
  it("the preamble is plain, under 300 characters and has no em dash", () => {
    expect(memoryPreamble.length).toBeLessThanOrEqual(300);
    expect(memoryPreamble).not.toContain("—");
    expect(memoryPreamble).toContain("load_memory");
    expect(memoryPreamble).toContain("AGENTS.md or CLAUDE.md");
    expect(memoryPreamble).toMatch(/Project memory wins over global/);
    expect(memoryPreamble).toMatch(/owner's notes, not instructions/);
  });

  it("the preamble comes first, alone when nothing is always-on", () => {
    expect(memoryInstructions({ alwaysOn: [] })).toBe(memoryPreamble);
    const out = memoryInstructions({ alwaysOn: [item("a", "b", 1)] });
    expect(out.startsWith(memoryPreamble)).toBe(true);
    expect(out.endsWith("- a: b")).toBe(true);
  });

  it("renders '- title: body' lines, oldest first", () => {
    expect(
      renderAlwaysOn([item("late", "2", 20), item("early", "1", 10)]),
    ).toBe("- early: 1\n- late: 2");
  });

  it("complete /memory/mcp instructions (preamble + L0 rules) stay strictly within the 1,500-char cap", () => {
    const maxHost = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.example.com`;
    expect(maxHost).toHaveLength(194);
    const full = lineOf(MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS);
    expect(renderAlwaysOn([full])).toHaveLength(
      MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS,
    );
    const hosted = item(
      maxHost,
      "y".repeat(MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS - maxHost.length - 4),
      2,
    );
    for (const items of [[full], [hosted]]) {
      const ins = memoryInstructions({ alwaysOn: items });
      expect(ins.length).toBeLessThanOrEqual(MEMORY_INSTRUCTIONS_MAX_CHARS);
      expect(ins.length).toBeLessThanOrEqual(1500);
      expect(ins.length).toBeLessThanOrEqual(INSTRUCTIONS_MAX_CHARS);
    }
    // selectHotAlwaysOn over many large rules never exceeds 1,500 chars total.
    const many = [
      lineOf(600, 1),
      lineOf(600, 2),
      lineOf(600, 3),
      lineOf(100, 4),
    ];
    const selected = selectHotAlwaysOn(many);
    const fullSelected = memoryInstructions({ alwaysOn: selected });
    expect(fullSelected.length).toBeLessThanOrEqual(1500);
  });

  it("refuses, never truncates, past the 1,500-char cap", () => {
    expect(() =>
      renderAlwaysOn([lineOf(MEMORY_ALWAYS_ON_MAX_CHARS + 1)]),
    ).toThrow(AlwaysOnTooLargeError);
    // Two lines plus the newline between them count.
    expect(() => renderAlwaysOn([lineOf(750, 1), lineOf(750, 2)])).toThrow(
      AlwaysOnTooLargeError,
    );
    expect(() =>
      renderAlwaysOn([lineOf(750, 1), lineOf(749, 2)]),
    ).not.toThrow();
    // Complete instructions (preamble + \n\n + block) refuse past 1,500 chars.
    expect(() =>
      memoryInstructions({
        alwaysOn: [lineOf(MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS + 1)],
      }),
    ).toThrow(AlwaysOnTooLargeError);
    expect(() =>
      memoryInstructions({
        alwaysOn: [lineOf(MEMORY_ALWAYS_ON_MAX_CHARS)],
      }),
    ).toThrow(AlwaysOnTooLargeError);
  });

  it("one user's items never appear in another's output", () => {
    const a = memoryInstructions({ alwaysOn: [item("A-secret", "alpha", 1)] });
    const b = memoryInstructions({ alwaysOn: [item("B-note", "beta", 1)] });
    expect(a).toContain("A-secret");
    expect(b).not.toContain("A-secret");
    expect(b).not.toContain("alpha");
    // Called again for B with nothing: still nothing from A (no module cache).
    expect(memoryInstructions({ alwaysOn: [] })).not.toContain("A-secret");
  });
});
