import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MentionedText } from "../src/viewer/comments/asks";
import { Markdown } from "../src/viewer/comments/Markdown";
import {
  type Block,
  type Inline,
  MAX_TABLE_CELLS,
  parseInlineOnly,
  parseMarkdown,
} from "../src/viewer/comments/mdparse";

// Counts the characters the parser hands to linkify: the work a repeated
// "http://" costs, which is what the old wall-clock budget was guarding.
const linkified = vi.hoisted(() => ({ calls: 0, chars: 0 }));
vi.mock("../src/viewer/comments/linkify", async (orig) => {
  const mod = await orig<typeof import("../src/viewer/comments/linkify")>();
  return {
    ...mod,
    linkify: (text: string) => {
      linkified.calls++;
      linkified.chars += text.length;
      return mod.linkify(text);
    },
  };
});

const ALLOWED = new Set([
  "DIV",
  "P",
  "STRONG",
  "EM",
  "DEL",
  "CODE",
  "PRE",
  "BLOCKQUOTE",
  "HR",
  "UL",
  "OL",
  "LI",
  "INPUT",
  "TABLE",
  "THEAD",
  "TBODY",
  "TR",
  "TH",
  "TD",
  "A",
]);

function html(body: string) {
  const { container } = render(<Markdown body={body} />);
  return container;
}
const tags = (c: HTMLElement) =>
  [...c.querySelectorAll("*")].map((e) => e.tagName);
const hrefs = (c: HTMLElement) =>
  [...c.querySelectorAll("a")].map((a) => a.getAttribute("href"));

describe("inline", () => {
  it("strikethrough", () => {
    const c = html("keep ~~removed~~ and ~~**bold strike**~~ and ~50ms ~100ms");
    const dels = [...c.querySelectorAll("del")];
    expect(dels.map((d) => d.textContent)).toEqual(["removed", "bold strike"]);
    expect(c.querySelector("del strong")?.textContent).toBe("bold strike");
    expect(c.textContent).toContain("~50ms ~100ms");
    expect(html("~~unclosed").querySelector("del")).toBeNull();
  });
  it("bold, italic and code", () => {
    const c = html("**b** __b2__ *i* _i2_ `c`");
    expect([...c.querySelectorAll("strong")].map((e) => e.textContent)).toEqual(
      ["b", "b2"],
    );
    expect([...c.querySelectorAll("em")].map((e) => e.textContent)).toEqual([
      "i",
      "i2",
    ]);
    expect(c.querySelector("code")?.textContent).toBe("c");
  });
  it("never italicises inside words", () => {
    const c = html("snake_case_name and foo_bar_ and 2*3*4 ok");
    expect(c.querySelector("em")).toBeTruthy(); // 2*3*4 is star emphasis
    expect(c.textContent).toContain("snake_case_name");
    expect(c.textContent).toContain("foo_bar_");
  });
  it("nests bold in italic and vice versa", () => {
    const c = html("***both*** and *a **b** c*");
    expect(c.querySelector("strong em, em strong")).toBeTruthy();
    expect(c.querySelectorAll("strong").length).toBe(2);
  });
  it("code spans are not parsed further", () => {
    const c = html("`**x** https://a.com [a](https://b.com)`");
    expect(c.querySelector("code")?.textContent).toBe(
      "**x** https://a.com [a](https://b.com)",
    );
    expect(c.querySelector("a, strong")).toBeNull();
  });
  it("leaves unclosed markers literal", () => {
    for (const s of [
      "**x",
      "*x",
      "_x",
      "`x",
      "[x](",
      "[x](https://a.com",
      "**",
    ])
      expect(html(s).textContent).toBe(s);
  });
  it("escapes", () => {
    expect(html("\\*not\\*").textContent).toBe("*not*");
  });
  it("shows entities and html literally", () => {
    const c = html("&lt;b&gt; <b>x</b> &amp;");
    expect(c.textContent).toBe("&lt;b&gt; <b>x</b> &amp;");
    expect(c.querySelector("b")).toBeNull();
  });
  it("keeps urls with underscores whole", () => {
    const c = html("see https://a.com/foo_bar_baz/x*y*z now");
    expect(hrefs(c)).toEqual(["https://a.com/foo_bar_baz/x*y*z"]);
  });
});

