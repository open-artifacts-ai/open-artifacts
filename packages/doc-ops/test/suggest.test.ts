import {
  applyAcceptSuggestion,
  applyRejectSuggestion,
  docFragment,
  docToMarkdown,
  docToYXmlFragment,
  extractSuggestions,
  markdownToDoc,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { Transform } from "prosemirror-transform";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyDocOps,
  applyOpsToDoc,
  readDoc,
  type SuggestOptions,
} from "../src/index.ts";

function mkSuggest(
  overrides: Partial<SuggestOptions> = {},
): SuggestOptions & { ids: string[] } {
  let seq = 0;
  const ids: string[] = [];
  return {
    authorId: "agent:t:tok_1",
    authorName: "Claude Code",
    authorKind: "agent",
    createdAt: "2026-12-09T12:00:00.000Z",
    newSuggestionId: () => {
      const id = `sug_${++seq}`;
      ids.push(id);
      return id;
    },
    ids,
    ...overrides,
  };
}

function makeYDoc(md: string): Y.Doc {
  const ydoc = new Y.Doc();
  docToYXmlFragment(markdownToDoc(md).doc, docFragment(ydoc));
  return ydoc;
}

describe("doc-ops suggesting mode (#4142 Slice 4)", () => {
  it("applies inline replace as paired suggestionDelete + suggestionInsert under one suggestionId", () => {
    const original = "# Plan\n\nShip **Friday** morning.\n";
    const ydoc = makeYDoc(original);
    const suggest = mkSuggest();

    const r = applyDocOps(
      ydoc,
      [{ op: "replace", quote: "Friday", with: "Monday" }],
      { suggest },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.applied).toBe(1);
    expect(r.suggestionIds).toEqual(["sug_1"]);
    expect(r.suggestions).toHaveLength(1);
    expect(r.suggestions?.[0]).toMatchObject({
      suggestionId: "sug_1",
      authorId: "agent:t:tok_1",
      authorName: "Claude Code",
      authorKind: "agent",
      createdAt: "2026-12-09T12:00:00.000Z",
      kind: "replace",
      deletedText: "Friday",
      insertedText: "Monday",
    });

    const liveDoc = yXmlFragmentToDoc(docFragment(ydoc));
    expect(extractSuggestions(liveDoc)).toHaveLength(1);

    // Accepting applies the replacement and preserves bold formatting.
    const acceptTr = new Transform(liveDoc);
    expect(applyAcceptSuggestion(acceptTr, "sug_1")).toBe(true);
    expect(extractSuggestions(acceptTr.doc)).toHaveLength(0);
    expect(docToMarkdown(acceptTr.doc)).toBe(
      "# Plan\n\nShip **Monday** morning.\n",
    );

    // Rejecting restores the original text verbatim.
    const rejectTr = new Transform(liveDoc);
    expect(applyRejectSuggestion(rejectTr, "sug_1")).toBe(true);
    expect(extractSuggestions(rejectTr.doc)).toHaveLength(0);
    expect(docToMarkdown(rejectTr.doc)).toBe(original);
  });

  it("applies inline and block insertions with clean accept and reject", () => {
    const original = "# Plan\n\nShip it on Friday.\n";
    const ydoc = makeYDoc(original);
    const suggest = mkSuggest();

    const r = applyDocOps(
      ydoc,
      [
        { op: "insert", after: "Friday", markdown: " morning" },
        { op: "insert", at: "end", markdown: "Costs held flat." },
      ],
      { suggest },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.suggestionIds).toEqual(["sug_1", "sug_2"]);
    expect(r.suggestions?.map((s) => [s.suggestionId, s.kind])).toEqual([
      ["sug_1", "insert"],
      ["sug_2", "insert"],
    ]);

    const liveDoc = yXmlFragmentToDoc(docFragment(ydoc));

    // Accept both -> matches direct edits.
    const acceptTr = new Transform(liveDoc);
    expect(applyAcceptSuggestion(acceptTr, "sug_1")).toBe(true);
    expect(applyAcceptSuggestion(acceptTr, "sug_2")).toBe(true);
    expect(docToMarkdown(acceptTr.doc)).toBe(
      "# Plan\n\nShip it on Friday morning.\n\nCosts held flat.\n",
    );

    // Reject both -> restores original doc verbatim with no empty paragraph.
    const rejectTr = new Transform(liveDoc);
    expect(applyRejectSuggestion(rejectTr, "sug_1")).toBe(true);
    expect(applyRejectSuggestion(rejectTr, "sug_2")).toBe(true);
    expect(rejectTr.doc.childCount).toBe(2);
    expect(docToMarkdown(rejectTr.doc)).toBe(original);
  });

  it("applies inline and whole-paragraph delete as suggestionDelete", () => {
    const original = "# Plan\n\nShip it on Friday.\n\nDrop this line.\n";
    const ydoc = makeYDoc(original);
    const suggest = mkSuggest();

    const r = applyDocOps(
      ydoc,
      [
        { op: "delete", quote: " on Friday" },
        { op: "delete", quote: "Drop this line." },
      ],
      { suggest },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.suggestionIds).toEqual(["sug_1", "sug_2"]);

    const liveDoc = yXmlFragmentToDoc(docFragment(ydoc));

    const acceptTr = new Transform(liveDoc);
    expect(applyAcceptSuggestion(acceptTr, "sug_1")).toBe(true);
    expect(applyAcceptSuggestion(acceptTr, "sug_2")).toBe(true);
    expect(docToMarkdown(acceptTr.doc)).toBe("# Plan\n\nShip it.\n");

    const rejectTr = new Transform(liveDoc);
    expect(applyRejectSuggestion(rejectTr, "sug_1")).toBe(true);
    expect(applyRejectSuggestion(rejectTr, "sug_2")).toBe(true);
    expect(docToMarkdown(rejectTr.doc)).toBe(original);
  });

  it("handles replace with empty string as pure suggestionDelete", () => {
    const original = "Hello old world.\n";
    const ydoc = makeYDoc(original);
    const r = applyDocOps(ydoc, [{ op: "replace", quote: " old", with: "" }], {
      suggest: mkSuggest(),
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.suggestions?.[0]).toMatchObject({
      kind: "delete",
      deletedText: " old",
      insertedText: "",
    });

    const liveDoc = yXmlFragmentToDoc(docFragment(ydoc));
    const acceptTr = new Transform(liveDoc);
    applyAcceptSuggestion(acceptTr, "sug_1");
    expect(docToMarkdown(acceptTr.doc)).toBe("Hello world.\n");

    const rejectTr = new Transform(liveDoc);
    applyRejectSuggestion(rejectTr, "sug_1");
    expect(docToMarkdown(rejectTr.doc)).toBe(original);
  });

  it("refuses format ops, code blocks, horizontal rules, and overlapping pending suggestions atomically", () => {
    const base = markdownToDoc(
      "# Plan\n\nProse line.\n\n```ts\nconst x = 1;\n```\n",
    ).doc;

    const fmt = applyOpsToDoc(
      base,
      [{ op: "format", quote: "Prose", mark: "bold" }],
      { suggest: mkSuggest() },
    );
    expect(fmt.ok).toBe(false);
    if (!fmt.ok) expect(fmt.error.code).toBe("invalid_op");

    const codeTarget = applyOpsToDoc(
      base,
      [{ op: "replace", quote: "const x = 1;", with: "const x = 2;" }],
      { suggest: mkSuggest() },
    );
    expect(codeTarget.ok).toBe(false);
    if (!codeTarget.ok) expect(codeTarget.error.code).toBe("invalid_op");

    const codeInsert = applyOpsToDoc(
      base,
      [{ op: "insert", at: "end", markdown: "```js\n1\n```" }],
      { suggest: mkSuggest() },
    );
    expect(codeInsert.ok).toBe(false);
    if (!codeInsert.ok) expect(codeInsert.error.code).toBe("invalid_op");

    const hrInsert = applyOpsToDoc(
      base,
      [{ op: "insert", at: "end", markdown: "---" }],
      { suggest: mkSuggest() },
    );
    expect(hrInsert.ok).toBe(false);
    if (!hrInsert.ok) expect(hrInsert.error.code).toBe("invalid_op");

    // Overlapping second op fails the whole batch cleanly (nothing applied to ydoc).
    const ydoc = makeYDoc("Hello world.\n");
    const overlap = applyDocOps(
      ydoc,
      [
        { op: "replace", quote: "world", with: "team" },
        { op: "delete", quote: "world" },
      ],
      { suggest: mkSuggest() },
    );
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) {
      expect(overlap.error.code).toBe("invalid_op");
      expect(overlap.error.opIndex).toBe(1);
    }
    expect(readDoc(ydoc)).toBe("Hello world.\n");
    expect(
      extractSuggestions(yXmlFragmentToDoc(docFragment(ydoc))),
    ).toHaveLength(0);
  });

  it("refuses hardBreak in suggest ops cleanly (zero unattributed hardBreak residue) while supporting multi-paragraph suggestions", () => {
    const original = "# Plan\n\nShip it on Friday.\n";

    // Inline insert, bare leading break, inline replace, and block insert with hardBreak are all refused cleanly.
    const hardBreakOps = [
      [{ op: "insert", after: "Ship", markdown: " line one\\\nline two" }],
      [{ op: "insert", after: "Ship", markdown: "\\\nsecond line" }],
      [{ op: "replace", quote: "Friday", with: "Monday\\\nor Tuesday" }],
      [{ op: "insert", at: "end", markdown: "Line one\\\nLine two" }],
    ];
    for (const ops of hardBreakOps) {
      const ydoc = makeYDoc(original);
      const r = applyDocOps(ydoc, ops, { suggest: mkSuggest() });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("invalid_op");
      expect(readDoc(ydoc)).toBe(original);
      const pm = yXmlFragmentToDoc(docFragment(ydoc));
      expect(extractSuggestions(pm)).toHaveLength(0);
      let hardBreaks = 0;
      pm.descendants((n) => {
        if (n.type.name === "hardBreak") hardBreaks++;
      });
      expect(hardBreaks).toBe(0);
    }

    // Suggesting a delete/replace that spans an existing hardBreak is also refused cleanly.
    const withExistingBreak = "Line one\\\nLine two.\n";
    const yDelBreak = makeYDoc(withExistingBreak);
    const rDel = applyDocOps(
      yDelBreak,
      [{ op: "delete", quote: "one\nLine" }],
      { suggest: mkSuggest() },
    );
    expect(rDel.ok).toBe(false);
    if (!rDel.ok) expect(rDel.error.code).toBe("invalid_op");
    expect(readDoc(yDelBreak)).toBe(withExistingBreak);

    // Multi-paragraph suggestions work cleanly and reject cleanly even if a collaborator deletes one paragraph first.
    const yMulti = makeYDoc(original);
    const rMulti = applyDocOps(
      yMulti,
      [{ op: "insert", at: "end", markdown: "Para one.\n\nPara two." }],
      { suggest: mkSuggest() },
    );
    expect(rMulti.ok).toBe(true);
    if (!rMulti.ok) return;
    // Collaborator deletes the second suggested paragraph in Yjs before Reject.
    yMulti.transact(() => {
      const frag = docFragment(yMulti);
      frag.delete(frag.length - 1, 1);
    });
    const rejectTr = new Transform(yXmlFragmentToDoc(docFragment(yMulti)));
    expect(applyRejectSuggestion(rejectTr, "sug_1")).toBe(true);
    expect(extractSuggestions(rejectTr.doc)).toHaveLength(0);
    expect(docToMarkdown(rejectTr.doc)).toBe(original);
  });

  it("refuses empty block insertions (empty headings, empty list items, empty paragraphs) cleanly and restores blank docs on reject", () => {
    const original = "# Plan\n\nShip it on Friday.\n";
    for (const markdown of [
      "## ",
      "# ",
      "- ",
      "> ",
      "",
      "   ",
      "# Valid\n\n## ",
    ]) {
      const ydoc = makeYDoc(original);
      const r = applyDocOps(ydoc, [{ op: "insert", at: "end", markdown }], {
        suggest: mkSuggest(),
      });
      expect(r.ok, `expected invalid_op for ${JSON.stringify(markdown)}`).toBe(
        false,
      );
      if (!r.ok) expect(r.error.code).toBe("invalid_op");
      expect(readDoc(ydoc)).toBe(original);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(ydoc))),
      ).toHaveLength(0);
    }

    // Inserting a non-empty heading on a blank doc rejects back to an empty paragraph (no empty heading residue).
    const blank = makeYDoc("");
    const rBlank = applyDocOps(
      blank,
      [{ op: "insert", at: "end", markdown: "# Draft Title" }],
      { suggest: mkSuggest() },
    );
    expect(rBlank.ok).toBe(true);
    if (!rBlank.ok) return;
    const blankReject = new Transform(yXmlFragmentToDoc(docFragment(blank)));
    expect(applyRejectSuggestion(blankReject, "sug_1")).toBe(true);
    expect(blankReject.doc.childCount).toBe(1);
    expect(blankReject.doc.firstChild?.type.name).toBe("paragraph");
    expect(blankReject.doc.firstChild?.content.size).toBe(0);
    expect(extractSuggestions(blankReject.doc)).toHaveLength(0);
  });
});

