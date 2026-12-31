import { type DocJSON, markdownToDoc } from "@oa/doc-schema";
import { describe, expect, it } from "vitest";
import { docToHtml } from "../../src/docs/render.js";

const link = (href: unknown): DocJSON => ({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        {
          type: "text",
          text: "click",
          marks: [{ type: "link", attrs: { href } }],
        },
      ],
    },
  ],
});
const html = (href: unknown) => docToHtml(link(href), "T");

describe("doc render links", () => {
  it.each([
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    " javascript:alert(1)",
    "\tjavascript:alert(1)",
    "java\nscript:alert(1)",
    "&#106;avascript:alert(1)",
    "javascript&colon;alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:x",
    "//evil.example",
    "",
    undefined,
    42,
  ])("renders %j as plain text, no anchor", (href) => {
    const out = html(href);
    expect(out).not.toContain("<a ");
    expect(out).not.toContain("href=");
    expect(out).toContain("<p>click</p>");
  });

  it("keeps an allowed link", () => {
    expect(html("https://example.com/a?b=1")).toContain(
      '<a href="https://example.com/a?b=1" rel="noopener noreferrer">click</a>',
    );
    expect(html("mailto:a@example.com")).toContain(
      'href="mailto:a@example.com"',
    );
  });
});

describe("doc render images (#4400)", () => {
  const doc = (attrs: Record<string, unknown>): DocJSON => ({
    type: "doc",
    content: [{ type: "docImage", attrs }],
  });

  it("writes a figure with the private image route, alt, width and caption", () => {
    const out = docToHtml(
      doc({
        imageId: "img_01JFX9K2",
        alt: 'R2 "flow"',
        caption: "Fig <1>",
        width: "wide",
      }),
      "T",
      "art_1",
    );
    expect(out).toContain(
      '<figure data-width="wide"><img src="/api/v1/artifacts/art_1/doc/images/img_01JFX9K2" alt="R2 &quot;flow&quot;"><figcaption>Fig &lt;1&gt;</figcaption></figure>',
    );
    expect(out).toContain("@media print");
  });

  it("renders custom pixel widths clamped to 100% max-width (#5785)", () => {
    const out = docToHtml(
      doc({
        imageId: "img_small",
        alt: "Small chart",
        width: "220px",
      }),
      "T",
      "art_1",
    );
    expect(out).toContain(
      '<figure data-width="220px" style="width:220px;max-width:100%"><img src="/api/v1/artifacts/art_1/doc/images/img_small" alt="Small chart"><figcaption>Small chart</figcaption></figure>',
    );
    expect(
      docToHtml(doc({ imageId: "img_small", width: "40px" }), "T", "art_1"),
    ).toContain('<figure data-width="fit">');
    expect(
      docToHtml(
        doc({ imageId: "img_small", width: "220px;color:red" }),
        "T",
        "art_1",
      ),
    ).toContain('<figure data-width="fit">');
  });

  it("falls back between caption and alt cleanly for new and legacy images (#6166)", () => {
    const capOnly = docToHtml(
      doc({ imageId: "img_cap", alt: null, caption: "Unified caption" }),
      "T",
      "art_1",
    );
    expect(capOnly).toContain(
      '<figure data-width="fit"><img src="/api/v1/artifacts/art_1/doc/images/img_cap" alt="Unified caption"><figcaption>Unified caption</figcaption></figure>',
    );

    const legacyAltOnly = docToHtml(
      doc({ imageId: "img_alt", alt: "Legacy chart", caption: null }),
      "T",
      "art_1",
    );
    expect(legacyAltOnly).toContain(
      '<figure data-width="fit"><img src="/api/v1/artifacts/art_1/doc/images/img_alt" alt="Legacy chart"><figcaption>Legacy chart</figcaption></figure>',
    );

    const synced = docToHtml(
      doc({ imageId: "img_sync", alt: "Synced text", caption: "Synced text" }),
      "T",
      "art_1",
    );
    expect(synced).toContain(
      '<figure data-width="fit"><img src="/api/v1/artifacts/art_1/doc/images/img_sync" alt="Synced text"><figcaption>Synced text</figcaption></figure>',
    );
  });

  it("omits the figcaption without a caption and drops a bad id or unknown artifact", () => {
    expect(
      docToHtml(doc({ imageId: "a", width: "x" }), "T", "art_1"),
    ).toContain(
      '<figure data-width="fit"><img src="/api/v1/artifacts/art_1/doc/images/a" alt=""></figure>',
    );
    expect(
      docToHtml(doc({ imageId: '"><script>' }), "T", "art_1"),
    ).not.toContain("<figure");
    expect(docToHtml(doc({ imageId: "a" }), "T")).not.toContain("<figure");
  });
  it("shows pending image suggestions (#4400 S3)", () => {
    const html = (attrs: Record<string, unknown>) =>
      docToHtml(doc({ imageId: "a", caption: "Old", ...attrs }), "T", "art_1");
    expect(html({ suggestionType: "insert" })).toContain(
      '<figure class="oa-sug-fig oa-sug-fig-insert" data-suggestion="insert" data-width="fit">',
    );
    expect(html({ suggestionType: "delete" })).toContain("oa-sug-fig-delete");
    const cap = html({ suggestionType: "caption", pendingCaption: "New <b>" });
    expect(cap).toContain(
      '<figcaption><del class="oa-sug-del">Old</del> <ins class="oa-sug-ins">New &lt;b&gt;</ins></figcaption>',
    );
  });

  it("renders safe external https:// docImage with referrerpolicy=no-referrer and drops unsafe src (#6161)", () => {
    const ext = docToHtml(
      doc({
        imageId: null,
        src: "https://cdn.example.com/chart.png",
        alt: "External chart",
        caption: "Source: CDN",
        width: "wide",
      }),
      "T",
      "art_1",
    );
    expect(ext).toContain(
      '<figure data-width="wide"><img src="https://cdn.example.com/chart.png" alt="External chart" referrerpolicy="no-referrer"><figcaption>Source: CDN</figcaption></figure>',
    );

    // imageId always wins over src.
    const internalWins = docToHtml(
      doc({
        imageId: "img_real",
        src: "https://evil.example/spoof.png",
        alt: "Real",
      }),
      "T",
      "art_1",
    );
    expect(internalWins).toContain(
      'src="/api/v1/artifacts/art_1/doc/images/img_real"',
    );
    expect(internalWins).not.toContain("evil.example");

    // Unsafe schemes and cross-artifact paths without imageId render nothing.
    for (const bad of [
      "javascript:alert(1)",
      "data:image/svg+xml;base64,PHN2Zy8+",
      "data:text/html,<script>1</script>",
      "http://insecure.example/a.png",
      "file:///etc/passwd",
      "/api/v1/artifacts/art_other/doc/images/img_1",
    ]) {
      expect(
        docToHtml(doc({ imageId: null, src: bad }), "T", "art_1"),
        bad,
      ).not.toContain("<figure");
    }
  });
});

