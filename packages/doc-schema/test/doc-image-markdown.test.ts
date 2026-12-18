// #4400 Slice 2: docImage in doc.md: ![alt](oa-doc-image://<id>) then *caption*.
import { describe, expect, it } from "vitest";
import { type DocJSON, docToMarkdown, markdownToDoc } from "../src/index.ts";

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

  it("writes nothing for an image still uploading (no imageId)", () => {
    expect(docToMarkdown(img({ src: null }))).toBe("Before\n\nAfter\n");
  });

  it("leaves other image links as plain text", () => {
    const back = markdownToDoc("![x](https://example.com/a.png)\n");
    expect(back.json.content?.[0]?.type).toBe("paragraph");
    expect(back.changes.map((c) => c.kind)).toContain("image");
  });
});
