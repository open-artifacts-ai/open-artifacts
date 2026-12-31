import { Transform } from "@tiptap/pm/transform";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyAcceptSuggestion,
  applyRejectSuggestion,
  type DocJSON,
  docFragment,
  docFromJSON,
  docToMarkdown,
  docToYXmlFragment,
  extractSuggestions,
  validateCommenterDocChange,
  yXmlFragmentToDoc,
} from "../src/index.ts";

const WHO = {
  suggestionId: "sug_img_1",
  authorId: "usr_commenter",
  authorName: "Sam",
  authorKind: "user",
  createdAt: "2026-12-09T10:00:00Z",
};
const IMG = {
  imageId: "img1",
  src: "/api/v1/artifacts/art1/doc/images/img1",
  alt: "Architecture",
  caption: "Old caption",
};
const para = (text: string): DocJSON => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});
const doc = (...content: DocJSON[]) =>
  docFromJSON({ type: "doc", content } as DocJSON);
const image = (attrs: Record<string, unknown> = {}): DocJSON => ({
  type: "docImage",
  attrs: { ...IMG, ...attrs },
});

function accept(d: ReturnType<typeof doc>, id = "sug_img_1") {
  const tr = new Transform(d);
  applyAcceptSuggestion(tr, id);
  return tr.doc;
}
function reject(d: ReturnType<typeof doc>, id = "sug_img_1") {
  const tr = new Transform(d);
  applyRejectSuggestion(tr, id);
  return tr.doc;
}

