import { describe, expect, it } from "vitest";
import {
  escapeHtml,
  renderSelectionHtml,
  safeSourceHref,
} from "../src/lib/selection-template.ts";

describe("selection-template", () => {
  it("escapes HTML in selection text, page title, and source URL", () => {
    const html = renderSelectionHtml({
      selectionText:
        'Hello <script>alert("xss")</script>\n\nSecond & "quoted" line',
      pageTitle: 'Docs <b>&</b> "Notes"',
      sourceUrl: 'https://example.com/a?x=1&y="2"',
      capturedAt: "2026-12-06T12:00:00Z",
    });

    expect(html).not.toContain("<script>");
    expect(html).toContain(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;",
    );
    expect(html).toContain("Docs &lt;b&gt;&amp;&lt;/b&gt; &quot;Notes&quot;");
    expect(html).toContain("color-scheme: light dark");
    expect(html).toContain("@media (prefers-color-scheme: dark)");
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it("never turns a javascript: source URL into a clickable href", () => {
    expect(safeSourceHref("javascript:alert(1)")).toBeNull();
    const html = renderSelectionHtml({
      selectionText: "Some text",
      sourceUrl: "javascript:alert(1)",
    });
    expect(html).not.toContain('href="javascript:');
  });

  it("escapes single quotes and angle brackets", () => {
    expect(escapeHtml(`<'&">`)).toBe("&lt;&#39;&amp;&quot;&gt;");
  });
});
