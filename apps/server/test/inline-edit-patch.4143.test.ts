import MarkdownIt from "markdown-it";
import { describe, expect, it, vi } from "vitest";
import {
  applyHtmlInlinePatches,
  applyInlineEditPatches,
  applyMarkdownInlinePatches,
  escapeHtmlText,
} from "../src/services/inline-edit-patch.js";

const RICH_HTML = `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <title>Quarterly Plan</title>
  <!-- Preserve this head comment verbatim -->
  <style>
    .hero > h1 { color: #111; content: "<b>not a tag</b>"; }
    @media (max-width: 600px) { .card { padding: 8px; } }
  </style>
</head>
<body>
  <!-- Leading body comment -->
  <main id="report-root" class="container">
    <h1 data-oa-id="heading-1" class="title" data-custom='keep-single-quotes'>Q4 Revenue Forecast</h1>
    <p data-oa-id="intro-1">Revenue grew 18% &amp; margin reached 42%.</p>
    <p>Second paragraph without oa-id.</p>
    <ul>
      <li data-oa-id="li-1">First item</li>
      <li data-oa-id="li-2">Second item</li>
    </ul>
    <table>
      <tr>
        <th data-oa-id="th-1">Metric</th>
        <td data-oa-id="td-1">$12.4M</td>
      </tr>
    </table>
    <dl>
      <dt data-oa-id="dt-1">ARR</dt>
      <dd data-oa-id="dd-1">Annual Recurring Revenue</dd>
    </dl>
    <blockquote data-oa-id="bq-1">Ship small, verify live.</blockquote>
    <figure>
      <svg data-oa-id="svg-1" viewBox="0 0 10 10"><text data-oa-id="svg-text">Chart</text></svg>
      <canvas data-oa-id="canvas-1" width="100" height="50">Fallback</canvas>
      <figcaption data-oa-id="fig-1">Figure 1: Growth curve</figcaption>
    </figure>
    <div data-oa-id="leaf-div">Plain leaf div</div>
    <span data-oa-id="leaf-span">Plain leaf span</span>
    <p data-oa-id="empty-p"></p>
    <div data-oa-id="non-leaf">Nested <strong>bold</strong> text</div>
    <p data-oa-id="commented-p">Before <!-- inner comment --> After</p>
    <p data-oa-id="handler-p" onclick="alert(1)">Clickable</p>
    <p data-oa-id="ask-p" data-oa-ask="ask-1">Ask slot</p>
    <p data-oa-id="locked-p" contenteditable="false">Locked</p>
    <button data-oa-id="btn-1"><span data-oa-id="btn-span">Submit</span></button>
    <input data-oa-id="input-1" value="hi" />
    <textarea data-oa-id="ta-1">notes</textarea>
    <select data-oa-id="sel-1"><option>One</option></select>
    <iframe data-oa-id="iframe-1" src="about:blank"></iframe>
    <template data-oa-id="tpl-1"><p data-oa-id="tpl-p">Template text</p></template>
    <my-widget data-x="1">Custom element untouched</my-widget>
  </main>
  <script type="module">
    const msg = "<p data-oa-id='fake'>inside script</p>";
    console.log(msg && 1 < 2);
  </script>
</body>
</html>
`;

