import type { DocJSON } from "@oa/doc-schema";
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
      '<figure data-width="220px" style="width:220px;max-width:100%"><img src="/api/v1/artifacts/art_1/doc/images/img_small" alt="Small chart"></figure>',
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
});