describe("doc render full GFM (#6117)", () => {
  it("renders tables with thead/tbody, alignment, inline code, links, and escapes raw HTML", () => {
    const md = [
      "| Field | Align | Value |",
      "| :--- | :---: | ---: |",
      "| `id` | **ok** | [link](https://example.com) |",
      "| `<script>x</script>` | line 1<br>line 2 | 42 |",
      "",
    ].join("\n");
    const { json } = markdownToDoc(md);
    const out = docToHtml(json, "GFM Table");
    expect(out).toContain('<div class="oa-table-wrap"><table><thead>');
    expect(out).toContain(
      '<th data-align="left" style="text-align:left"><p>Field</p></th>',
    );
    expect(out).toContain(
      '<th data-align="center" style="text-align:center"><p>Align</p></th>',
    );
    expect(out).toContain(
      '<th data-align="right" style="text-align:right"><p>Value</p></th>',
    );
    expect(out).toContain("<code>id</code>");
    expect(out).toContain("<code>&lt;script&gt;x&lt;/script&gt;</code>");
    expect(out).toContain("line 1<br>line 2");
    expect(out).not.toContain("<script>");
  });

  it("renders H4-H6, GitHub alerts, footnotes, and mixed task lists safely", () => {
    const md = [
      "#### Heading Four",
      "",
      "###### Heading Six",
      "",
      "> [!WARNING]",
      "> Check `config` before shipping.",
      "",
      "- [x] Done",
      "- Plain bullet",
      "",
      "See note[^1].",
      "",
      "[^1]: Footnote body.",
      "",
    ].join("\n");
    const { json } = markdownToDoc(md);
    const out = docToHtml(json, "Full GFM");
    expect(out).toContain("<h4>Heading Four</h4>");
    expect(out).toContain("<h6>Heading Six</h6>");
    expect(out).toContain(
      '<blockquote class="oa-alert oa-alert-warning" data-alert="warning"><p class="oa-alert-title">Warning</p><p>Check <code>config</code> before shipping.</p></blockquote>',
    );
    expect(out).toContain(
      '<ul><li class="oa-task-item"><input type="checkbox" disabled checked> <p>Done</p></li><li><p>Plain bullet</p></li></ul>',
    );
    expect(out).toContain(
      '<sup class="oa-footnote-ref"><a href="#fn-1" id="fnref-1">1</a></sup>',
    );
    expect(out).toContain(
      '<div class="oa-footnote-def" id="fn-1" data-footnote-def="1">',
    );
  });

  it("drops hostile table alignment, alert type, and footnote label attributes", () => {
    const hostile: DocJSON = {
      type: "doc",
      content: [
        {
          type: "blockquote",
          attrs: { alert: 'note"><script>alert(1)</script>' },
          content: [
            { type: "paragraph", content: [{ type: "text", text: "q" }] },
          ],
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  attrs: { textAlign: 'left"><img src=x onerror=1>' },
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "footnoteRef",
                          attrs: { label: '"><script>1</script>' },
                        },
                        { type: "text", text: "safe" },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const out = docToHtml(hostile, "Hostile");
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("onerror=");
    expect(out).toContain("<blockquote><p>q</p></blockquote>");
    expect(out).toContain("<td><p>safe</p></td>");
  });
});

describe("doc render fenced code blocks (#6159)", () => {
  it("renders framed code blocks with language badge, language-* class, escaped code, and DoR v2 light/dark tokens", () => {
    const md = [
      "```typescript",
      "const html = '<script>alert(1)</script>';",
      "```",
      "",
      "```bash",
      "curl https://example.com",
      "```",
      "",
      "```",
      "plain output",
      "```",
      "",
    ].join("\n");
    const { json } = markdownToDoc(md);
    const out = docToHtml(json, "Code Blocks");
    expect(out).toContain("--cb-bg:#f6f7f9");
    expect(out).toContain("--cb-bg:#161b22");
    expect(out).toContain(
      '<div class="oa-cb" data-lang="typescript"><div class="oa-cb-head"><span class="oa-cb-lang">TypeScript</span></div><pre class="oa-cb-pre"><code class="language-typescript">const html = \'&lt;script&gt;alert(1)&lt;/script&gt;\';</code></pre></div>',
    );
    expect(out).toContain(
      '<div class="oa-cb" data-lang="bash"><div class="oa-cb-head"><span class="oa-cb-lang">Bash</span></div><pre class="oa-cb-pre"><code class="language-bash">curl https://example.com</code></pre></div>',
    );
    expect(out).toContain(
      '<div class="oa-cb" data-lang="plaintext"><div class="oa-cb-head"><span class="oa-cb-lang">Plain text</span></div><pre class="oa-cb-pre"><code>plain output</code></pre></div>',
    );
    expect(out).not.toContain("<script>");
  });

  it("sanitizes hostile code block language attributes", () => {
    const hostile: DocJSON = {
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: { language: 'ts"><script>alert(1)</script>' },
          content: [{ type: "text", text: "const x = 1;" }],
        },
      ],
    };
    const out = docToHtml(hostile, "Hostile Code");
    expect(out).not.toContain("<script>");
    expect(out).toContain(
      '<div class="oa-cb" data-lang="plaintext"><div class="oa-cb-head"><span class="oa-cb-lang">Plain text</span></div><pre class="oa-cb-pre"><code>const x = 1;</code></pre></div>',
    );
  });

  it("handles Object.prototype property names like constructor and __proto__ safely as plain labels", () => {
    const protoDoc: DocJSON = {
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: { language: "constructor" },
          content: [{ type: "text", text: "alpha" }],
        },
        {
          type: "codeBlock",
          attrs: { language: "__proto__" },
          content: [{ type: "text", text: "beta" }],
        },
        {
          type: "codeBlock",
          attrs: { language: "toString" },
          content: [{ type: "text", text: "gamma" }],
        },
      ],
    };
    const out = docToHtml(protoDoc, "Prototype Safe");
    expect(out).toContain(
      '<div class="oa-cb" data-lang="constructor"><div class="oa-cb-head"><span class="oa-cb-lang">Plain text</span></div><pre class="oa-cb-pre"><code class="language-constructor">alpha</code></pre></div>',
    );
    expect(out).toContain(
      '<div class="oa-cb" data-lang="__proto__"><div class="oa-cb-head"><span class="oa-cb-lang">Plain text</span></div><pre class="oa-cb-pre"><code class="language-__proto__">beta</code></pre></div>',
    );
    expect(out).toContain(
      '<div class="oa-cb" data-lang="tostring"><div class="oa-cb-head"><span class="oa-cb-lang">Plain text</span></div><pre class="oa-cb-pre"><code class="language-toString">gamma</code></pre></div>',
    );
  });
});
