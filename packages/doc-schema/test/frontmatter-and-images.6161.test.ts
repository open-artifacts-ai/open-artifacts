import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  DOC_FRONTMATTER_KEY,
  DOC_META_MAP,
  docFragment,
  docFromJSON,
  docSchema,
  docToMarkdown,
  docToYXmlFragment,
  extractFrontmatter,
  extractMarkdownImageSources,
  isAllowedDocImageSrc,
  isAllowedExternalImageUrl,
  isAllowedFrontmatter,
  markdownToDoc,
  parseFrontmatterMeta,
  RASTER_DATA_IMAGE_URL_RE,
  rewriteMarkdownImageSources,
  syncDocFrontmatter,
  yXmlFragmentToDoc,
} from "../src/index.ts";

describe("YAML frontmatter preservation (#6161, strip_preserve_meta)", () => {
  it("strips leading --- ... --- frontmatter from body without hr or key:value paragraphs and round-trips losslessly", () => {
    const md = [
      "---",
      "title: Product Launch Plan",
      "description: Q1 launch checklist and milestones",
      "tags:",
      "  - launch",
      "  - docs",
      "# keep comments too",
      "---",
      "",
      "# Product Launch Plan",
      "",
      "Ship on Friday.",
      "",
    ].join("\n");

    const imp = markdownToDoc(md);
    expect(imp.changes).toEqual([]);
    expect(imp.frontmatter).toBe(
      [
        "---",
        "title: Product Launch Plan",
        "description: Q1 launch checklist and milestones",
        "tags:",
        "  - launch",
        "  - docs",
        "# keep comments too",
        "---",
      ].join("\n"),
    );
    expect(imp.frontmatterMeta).toEqual({
      title: "Product Launch Plan",
      description: "Q1 launch checklist and milestones",
    });

    // No horizontalRule and no raw YAML paragraphs in the visible Doc body.
    expect(imp.json.content?.map((n) => n.type)).toEqual([
      "heading",
      "paragraph",
    ]);
    expect(imp.doc.textContent).not.toContain("tags:");
    expect(imp.doc.textContent).not.toContain("launch");

    // Lossless .md export directly from ProseMirror node and JSON.
    expect(docToMarkdown(imp.doc)).toBe(md);
    expect(docToMarkdown(imp.json)).toBe(md);

    // Lossless round-trip through Yjs (stored in oa_meta, hidden from default fragment).
    const ydoc = new Y.Doc();
    docToYXmlFragment(imp.doc, docFragment(ydoc));
    expect(ydoc.getMap(DOC_META_MAP).get(DOC_FRONTMATTER_KEY)).toBe(
      imp.frontmatter,
    );
    const fromY = yXmlFragmentToDoc(docFragment(ydoc));
    expect(fromY.eq(imp.doc)).toBe(true);
    expect(docToMarkdown(fromY)).toBe(md);
  });

  it("supports --- ... ... closing delimiter, CRLF line endings, and leading UTF-8 BOM", () => {
    const md =
      "\uFEFF---\r\ntitle: \"Quoted \\\"Title\\\"\"\r\ndescription: 'It''s preserved'\r\n...\r\n\r\nBody text.\r\n";
    const imp = markdownToDoc(md);
    expect(imp.frontmatter).toBe(
      "---\ntitle: \"Quoted \\\"Title\\\"\"\ndescription: 'It''s preserved'\n...",
    );
    expect(imp.frontmatterMeta).toEqual({
      title: 'Quoted "Title"',
      description: "It's preserved",
    });
    expect(imp.json.content?.map((n) => n.type)).toEqual(["paragraph"]);
    expect(docToMarkdown(imp.doc)).toBe(
      "---\ntitle: \"Quoted \\\"Title\\\"\"\ndescription: 'It''s preserved'\n...\n\nBody text.\n",
    );
  });

  it("preserves frontmatter-only document with empty body", () => {
    const md = "---\ntitle: Metadata Only\n---\n";
    const imp = markdownToDoc(md);
    expect(imp.frontmatter).toBe("---\ntitle: Metadata Only\n---");
    expect(imp.frontmatterMeta).toEqual({ title: "Metadata Only" });
    expect(docToMarkdown(imp.doc)).toBe("---\ntitle: Metadata Only\n---\n");

    const ydoc = new Y.Doc();
    docToYXmlFragment(imp.doc, docFragment(ydoc));
    expect(docToMarkdown(yXmlFragmentToDoc(docFragment(ydoc)))).toBe(
      "---\ntitle: Metadata Only\n---\n",
    );
  });

  it("parses multiline YAML block scalars and ignores nested keys, null, and comments", () => {
    const fm = [
      "---",
      "# top comment",
      "meta:",
      "  title: Nested Should Not Win",
      "  description: Nested desc",
      "title: Top Title # trailing comment",
      "description: >-",
      "  First line of",
      "  folded summary.",
      "---",
    ].join("\n");
    expect(parseFrontmatterMeta(fm)).toEqual({
      title: "Top Title",
      description: "First line of folded summary.",
    });

    const literal = [
      "---",
      "title: null",
      "description: |",
      "  Line one",
      "  Line two",
      "---",
    ].join("\n");
    expect(parseFrontmatterMeta(literal)).toEqual({
      description: "Line one\nLine two",
    });
  });

  it("does not strip frontmatter when frontmatter option is false (edit_doc snippets)", () => {
    const snippet = "---\n\nMiddle\n\n---\n";
    const imp = markdownToDoc(snippet, { frontmatter: false });
    expect(imp.frontmatter).toBeNull();
    expect(imp.json.content?.map((n) => n.type)).toEqual([
      "horizontalRule",
      "paragraph",
      "horizontalRule",
    ]);
  });

  it("offsets ImportChange line numbers by frontmatter line count", () => {
    const md = "---\ntitle: Test\n---\n\n<div>raw</div>\n";
    const imp = markdownToDoc(md);
    expect(imp.changes).toEqual([
      { kind: "html", line: 5, text: "<div>raw</div>" },
    ]);
  });

  it("does not create oa_meta in Yjs for docs without frontmatter and clears it on restore", () => {
    const plain = markdownToDoc("# Plain\n").doc;
    const ydoc = new Y.Doc();
    docToYXmlFragment(plain, docFragment(ydoc));
    expect(ydoc.share.has(DOC_META_MAP)).toBe(false);

    // Syncing frontmatter sets oa_meta; clearing removes the key.
    syncDocFrontmatter(ydoc, "---\ntitle: Added\n---");
    expect(docToMarkdown(yXmlFragmentToDoc(docFragment(ydoc)))).toBe(
      "---\ntitle: Added\n---\n\n# Plain\n",
    );
    syncDocFrontmatter(ydoc, null);
    expect(docToMarkdown(yXmlFragmentToDoc(docFragment(ydoc)))).toBe(
      "# Plain\n",
    );
  });

  it("rejects malformed or fence-escaping frontmatter in schema and Yjs", () => {
    expect(isAllowedFrontmatter(null)).toBe(true);
    expect(isAllowedFrontmatter("---\ntitle: ok\n---")).toBe(true);
    expect(isAllowedFrontmatter("---\ntitle: ok\n...")).toBe(true);
    expect(isAllowedFrontmatter("---\ntitle: ok\n---\n# Injected")).toBe(false);
    expect(isAllowedFrontmatter("not frontmatter")).toBe(false);
    expect(isAllowedFrontmatter("---\ntitle: \u0000bad\n---")).toBe(false);
    expect(isAllowedFrontmatter("")).toBe(false);

    expect(() =>
      docFromJSON({
        type: "doc",
        attrs: { frontmatter: "---\na: 1\n---\n# Evil" },
        content: [{ type: "paragraph" }],
      }),
    ).toThrow(RangeError);

    const ydoc = new Y.Doc();
    docToYXmlFragment(markdownToDoc("Hello\n").doc, docFragment(ydoc));
    ydoc.getMap(DOC_META_MAP).set(DOC_FRONTMATTER_KEY, "tampered");
    expect(() => yXmlFragmentToDoc(docFragment(ydoc))).toThrow();
  });

  it("leaves unclosed leading --- as a horizontalRule rather than frontmatter", () => {
    const md = "---\n\nJust a rule.\n";
    expect(extractFrontmatter(md)).toEqual({
      frontmatter: null,
      body: md,
      lineOffset: 0,
    });
    const imp = markdownToDoc(md);
    expect(imp.frontmatter).toBeNull();
    expect(imp.json.content?.map((n) => n.type)).toEqual([
      "horizontalRule",
      "paragraph",
    ]);
  });
});

