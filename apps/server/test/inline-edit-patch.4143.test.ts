import { describe, expect, it } from "vitest";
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
});
