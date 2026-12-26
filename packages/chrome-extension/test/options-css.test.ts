import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const OPTIONS_CSS = readFileSync(
  resolve(import.meta.dirname, "../public/options.css"),
  "utf8",
);

const POPUP_CSS = readFileSync(
  resolve(import.meta.dirname, "../public/popup.css"),
  "utf8",
);

describe("options.css Studio tokens and responsive touch targets", () => {
  it("matches popup.css Studio light and dark color tokens", () => {
    for (const token of [
      "--bg: #ffffff;",
      "--wash: #f6f7fa;",
      "--ink: #15181c;",
      "--line: #bec4cd;",
      "--rule: #e1e4eb;",
      "--soft: #525e70;",
      "--link: #1d45b8;",
      "--blue: #2350d0;",
      "--tint: #e7edfc;",
      "--green: #107459;",
      "--alert: #a43d22;",
      "--bg: #1c1f23;",
      "--wash: #24282e;",
      "--ink: #e9ebee;",
      "--green: #7bdfbb;",
      "--alert: #ffb492;",
    ]) {
      expect(POPUP_CSS).toContain(token);
      expect(OPTIONS_CSS).toContain(token);
    }
  });

  it("keeps 28px buttons, 32px form controls, and 44px touch targets at <= 600px without overlap", () => {
    expect(OPTIONS_CSS).toMatch(
      /button,\s*select,\s*input\s*\{[^}]*height:\s*28px;/,
    );
    expect(OPTIONS_CSS).toMatch(
      /\.f input,\s*\.f select\s*\{[^}]*height:\s*32px;/,
    );
    expect(OPTIONS_CSS).toMatch(
      /@media\s*\(max-width:\s*600px\)\s*\{[\s\S]*inset:\s*-8px\s+0;[\s\S]*\.x \.act\s*\{[^}]*gap:\s*16px\s+8px;/,
    );
  });

  it("does not override primary (.go) or ghost button borders on hover", () => {
    expect(OPTIONS_CSS).not.toMatch(
      /(?:^|\n)button:hover:not\(:disabled\)\s*\{[^}]*border-color:/,
    );
    expect(OPTIONS_CSS).toMatch(
      /:where\(button:not\(\.go\):not\(\.ghost\)\):hover:not\(:disabled\)/,
    );
  });

  it("wraps long spaceless workspace names in page subtitles and section descriptions", () => {
    expect(OPTIONS_CSS).toMatch(
      /\.xh\s*\+\s*p\s*\{[^}]*overflow-wrap:\s*anywhere;/,
    );
    expect(OPTIONS_CSS).toMatch(
      /\.sec\s*>\s*p,\s*\.hint\s*\{[^}]*overflow-wrap:\s*anywhere;/,
    );
  });
});