describe("doc-ops tracked image inserts (#4400 S3)", () => {
  const IMG = "![Diagram](oa-doc-image://img1)\n*Figure 1*";

  it("inserts an image block directly without suggest", () => {
    const r = applyOpsToDoc(markdownToDoc("# Plan\n\nBody.\n").doc, [
      { op: "insert", after: "Body.", markdown: `\n\n${IMG}` },
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const img = r.doc.lastChild;
    expect(img?.type.name).toBe("docImage");
    expect(img?.attrs).toMatchObject({
      imageId: "img1",
      alt: "Diagram",
      caption: "Figure 1",
      suggestionType: null,
    });
  });

  it("with suggest: true the image becomes a tracked insert", () => {
    const suggest = mkSuggest();
    const r = applyOpsToDoc(
      markdownToDoc("# Plan\n\nBody.\n").doc,
      [{ op: "insert", at: "end", markdown: IMG }],
      { suggest },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.doc.lastChild?.attrs).toMatchObject({
      suggestionType: "insert",
      suggestionId: "sug_1",
      authorId: "agent:t:tok_1",
      imageId: "img1",
    });
    const items = extractSuggestions(r.doc);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "insert",
      image: { op: "insert", label: "Diagram", imageId: "img1" },
    });
    // Reject takes the image back out; accept commits it.
    const rej = new Transform(r.doc);
    applyRejectSuggestion(rej, "sug_1");
    expect(docToMarkdown(rej.doc)).not.toContain("oa-doc-image");
    const acc = new Transform(r.doc);
    applyAcceptSuggestion(acc, "sug_1");
    expect(acc.doc.lastChild?.attrs.suggestionType).toBeNull();
    expect(docToMarkdown(acc.doc)).toContain("oa-doc-image://img1");
  });

  it("an image can be the only content of a suggested insert after a quote", () => {
    const r = applyOpsToDoc(
      markdownToDoc("Body.\n").doc,
      [
        {
          op: "insert",
          after: "Body.",
          markdown: "\n\n![](oa-doc-image://img2)",
        },
      ],
      { suggest: mkSuggest() },
    );
    expect(r.ok).toBe(true);
  });

  it("refuses tableIndex delete and replace in suggest mode cleanly without mutating the doc (#6150)", () => {
    const md = "Before\n\n|  |  |\n| --- | --- |\n|  |  |\n\nAfter\n";
    for (const ops of [
      [{ op: "delete", tableIndex: 0 }],
      [{ op: "replace", tableIndex: 0, with: "Replaced." }],
    ]) {
      const ydoc = makeYDoc(md);
      const r = applyDocOps(ydoc, ops, { suggest: mkSuggest() });
      expect(r.ok, JSON.stringify(ops)).toBe(false);
      if (!r.ok) {
        expect(r.error).toMatchObject({
          code: "invalid_op",
          opIndex: 0,
          tableCount: 1,
        });
        expect(r.error.message).toMatch(
          /tableIndex.*suggestions|Omit suggest/i,
        );
      }
      expect(readDoc(ydoc)).toBe(md);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(ydoc))),
      ).toHaveLength(0);
    }
  });

  it("writes suggestionDelete on a run carrying both bare code and hashed code--<hash> marks (#6170)", () => {
    const ydoc = new Y.Doc();
    const frag = docFragment(ydoc);
    const p = new Y.XmlElement("paragraph");
    const t = new Y.XmlText();
    p.insert(0, [t]);
    t.insert(0, "Hello", { code: {}, "code--LpaW+ak5": {} });
    frag.insert(0, [p]);

    // Capture a baseline replica before applyDocOps, and capture all updates
    // emitted during applyDocOps's transaction.
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(ydoc));
    const updates: Uint8Array[] = [];
    const onUpdate = (u: Uint8Array) => updates.push(u);
    ydoc.on("update", onUpdate);

    let plannedDoc: ReturnType<typeof yXmlFragmentToDoc> | null = null;
    const r = applyDocOps(ydoc, [{ op: "delete", quote: "Hello" }], {
      suggest: mkSuggest(),
      onPlanned: (doc) => {
        plannedDoc = doc;
      },
    });
    ydoc.off("update", onUpdate);

    expect(r.ok).toBe(true);
    if (!plannedDoc) throw new Error("expected plannedDoc");
    expect(updates.length).toBeGreaterThan(0);
    for (const u of updates) Y.applyUpdate(replica, u);

    // Both the live Y.Doc and the replayed replica must match plannedDoc and
    // contain the `suggestionDelete` mark on "Hello".
    for (const target of [ydoc, replica]) {
      const actual = yXmlFragmentToDoc(docFragment(target));
      expect(actual.eq(plannedDoc)).toBe(true);
      const sugs = extractSuggestions(actual);
      expect(sugs).toHaveLength(1);
      expect(sugs[0]?.kind).toBe("delete");
      expect(sugs[0]?.deletedText).toBe("Hello");
    }

    ydoc.destroy();
    replica.destroy();
  });
});
