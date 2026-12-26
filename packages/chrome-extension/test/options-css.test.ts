import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const OPTIONS_CSS = readFileSync(
  resolve(import.meta.dirname, "../public/options.css"),
  "utf8",
);

describe("options.css #capture-defaults mobile touch targets", () => {
  it("keeps 28px button faces and prevents ::after overlap with #default-folder-select at <= 600px", () => {
    expect(OPTIONS_CSS).toMatch(
      /#capture-defaults\s+button\s*\{[^}]*height:\s*28px;/,
    );
    expect(OPTIONS_CSS).toMatch(
      /@media\s*\(max-width:\s*600px\)\s*\{[\s\S]*#capture-defaults\s+\.instance-actions\s*\{[^}]*margin-top:\s*12px;[\s\S]*#capture-defaults\s+button::after\s*\{[^}]*inset:\s*-9px\s+0;/,
    );
  });

  it("does not override primary or danger button borders on hover", () => {
    expect(OPTIONS_CSS).not.toMatch(
      /(?:^|\n)button:hover:not\(:disabled\)\s*\{[^}]*border-color:/,
    );
    expect(OPTIONS_CSS).toMatch(
      /:where\(button:not\(\.primary\):not\(\.danger\)\):hover:not\(:disabled\)/,
    );
  });
});
