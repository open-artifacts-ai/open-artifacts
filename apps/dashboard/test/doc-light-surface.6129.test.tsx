import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const viewerCss = readFileSync(
  join(import.meta.dirname, "../src/viewer/viewer.css"),
  "utf8",
);
const renderThemeCss = readFileSync(
  join(import.meta.dirname, "../../../packages/render/src/theme.css"),
  "utf8",
);

function luminance(hex: string): number {
  const clean = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = Number.parseInt(clean.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function extractBlock(css: string, marker: string): string {
  const idx = css.indexOf(marker);
  expect(idx, `missing marker ${marker}`).toBeGreaterThan(-1);
  const open = css.indexOf("{", idx);
  expect(open).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`unclosed block for ${marker}`);
}

function parseTokens(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/(--oa-doc-[\w-]+)\s*:\s*([^;]+);/g)) {
    const key = m[1];
    const val = m[2];
    if (key && val) out[key] = val.trim().replace(/\s+/g, " ");
  }
  return out;
}

describe("#6129 Collaborative Docs light & dark surface tokens (DoR dWsEbduG7jkiXNS5 Option A)", () => {
  const lightBlock = extractBlock(
    viewerCss,
    "/* Collaborative docs (#1100, #6129 DoR dWsEbduG7jkiXNS5 Option A: Full white canvas). */\n.oa-doc {",
  );
  const darkMediaOuter = extractBlock(
    viewerCss,
    '@media screen and (prefers-color-scheme: dark) {\n  :root:not([data-theme="light"]) .oa-doc {',
  );
  const darkMediaBlock = extractBlock(
    darkMediaOuter,
    ':root:not([data-theme="light"]) .oa-doc {',
  );
  const darkExplicitOuter = extractBlock(
    viewerCss,
    '@media screen {\n  :root[data-theme="dark"] .oa-doc {',
  );
  const darkExplicitBlock = extractBlock(
    darkExplicitOuter,
    ':root[data-theme="dark"] .oa-doc {',
  );

  const light = parseTokens(lightBlock);
  const darkMedia = parseTokens(darkMediaBlock);
  const dark = parseTokens(darkExplicitBlock);

  it("matches approved full_white_canvas light tokens exactly", () => {
    expect(light["--oa-doc-canvas"]).toBe("#ffffff");
    expect(light["--oa-doc-ink-h"]).toBe("#111318");
    expect(light["--oa-doc-ink-body"]).toBe("#1f242d");
    expect(light["--oa-doc-ink-muted"]).toBe("#4b5563");
    expect(light["--oa-doc-ink-placeholder"]).toBe("#8b95a5");
    expect(light["--oa-doc-link"]).toBe("#2350d0");
    expect(light["--oa-doc-code-bg"]).toBe("#f3f4f6");
    expect(light["--oa-doc-code-border"]).toBe("#e2e6ec");
    expect(light["--oa-doc-divider"]).toBe("#e5e7eb");
    expect(light["--oa-doc-tbl-head"]).toBe("#f6f7f9");
    expect(light["--oa-doc-tbl-grid"]).toBe("#e2e6ec");
    expect(light["--oa-doc-tbl-cell"]).toBe("#ffffff");
    expect(light["--oa-doc-alert-note-bg"]).toBe("#eef4ff");
    expect(light["--oa-doc-alert-note-bar"]).toBe("#2350d0");
    expect(light["--oa-doc-alert-tip-bg"]).toBe("#ecf9f0");
    expect(light["--oa-doc-alert-tip-bar"]).toBe("#157a3a");
    expect(light["--oa-doc-alert-warn-bg"]).toBe("#fff7e6");
    expect(light["--oa-doc-alert-warn-bar"]).toBe("#b45309");
    expect(light["--oa-doc-ask-bg"]).toBe("#fffaf0");
    expect(light["--oa-doc-ask-border"]).toBe("#ebd4a2");
    expect(lightBlock).toContain("background: var(--oa-doc-canvas);");
    expect(lightBlock).not.toContain("background: var(--oa-bg);");
  });

  it("matches approved full_white_canvas dark tokens in both prefers-color-scheme and data-theme=dark, scoped to screen", () => {
    expect(darkMedia).toEqual(dark);
    expect(dark["--oa-doc-canvas"]).toBe("#0f1216");
    expect(dark["--oa-doc-ink-h"]).toBe("#f3f5f8");
    expect(dark["--oa-doc-ink-body"]).toBe("#d5dae2");
    expect(dark["--oa-doc-ink-muted"]).toBe("#9aa3b2");
    expect(dark["--oa-doc-ink-placeholder"]).toBe("#5f697a");
    expect(dark["--oa-doc-link"]).toBe("#7f9cff");
    expect(dark["--oa-doc-code-bg"]).toBe("#171b22");
    expect(dark["--oa-doc-code-border"]).toBe("#282e38");
    expect(dark["--oa-doc-divider"]).toBe("#252b34");
    expect(dark["--oa-doc-tbl-head"]).toBe("#161a21");
    expect(dark["--oa-doc-tbl-grid"]).toBe("#252b34");
    expect(dark["--oa-doc-tbl-cell"]).toBe("#0f1216");
    expect(dark["--oa-doc-alert-note-bg"]).toBe("#162036");
    expect(dark["--oa-doc-alert-note-bar"]).toBe("#7f9cff");
    expect(dark["--oa-doc-alert-tip-bg"]).toBe("#12261c");
    expect(dark["--oa-doc-alert-tip-bar"]).toBe("#5bc77f");
    expect(dark["--oa-doc-alert-warn-bg"]).toBe("#291f10");
    expect(dark["--oa-doc-alert-warn-bar"]).toBe("#e7b44f");
    expect(dark["--oa-doc-ask-bg"]).toBe("#211a0f");
    expect(dark["--oa-doc-ask-border"]).toBe("#4a3a1e");
    expect(dark["--oa-doc-dock-bg"]).toBe("#181c23");
  });

  it("fixes light-mode surface hierarchy (code and table header are subtly darker than white canvas) and lifts dark surfaces above canvas", () => {
    expect(luminance(light["--oa-doc-code-bg"] as string)).toBeLessThan(
      luminance(light["--oa-doc-canvas"] as string),
    );
    expect(luminance(light["--oa-doc-tbl-head"] as string)).toBeLessThan(
      luminance(light["--oa-doc-canvas"] as string),
    );
    expect(luminance(dark["--oa-doc-code-bg"] as string)).toBeGreaterThan(
      luminance(dark["--oa-doc-canvas"] as string),
    );
    expect(luminance(dark["--oa-doc-tbl-head"] as string)).toBeGreaterThan(
      luminance(dark["--oa-doc-canvas"] as string),
    );
    expect(luminance(dark["--oa-doc-dock-bg"] as string)).toBeGreaterThan(
      luminance(dark["--oa-doc-canvas"] as string),
    );
  });

  it("meets WCAG AA/AAA contrast across all Doc ink, code, table, alert, and ask pairs in light and dark modes", () => {
    const checkPairs = (
      mode: string,
      t: Record<string, string>,
      pairs: [string, string, number][],
    ) => {
      for (const [fgKey, bgKey, min] of pairs) {
        const fg = t[fgKey];
        const bg = t[bgKey];
        expect(fg, `${mode} ${fgKey}`).toMatch(/^#[0-9a-f]{6}$/i);
        expect(bg, `${mode} ${bgKey}`).toMatch(/^#[0-9a-f]{6}$/i);
        expect(
          contrast(fg as string, bg as string),
          `${mode}: ${fgKey} (${fg}) on ${bgKey} (${bg})`,
        ).toBeGreaterThanOrEqual(min);
      }
    };

    const pairs: [string, string, number][] = [
      ["--oa-doc-ink-h", "--oa-doc-canvas", 12],
      ["--oa-doc-ink-body", "--oa-doc-canvas", 12],
      ["--oa-doc-ink-muted", "--oa-doc-canvas", 7],
      ["--oa-doc-link", "--oa-doc-canvas", 6.5],
      ["--oa-doc-ink-h", "--oa-doc-code-bg", 12],
      ["--oa-doc-ink-muted", "--oa-doc-tbl-head", 6.5],
      ["--oa-doc-ink-body", "--oa-doc-tbl-cell", 12],
      ["--oa-doc-alert-note-bar", "--oa-doc-alert-note-bg", 4.5],
      ["--oa-doc-alert-tip-bar", "--oa-doc-alert-tip-bg", 4.5],
      ["--oa-doc-alert-important-bar", "--oa-doc-alert-important-bg", 4.5],
      ["--oa-doc-alert-warn-bar", "--oa-doc-alert-warn-bg", 4.5],
      ["--oa-doc-alert-caution-bar", "--oa-doc-alert-caution-bg", 4.5],
      ["--oa-doc-ink-body", "--oa-doc-alert-note-bg", 10],
      ["--oa-doc-ink-body", "--oa-doc-alert-tip-bg", 10],
      ["--oa-doc-ink-body", "--oa-doc-alert-warn-bg", 10],
      ["--oa-doc-ink-h", "--oa-doc-ask-bg", 10],
    ];

    checkPairs("light", light, pairs);
    checkPairs("dark", dark, pairs);
  });

  it("wires inline code, fenced pre, blockquotes, dividers, tables, alerts, footnotes, ask popover, and doc bottom dock to --oa-doc-* tokens", () => {
    expect(viewerCss).toMatch(
      /\.oa-doc-prose :not\(pre\) > code \{[^}]*background: var\(--oa-doc-code-bg\);[^}]*color: var\(--oa-doc-ink-h\);/,
    );
    expect(viewerCss).toMatch(
      /\.oa-doc-prose pre \{[^}]*border: 1px solid var\(--oa-doc-code-border\);[^}]*background: var\(--oa-doc-code-bg\);/,
    );
    expect(viewerCss).toMatch(
      /\.oa-doc-prose hr \{[^}]*background: var\(--oa-doc-divider\);/,
    );
    expect(viewerCss).toMatch(
      /\.oa-doc-prose blockquote \{[^}]*border-left: 3px solid var\(--oa-doc-divider\);[^}]*color: var\(--oa-doc-ink-muted\);/,
    );
    expect(viewerCss).toMatch(
      /\.oa-table-wrap \{[^}]*border: 1px solid var\(--oa-doc-tbl-grid, var\(--oa-border\)\);[^}]*background: var\(--oa-doc-tbl-cell, var\(--oa-surface\)\);/,
    );
    expect(viewerCss).toMatch(
      /\.oa-doc-prose \.oa-doc-table th \{[^}]*background: var\(--oa-doc-tbl-head, var\(--oa-surface-2\)\);/,
    );
    expect(viewerCss).toMatch(
      /\.oa-doc-ask-popover \{[^}]*border: 1px solid var\(--oa-doc-ask-border\);[^}]*background: var\(--oa-doc-ask-bg\);/,
    );
    expect(viewerCss).toMatch(
      /\.oa-doc \.oa-float-pill \{[^}]*background: var\(--oa-doc-dock-bg\);/,
    );
    // Print from dark mode: title and links use screen-gated --oa-doc-* tokens so print keeps light ink on white
    expect(viewerCss).toMatch(
      /\.oa-doc-print-title \{[^}]*color: var\(--oa-doc-ink-h\);/,
    );
    expect(viewerCss).toMatch(
      /\.oa-doc-prose a \{[^}]*color: var\(--oa-doc-link\);/,
    );
    // Paragraphs inherit prose/cell color so th > p preserves muted, active, read-only, and print header colors
    const prosePBlock = extractBlock(viewerCss, ".oa-doc-prose p {");
    expect(prosePBlock).not.toMatch(/\bcolor\s*:/);
  });

  it("maintains rendered Markdown parity and leaves non-Doc viewer shells untouched", () => {
    // Markdown theme.css uses #ffffff (--oa-surface) as light canvas and 70ch / 16px / 1.65 prose
    expect(renderThemeCss).toContain("--oa-surface: #ffffff;");
    expect(renderThemeCss).toMatch(/\.oa-doc \{\s*max-width: 70ch;/);
    expect(viewerCss).toMatch(/\.oa-doc-page \{[^}]*max-width: 70ch;/);
    expect(viewerCss).toMatch(/\.oa-doc-page \{[^}]*font-size: 16px;/);
    expect(viewerCss).toMatch(/\.oa-doc-page \{[^}]*line-height: 1\.65;/);
    // Non-Doc viewer shell (.oa-viewer) and shared non-Doc .oa-float-pill stay unchanged
    expect(viewerCss).toMatch(/\.oa-viewer \{[^}]*background: var\(--oa-bg\);/);
    expect(viewerCss).toMatch(
      /\n\.oa-float-pill \{[^}]*background: var\(--oa-surface\);/,
    );
  });
});
