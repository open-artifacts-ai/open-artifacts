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

  it("always-on rules block uses the full 1,500-char budget while keeping the compact static preamble separate", () => {
    const maxHost = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.example.com`;
    expect(maxHost).toHaveLength(194);
    expect(MEMORY_ALWAYS_ON_MAX_CHARS).toBe(1500);
    expect(MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS).toBe(1500);
    const full = lineOf(MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS);
    expect(renderAlwaysOn([full])).toHaveLength(1500);
    const hosted = item(
      maxHost,
      "y".repeat(MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS - maxHost.length - 4),
      2,
    );
    for (const items of [[full], [hosted]]) {
      const ins = memoryInstructions({ alwaysOn: items });
      expect(ins).toContain(renderAlwaysOn(items));
      expect(ins.length).toBe(memoryPreamble.length + 2 + 1500);
      expect(ins.length).toBeLessThanOrEqual(MEMORY_INSTRUCTIONS_MAX_CHARS);
      expect(ins.length).toBeLessThanOrEqual(INSTRUCTIONS_MAX_CHARS);
    }
    // selectHotAlwaysOn over many large rules never exceeds 1,500 chars for the always-on rules block.
    const many = [
      lineOf(600, 1),
      lineOf(600, 2),
      lineOf(600, 3),
      lineOf(100, 4),
    ];
    const selected = selectHotAlwaysOn(many);
    const block = renderAlwaysOn(selected);
    expect(block.length).toBeLessThanOrEqual(1500);
    const fullSelected = memoryInstructions({ alwaysOn: selected });
    expect(fullSelected.length).toBeLessThanOrEqual(
      MEMORY_INSTRUCTIONS_MAX_CHARS,
    );
  });

  it("refuses, never truncates, past the 1,500-char always-on rules cap", () => {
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
    // Exact 1,500-char rules block is accepted and loaded faithfully alongside the preamble.
    const exact = memoryInstructions({
      alwaysOn: [lineOf(MEMORY_ALWAYS_ON_MAX_CHARS)],
    });
    expect(exact).toContain("x".repeat(MEMORY_ALWAYS_ON_MAX_CHARS - 5));
    // 1,501-char rules block refuses rather than truncating.
    expect(() =>
      memoryInstructions({
        alwaysOn: [lineOf(MEMORY_ALWAYS_ON_BLOCK_MAX_CHARS + 1)],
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
