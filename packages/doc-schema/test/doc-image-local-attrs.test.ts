import { describe, expect, it } from "vitest";
import { prosemirrorToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import { docFragment, docSchema, yXmlFragmentToDoc } from "../src/index.ts";

function withImage(attrs: Record<string, unknown>): Y.Doc {
  const ydoc = new Y.Doc();
  const frag = docFragment(ydoc);
  const img = new Y.XmlElement("docImage");
  for (const [k, v] of Object.entries(attrs)) img.setAttribute(k, v as string);
  frag.insert(0, [img]);
  return ydoc;
}

describe("docImage with editor-local upload attrs in the Y doc", () => {
  it("reads a synced image with only schema attrs", () => {
    // Written the way the editor writes it: every non-null attr, including
    // the schema's suggestion defaults (#4400 S3).
    const ydoc = new Y.Doc();
    const image = docSchema.nodes.docImage.create({ imageId: "abc" });
    prosemirrorToYXmlFragment(
      docSchema.nodes.doc.create(null, [image]),
      docFragment(ydoc),
    );
    expect(yXmlFragmentToDoc(docFragment(ydoc)).firstChild?.type.name).toBe(
      "docImage",
    );
  });

  // Why the editor keeps upload state out of the synced doc (#4400 S2): the
  // Y doc is read against this schema, which has no upload attrs, so an element
  // carrying them is unreadable and snapshots, persist and doc.md would fail.
  it.each([
    [
      "uploading",
      { uploading: true, uploadId: "docimg_1_1", filename: "a.png" },
    ],
    ["a failed upload", { error: "x", errorKind: "upload" }],
    ["a default-valued uploading attr", { imageId: "abc", uploading: false }],
  ])(
    "refuses an image element carrying editor-local attrs (%s)",
    (_n, attrs) => {
      const ydoc = withImage(attrs);
      expect(() => yXmlFragmentToDoc(docFragment(ydoc))).toThrow(
        /can't read.*Nothing was changed/,
      );
    },
  );
});