describe("Markdown external https:// images and image rewriting (#6161)", () => {
  it("preserves safe external https:// images with alt, caption, parentheses, and inside blockquotes", () => {
    const md = [
      "Intro paragraph.",
      "",
      "![Architecture diagram](https://cdn.example.com/arch(v2).png)",
      "*System overview*",
      "",
      "> ![Quoted chart](https://cdn.example.com/q.webp)",
      "",
    ].join("\n");

    const imp = markdownToDoc(md);
    expect(imp.changes).toEqual([]);
    expect(imp.json.content?.[1]).toMatchObject({
      type: "docImage",
      attrs: {
        imageId: null,
        src: "https://cdn.example.com/arch(v2).png",
        alt: "Architecture diagram",
        caption: "System overview",
      },
    });
    const out = docToMarkdown(imp.doc);
    expect(out).toBe(
      [
        "Intro paragraph.",
        "",
        "![Architecture diagram](<https://cdn.example.com/arch(v2).png>)",
        "*System overview*",
        "",
        "> ![Quoted chart](https://cdn.example.com/q.webp)",
        "",
      ].join("\n"),
    );

    // Round-trip back through Yjs.
    const ydoc = new Y.Doc();
    docToYXmlFragment(imp.doc, docFragment(ydoc));
    expect(docToMarkdown(yXmlFragmentToDoc(docFragment(ydoc)))).toBe(out);
  });

  it("splits standalone image lines inside a paragraph without losing surrounding text", () => {
    const md =
      "See the chart:\n![Chart](https://cdn.example.com/c.png)\nDone.\n";
    const imp = markdownToDoc(md);
    expect(imp.changes).toEqual([]);
    expect(imp.json.content?.map((n) => n.type)).toEqual([
      "paragraph",
      "docImage",
      "paragraph",
    ]);
    expect(docToMarkdown(imp.doc)).toBe(
      "See the chart:\n\n![Chart](https://cdn.example.com/c.png)\n\nDone.\n",
    );
  });

  it("strictly validates external image URLs and rejects unsafe schemes in schema", () => {
    expect(isAllowedExternalImageUrl("https://cdn.example.com/a.png")).toBe(
      true,
    );
    expect(
      isAllowedExternalImageUrl("HTTPS://cdn.example.com/path?x=1&y=2#hash"),
    ).toBe(true);

    for (const bad of [
      "http://example.com/a.png",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:image/svg+xml;base64,PHN2Zy8+",
      "data:text/html,<script>alert(1)</script>",
      "data:image/png;base64,AAAA",
      "file:///etc/passwd",
      "blob:https://example.com/123",
      "vbscript:msgbox(1)",
      "//evil.example/a.png",
      "./relative.png",
      "https://example.com/a b.png",
      'https://example.com/a"b.png',
      "https://example.com/a<b.png",
      "https://example.com/a\\b.png",
      "",
    ]) {
      expect(isAllowedExternalImageUrl(bad), bad).toBe(false);
      expect(isAllowedDocImageSrc(bad), bad).toBe(false);
      expect(() => docSchema.nodes.docImage.create({ src: bad })).toThrow(
        RangeError,
      );
    }
  });

  it("validates strict raster data:image/*;base64,... URLs only", () => {
    expect(
      RASTER_DATA_IMAGE_URL_RE.test("data:image/png;base64,iVBORw0KGgo="),
    ).toBe(true);
    expect(
      RASTER_DATA_IMAGE_URL_RE.test("data:image/jpeg;base64,/9j/4AAQ"),
    ).toBe(true);
    expect(
      RASTER_DATA_IMAGE_URL_RE.test("data:image/gif;base64,R0lGODlh"),
    ).toBe(true);
    expect(
      RASTER_DATA_IMAGE_URL_RE.test("data:image/webp;base64,UklGRh4A"),
    ).toBe(true);

    for (const bad of [
      "data:image/svg+xml;base64,PHN2Zy8+",
      "data:text/html;base64,PHNjcmlwdD4=",
      "data:image/png,raw",
      "data:image/png;charset=utf-8;base64,AAAA",
      "data:image/png;base64,",
      "javascript:alert(1)",
    ]) {
      expect(RASTER_DATA_IMAGE_URL_RE.test(bad), bad).toBe(false);
    }
  });

  it("extracts and rewrites Markdown image URLs while skipping frontmatter, code blocks, and inline code", () => {
    const md = [
      "---",
      "title: Image Rewrite",
      "cover: ./chart.png",
      "---",
      "",
      "Inline code `![skip](./chart.png)` stays untouched.",
      "",
      "```md",
      "![fenced](./chart.png)",
      "```",
      "",
      "![Real chart](./chart.png)",
      '![Spaced](<./my chart.png> "Caption")',
      "![Ref chart][r1]",
      "![External](https://cdn.example.com/logo.png)",
      "",
      "[r1]: ./ref.png",
      "",
    ].join("\n");

    const sources = extractMarkdownImageSources(md);
    expect(sources).toEqual([
      "./chart.png",
      "./my%20chart.png",
      "./ref.png",
      "https://cdn.example.com/logo.png",
    ]);

    const rewritten = rewriteMarkdownImageSources(
      md,
      new Map([
        ["./chart.png", "oa-doc-image://img_1"],
        ["./my%20chart.png", "oa-doc-image://img_2"],
        ["./ref.png", "oa-doc-image://img_3"],
      ]),
    );
    expect(rewritten).toContain("cover: ./chart.png");
    expect(rewritten).toContain("Inline code `![skip](./chart.png)`");
    expect(rewritten).toContain("```md\n![fenced](./chart.png)\n```");
    expect(rewritten).toContain("![Real chart](oa-doc-image://img_1)");
    expect(rewritten).toContain('![Spaced](oa-doc-image://img_2 "Caption")');
    expect(rewritten).toContain("[r1]: oa-doc-image://img_3");
    expect(rewritten).toContain(
      "![External](https://cdn.example.com/logo.png)",
    );

    const parsed = markdownToDoc(rewritten);
    expect(parsed.changes).toEqual([]);
    const imgs = (parsed.json.content ?? []).filter(
      (n) => n.type === "docImage",
    );
    expect(imgs.map((n) => n.attrs)).toMatchObject([
      { imageId: "img_1", src: null, alt: "Real chart" },
      { imageId: "img_2", src: null, alt: "Spaced", caption: "Caption" },
      { imageId: "img_3", src: null, alt: "Ref chart" },
      {
        imageId: null,
        src: "https://cdn.example.com/logo.png",
        alt: "External",
      },
    ]);
  });
});