describe("docImage suggestions (#4400 S3)", () => {
  it("extracts insert, delete and caption suggestions", () => {
    const ins = extractSuggestions(
      doc(para("a"), image({ suggestionType: "insert", ...WHO })),
    );
    expect(ins).toHaveLength(1);
    expect(ins[0]).toMatchObject({
      kind: "insert",
      insertedText: "Architecture",
      image: { op: "insert", label: "Architecture", imageId: "img1" },
    });
    const del = extractSuggestions(
      doc(
        para("a"),
        image({
          suggestionType: "delete",
          ...WHO,
          alt: null,
          caption: null,
        }),
      ),
    );
    expect(del[0]).toMatchObject({ kind: "delete", image: { label: "image" } });
    const delCaptionOnly = extractSuggestions(
      doc(
        para("a"),
        image({
          suggestionType: "delete",
          ...WHO,
          alt: null,
          caption: "Caption label",
        }),
      ),
    );
    expect(delCaptionOnly[0]).toMatchObject({
      kind: "delete",
      image: { label: "Caption label" },
    });
    const cap = extractSuggestions(
      doc(
        para("a"),
        image({ suggestionType: "caption", pendingCaption: "New", ...WHO }),
      ),
    );
    expect(cap[0]).toMatchObject({
      kind: "replace",
      image: { op: "caption", oldCaption: "Old caption", newCaption: "New" },
    });
    // A cleared caption is still a suggestion.
    const clear = extractSuggestions(
      doc(
        para("a"),
        image({ suggestionType: "caption", pendingCaption: "", ...WHO }),
      ),
    );
    expect(clear).toHaveLength(1);
  });

  it("accepts and rejects an insert", () => {
    const d = doc(para("a"), image({ suggestionType: "insert", ...WHO }));
    const acc = accept(d);
    expect(acc.child(1).attrs.suggestionType).toBeNull();
    expect(acc.child(1).attrs.imageId).toBe("img1");
    expect(acc.child(1).attrs.pendingCaption).toBeNull();
    const rej = reject(d);
    expect(rej.childCount).toBe(1);
    expect(rej.child(0).type.name).toBe("paragraph");
  });

  it("accepts and rejects a delete", () => {
    const d = doc(para("a"), image({ suggestionType: "delete", ...WHO }));
    expect(accept(d).childCount).toBe(1);
    const rej = reject(d);
    expect(rej.childCount).toBe(2);
    expect(rej.child(1).attrs.suggestionType).toBeNull();
  });

  it("deleting the only block leaves an empty paragraph", () => {
    const d = doc(image({ suggestionType: "delete", ...WHO }));
    const acc = accept(d);
    expect(acc.childCount).toBe(1);
    expect(acc.child(0).type.name).toBe("paragraph");
    const rej = reject(doc(image({ suggestionType: "insert", ...WHO })));
    expect(rej.child(0).type.name).toBe("paragraph");
  });

  it("applies or drops a pending caption (syncing alt on accept, #6166)", () => {
    const d = doc(
      para("a"),
      image({ suggestionType: "caption", pendingCaption: "New", ...WHO }),
    );
    const accepted = accept(d);
    expect(accepted.child(1).attrs.caption).toBe("New");
    expect(accepted.child(1).attrs.alt).toBe("New");
    expect(accepted.child(1).attrs.pendingCaption).toBeNull();
    const rejected = reject(d);
    expect(rejected.child(1).attrs.caption).toBe("Old caption");
    expect(rejected.child(1).attrs.alt).toBe("Architecture");
    expect(rejected.child(1).attrs.suggestionType).toBeNull();
    const cleared = doc(
      para("a"),
      image({ suggestionType: "caption", pendingCaption: "", ...WHO }),
    );
    const clearedAccepted = accept(cleared);
    expect(clearedAccepted.child(1).attrs.caption).toBeNull();
    expect(clearedAccepted.child(1).attrs.alt).toBeNull();
  });

  it("round-trips through Yjs with its suggestion attrs", () => {
    const d = doc(
      para("a"),
      image({ suggestionType: "caption", pendingCaption: "New", ...WHO }),
    );
    const ydoc = new Y.Doc();
    docToYXmlFragment(d, docFragment(ydoc));
    expect(yXmlFragmentToDoc(docFragment(ydoc)).eq(d)).toBe(true);
  });

  it("serializes the committed caption, not the pending one", () => {
    const d = doc(
      image({ suggestionType: "caption", pendingCaption: "New", ...WHO }),
    );
    expect(docToMarkdown(d)).toContain("*Old caption*");
  });

  describe("commenter validation", () => {
    const before = doc(para("a"), image());
    const withBase = (...extra: DocJSON[]) => doc(para("a"), ...extra);

    it("allows a tracked insert", () => {
      const after = withBase(
        image(),
        image({ imageId: "img2", src: null, suggestionType: "insert", ...WHO }),
      );
      expect(
        validateCommenterDocChange(before, after, "usr_commenter"),
      ).toEqual({ ok: true });
    });

    it("refuses a direct (untracked) insert", () => {
      const after = withBase(image(), image({ imageId: "img2" }));
      expect(
        validateCommenterDocChange(before, after, "usr_commenter").ok,
      ).toBe(false);
    });

    it("refuses an insert that points at an outside url or another image", () => {
      for (const src of [
        "https://evil.example/x.png",
        "/api/v1/artifacts/a/doc/images/other",
      ]) {
        const after = withBase(
          image(),
          image({ imageId: "img2", src, suggestionType: "insert", ...WHO }),
        );
        expect(
          validateCommenterDocChange(before, after, "usr_commenter"),
        ).toMatchObject({ ok: false, reason: "invalid_image_suggestion" });
      }
      const noId = withBase(
        image(),
        image({ imageId: null, src: null, suggestionType: "insert", ...WHO }),
      );
      expect(validateCommenterDocChange(before, noId, "usr_commenter").ok).toBe(
        false,
      );
    });

    it("allows a tracked delete and a tracked caption, not a direct caption", () => {
      const del = withBase(image({ suggestionType: "delete", ...WHO }));
      expect(validateCommenterDocChange(before, del, "usr_commenter").ok).toBe(
        true,
      );
      const cap = withBase(
        image({ suggestionType: "caption", pendingCaption: "New", ...WHO }),
      );
      expect(validateCommenterDocChange(before, cap, "usr_commenter").ok).toBe(
        true,
      );
      const direct = withBase(image({ caption: "New" }));
      expect(
        validateCommenterDocChange(before, direct, "usr_commenter").ok,
      ).toBe(false);
      const sneaky = withBase(
        image({
          caption: "New",
          suggestionType: "caption",
          pendingCaption: "New",
          ...WHO,
        }),
      );
      expect(
        validateCommenterDocChange(before, sneaky, "usr_commenter").ok,
      ).toBe(false);
      const removed = doc(para("a"));
      expect(
        validateCommenterDocChange(before, removed, "usr_commenter").ok,
      ).toBe(false);
    });

    it("refuses another author's suggestion and a stolen id", () => {
      const other = withBase(
        image({ suggestionType: "delete", ...WHO, authorId: "usr_other" }),
      );
      expect(
        validateCommenterDocChange(before, other, "usr_commenter").ok,
      ).toBe(false);
      const owned = doc(
        para("a"),
        image({ suggestionType: "delete", ...WHO, authorId: "usr_other" }),
      );
      const collide = doc(
        para("a"),
        image({ suggestionType: "delete", ...WHO, authorId: "usr_other" }),
        image({ imageId: "img2", src: null, suggestionType: "insert", ...WHO }),
      );
      expect(
        validateCommenterDocChange(owned, collide, "usr_commenter"),
      ).toMatchObject({ ok: false, reason: "suggestion_id_collision" });
    });

    it("allows withdrawing own suggestion", () => {
      const pending = withBase(image({ suggestionType: "delete", ...WHO }));
      expect(
        validateCommenterDocChange(pending, before, "usr_commenter").ok,
      ).toBe(true);
    });
  });
});
