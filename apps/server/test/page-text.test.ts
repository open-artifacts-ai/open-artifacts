import { describe, expect, it } from "vitest";
import {
  DIFF_MAX_BYTES,
  htmlToText,
  unifiedDiff,
} from "../src/services/page-text.js";

// #3165: unit tests for HTML text view, block search, and unified line diff.

describe("htmlToText", () => {
  it("keeps headings, list items, table rows, and links while dropping head, style, script, and comments", () => {
    const html = `<!doctype html>
<html>
<head>
  <title>Hidden Title</title>
  <style>
    body { color: #111; background: #fff; }
    .badge { display: inline-block; }
  </style>
</head>
<body>
  <!-- internal build comment -->
  <h1>Release Status</h1>
  <p>Updated at <strong>04:00 UTC</strong>. See <a href="https://example.com/ops?a=1&amp;b=2">Ops <b>Runbook</b></a>.</p>
  <h2>Open Items</h2>
  <table>
    <thead><tr><th>Service</th><th>Owner</th><th>Link</th></tr></thead>
    <tbody>
      <tr><td>API</td><td>Alice</td><td><a href="https://status.example.com/api">Logs</a></td></tr>
      <tr><td>Billing</td><td>Bob</td><td><a href="#local">Local</a></td></tr>
    </tbody>
  </table>
  <h3>Notes</h3>
  <ul>
    <li>  First   item   with   extra   spaces  </li>
    <li>Second item &amp; follow-up</li>
  </ul>
  <noscript>Enable JS</noscript>
  <template><p>Template text</p></template>
  <script>const secret = "do-not-show";</script>
</body>
</html>`;

    const out = htmlToText(html);
    expect(out).toBe(
      [
        "# Release Status",
        "Updated at 04:00 UTC. See Ops Runbook (https://example.com/ops?a=1&b=2).",
        "## Open Items",
        "Service | Owner | Link",
        "API | Alice | Logs (https://status.example.com/api)",
        "Billing | Bob | Local",
        "### Notes",
        "- First item with extra spaces",
        "- Second item & follow-up",
      ].join("\n"),
    );
  });

  it("handles quoted > in attributes, javascript links, and identical link text/href", () => {
    const html = `<p title="a > b"><a href="javascript:alert(1)">Click</a> and <a href="https://oa.test">https://oa.test</a></p>`;
    expect(htmlToText(html)).toBe("Click and https://oa.test");
  });
});

describe("unifiedDiff", () => {
  it("returns empty string when identical", () => {
    expect(unifiedDiff("a\nb\nc", "a\nb\nc", 1, 2)).toBe("");
  });

  it("produces unified diff hunks for edits", () => {
    const oldText = ["line 1", "line 2", "old line 3", "line 4", "line 5"].join(
      "\n",
    );
    const newText = ["line 1", "line 2", "new line 3", "line 4", "line 5"].join(
      "\n",
    );
    const diff = unifiedDiff(oldText, newText, 1, 2);
    expect(diff).toContain("--- v1");
    expect(diff).toContain("+++ v2");
    expect(diff).toContain("@@ -1,5 +1,5 @@");
    expect(diff).toContain("-old line 3");
    expect(diff).toContain("+new line 3");
  });

  it("caps output at 8 KB with a truncation note", () => {
    const oldText = Array.from(
      { length: 300 },
      (_, i) => `old-line-${i} ${"a".repeat(50)}`,
    ).join("\n");
    const newText = Array.from(
      { length: 300 },
      (_, i) => `new-line-${i} ${"b".repeat(50)}`,
    ).join("\n");
    const diff = unifiedDiff(oldText, newText, 1, 2);
    expect(new TextEncoder().encode(diff).byteLength).toBeLessThanOrEqual(
      DIFF_MAX_BYTES,
    );
    expect(diff).toContain("truncated at 8 KB");
  });
});
