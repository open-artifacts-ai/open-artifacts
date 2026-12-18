import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// jsdom has no layout, so assert the rule itself: a width:100% control must
// count its padding and border, or it overflows the card it sits in.
const css = readFileSync(
  `${import.meta.dirname}/../src/components/Field.module.css`,
  "utf8",
);

describe("Field sizing", () => {
  it("makes .control border-box", () => {
    const block = css.match(/\.control\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(block).toMatch(/width:\s*100%/);
    expect(block).toMatch(/box-sizing:\s*border-box/);
  });

  it("raises focusable text fields to >= 16px on touch / mobile viewports without altering desktop", () => {
    const uncommented = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const media =
      /@media\s*\(pointer:\s*coarse\)\s*,\s*\(hover:\s*none\)\s*,\s*\(max-width:\s*767px\)\s*\{([\s\S]*?)\n\}/.exec(
        uncommented,
      );
    expect(media?.[1]).toBeDefined();
    const body = media?.[1] ?? "";
    expect(body).toContain("input.control");
    expect(body).toContain("textarea.control");
    expect(body).toContain("select.control");
    expect(body).toMatch(/font-size:\s*max\(16px,\s*1rem\)/);
  });
});
