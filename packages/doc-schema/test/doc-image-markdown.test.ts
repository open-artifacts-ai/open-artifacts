// #4400 Slice 2: docImage in doc.md: ![alt](oa-doc-image://<id>) then *caption*.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  type DocJSON,
  docFragment,
  docSchema,
  docToMarkdown,
  docToYXmlFragment,
  formatDocImageMarkdown,
  isAllowedDocImageWidth,
  markdownToDoc,
  parseDocImageWidthPx,
  yXmlFragmentToDoc,
} from "../src/index.ts";

const img = (attrs: Record<string, unknown>): DocJSON => ({
  type: "doc",
  content: [
    { type: "paragraph", content: [{ type: "text", text: "Before" }] },
    { type: "docImage", attrs },
    { type: "paragraph", content: [{ type: "text", text: "After" }] },
  ],
});

describe("docImage markdown (#4400)", () => {
  it("writes the image reference, then the caption in emphasis", () => {
    const md = docToMarkdown(
      img({ imageId: "img_01JFX9K2", alt: "R2 flow", caption: "Figure 1: a" }),
    );
    expect(md).toBe(
      "Before\n\n![R2 flow](oa-doc-image://img_01JFX9K2)\n*Figure 1: a*\n\nAfter\n",
    );
  });

  it("round-trips imageId, alt and caption", () => {
    const attrs = {
      imageId: "img_01JFX9K2",
      alt: "R2 [two] flow",
      caption: "Figure 1: *asset* refs_keep",
    };
    const md = docToMarkdown(img(attrs));
    const back = markdownToDoc(md);
    expect(back.changes).toEqual([]);
    const node = back.json.content?.[1];
    expect(node?.type).toBe("docImage");
    expect(node?.attrs).toMatchObject({ ...attrs, width: "fit" });
    expect(docToMarkdown(back.doc)).toBe(md);
  });

  it("round-trips an image with no alt and no caption", () => {
    const md = docToMarkdown(img({ imageId: "abc-1" }));
    expect(md).toContain("![](oa-doc-image://abc-1)");
    const node = markdownToDoc(md).json.content?.[1];
    expect(node?.type).toBe("docImage");
    expect(node?.attrs).toMatchObject({
      imageId: "abc-1",
      alt: null,
      caption: null,
    });
  });

  it("falls back to caption for markdown alt text when alt is empty (#6166)", () => {
    const capOnly = docToMarkdown(
      img({ imageId: "img_cap", alt: null, caption: "Only caption" }),
    );
    expect(capOnly).toBe(
      "Before\n\n![Only caption](oa-doc-image://img_cap)\n*Only caption*\n\nAfter\n",
    );

    const unified = docToMarkdown(
      img({ imageId: "img_sync", alt: "Same text", caption: "Same text" }),
    );
    expect(unified).toBe(
      "Before\n\n![Same text](oa-doc-image://img_sync)\n*Same text*\n\nAfter\n",
    );
    const back = markdownToDoc(unified);
    expect(back.json.content?.[1]?.attrs).toMatchObject({
      imageId: "img_sync",
      alt: "Same text",
      caption: "Same text",
    });

    const altOnly = docToMarkdown(
      img({ imageId: "img_alt", alt: "Legacy alt", caption: null }),
    );
    expect(altOnly).toBe(
      "Before\n\n![Legacy alt](oa-doc-image://img_alt)\n\nAfter\n",
    );

    // Escaped alt/caption text matches docToMarkdown 1:1 via formatDocImageMarkdown.
    for (const sample of [
      { imageId: "img_1", alt: "Q1 [net]", caption: "Q1 [net]" },
      { imageId: "img_2", alt: null, caption: "Q1 [net] &amp; <tag> *em*" },
      { imageId: "img_3", alt: "1) foo_bar _ital_", caption: "Other" },
      {
        imageId: null,
        src: "https://example.com/a(1).png",
        alt: "Chart [v2]",
        caption: "Chart [v2]",
      },
    ]) {
      const md = docToMarkdown({
        type: "doc",
        content: [{ type: "docImage", attrs: sample }],
      });
      const firstLine = md.split("\n")[0];
      expect(formatDocImageMarkdown(sample)).toBe(firstLine);
    }
  });

  it("writes nothing for an image still uploading (no imageId)", () => {
    expect(docToMarkdown(img({ src: null }))).toBe("Before\n\nAfter\n");
  });

  it("preserves safe external https:// images as docImage and leaves unsafe/relative images as plain text (#6161)", () => {
    const safe = markdownToDoc("![x](https://example.com/a.png)\n");
    expect(safe.changes).toEqual([]);
    expect(safe.json.content?.[0]?.type).toBe("docImage");
    expect(safe.json.content?.[0]?.attrs).toMatchObject({
      imageId: null,
      src: "https://example.com/a.png",
      alt: "x",
      caption: null,
    });
    expect(docToMarkdown(safe.doc)).toBe("![x](https://example.com/a.png)\n");

    for (const bad of [
      "![x](javascript:alert(1))\n",
      "![x](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)\n",
      "![x](data:text/html,<script>alert(1)</script>)\n",
      "![x](http://insecure.example/a.png)\n",
      "![x](file:///etc/passwd)\n",
      "![x](./local.png)\n",
    ]) {
      const res = markdownToDoc(bad);
      expect(res.json.content?.[0]?.type, bad).toBe("paragraph");
      expect(
        res.changes.map((c) => c.kind),
        bad,
      ).toContain("image");
    }
  });

  it("validates and round-trips custom pixel widths through Yjs (#5785)", () => {
    for (const ok of ["fit", "wide", "full", "80px", "240px", "2000px"]) {
      expect(isAllowedDocImageWidth(ok), ok).toBe(true);
    }
    for (const bad of [
      "79px",
      "0px",
      "080px",
      "2001px",
      "240.5px",
      "-100px",
      "240px;color:red",
      "50%",
      "huge",
      "",
      null,
      240,
    ]) {
      expect(isAllowedDocImageWidth(bad), String(bad)).toBe(false);
    }
    expect(parseDocImageWidthPx("240px")).toBe(240);
    expect(parseDocImageWidthPx("fit")).toBeNull();
    expect(parseDocImageWidthPx("40px")).toBeNull();

    const ydoc = new Y.Doc();
    docToYXmlFragment(
      img({ imageId: "img_small", width: "180px" }),
      docFragment(ydoc),
    );
    const read = yXmlFragmentToDoc(docFragment(ydoc));
    expect(read.child(1).attrs.width).toBe("180px");
    expect(docToMarkdown(read)).toContain("![](oa-doc-image://img_small)");

    expect(() =>
      docSchema.nodes.docImage.create({ imageId: "img_bad", width: "40px" }),
    ).toThrow(/Invalid docImage width/);
  });
});