describe("surgical HTML inline patch engine (#4143)", () => {
  it("surgically replaces text by data-oa-id while preserving all untouched bytes verbatim", () => {
    const res = applyHtmlInlinePatches(RICH_HTML, [
      {
        locator: { kind: "oa_id", oaId: "heading-1" },
        beforeText: "Q4 Revenue Forecast",
        afterText: "Q4 Revised Forecast",
      },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.appliedPatches).toBe(1);

    // Only the exact target text changed — everything before and after is byte-for-byte identical.
    const expected = RICH_HTML.replace(
      "Q4 Revenue Forecast",
      "Q4 Revised Forecast",
    );
    expect(res.content).toBe(expected);
    // Double-check attributes, quotes, style, script, comments, SVG, custom elements survived verbatim.
    expect(res.content).toContain("data-custom='keep-single-quotes'");
    expect(res.content).toContain(
      "<!-- Preserve this head comment verbatim -->",
    );
    expect(res.content).toContain('content: "<b>not a tag</b>";');
    expect(res.content).toContain(
      "const msg = \"<p data-oa-id='fake'>inside script</p>\";",
    );
    expect(res.content).toContain(
      '<my-widget data-x="1">Custom element untouched</my-widget>',
    );
  });

  it("decodes HTML entities for beforeText matching and HTML-escapes afterText against XSS injection", () => {
    const payload = `<img src=x onerror="alert(1)"><script>evil()</script> & 1 < 2 > 0`;
    const res = applyHtmlInlinePatches(RICH_HTML, [
      {
        locator: { kind: "oa_id", oaId: "intro-1" },
        beforeText: "Revenue grew 18% & margin reached 42%.",
        afterText: payload,
      },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.content).toContain(
      `<p data-oa-id="intro-1">${escapeHtmlText(payload)}</p>`,
    );
    expect(res.content).not.toContain('<img src=x onerror="alert(1)">');
    expect(res.content).not.toContain("<script>evil()</script>");
  });

  it("supports all allowlisted safe leaf-text elements including empty and cleared elements", () => {
    const res = applyHtmlInlinePatches(RICH_HTML, [
      {
        locator: { kind: "oa_id", oaId: "li-1" },
        beforeText: "First item",
        afterText: "Updated first",
      },
      {
        locator: { kind: "oa_id", oaId: "th-1" },
        beforeText: "Metric",
        afterText: "KPI",
      },
      {
        locator: { kind: "oa_id", oaId: "td-1" },
        beforeText: "$12.4M",
        afterText: "$14.0M",
      },
      {
        locator: { kind: "oa_id", oaId: "dt-1" },
        beforeText: "ARR",
        afterText: "NRR",
      },
      {
        locator: { kind: "oa_id", oaId: "dd-1" },
        beforeText: "Annual Recurring Revenue",
        afterText: "Net Revenue Retention",
      },
      {
        locator: { kind: "oa_id", oaId: "bq-1" },
        beforeText: "Ship small, verify live.",
        afterText: "Ship cleanly.",
      },
      {
        locator: { kind: "oa_id", oaId: "fig-1" },
        beforeText: "Figure 1: Growth curve",
        afterText: "Figure 1: Updated curve",
      },
      {
        locator: { kind: "oa_id", oaId: "leaf-div" },
        beforeText: "Plain leaf div",
        afterText: "Edited div",
      },
      {
        locator: { kind: "oa_id", oaId: "leaf-span" },
        beforeText: "Plain leaf span",
        afterText: "",
      },
      {
        locator: { kind: "oa_id", oaId: "empty-p" },
        beforeText: "",
        afterText: "Filled empty paragraph",
      },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.appliedPatches).toBe(10);
    expect(res.content).toContain('<span data-oa-id="leaf-span"></span>');
    expect(res.content).toContain(
      '<p data-oa-id="empty-p">Filled empty paragraph</p>',
    );
    expect(res.content).toContain('<td data-oa-id="td-1">$14.0M</td>');
  });

  it("supports deterministic structural element_path fallback, #id root, implicit tbody, and occurrence disambiguation", () => {
    const res = applyHtmlInlinePatches(RICH_HTML, [
      {
        locator: {
          kind: "element_path",
          path: "body > main:nth-of-type(1) > p:nth-of-type(2)",
        },
        beforeText: "Second paragraph without oa-id.",
        afterText: "Patched via structural path.",
      },
      {
        locator: {
          kind: "element_path",
          path: "#report-root > table:nth-of-type(1) > tbody:nth-of-type(1) > tr:nth-of-type(1) > td:nth-of-type(1)",
        },
        beforeText: "$12.4M",
        afterText: "$15.0M",
      },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toContain("<p>Patched via structural path.</p>");
    expect(res.content).toContain('<td data-oa-id="td-1">$15.0M</td>');

    // Relative path matching multiple <li> requires occurrence disambiguation.
    const dup = applyHtmlInlinePatches(RICH_HTML, [
      {
        locator: { kind: "element_path", path: "ul > li" },
        beforeText: "Second item",
        afterText: "Nope",
      },
    ]);
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.code).toBe("conflict");
      expect(dup.reason).toBe("ambiguous_locator");
      expect(dup.matchCount).toBe(2);
    }

    const disambiguated = applyHtmlInlinePatches(RICH_HTML, [
      {
        locator: { kind: "element_path", path: "ul > li", occurrence: 1 },
        beforeText: "Second item",
        afterText: "Disambiguated item",
      },
    ]);
    expect(disambiguated.ok).toBe(true);
    if (disambiguated.ok) {
      expect(disambiguated.content).toContain(
        '<li data-oa-id="li-2">Disambiguated item</li>',
      );
    }
  });

  it("applies multi-patch batches safely regardless of document order or length delta, including chained same-element patches", () => {
    const html = `<p data-oa-id="a">short</p>\n<p data-oa-id="b">middle</p>\n<p data-oa-id="c">end</p>`;
    const res = applyHtmlInlinePatches(html, [
      // Out of document order: c, then a, then b, then a again.
      {
        locator: { kind: "oa_id", oaId: "c" },
        beforeText: "end",
        afterText: "a much longer ending text",
      },
      {
        locator: { kind: "oa_id", oaId: "a" },
        beforeText: "short",
        afterText: "intermediate",
      },
      {
        locator: { kind: "oa_id", oaId: "b" },
        beforeText: "middle",
        afterText: "m",
      },
      {
        locator: { kind: "oa_id", oaId: "a" },
        beforeText: "intermediate",
        afterText: "final-a",
      },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.content).toBe(
      `<p data-oa-id="a">final-a</p>\n<p data-oa-id="b">m</p>\n<p data-oa-id="c">a much longer ending text</p>`,
    );
  });

  it("rejects forbidden tags, forbidden ancestors, non-leaf elements, event handlers, and non-editable markers", () => {
    const cases: Array<{
      name: string;
      oaId?: string;
      path?: string;
      expectedReason: string;
    }> = [
      {
        name: "script tag",
        path: "body > script",
        expectedReason: "forbidden_tag",
      },
      {
        name: "style tag",
        path: "head > style",
        expectedReason: "forbidden_tag",
      },
      {
        name: "svg element",
        oaId: "svg-1",
        expectedReason: "forbidden_namespace",
      },
      {
        name: "svg text child",
        oaId: "svg-text",
        expectedReason: "forbidden_namespace",
      },
      {
        name: "canvas element",
        oaId: "canvas-1",
        expectedReason: "forbidden_tag",
      },
      {
        name: "button element",
        oaId: "btn-1",
        expectedReason: "forbidden_tag",
      },
      {
        name: "span inside button",
        oaId: "btn-span",
        expectedReason: "forbidden_ancestor",
      },
      {
        name: "input element",
        oaId: "input-1",
        expectedReason: "forbidden_tag",
      },
      {
        name: "textarea element",
        oaId: "ta-1",
        expectedReason: "forbidden_tag",
      },
      {
        name: "select element",
        oaId: "sel-1",
        expectedReason: "forbidden_tag",
      },
      {
        name: "iframe element",
        oaId: "iframe-1",
        expectedReason: "forbidden_tag",
      },
      {
        name: "p inside template",
        oaId: "tpl-p",
        expectedReason: "forbidden_ancestor",
      },
      {
        name: "non-leaf div with child element",
        oaId: "non-leaf",
        expectedReason: "non_leaf_element",
      },
      {
        name: "p containing HTML comment",
        oaId: "commented-p",
        expectedReason: "non_leaf_element",
      },
      {
        name: "element with onclick handler",
        oaId: "handler-p",
        expectedReason: "event_handler_attribute",
      },
      {
        name: "ask slot element",
        oaId: "ask-p",
        expectedReason: "non_editable_element",
      },
      {
        name: "contenteditable=false element",
        oaId: "locked-p",
        expectedReason: "non_editable_element",
      },
    ];

    for (const tc of cases) {
      const locator = tc.oaId
        ? ({ kind: "oa_id", oaId: tc.oaId } as const)
        : ({ kind: "element_path", path: tc.path as string } as const);
      const res = applyHtmlInlinePatches(RICH_HTML, [
        { locator, beforeText: "anything", afterText: "hacked" },
      ]);
      expect(res.ok, tc.name).toBe(false);
      if (!res.ok) {
        expect(res.code, tc.name).toBe("rejected");
        expect(res.reason, tc.name).toBe(tc.expectedReason);
      }
    }
  });

  it("returns conflict on beforeText mismatch and fails atomically", () => {
    const res = applyHtmlInlinePatches(RICH_HTML, [
      {
        locator: { kind: "oa_id", oaId: "heading-1" },
        beforeText: "Q4 Revenue Forecast",
        afterText: "Changed",
      },
      {
        locator: { kind: "oa_id", oaId: "li-1" },
        beforeText: "Stale text",
        afterText: "Won't apply",
      },
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("conflict");
      expect(res.reason).toBe("before_text_mismatch");
      expect(res.patchIndex).toBe(1);
      expect(res.actualText).toBe("First item");
    }
  });

  it("rejects duplicate data-oa-id unless occurrence is provided", () => {
    const dupHtml = `<p data-oa-id="dup">One</p><p data-oa-id="dup">Two</p>`;
    const amb = applyHtmlInlinePatches(dupHtml, [
      {
        locator: { kind: "oa_id", oaId: "dup" },
        beforeText: "Two",
        afterText: "2",
      },
    ]);
    expect(amb.ok).toBe(false);
    if (!amb.ok) {
      expect(amb.reason).toBe("ambiguous_locator");
      expect(amb.matchCount).toBe(2);
    }

    const ok = applyHtmlInlinePatches(dupHtml, [
      {
        locator: { kind: "oa_id", oaId: "dup", occurrence: 1 },
        beforeText: "Two",
        afterText: "2",
      },
    ]);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.content).toBe(
        `<p data-oa-id="dup">One</p><p data-oa-id="dup">2</p>`,
      );
    }
  });

  it("rejects ignored stray closing tags, foster-parented/reparented markup, and raw '<' inside inner spans (#4143 finding #6)", () => {
    const cases: Array<{
      name: string;
      html: string;
      oaId: string;
      beforeText: string;
      expectedReason: string;
    }> = [
      {
        name: "stray ignored </div> inside <p>",
        html: `<p data-oa-id="x">hello </div> world</p>`,
        oaId: "x",
        beforeText: "hello  world",
        expectedReason: "unsafe_markup",
      },
      {
        name: "stray ignored </section> inside <span>",
        html: `<span data-oa-id="x">hello </section> world</span>`,
        oaId: "x",
        beforeText: "hello  world",
        expectedReason: "unsafe_markup",
      },
      {
        name: "stray ignored </head> inside <p>",
        html: `<html><body><p data-oa-id="x">hello </head> world</p></body></html>`,
        oaId: "x",
        beforeText: "hello  world",
        expectedReason: "unsafe_markup",
      },
      {
        name: "comment inside <p>",
        html: `<p data-oa-id="x">hello <!-- keep --> world</p>`,
        oaId: "x",
        beforeText: "hello  world",
        expectedReason: "non_leaf_element",
      },
      {
        name: "table cell with ignored stray </section> tag",
        html: `<table><tr><td data-oa-id="x">hello </section> world</td></tr></table>`,
        oaId: "x",
        beforeText: "hello  world",
        expectedReason: "unsafe_markup",
      },
      {
        name: "foster-parented <p> in table containing ignored </div> tag",
        html: `<table><p data-oa-id="x">hello </div> world</p><tr><td>cell</td></tr></table>`,
        oaId: "x",
        beforeText: "hello  world",
        expectedReason: "unsafe_markup",
      },
      {
        name: "raw unescaped '<' in text",
        html: `<p data-oa-id="x">a < b</p>`,
        oaId: "x",
        beforeText: "a < b",
        expectedReason: "unsafe_markup",
      },
    ];

    for (const tc of cases) {
      const res = applyHtmlInlinePatches(tc.html, [
        {
          locator: { kind: "oa_id", oaId: tc.oaId },
          beforeText: tc.beforeText,
          afterText: "replaced",
        },
      ]);
      expect(res.ok, tc.name).toBe(false);
      if (!res.ok) {
        expect(res.code, tc.name).toBe("rejected");
        expect(res.reason, tc.name).toBe(tc.expectedReason);
      }
    }

    // Properly entity-encoded &lt; has no raw '<' and remains safely editable.
    const encoded = applyHtmlInlinePatches(`<p data-oa-id="ok">a &lt; b</p>`, [
      {
        locator: { kind: "oa_id", oaId: "ok" },
        beforeText: "a < b",
        afterText: "a <= b",
      },
    ]);
    expect(encoded.ok).toBe(true);
    if (encoded.ok) {
      expect(encoded.content).toBe(`<p data-oa-id="ok">a &lt;= b</p>`);
    }
  });

  it("rejects elements nested inside protected or forbidden ancestors (#4143 finding #7)", () => {
    const html = `<!doctype html><html><body>
      <div contenteditable="false"><p data-oa-id="ce-1">locked</p></div>
      <div CONTENTEDITABLE="FALSE"><section><span data-oa-id="ce-deep">deep locked</span></section></div>
      <div data-oa-ask="ask-row-1"><p data-oa-id="ask-child">ask row</p></div>
      <div data-oa-slot="slot-1"><p data-oa-id="slot-child">slot row</p></div>
      <div data-oa-readonly><p data-oa-id="ro-child">readonly row</p></div>
      <div data-oa-editable="false"><p data-oa-id="ed-child">disabled row</p></div>
      <fieldset><p data-oa-id="fs-child">fieldset child</p></fieldset>
    </body></html>`;

    const cases: Array<{
      oaId: string;
      beforeText: string;
      expectedReason: string;
    }> = [
      {
        oaId: "ce-1",
        beforeText: "locked",
        expectedReason: "non_editable_element",
      },
      {
        oaId: "ce-deep",
        beforeText: "deep locked",
        expectedReason: "non_editable_element",
      },
      {
        oaId: "ask-child",
        beforeText: "ask row",
        expectedReason: "non_editable_element",
      },
      {
        oaId: "slot-child",
        beforeText: "slot row",
        expectedReason: "non_editable_element",
      },
      {
        oaId: "ro-child",
        beforeText: "readonly row",
        expectedReason: "non_editable_element",
      },
      {
        oaId: "ed-child",
        beforeText: "disabled row",
        expectedReason: "non_editable_element",
      },
      {
        oaId: "fs-child",
        beforeText: "fieldset child",
        expectedReason: "forbidden_ancestor",
      },
    ];

    for (const tc of cases) {
      const res = applyHtmlInlinePatches(html, [
        {
          locator: { kind: "oa_id", oaId: tc.oaId },
          beforeText: tc.beforeText,
          afterText: "tampered",
        },
      ]);
      expect(res.ok, tc.oaId).toBe(false);
      if (!res.ok) {
        expect(res.code, tc.oaId).toBe("rejected");
        expect(res.reason, tc.oaId).toBe(tc.expectedReason);
      }
    }
  });
});

describe("surgical Markdown inline patch engine (#4143)", () => {
  const RICH_MD = [
    "---",
    "title: Launch Notes",
    "author: Leo",
    "status: draft",
    "---",
    "",
    "# Launch Notes",
    "",
    "We are shipping inline edit to staging.",
    "",
    "- First milestone: patch engine",
    "- Second milestone: iframe bridge",
    "",
    "```ts",
    "// Do NOT edit code blocks",
    "const status = 'draft';",
    "const note = 'We are shipping inline edit to staging.';",
    "```",
    "",
    "~~~yaml",
    "title: Launch Notes",
    "~~~",
    "",
    "> Ship small, verify live.",
    "",
    "| Metric | Value |",
    "| ------ | ----- |",
    "| Latency | 12ms |",
    "",
  ].join("\n");

  it("surgically patches editable Markdown blocks while preserving frontmatter and fenced code verbatim", () => {
    const res = applyMarkdownInlinePatches(RICH_MD, [
      {
        locator: { kind: "markdown_block", line: 7, blockKind: "heading" },
        beforeText: "Launch Notes",
        afterText: "Launch Plan v2",
      },
      {
        locator: { kind: "markdown_block", blockKind: "paragraph" },
        beforeText: "We are shipping inline edit to staging.",
        afterText: "We shipped inline edit Slice 1.",
      },
      {
        locator: { kind: "markdown_block", line: 24, blockKind: "blockquote" },
        beforeText: "Ship small, verify live.",
        afterText: "Ship clean, verify live.",
      },
      {
        locator: { kind: "markdown_block", line: 28, blockKind: "table_cell" },
        beforeText: "12ms",
        afterText: "8ms",
      },
    ]);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.appliedPatches).toBe(4);
    // YAML frontmatter untouched verbatim (even though it also contained "Launch Notes").
    expect(res.content).toContain(
      "---\ntitle: Launch Notes\nauthor: Leo\nstatus: draft\n---",
    );
    // Fenced code blocks untouched verbatim (even though ts block had same sentence and yaml fence had "Launch Notes").
    expect(res.content).toContain(
      "const note = 'We are shipping inline edit to staging.';",
    );
    expect(res.content).toContain("~~~yaml\ntitle: Launch Notes\n~~~");
    // Editable blocks updated cleanly.
    expect(res.content).toContain("# Launch Plan v2");
    expect(res.content).toContain("We shipped inline edit Slice 1.");
    expect(res.content).toContain("> Ship clean, verify live.");
    expect(res.content).toContain("| Latency | 8ms |");
  });

  it("rejects edits targeting YAML frontmatter or fenced code blocks", () => {
    // By line number inside frontmatter.
    const fmLine = applyMarkdownInlinePatches(RICH_MD, [
      {
        locator: { kind: "markdown_block", line: 2 },
        beforeText: "Launch Notes",
        afterText: "Hacked",
      },
    ]);
    expect(fmLine.ok).toBe(false);
    if (!fmLine.ok) {
      expect(fmLine.code).toBe("rejected");
      expect(fmLine.reason).toBe("forbidden_region");
    }

    // By text search matching ONLY inside frontmatter.
    const fmText = applyMarkdownInlinePatches(RICH_MD, [
      {
        locator: { kind: "markdown_block" },
        beforeText: "author: Leo",
        afterText: "author: Mallory",
      },
    ]);
    expect(fmText.ok).toBe(false);
    if (!fmText.ok) {
      expect(fmText.code).toBe("rejected");
      expect(fmText.reason).toBe("forbidden_region");
    }

    // By line number inside ``` code fence.
    const codeLine = applyMarkdownInlinePatches(RICH_MD, [
      {
        locator: { kind: "markdown_block", line: 16 },
        beforeText: "draft",
        afterText: "prod",
      },
    ]);
    expect(codeLine.ok).toBe(false);
    if (!codeLine.ok) {
      expect(codeLine.code).toBe("rejected");
      expect(codeLine.reason).toBe("forbidden_region");
    }

    // By text search matching ONLY inside ~~~ code fence.
    const tildeText = applyMarkdownInlinePatches(RICH_MD, [
      {
        locator: { kind: "markdown_block" },
        beforeText: "// Do NOT edit code blocks",
        afterText: "// Edited",
      },
    ]);
    expect(tildeText.ok).toBe(false);
    if (!tildeText.ok) {
      expect(tildeText.code).toBe("rejected");
      expect(tildeText.reason).toBe("forbidden_region");
    }
  });

  it("preserves CRLF line endings and rejects mismatched format locators", () => {
    const crlf = "---\r\nk: v\r\n---\r\n\r\nHello world\r\n";
    const res = applyInlineEditPatches(crlf, "markdown", [
      {
        locator: { kind: "markdown_block", line: 5 },
        beforeText: "Hello world",
        afterText: "Hello CRLF",
      },
    ]);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toBe("---\r\nk: v\r\n---\r\n\r\nHello CRLF\r\n");
    }

    const wrongLoc = applyInlineEditPatches(crlf, "markdown", [
      {
        locator: { kind: "oa_id", oaId: "p1" },
        beforeText: "Hello world",
        afterText: "Nope",
      },
    ]);
    expect(wrongLoc.ok).toBe(false);
    if (!wrongLoc.ok) {
      expect(wrongLoc.code).toBe("rejected");
      expect(wrongLoc.reason).toBe("invalid_locator_for_format");
    }
  });

  it("blocks edits inside fenced code blocks opened inside bulleted/numbered list items and indented code blocks (#4143 finding #8)", () => {
    const md = [
      "- ```js",
      "  const bulletSecret = 'do-not-edit';",
      "  ```",
      "",
      "1. ~~~yaml",
      "   orderedSecret: do-not-edit",
      "   ~~~",
      "",
      "> - ```py",
      ">   nested_secret = 'do-not-edit'",
      ">   ```",
      "",
      "    const indentedSecret = 'do-not-edit';",
      "",
      "Editable outside text.",
      "",
    ].join("\n");

    for (const needle of [
      "bulletSecret",
      "orderedSecret",
      "nested_secret",
      "indentedSecret",
    ]) {
      const res = applyMarkdownInlinePatches(md, [
        {
          locator: { kind: "markdown_block" },
          beforeText: needle,
          afterText: "hacked",
        },
      ]);
      expect(res.ok, needle).toBe(false);
      if (!res.ok) {
        expect(res.code, needle).toBe("rejected");
        expect(res.reason, needle).toBe("forbidden_region");
      }
    }

    const ok = applyMarkdownInlinePatches(md, [
      {
        locator: { kind: "markdown_block" },
        beforeText: "Editable outside text.",
        afterText: "Safely edited text.",
      },
    ]);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.content).toContain("const bulletSecret = 'do-not-edit';");
      expect(ok.content).toContain("orderedSecret: do-not-edit");
      expect(ok.content).toContain("Safely edited text.");
    }
  });

  it("blocks targeting Markdown link destinations, autolinks, inline code, reference defs, and rejects structure injection (#4143 finding #9)", () => {
    const md = [
      "Visit [Open Docs](https://docs.example.com/target) and `inline_target` now.",
      "",
      "See <https://auto.example.com/auto> or <span data-x='1'>html_target</span>.",
      "",
      '[ref]: https://ref.example.com/ref-target "Ref Title"',
      "",
      "Plain paragraph line.",
      "",
      "| Col A | Col B |",
      "| ----- | ----- |",
      "| alpha | beta |",
      "",
    ].join("\n");

    // Protected inline/reference spans must NOT be targetable.
    for (const needle of [
      "https://docs.example.com/target",
      "inline_target",
      "https://auto.example.com/auto",
      "data-x='1'",
      "https://ref.example.com/ref-target",
    ]) {
      const res = applyMarkdownInlinePatches(md, [
        {
          locator: { kind: "markdown_block" },
          beforeText: needle,
          afterText: "replaced",
        },
      ]);
      expect(res.ok, needle).toBe(false);
      if (!res.ok) {
        expect(res.code, needle).toBe("rejected");
        expect(res.reason, needle).toBe("forbidden_region");
      }
    }

    // Visible link label and plain text on the same line remain editable.
    const okLabel = applyMarkdownInlinePatches(md, [
      {
        locator: { kind: "markdown_block", line: 1 },
        beforeText: "Open Docs",
        afterText: "Updated Docs",
      },
    ]);
    expect(okLabel.ok).toBe(true);
    if (okLabel.ok) {
      expect(okLabel.content).toContain(
        "Visit [Updated Docs](https://docs.example.com/target) and `inline_target` now.",
      );
    }

    // Structure injection in afterText must be rejected.
    const injections = [
      "Safe\n# Injected Heading",
      "[x](javascript:alert(1))",
      "```js",
      "~~~",
      "<script>alert(1)</script>",
      "# Injected Heading",
      "- Injected list item",
      "1. Injected numbered item",
      "> Injected quote",
      "---",
      "    indented code block",
    ];
    for (const badAfter of injections) {
      const res = applyMarkdownInlinePatches(md, [
        {
          locator: { kind: "markdown_block", line: 7 },
          beforeText: "Plain paragraph line.",
          afterText: badAfter,
        },
      ]);
      expect(res.ok, badAfter).toBe(false);
      if (!res.ok) {
        expect(res.code, badAfter).toBe("rejected");
        expect(res.reason, badAfter).toBe("unsafe_markup");
      }
    }

    // Injecting a table pipe inside a table row must be rejected.
    const badTable = applyMarkdownInlinePatches(md, [
      {
        locator: { kind: "markdown_block", line: 11 },
        beforeText: "beta",
        afterText: "beta | extra",
      },
    ]);
    expect(badTable.ok).toBe(false);
    if (!badTable.ok) {
      expect(badTable.code).toBe("rejected");
      expect(badTable.reason).toBe("unsafe_markup");
    }
  });

  it("scans large multi-fence documents in O(N + R log R) without quadratic blowup (#4143 finding #10)", () => {
    const blocks: string[] = [];
    for (let i = 0; i < 400; i++) {
      blocks.push("```js\nneedle needle needle\n```\n");
    }
    blocks.push("\nFinal editable needle here.\n");
    const bigMd = blocks.join("\n");

    const t0 = performance.now();
    const res = applyMarkdownInlinePatches(bigMd, [
      {
        locator: { kind: "markdown_block" },
        beforeText: "needle",
        afterText: "patched",
      },
    ]);
    const elapsedMs = performance.now() - t0;

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain("Final editable patched here.");
      // All 400 fences remain untouched.
      expect(res.content.match(/needle needle needle/g)?.length).toBe(400);
    }
    expect(elapsedMs).toBeLessThan(1000);
  });

  it("blocks edits inside bare-CR (\\r) fenced code blocks while preserving bare-CR outside (#4143 v2 #3)", () => {
    const crMd =
      "```js\rconst crSecret = 'untouchable';\r```\rEditable bare CR line.\r";

    const blocked = applyMarkdownInlinePatches(crMd, [
      {
        locator: { kind: "markdown_block" },
        beforeText: "crSecret",
        afterText: "hacked",
      },
    ]);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe("rejected");
      expect(blocked.reason).toBe("forbidden_region");
    }

    const blockedByLine = applyMarkdownInlinePatches(crMd, [
      {
        locator: { kind: "markdown_block", line: 2 },
        beforeText: "untouchable",
        afterText: "hacked",
      },
    ]);
    expect(blockedByLine.ok).toBe(false);
    if (!blockedByLine.ok) {
      expect(blockedByLine.code).toBe("rejected");
      expect(blockedByLine.reason).toBe("forbidden_region");
    }

    const allowed = applyMarkdownInlinePatches(crMd, [
      {
        locator: { kind: "markdown_block", line: 4 },
        beforeText: "Editable bare CR line.",
        afterText: "Updated bare CR line.",
      },
    ]);
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.content).toBe(
        "```js\rconst crSecret = 'untouchable';\r```\rUpdated bare CR line.\r",
      );
    }
  });

  it("protects link destinations with apostrophes and scopes inline code spans per block (#4143 v2 #4)", () => {
    // 1. Link destination containing apostrophe (bare URL and with title).
    const linkMd =
      "Read [bio](https://example.com/o'connor) and [notes](https://example.com/d'angelo \"D'Angelo's Notes\").\n";

    for (const needle of [
      "o'connor",
      "https://example.com/o'connor",
      "d'angelo",
      "D'Angelo's Notes",
    ]) {
      const res = applyMarkdownInlinePatches(linkMd, [
        {
          locator: { kind: "markdown_block" },
          beforeText: needle,
          afterText: "replaced",
        },
      ]);
      expect(res.ok, needle).toBe(false);
      if (!res.ok) {
        expect(res.code, needle).toBe("rejected");
        expect(res.reason, needle).toBe("forbidden_region");
      }
    }

    // Visible link label remains editable without touching the apostrophe URL.
    const editedLabel = applyMarkdownInlinePatches(linkMd, [
      {
        locator: { kind: "markdown_block", line: 1 },
        beforeText: "bio",
        afterText: "profile",
      },
    ]);
    expect(editedLabel.ok).toBe(true);
    if (editedLabel.ok) {
      expect(editedLabel.content).toContain(
        "[profile](https://example.com/o'connor)",
      );
    }

    // 2. Unmatched backtick in a heading MUST NOT poison inline code in a later paragraph
    //    (both with and without a separating blank line).
    for (const mdWithHeadingTick of [
      "# Title with ` tick\n\nUse `secret` here.\n",
      "# Title with ` tick\nUse `secret` here.\n",
    ]) {
      const blockedCode = applyMarkdownInlinePatches(mdWithHeadingTick, [
        {
          locator: { kind: "markdown_block" },
          beforeText: "secret",
          afterText: "tampered",
        },
      ]);
      expect(blockedCode.ok, mdWithHeadingTick).toBe(false);
      if (!blockedCode.ok) {
        expect(blockedCode.code).toBe("rejected");
        expect(blockedCode.reason).toBe("forbidden_region");
      }

      const okPlain = applyMarkdownInlinePatches(mdWithHeadingTick, [
        {
          locator: { kind: "markdown_block" },
          beforeText: "here.",
          afterText: "now.",
        },
      ]);
      expect(okPlain.ok, mdWithHeadingTick).toBe(true);
      if (okPlain.ok) {
        expect(okPlain.content).toContain("Use `secret` now.");
      }
    }
  });

  it("rejects Markdown emphasis and formatting injection in afterText (#4143 v2 #5)", () => {
    const md = "Plain paragraph text.\n\nHello *unmatched word.\n";

    for (const badAfter of [
      "**bold**",
      "*italic*",
      "_em_",
      "__strong__",
      "prefix **bold** suffix",
      "prefix *em* suffix",
      "prefix _em_ suffix",
    ]) {
      const res = applyMarkdownInlinePatches(md, [
        {
          locator: { kind: "markdown_block", line: 1 },
          beforeText: "paragraph",
          afterText: badAfter,
        },
      ]);
      expect(res.ok, badAfter).toBe(false);
      if (!res.ok) {
        expect(res.code, badAfter).toBe("rejected");
        expect(res.reason, badAfter).toBe("unsafe_markup");
      }
    }

    // Completing an unmatched `*` delimiter on the same line must also be rejected.
    const completedEm = applyMarkdownInlinePatches(md, [
      {
        locator: { kind: "markdown_block", line: 3 },
        beforeText: "word",
        afterText: "word*",
      },
    ]);
    expect(completedEm.ok).toBe(false);
    if (!completedEm.ok) {
      expect(completedEm.code).toBe("rejected");
      expect(completedEm.reason).toBe("unsafe_markup");
    }

    // Plain identifiers with intraword underscores and spaced math remain editable.
    const okPlain = applyMarkdownInlinePatches(md, [
      {
        locator: { kind: "markdown_block", line: 1 },
        beforeText: "paragraph",
        afterText: "snake_case_name and 2 * 3",
      },
    ]);
    expect(okPlain.ok).toBe(true);
    if (okPlain.ok) {
      expect(okPlain.content).toContain(
        "Plain snake_case_name and 2 * 3 text.",
      );
    }
  });

  it("scans thousands of unmatched `[` brackets in O(N) linear time (#4143 v2 #6)", () => {
    const adversarialMd = `${"[".repeat(10_000)}\n\nEditable tail line.\n`;
    const t0 = performance.now();
    const res = applyMarkdownInlinePatches(adversarialMd, [
      {
        locator: { kind: "markdown_block", line: 3 },
        beforeText: "Editable tail line.",
        afterText: "Patched tail line.",
      },
    ]);
    const elapsedMs = performance.now() - t0;

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain("Patched tail line.");
    }
    expect(elapsedMs).toBeLessThan(1000);
  });

  it("protects inline code spans across \\\\| escaped pipes in GFM tables matching markdown-it (#4143 v3 #3)", () => {
    const tableMd = [
      "| Code | Note |",
      "| ---- | ---- |",
      "| `a \\\\| secret_code` | plain note |",
      "| lead \\\\| `other_secret` | second note |",
      "",
    ].join("\n");

    for (const needle of ["secret_code", "other_secret"]) {
      const res = applyMarkdownInlinePatches(tableMd, [
        {
          locator: { kind: "markdown_block" },
          beforeText: needle,
          afterText: "tampered",
        },
      ]);
      expect(res.ok, needle).toBe(false);
      if (!res.ok) {
        expect(res.code, needle).toBe("rejected");
        expect(res.reason, needle).toBe("forbidden_region");
      }
    }

    // Plain cells in the same table rows remain cleanly editable.
    const ok = applyMarkdownInlinePatches(tableMd, [
      {
        locator: { kind: "markdown_block", line: 3 },
        beforeText: "plain note",
        afterText: "updated note",
      },
    ]);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.content).toContain("| `a \\\\| secret_code` | updated note |");
    }
  });

  it("rejects cross-line emphasis completion and multi-patch emphasis injection in enclosing blocks (#4143 v3 #4)", () => {
    // Exact Codex repro: closing `*` opened on the preceding line.
    const crossLineMd = "Hello *first\nsecond\n";
    const crossRes = applyMarkdownInlinePatches(crossLineMd, [
      {
        locator: { kind: "markdown_block", line: 2 },
        beforeText: "second",
        afterText: "second*",
      },
    ]);
    expect(crossRes.ok).toBe(false);
    if (!crossRes.ok) {
      expect(crossRes.code).toBe("rejected");
      expect(crossRes.reason).toBe("unsafe_markup");
    }

    // Same cross-line emphasis inside a blockquote and deeply nested list item.
    for (const md of [
      "> Hello *first\n> second\n",
      "- outer\n  - inner\n\n    Hello *first\n    second\n",
      "Hello _first\nsecond\n",
    ]) {
      const closing = md.includes("_first") ? "second_" : "second*";
      const res = applyMarkdownInlinePatches(md, [
        {
          locator: { kind: "markdown_block" },
          beforeText: "second",
          afterText: closing,
        },
      ]);
      expect(res.ok, md).toBe(false);
      if (!res.ok) {
        expect(res.code, md).toBe("rejected");
        expect(res.reason, md).toBe("unsafe_markup");
      }
    }

    // Multi-patch cooperative cross-line emphasis (`first` -> `*first` + `second` -> `second*`).
    const multiRes = applyMarkdownInlinePatches("Hello first\nsecond\n", [
      {
        locator: { kind: "markdown_block", line: 1 },
        beforeText: "first",
        afterText: "*first",
      },
      {
        locator: { kind: "markdown_block", line: 2 },
        beforeText: "second",
        afterText: "second*",
      },
    ]);
    expect(multiRes.ok).toBe(false);
    if (!multiRes.ok) {
      expect(multiRes.code).toBe("rejected");
      expect(multiRes.reason).toBe("unsafe_markup");
    }

    // Editing plain text inside an existing cross-line emphasis block remains allowed.
    const existingEmOk = applyMarkdownInlinePatches("Hello *first\nsecond*\n", [
      {
        locator: { kind: "markdown_block", line: 2 },
        beforeText: "second",
        afterText: "updated",
      },
    ]);
    expect(existingEmOk.ok).toBe(true);
    if (existingEmOk.ok) {
      expect(existingEmOk.content).toBe("Hello *first\nupdated*\n");
    }
  });

  it("runs in strict linear O(N) time with thousands of `![` openers + links and many blocks (#4143 v3 #5)", () => {
    const parts: string[] = [];
    // N pending `![` image openers followed by N `[a](b)` links in one paragraph.
    parts.push(
      `${"![".repeat(4_000)}${"[a](https://example.com) ".repeat(2_000)}`,
    );
    // Thousands of alternating forbidden code blocks and editable paragraphs.
    for (let i = 0; i < 1_500; i++) {
      parts.push("```\nprotected\n```");
      parts.push(`Editable paragraph ${i}.`);
    }
    parts.push("Final linear tail.");
    const bigMd = `${parts.join("\n\n")}\n`;

    const t0 = performance.now();
    const res = applyMarkdownInlinePatches(bigMd, [
      {
        locator: { kind: "markdown_block" },
        beforeText: "Final linear tail.",
        afterText: "Patched linear tail.",
      },
    ]);
    const elapsedMs = performance.now() - t0;

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.content).toContain("Patched linear tail.");
    }
    expect(elapsedMs).toBeLessThan(1500);
  });

  it("rejects tab-indented list emphasis and document-wide reference-link activation via full-document token comparison (#4143 v4 #4)", () => {
    // Counterexample 1: tab-indented list continuation paragraph where isolated
    // block parsing sees an indented code block and misses emphasis creation.
    const tabListMd = "- a\n\n\tHello *first\n\tsecond\n";
    const tabRes = applyMarkdownInlinePatches(tabListMd, [
      {
        locator: { kind: "markdown_block", line: 4 },
        beforeText: "second",
        afterText: "second*",
      },
    ]);
    expect(tabRes.ok).toBe(false);
    if (!tabRes.ok) {
      expect(tabRes.code).toBe("rejected");
      expect(tabRes.reason).toBe("unsafe_markup");
    }

    // Counterexample 2: document-wide reference definition `[known]: /doc`
    // activates a link when `[old]` becomes `[known]` (both editing inner label
    // `old` -> `known` and attempting `[old]` -> `[known]`).
    const refMd = "[known]: /doc\n\nSee [old] here.\n";
    for (const [beforeText, afterText] of [
      ["old", "known"],
      ["[old]", "[known]"],
    ] as const) {
      const refRes = applyMarkdownInlinePatches(refMd, [
        {
          locator: { kind: "markdown_block", line: 3 },
          beforeText,
          afterText,
        },
      ]);
      expect(refRes.ok, `${beforeText} -> ${afterText}`).toBe(false);
      if (!refRes.ok) {
        expect(refRes.code).toBe("rejected");
        expect(refRes.reason).toBe("unsafe_markup");
      }
    }

    // Switching an active shortcut reference link to a different href target
    // must also be rejected (attrs/href structural check).
    const switchRefMd = "[alpha]: /a\n[beta]: /b\n\nSee [alpha] here.\n";
    const switchRes = applyMarkdownInlinePatches(switchRefMd, [
      {
        locator: { kind: "markdown_block", line: 4 },
        beforeText: "alpha",
        afterText: "beta",
      },
    ]);
    expect(switchRes.ok).toBe(false);
    if (!switchRes.ok) {
      expect(switchRes.code).toBe("rejected");
      expect(switchRes.reason).toBe("unsafe_markup");
    }
  });

  it("handles 200 patches in a single large Markdown block with exactly 2 full-document parses (O(1) parses) (#4143 v4 #5)", () => {
    const lineCount = 200;
    const blockLines: string[] = [];
    for (let i = 0; i < lineCount; i++) {
      blockLines.push(
        `Line ${i} carries token_${i} inside a single continuous paragraph with extra prose for realistic block size.`,
      );
    }
    const singleBlockMd = `${blockLines.join("\n")}\n`;
    const patches = Array.from({ length: lineCount }, (_, i) => ({
      locator: { kind: "markdown_block" as const, line: i + 1 },
      beforeText: `token_${i}`,
      afterText: `patched_${i}`,
    }));

    const parseSpy = vi.spyOn(MarkdownIt.prototype, "parse");
    const parseInlineSpy = vi.spyOn(MarkdownIt.prototype, "parseInline");
    try {
      const t0 = performance.now();
      const res = applyMarkdownInlinePatches(singleBlockMd, patches);
      const elapsedMs = performance.now() - t0;

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.appliedPatches).toBe(lineCount);
        expect(res.content).toContain("patched_0");
        expect(res.content).toContain(`patched_${lineCount - 1}`);
        expect(res.content).not.toContain("token_0");
      }
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(parseInlineSpy).not.toHaveBeenCalled();
      expect(elapsedMs).toBeLessThan(1000);
    } finally {
      parseSpy.mockRestore();
      parseInlineSpy.mockRestore();
    }
  });

  it("supports emptying a Markdown leaf and subsequently refilling it (Hello -> '' -> Replacement) across all safe block kinds while blocking structure injection (#4143 slice 2)", () => {
    const md = [
      "---",
      "title: Keep Me",
      "---",
      "",
      "# Heading One",
      "",
      "Hello",
      "",
      "- List item",
      "",
      "> Quoted text",
      "",
      "| Col A | Col B |",
      "| ----- | ----- |",
      "| Red | Blue |",
      "",
      "```ts",
      "",
      "```",
      "",
    ].join("\n");

    // 1. Paragraph round-trip: Hello -> "" -> Replacement
    const pEmpty = applyMarkdownInlinePatches(md, [
      {
        locator: { kind: "markdown_block", line: 7, blockKind: "paragraph" },
        beforeText: "Hello",
        afterText: "",
      },
    ]);
    expect(pEmpty.ok).toBe(true);
    if (!pEmpty.ok) return;
    expect(pEmpty.content).toContain("# Heading One\n\n\n\n- List item");

    const pRefill = applyMarkdownInlinePatches(pEmpty.content, [
      {
        locator: { kind: "markdown_block", line: 7, blockKind: "paragraph" },
        beforeText: "",
        afterText: "Replacement",
      },
    ]);
    expect(pRefill.ok).toBe(true);
    if (!pRefill.ok) return;
    expect(pRefill.content).toContain(
      "# Heading One\n\nReplacement\n\n- List item",
    );

    // 2. Heading round-trip: # Heading One -> #  -> # New Heading
    const hEmpty = applyMarkdownInlinePatches(md, [
      {
        locator: { kind: "markdown_block", line: 5, blockKind: "heading" },
        beforeText: "Heading One",
        afterText: "",
      },
    ]);
    expect(hEmpty.ok).toBe(true);
    if (!hEmpty.ok) return;
    const hRefill = applyMarkdownInlinePatches(hEmpty.content, [
      {
        locator: { kind: "markdown_block", line: 5, blockKind: "heading" },
        beforeText: "",
        afterText: "New Heading",
      },
    ]);
    expect(hRefill.ok).toBe(true);
    if (!hRefill.ok) return;
    expect(hRefill.content).toContain("# New Heading");

    // 3. List item round-trip: - List item -> -  -> - Restored item
    const lEmpty = applyMarkdownInlinePatches(md, [
      {
        locator: { kind: "markdown_block", line: 9, blockKind: "list_item" },
        beforeText: "List item",
        afterText: "",
      },
    ]);
    expect(lEmpty.ok).toBe(true);
    if (!lEmpty.ok) return;
    const lRefill = applyMarkdownInlinePatches(lEmpty.content, [
      {
        locator: { kind: "markdown_block", line: 9, blockKind: "list_item" },
        beforeText: "",
        afterText: "Restored item",
      },
    ]);
    expect(lRefill.ok).toBe(true);
    if (!lRefill.ok) return;
    expect(lRefill.content).toContain("- Restored item");

    // 4. Blockquote round-trip: > Quoted text -> >  -> > Restored quote
    const qEmpty = applyMarkdownInlinePatches(md, [
      {
        locator: { kind: "markdown_block", line: 11, blockKind: "blockquote" },
        beforeText: "Quoted text",
        afterText: "",
      },
    ]);
    expect(qEmpty.ok).toBe(true);
    if (!qEmpty.ok) return;
    const qRefill = applyMarkdownInlinePatches(qEmpty.content, [
      {
        locator: { kind: "markdown_block", line: 11, blockKind: "blockquote" },
        beforeText: "",
        afterText: "Restored quote",
      },
    ]);
    expect(qRefill.ok).toBe(true);
    if (!qRefill.ok) return;
    expect(qRefill.content).toContain("> Restored quote");

    // 5. Table cell round-trip: | Red | Blue | -> |  | Blue | -> | Crimson | Blue |
    const tEmpty = applyMarkdownInlinePatches(md, [
      {
        locator: { kind: "markdown_block", line: 15, blockKind: "table_cell" },
        beforeText: "Red",
        afterText: "",
      },
    ]);
    expect(tEmpty.ok).toBe(true);
    if (!tEmpty.ok) return;
    expect(tEmpty.content).toContain("|  | Blue |");
    const tRefill = applyMarkdownInlinePatches(tEmpty.content, [
      {
        locator: { kind: "markdown_block", line: 15, blockKind: "table_cell" },
        beforeText: "",
        afterText: "Crimson",
      },
    ]);
    expect(tRefill.ok).toBe(true);
    if (!tRefill.ok) return;
    expect(tRefill.content).toContain("| Crimson | Blue |");

    // 6. Security checks: empty beforeText without line, inside code fence, on non-empty line, or with structure injection are ALL rejected.
    const noLine = applyMarkdownInlinePatches(pEmpty.content, [
      {
        locator: { kind: "markdown_block", blockKind: "paragraph" },
        beforeText: "",
        afterText: "Nope",
      },
    ]);
    expect(noLine.ok).toBe(false);
    if (!noLine.ok) expect(noLine.reason).toBe("empty_before_text");

    const inCodeFence = applyMarkdownInlinePatches(md, [
      {
        locator: { kind: "markdown_block", line: 18, blockKind: "paragraph" },
        beforeText: "",
        afterText: "injected()",
      },
    ]);
    expect(inCodeFence.ok).toBe(false);
    if (!inCodeFence.ok) expect(inCodeFence.reason).toBe("forbidden_region");

    const nonEmptyLine = applyMarkdownInlinePatches(md, [
      {
        locator: { kind: "markdown_block", line: 7, blockKind: "paragraph" },
        beforeText: "",
        afterText: "Extra",
      },
    ]);
    expect(nonEmptyLine.ok).toBe(false);
    if (!nonEmptyLine.ok)
      expect(nonEmptyLine.reason).toBe("before_text_mismatch");

    for (const bad of ["# Injected", "- List", "> Quote", "**bold**", "*em*"]) {
      const injected = applyMarkdownInlinePatches(pEmpty.content, [
        {
          locator: { kind: "markdown_block", line: 7, blockKind: "paragraph" },
          beforeText: "",
          afterText: bad,
        },
      ]);
      expect(injected.ok, bad).toBe(false);
      if (!injected.ok) expect(injected.reason, bad).toBe("unsafe_markup");
    }

    // Emptying a Setext heading line above `---` must remain rejected.
    const setext = applyMarkdownInlinePatches("Title\n---\n", [
      {
        locator: { kind: "markdown_block", line: 1, blockKind: "heading" },
        beforeText: "Title",
        afterText: "",
      },
    ]);
    expect(setext.ok).toBe(false);
  });

  it("refills two empty Markdown table cells on the same row in one batch sequentially (Codex v3 #5)", () => {
    const twoEmpty = [
      "| Col A | Col B |",
      "| ----- | ----- |",
      "|  |  |",
      "",
    ].join("\n");

    // 1. Runtime-style sequential batch: cell 0 (occ: 0 of 2), cell 1 (last remaining, omitted occ).
    const res = applyInlineEditPatches(twoEmpty, "markdown", [
      {
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
          occurrence: 0,
        },
        beforeText: "",
        afterText: "Alpha",
      },
      {
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
        },
        beforeText: "",
        afterText: "Beta",
      },
    ]);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.appliedPatches).toBe(2);
      expect(res.content).toBe(
        ["| Col A | Col B |", "| ----- | ----- |", "| Alpha | Beta |", ""].join(
          "\n",
        ),
      );
    }

    // 2. Single-space `| | |` empty row also refills both cells in one batch cleanly.
    const compactEmpty = [
      "| Col A | Col B |",
      "| ----- | ----- |",
      "| | |",
      "",
    ].join("\n");
    const compactRes = applyInlineEditPatches(compactEmpty, "markdown", [
      {
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
          occurrence: 0,
        },
        beforeText: "",
        afterText: "Alpha",
      },
      {
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
          occurrence: 0,
        },
        beforeText: "",
        afterText: "Beta",
      },
    ]);
    expect(compactRes.ok).toBe(true);
    if (compactRes.ok) {
      expect(compactRes.content).toContain("Alpha");
      expect(compactRes.content).toContain("Beta");
    }

    // 3. Reverse order (cell 1 first with occ: 1, then cell 0 as last remaining).
    const reverseRes = applyInlineEditPatches(twoEmpty, "markdown", [
      {
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
          occurrence: 1,
        },
        beforeText: "",
        afterText: "Beta",
      },
      {
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
        },
        beforeText: "",
        afterText: "Alpha",
      },
    ]);
    expect(reverseRes.ok).toBe(true);
    if (reverseRes.ok) {
      expect(reverseRes.content).toContain("| Alpha | Beta |");
    }

    // 4. Three empty cells refilling cell 0 (occ: 0 of 3) and cell 2 (occ: 1 of 2 remaining).
    const threeEmpty = [
      "| A | B | C |",
      "| - | - | - |",
      "|  |  |  |",
      "",
    ].join("\n");
    const threeRes = applyInlineEditPatches(threeEmpty, "markdown", [
      {
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
          occurrence: 0,
        },
        beforeText: "",
        afterText: "First",
      },
      {
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
          occurrence: 1,
        },
        beforeText: "",
        afterText: "Third",
      },
    ]);
    expect(threeRes.ok).toBe(true);
    if (threeRes.ok) {
      expect(threeRes.content).toContain("| First |  | Third |");
    }

    // 5. Ambiguous single patch without occurrence on 2-empty-cell row MUST still be rejected!
    const ambiguous = applyInlineEditPatches(twoEmpty, "markdown", [
      {
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
        },
        beforeText: "",
        afterText: "Ambiguous",
      },
    ]);
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.code).toBe("conflict");
      expect(ambiguous.reason).toBe("ambiguous_locator");
    }
  });

  it("applies coalesced single-leaf heading patch and distinct same-row table_cell patches (Codex v4)", () => {
    const headingRes = applyMarkdownInlinePatches("# Alpha\n", [
      {
        locator: { kind: "markdown_block", line: 1, blockKind: "heading" },
        beforeText: "Alpha",
        afterText: "Gamma",
      },
    ]);
    expect(headingRes.ok).toBe(true);
    if (headingRes.ok) {
      expect(headingRes.content).toBe("# Gamma\n");
      expect(headingRes.appliedPatches).toBe(1);
    }

    const tableMd = "| A | B |\n| --- | --- |\n| Red | Blue |\n";
    const tableRes = applyMarkdownInlinePatches(tableMd, [
      {
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
          occurrence: 0,
        },
        beforeText: "Red",
        afterText: "Pink",
      },
      {
        locator: {
          kind: "markdown_block",
          line: 3,
          blockKind: "table_cell",
          occurrence: 0,
        },
        beforeText: "Blue",
        afterText: "Navy",
      },
    ]);
    expect(tableRes.ok).toBe(true);
    if (tableRes.ok) {
      expect(tableRes.content).toBe(
        "| A | B |\n| --- | --- |\n| Pink | Navy |\n",
      );
      expect(tableRes.appliedPatches).toBe(2);
    }
  });
});