describe("blocks", () => {
  it("bulleted and numbered lists", () => {
    const c = html("- a\n- **b**\n\n1. x\n2. y");
    expect(c.querySelectorAll("ul > li").length).toBe(2);
    expect(c.querySelectorAll("ol > li").length).toBe(2);
    expect(c.querySelector("ul li strong")?.textContent).toBe("b");
  });
  it("a list interrupts a paragraph, a stray number does not", () => {
    expect(html("intro\n- a").querySelector("ul")).toBeTruthy();
    expect(html("in 2024\n2024. fine").querySelector("ol")).toBeNull();
  });
  it("block quotes", () => {
    const c = html("> quoted **b**\n> more");
    expect(c.querySelector("blockquote strong")?.textContent).toBe("b");
  });
  it("caps quote nesting", () => {
    const c = html(`${">".repeat(50)} deep`);
    expect(c.textContent).toContain("deep");
    expect(c.querySelectorAll("blockquote").length).toBeLessThanOrEqual(4);
  });
  it("fenced code is verbatim", () => {
    const c = html("```ts\nconst a = **x**; <b>\n```\nafter");
    expect(c.querySelector("pre code")?.textContent).toBe(
      "const a = **x**; <b>",
    );
    expect(c.querySelector("pre strong")).toBeNull();
  });
  it("an unclosed fence stays literal text", () => {
    const c = html("```\n<script>alert(1)</script>");
    expect(c.querySelector("pre")).toBeNull();
    expect(c.textContent).toBe("```\n<script>alert(1)</script>");
  });
  it("headings are a bold line", () => {
    const c = html("## Title\ntext");
    expect(c.querySelector("strong")?.textContent).toBe("Title");
    expect(c.querySelector("h1,h2,h3")).toBeNull();
  });
  it("images stay literal", () => {
    const c = html("![alt](https://a.com/i.png)");
    expect(c.querySelector("img")).toBeNull();
    expect(c.textContent).toContain("![alt](");
  });
  it("GFM tables with alignment, inline formatting, escaped pipes and scroll wrapper", () => {
    const c = html(
      [
        "| Feature | Status | Count | Notes |",
        "|:--------|:------:|------:|-------|",
        "| **Tables** | `ready` | 42 | pipe \\| escaped and ~~old~~ |",
        "| [Docs](https://a.com/d) | *wip* | 7 | extra \\\\| split |",
      ].join("\n"),
    );
    const wrap = c.querySelector(".oa-cm-table-wrap");
    expect(wrap).toBeTruthy();
    const ths = [...c.querySelectorAll("table thead th")];
    expect(ths.map((e) => e.textContent)).toEqual([
      "Feature",
      "Status",
      "Count",
      "Notes",
    ]);
    expect(ths[0]?.className).toContain("oa-cm-align-left");
    expect(ths[1]?.className).toContain("oa-cm-align-center");
    expect(ths[2]?.className).toContain("oa-cm-align-right");
    expect(ths[3]?.className).toBe("");
    const rows = [...c.querySelectorAll("table tbody tr")];
    expect(rows).toHaveLength(2);
    const r0 = [...(rows[0]?.querySelectorAll("td") ?? [])];
    expect(r0[0]?.querySelector("strong")?.textContent).toBe("Tables");
    expect(r0[1]?.querySelector("code")?.textContent).toBe("ready");
    expect(r0[2]?.textContent).toBe("42");
    expect(r0[2]?.className).toContain("oa-cm-align-right");
    expect(r0[3]?.textContent).toBe("pipe | escaped and old");
    expect(r0[3]?.querySelector("del")?.textContent).toBe("old");
    const r1 = [...(rows[1]?.querySelectorAll("td") ?? [])];
    expect(r1[0]?.querySelector("a")?.getAttribute("href")).toBe(
      "https://a.com/d",
    );
    expect(r1[1]?.querySelector("em")?.textContent).toBe("wip");
    // `\\|` is an escaped backslash followed by a pipe cell delimiter (extra cell truncated).
    expect(r1[3]?.textContent).toBe("extra \\");
  });
  it("keeps malformed pipe text literal", () => {
    for (const s of [
      "a | b | c",
      "| a | b |\n|---|",
      "| a | b |\n| not | sep |",
      "no pipe\n---",
    ]) {
      const c = html(s);
      expect(c.querySelector("table")).toBeNull();
    }
  });
  it("matches GFM table short-row continuation and list interruption", () => {
    const shortRow = html("Name | Status\n--- | ---\nAlice | done\nBob");
    expect(shortRow.querySelectorAll("table tbody tr")).toHaveLength(2);
    const row2 = [
      ...(shortRow
        .querySelectorAll("table tbody tr")[1]
        ?.querySelectorAll("td") ?? []),
    ];
    expect(row2.map((td) => td.textContent)).toEqual(["Bob", ""]);
    expect(shortRow.querySelector("p")).toBeNull();

    const listInterrupt = html(
      "Name | Status\n--- | ---\nAlice | done\n- [ ] review | publish",
    );
    expect(listInterrupt.querySelectorAll("table tbody tr")).toHaveLength(1);
    const taskBox = listInterrupt.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(taskBox).toBeTruthy();
    expect(taskBox?.checked).toBe(false);
    expect(listInterrupt.querySelector("li")?.textContent).toContain(
      "review | publish",
    );
  });
  it("bounds total generated table cells including padding and preserves trailing text", () => {
    // Wide header (200 cols) + 100 short rows would otherwise generate 20,200 cells.
    const cols = 200;
    const header = Array.from({ length: cols }, (_, i) => `c${i}`).join("|");
    const sep = Array.from({ length: cols }, () => "-").join("|");
    const rows = Array.from({ length: 100 }, (_, i) => `row${i}`);
    const body = [header, sep, ...rows].join("\n");
    const blocks = parseMarkdown(body);
    let cells = 0;
    for (const b of blocks) {
      if (b.t === "table") {
        cells += b.header.length;
        for (const r of b.rows) cells += r.length;
      }
    }
    expect(cells).toBeLessThanOrEqual(MAX_TABLE_CELLS);
    // Remaining source lines past the cell cap are preserved as text.
    const rendered = html(body);
    expect(rendered.querySelectorAll("th, td").length).toBeLessThanOrEqual(
      MAX_TABLE_CELLS,
    );
    expect(rendered.textContent).toContain("row99");
  });
  it("task lists with read-only disabled checkboxes", () => {
    const c = html("- [x] shipped **v1**\n- [ ] pending `v2`\n- [X] upper");
    const boxes = [
      ...c.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(boxes).toHaveLength(3);
    expect(boxes.map((b) => b.checked)).toEqual([true, false, true]);
    expect(boxes.every((b) => b.disabled)).toBe(true);
    expect(c.querySelector("li strong")?.textContent).toBe("v1");
    expect(c.querySelector("li code")?.textContent).toBe("v2");
  });
  it("nested lists preserve hierarchy and cap depth at 6", () => {
    const c = html(
      [
        "- top 1",
        "  - child 1a",
        "    - grand 1a1",
        "  1. ordered child",
        "- top 2",
      ].join("\n"),
    );
    expect(c.querySelectorAll(":scope > div > ul > li")).toHaveLength(2);
    expect(c.querySelector("ul ul ul li")?.textContent).toContain("grand 1a1");
    expect(c.querySelector("ul ol li")?.textContent).toContain("ordered child");

    // 12 levels deep must cap nesting at MAX_LIST_DEPTH (6) without losing text.
    const deep = Array.from(
      { length: 12 },
      (_, idx) => `${"  ".repeat(idx)}- level ${idx + 1}`,
    ).join("\n");
    const cd = html(deep);
    expect(cd.textContent).toContain("level 12");
    expect(cd.querySelectorAll("ul").length).toBeLessThanOrEqual(6);
  });
  it("horizontal rules", () => {
    for (const rule of ["---", "***", "___", "- - -"]) {
      const c = html(`before\n\n${rule}\n\nafter`);
      expect(c.querySelectorAll("hr")).toHaveLength(1);
    }
  });
  it("GitHub alert callouts in blockquotes", () => {
    const kinds = [
      ["NOTE", "note", "Note"],
      ["TIP", "tip", "Tip"],
      ["IMPORTANT", "important", "Important"],
      ["WARNING", "warning", "Warning"],
      ["CAUTION", "caution", "Caution"],
    ] as const;
    for (const [token, kind, label] of kinds) {
      const c = html(`> [!${token}]\n> Watch **this** carefully.`);
      const bq = c.querySelector(`blockquote[data-alert="${kind}"]`);
      expect(bq).toBeTruthy();
      expect(bq?.querySelector(".oa-cm-alert-title")?.textContent).toBe(label);
      expect(bq?.querySelector("strong")?.textContent).toBe("this");
    }
    // Bare [!NOTE] with no body remains a regular blockquote.
    const bare = html("> [!NOTE]");
    expect(bare.querySelector("blockquote[data-alert]")).toBeNull();
    expect(bare.querySelector("blockquote")?.textContent).toContain("[!NOTE]");
  });
});

describe("links", () => {
  it("autolinks and [text](url) with safe rel and target", () => {
    const c = html("see https://a.com/x. and [docs](http://b.com/y)");
    const a = [...c.querySelectorAll("a")];
    expect(a.map((x) => x.getAttribute("href"))).toEqual([
      "https://a.com/x",
      "http://b.com/y",
    ]);
    for (const x of a) {
      expect(x.getAttribute("target")).toBe("_blank");
      expect(x.getAttribute("rel")).toBe("noopener noreferrer");
    }
    expect(a[1]?.textContent).toBe("docs");
  });
  it("accepts balanced parens in the url", () => {
    expect(hrefs(html("[w](https://en.wikipedia.org/wiki/Foo_(bar))"))).toEqual(
      ["https://en.wikipedia.org/wiki/Foo_(bar)"],
    );
  });
  it.each([
    "[x](javascript:alert(1))",
    "[x](JaVaScRiPt:alert(1))",
    "[x](data:text/html,<script>alert(1)</script>)",
    "[x](vbscript:msgbox(1))",
    "[x](//evil.com)",
    "[x](/relative)",
    "[x](mailto:a@b.com)",
    "[x](java\tscript:alert(1))",
    "[x](ja\nvascript:alert(1))",
    "[x](https://a.com/\u0001x)",
    "[x](https://a.com/‮x)",
    "[x](https://a.com/​x)",
    "[x](https:/\u0000/a.com)",
    "[x](htt​ps://a.com)",
    "[x](https://)",
  ])("does not link %j", (s) => {
    const c = html(s);
    expect(hrefs(c).filter((h) => !/^https?:\/\/[^/?#]/.test(h ?? ""))).toEqual(
      [],
    );
    expect(hrefs(c)).toEqual([]);
    expect(c.textContent).toContain("[x]");
  });
  it("a url with a space is not a link target, only the bare url links", () => {
    for (const s of ["[x](https://a.com/ b)", "[x]( https://a.com)"]) {
      const c = html(s);
      expect(c.textContent).toBe(s);
      expect(hrefs(c).length).toBe(1);
    }
  });
  it("strips bidi and zero-width characters from link text", () => {
    const c = html("[pay‮pal​ ok](https://a.com)");
    expect(c.querySelector("a")?.textContent).toBe("paypal ok");
  });
  it("shows the real address when the text imitates another", () => {
    const c = html("[https://good.com](https://evil.com/x)");
    expect(c.querySelector("a")?.textContent).toBe("https://evil.com/x");
    expect(
      html("[good.com](https://evil.com)").querySelector("a")?.textContent,
    ).toBe("https://evil.com");
  });
  it.each([
    "[paypal.com ](https://evil.example)",
    "[ paypal.com](https://evil.example)",
    "[paypal.com\u00a0](https://evil.example)",
    "[paypal.com login](https://evil.example)",
    "[paypal\uff0ecom](https://evil.example)",
    "[paypal\u2024com](https://evil.example)",
    "[paypal.\u{e0041}com](https://evil.example)",
    "[pay\u{e0100}pal.com](https://evil.example)",
    "[go to https://paypal.com now](https://evil.example)",
  ])("shows the real address for %j", (s) => {
    const c = html(s);
    expect(c.querySelector("a")?.textContent).toBe("https://evil.example");
    expect(c.textContent).not.toContain("paypal");
  });
  it("keeps harmless link text", () => {
    expect(
      html("[the guide](https://a.com/g)").querySelector("a")?.textContent,
    ).toBe("the guide");
  });
  it("does not link user@host urls", () => {
    for (const s of [
      "https://paypal.com@evil.example/x",
      "[x](https://paypal.com@evil.example)",
    ])
      expect(hrefs(html(s))).toEqual([]);
    expect(hrefs(html("https://a.com/x@y"))).toEqual(["https://a.com/x@y"]);
  });
  it("does not link urls with lookalike characters or astral invisibles", () => {
    for (const s of [
      "https://paypal\uff0ecom/x",
      "https://a.com/\u{e0041}x",
      "[x](https://a.com/\u{e0100})",
    ])
      expect(hrefs(html(s))).toEqual([]);
  });
  it("an image url is not a [text](url) link", () => {
    const c = html("![x](https://a.com/i.png)");
    expect(c.querySelector("img")).toBeNull();
  });
});

describe("hostile bodies", () => {
  const BODY = [
    "<script>alert(1)</script>",
    '<img src=x onerror="alert(1)">',
    "<iframe src=//evil></iframe>",
    "[a](javascript:alert(1)) [b](data:text/html;base64,AAAA) [c](vbscript:x)",
    "![i](javascript:alert(1)) ![j](https://a.com/p.png)",
    "**<img src=x onerror=alert(1)>** *<script>* ~~<svg onload=alert(1)>~~",
    "- <svg onload=alert(1)>\n- [x] <img src=x onerror=alert(1)>\n> <style>*{}</style>",
    "> [!WARNING]\n> <script>alert(1)</script>",
    "| <script>x</script> | [bad](javascript:alert(1)) |\n|---|---|\n| <img src=x onerror=1> | ~~<b>y</b>~~ |",
    "---",
    "```\n<script>x</script>\n```",
    '&lt;script&gt; &#60;img&#62; <a href="javascript:1">x</a>',
    'https://a.com/"onmouseover="alert(1)',
    '[x](https://a.com" onclick="alert(1))',
  ].join("\n\n");
  it("renders only allow-listed elements, safe hrefs, and no handlers", () => {
    const c = html(BODY);
    expect(tags(c).filter((t) => !ALLOWED.has(t))).toEqual([]);
    for (const h of hrefs(c)) expect(h).toMatch(/^https?:\/\/[^/?#]/);
    for (const el of c.querySelectorAll("*"))
      for (const a of el.getAttributeNames())
        expect([
          "class",
          "href",
          "target",
          "rel",
          "start",
          "type",
          "disabled",
          "checked",
          "readonly",
          "data-alert",
        ]).toContain(a);
    expect(c.querySelector("img, script, iframe, svg, style")).toBeNull();
    expect(c.textContent).toContain("<script>alert(1)</script>");
    expect(c.textContent).toContain('<img src=x onerror="alert(1)">');
  });
  it("mention-aware rendering is also safe", () => {
    const { container } = render(
      <MentionedText body={BODY} mentions={[{ key: "k", name: "bot" }]} />,
    );
    expect(container.querySelector("img, script, iframe")).toBeNull();
    for (const h of hrefs(container)) expect(h).toMatch(/^https?:\/\//);
  });
});

function walk(bs: Block[]): number {
  let n = 0;
  const inl = (xs: Inline[]) => {
    for (const x of xs) {
      n++;
      if (x.t === "b" || x.t === "i" || x.t === "s") inl(x.c);
    }
  };
  const walkList = (b: Extract<Block, { t: "list" }>) => {
    for (const it of b.items) {
      inl(it.c);
      if (it.children) for (const child of it.children) walkList(child);
    }
  };
  for (const b of bs) {
    if (b.t === "p" || b.t === "h") inl(b.c);
    else if (b.t === "pre" || b.t === "hr") n++;
    else if (b.t === "q") n += walk(b.c);
    else if (b.t === "list") walkList(b);
    else if (b.t === "table") {
      for (const cell of b.header) inl(cell);
      for (const row of b.rows) for (const cell of row) inl(cell);
    }
  }
  return n;
}

describe("performance", () => {
  const cases: Record<string, string> = {
    stars: "*a ".repeat(667),
    doubleStars: "**a_".repeat(500),
    underscores: "_a ".repeat(667),
    backticks: "`a".repeat(1000),
    backtickRuns: "`".repeat(1000) + "``".repeat(500),
    brackets: "[a](".repeat(500),
    brackets2: "[".repeat(2000),
    parens: `[a](https://a.com/${"(".repeat(1900)}`,
    urls: "http://a ".repeat(220),
    mixed: "*_`[".repeat(500),
    nested: `${"*a ".repeat(300)}${"_b ".repeat(300)}${"`".repeat(100)}`,
    quotes: "> ".repeat(1000),
    lists: "- a\n".repeat(500),
    fences: "```\n".repeat(400),
    headings: "# *a\n".repeat(400),
    escapes: "\\".repeat(2000),
    httpRepeat: "http://".repeat(300),
    httpWords: "http://a ".repeat(230),
    httpAngle: "http://a<".repeat(230),
    openFences: "```\n".repeat(3) + "x\n".repeat(900),
    closers: `https://a.com/x${")".repeat(1900)}`,
    tildes: "~~a ".repeat(500),
    pipes: "| a ".repeat(500),
    wideTable: `|${"a|".repeat(100)}\n|${"-|".repeat(100)}\n${`|${"x|".repeat(100)}\n`.repeat(15)}`,
    deepLists: Array.from(
      { length: 100 },
      (_, i) => `${"  ".repeat(i % 20)}- item`,
    ).join("\n"),
    hrSpam: `${"- ".repeat(200)}\n`.repeat(10),
    alertSpam: "> [!NOTE]\n".repeat(200),
  };
  for (const [name, s] of Object.entries(cases))
    it(`2,000 characters of ${name} parse and finish`, () => {
      // No wall-clock bound (flaky on shared runners): the parser's step
      // budget caps the work, and a hang hits the test timeout.
      const body = s.slice(0, 2000);
      const n = walk(parseMarkdown(body));
      expect(n).toBeGreaterThan(0);
    });
  it("5,000 characters of repeated http:// are scanned a bounded number of times", () => {
    // Quadratic parsing would hand linkify far more than the input's length
    // (every candidate re-reading the rest): the step budget caps it near 20,000
    // characters. Operations, not wall clock.
    for (const unit of ["http://", "http://a ", "http://a<"]) {
      const body = unit.repeat(Math.ceil(5000 / unit.length)).slice(0, 5000);
      linkified.calls = 0;
      linkified.chars = 0;
      parseMarkdown(body);
      expect(linkified.chars).toBeLessThanOrEqual(22_000);
      expect(linkified.calls).toBeLessThanOrEqual(body.length / 4);
    }
  });
  it("caps oversized input and shows the rest as plain text", () => {
    const body = `${"a".repeat(6000)}**x**`;
    const blocks = parseMarkdown(body);
    expect(blocks.at(-1)).toEqual({
      t: "p",
      c: [{ t: "text", s: body.slice(5000) }],
    });
    expect(parseInlineOnly("**b**")).toEqual([
      { t: "b", c: [{ t: "text", s: "b" }] },
    ]);
  });
});

describe("mentions", () => {
  it("chips render inside paragraphs, lists, bold, tables, tasks, strikethrough and alerts", () => {
    const { container } = render(
      <MentionedText
        body={[
          "hi @bot",
          "",
          "- [x] ask @bot",
          "  - nested @bot",
          "- ~~@bot~~ too",
          "",
          "| Owner | Note |",
          "|-------|------|",
          "| @bot | check **@bot** |",
          "",
          "> [!NOTE]",
          "> ping @bot",
        ].join("\n")}
        mentions={[{ key: "k", name: "bot" }]}
      />,
    );
    expect(container.querySelectorAll("p [data-mention-chip]").length).toBe(2);
    expect(container.querySelectorAll("li [data-mention-chip]").length).toBe(3);
    expect(container.querySelectorAll("td [data-mention-chip]").length).toBe(2);
    expect(
      container.querySelectorAll("blockquote[data-alert] [data-mention-chip]")
        .length,
    ).toBe(1);
  });
  it("copy text is the plain words", () => {
    const { container } = render(
      <MentionedText
        body="a **b** `c`"
        mentions={[{ key: "k", name: "bot" }]}
      />,
    );
    expect(container.textContent).toBe("a b c");
  });
});
