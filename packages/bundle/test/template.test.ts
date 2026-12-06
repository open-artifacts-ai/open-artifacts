import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTemplate, stripJsonc } from "../src/index.js";

const repo = resolve(import.meta.dirname, "../../..");

describe("stripJsonc", () => {
  it("strips // line comments and /* */ block comments outside strings", () => {
    const input = `{
      // leading line comment
      "a": 1, // trailing line comment
      /* block comment */
      "b": /* inline block */ 2,
      /* multi-line
         block comment */
      "c": /**/ 3
    }`;
    expect(JSON.parse(stripJsonc(input))).toEqual({ a: 1, b: 2, c: 3 });
  });

  it("preserves URLs and comment-like sequences inside string literals", () => {
    const input = `{
      "url": "https://example.com/a//b",
      "block": "/* not a comment */",
      "mixed": "http://x.test/*keep*/"
    }`;
    expect(JSON.parse(stripJsonc(input))).toEqual({
      url: "https://example.com/a//b",
      block: "/* not a comment */",
      mixed: "http://x.test/*keep*/",
    });
  });

  it("handles quotes inside comments without breaking subsequent strings", () => {
    const input = `{
      // don't break "strings" or /* comments
      /* "unclosed quote inside block comment */
      "ok": "value"
    }`;
    expect(JSON.parse(stripJsonc(input))).toEqual({ ok: "value" });
  });

  it("handles unclosed block comments at EOF", () => {
    expect(JSON.parse(stripJsonc('{"a": 1} /* unclosed'))).toEqual({ a: 1 });
  });

  it("stops // line comments at bare CR so following tokens are preserved", () => {
    const stripped = stripJsonc("[1,// comment\r]");
    expect(stripped).toBe("[1\r]");
    expect(JSON.parse(stripped)).toEqual([1]);
  });

  it("preserves token boundaries when stripping /* */ block comments", () => {
    const stripped = stripJsonc("[1/*x*/2]");
    expect(stripped).toBe("[1 2]");
    expect(() => JSON.parse(stripped)).toThrow();
  });

  it("removes trailing commas before } and ] outside strings", () => {
    const input = `{
      "arr": [1, 2, 3,],
      "nested": [
        { "x": 1, },
        { "y": [true, false, ], },
      ],
    }`;
    expect(JSON.parse(stripJsonc(input))).toEqual({
      arr: [1, 2, 3],
      nested: [{ x: 1 }, { y: [true, false] }],
    });
  });

  it("removes trailing commas separated from } or ] by comments and whitespace", () => {
    const input = `{
      "arr": [
        1, // trailing comma before line comment
        /* and a block comment with "quotes" */
      ], /* trailing comma before block comment */
    }`;
    expect(JSON.parse(stripJsonc(input))).toEqual({ arr: [1] });
  });

  it("preserves comma-brace and comma-bracket sequences inside string literals", () => {
    const input = `{
      "a, }": "a,}",
      "b, ]": "b,]",
      "spaced": "keep , } and , ]",
      "list": ["x,]", "y,}", ],
    }`;
    expect(JSON.parse(stripJsonc(input))).toEqual({
      "a, }": "a,}",
      "b, ]": "b,]",
      spaced: "keep , } and , ]",
      list: ["x,]", "y,}"],
    });
  });

  it("handles escaped quotes and escaped backslashes inside strings", () => {
    const input = `{
      "escapedQuote": "say \\"https://example.com\\" and \\"a,}\\" and \\"/* keep */\\"",
      "escapedBackslash": "trailing backslash \\\\",
      "combo": "a\\\\\\"// still string,}",
    }`;
    expect(JSON.parse(stripJsonc(input))).toEqual({
      escapedQuote: 'say "https://example.com" and "a,}" and "/* keep */"',
      escapedBackslash: "trailing backslash \\",
      combo: 'a\\"// still string,}',
    });
  });

  it("parses real apps/server/wrangler.template.jsonc and wrangler.test.jsonc", () => {
    const templateText = readFileSync(
      join(repo, "apps/server/wrangler.template.jsonc"),
      "utf8",
    );
    const testText = readFileSync(
      join(repo, "apps/server/wrangler.test.jsonc"),
      "utf8",
    );

    const template = parseTemplate(templateText);
    expect(template.name).toBe("{{WORKER_NAME}}");
    expect(template.main).toBe("src/index.ts");

    const testCfg = parseTemplate(testText);
    expect(testCfg.name).toBe("oa-server-test");
    expect(testCfg.vars?.FEATURES).toBe("page_chat");
  });
});
