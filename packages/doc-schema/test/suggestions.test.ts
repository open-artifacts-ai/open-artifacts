import { EditorState } from "prosemirror-state";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyAcceptSuggestion,
  applyRejectSuggestion,
  type DocJSON,
  docFragment,
  docSchema,
  docToMarkdown,
  docToYXmlFragment,
  extractSuggestions,
  SUGGESTION_DELETE_MARK,
  SUGGESTION_INSERT_MARK,
  validateCommenterDocChange,
  yXmlFragmentToDoc,
} from "../src/index.ts";

const mkAttrs = (
  suggestionId: string,
  authorId = "user-1",
  authorName = "Alice",
  authorKind: "user" | "agent" = "user",
  createdAt = "2026-12-09T04:00:00.000Z",
) => ({ suggestionId, authorId, authorName, authorKind, createdAt });

const para = (...content: DocJSON[]) =>
  docSchema.nodeFromJSON({
    type: "doc",
    content: [{ type: "paragraph", content }],
  });

describe("suggestion marks & Yjs round-trip", () => {
  it("round-trips suggestionInsert and suggestionDelete through Yjs and docToMarkdown", () => {
    const doc = para(
      { type: "text", text: "Ship the " },
      {
        type: "text",
        text: "legacy flow",
        marks: [
          {
            type: SUGGESTION_DELETE_MARK,
            attrs: mkAttrs("sug-1", "u-a", "Alice"),
          },
        ],
      },
      {
        type: "text",
        text: "unified flow",
        marks: [
          {
            type: SUGGESTION_INSERT_MARK,
            attrs: mkAttrs("sug-1", "u-a", "Alice"),
          },
        ],
      },
      { type: "text", text: "." },
    );

    const ydoc = new Y.Doc();
    docToYXmlFragment(doc, docFragment(ydoc));
    const roundTripped = yXmlFragmentToDoc(docFragment(ydoc));
    expect(roundTripped.eq(doc)).toBe(true);
    expect(docToMarkdown(roundTripped)).toBe(
      "Ship the legacy flowunified flow.\n",
    );

    const list = extractSuggestions(roundTripped);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      suggestionId: "sug-1",
      authorId: "u-a",
      authorName: "Alice",
      authorKind: "user",
      kind: "replace",
      deletedText: "legacy flow",
      insertedText: "unified flow",
    });
  });

  it("extracts insert, delete, and replace suggestions in document order", () => {
    const doc = para(
      {
        type: "text",
        text: "Old",
        marks: [{ type: SUGGESTION_DELETE_MARK, attrs: mkAttrs("s1") }],
      },
      {
        type: "text",
        text: "New",
        marks: [{ type: SUGGESTION_INSERT_MARK, attrs: mkAttrs("s1") }],
      },
      { type: "text", text: " " },
      {
        type: "text",
        text: "Added",
        marks: [{ type: SUGGESTION_INSERT_MARK, attrs: mkAttrs("s2") }],
      },
      { type: "text", text: " " },
      {
        type: "text",
        text: "Removed",
        marks: [{ type: SUGGESTION_DELETE_MARK, attrs: mkAttrs("s3") }],
      },
    );
    const list = extractSuggestions(doc);
    expect(list.map((s) => [s.suggestionId, s.kind])).toEqual([
      ["s1", "replace"],
      ["s2", "insert"],
      ["s3", "delete"],
    ]);
  });

  it("extracts distinct authors sharing a suggestionId as separate items and scopes accept/reject by authorId", () => {
    const doc = para(
      {
        type: "text",
        text: "Alpha",
        marks: [
          {
            type: SUGGESTION_INSERT_MARK,
            attrs: mkAttrs("shared-1", "author-a", "Alice"),
          },
        ],
      },
      { type: "text", text: " " },
      {
        type: "text",
        text: "Beta",
        marks: [
          {
            type: SUGGESTION_INSERT_MARK,
            attrs: mkAttrs("shared-1", "author-b", "Bob"),
          },
        ],
      },
    );
    const list = extractSuggestions(doc);
    expect(list).toHaveLength(2);
    expect(
      list.map((s) => [s.suggestionId, s.authorId, s.insertedText]),
    ).toEqual([
      ["shared-1", "author-a", "Alpha"],
      ["shared-1", "author-b", "Beta"],
    ]);

    const acceptOps: string[] = [];
    expect(
      applyAcceptSuggestion(
        {
          doc,
          removeMark: (from, to, mark) =>
            acceptOps.push(`removeMark:${mark.attrs.authorId}:${from}-${to}`),
          delete: (from, to) => acceptOps.push(`delete:${from}-${to}`),
        },
        "shared-1",
        docSchema,
        "author-a",
      ),
    ).toBe(true);
    expect(acceptOps).toEqual(["removeMark:author-a:1-6"]);

    const rejectOps: string[] = [];
    expect(
      applyRejectSuggestion(
        {
          doc,
          removeMark: (from, to, mark) =>
            rejectOps.push(`removeMark:${mark.attrs.authorId}:${from}-${to}`),
          delete: (from, to) => rejectOps.push(`delete:${from}-${to}`),
        },
        "shared-1",
        docSchema,
        "author-b",
      ),
    ).toBe(true);
    expect(rejectOps).toEqual(["delete:7-11"]);
  });

  it("collects atomic accept and reject operations in safe order", () => {
    const doc = para(
      { type: "text", text: "Say " },
      {
        type: "text",
        text: "Hello",
        marks: [{ type: SUGGESTION_DELETE_MARK, attrs: mkAttrs("s1") }],
      },
      {
        type: "text",
        text: "Goodbye",
        marks: [{ type: SUGGESTION_INSERT_MARK, attrs: mkAttrs("s1") }],
      },
      { type: "text", text: "!" },
    );

    const acceptOps: string[] = [];
    expect(
      applyAcceptSuggestion(
        {
          doc,
          removeMark: (from, to, mark) =>
            acceptOps.push(`removeMark:${mark.type.name}:${from}-${to}`),
          delete: (from, to) => acceptOps.push(`delete:${from}-${to}`),
        },
        "s1",
      ),
    ).toBe(true);
    expect(acceptOps).toEqual([
      "removeMark:suggestionInsert:10-17",
      "delete:5-10",
    ]);

    const rejectOps: string[] = [];
    expect(
      applyRejectSuggestion(
        {
          doc,
          removeMark: (from, to, mark) =>
            rejectOps.push(`removeMark:${mark.type.name}:${from}-${to}`),
          delete: (from, to) => rejectOps.push(`delete:${from}-${to}`),
        },
        "s1",
      ),
    ).toBe(true);
    expect(rejectOps).toEqual([
      "removeMark:suggestionDelete:5-10",
      "delete:10-17",
    ]);
  });

  it("removes whole inserted/deleted paragraphs cleanly on reject/accept when other blocks remain", () => {
    const doc = docSchema.nodeFromJSON({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Keep me." }] },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Suggested paragraph.",
              marks: [
                { type: SUGGESTION_INSERT_MARK, attrs: mkAttrs("s-blk") },
              ],
            },
          ],
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Remove me.",
              marks: [
                { type: SUGGESTION_DELETE_MARK, attrs: mkAttrs("s-del") },
              ],
            },
          ],
        },
      ],
    });

    const rejectDeletes: [number, number][] = [];
    expect(
      applyRejectSuggestion(
        {
          doc,
          removeMark: () => {},
          delete: (from, to) => rejectDeletes.push([from, to]),
        },
        "s-blk",
      ),
    ).toBe(true);
    // Deletes the entire second paragraph node (pos 10..32), not just its text.
    expect(rejectDeletes).toEqual([[10, 32]]);

    const acceptDeletes: [number, number][] = [];
    expect(
      applyAcceptSuggestion(
        {
          doc,
          removeMark: () => {},
          delete: (from, to) => acceptDeletes.push([from, to]),
        },
        "s-del",
      ),
    ).toBe(true);
    // Deletes the entire third paragraph node (pos 32..44), not just its text.
    expect(acceptDeletes).toEqual([[32, 44]]);
  });

  it("removes sandwiched hardBreak nodes cleanly when rejecting or accepting an existing inline suggestion", () => {
    const insMark = docSchema.marks[SUGGESTION_INSERT_MARK].create(
      mkAttrs("sug_1"),
    );
    const delMark = docSchema.marks[SUGGESTION_DELETE_MARK].create(
      mkAttrs("sug_2"),
    );
    const expected = docSchema.node("doc", null, [
      docSchema.node("paragraph", null, [docSchema.text("Ship it.")]),
    ]);

    const insertDoc = docSchema.node("doc", null, [
      docSchema.node("paragraph", null, [
        docSchema.text("Ship"),
        docSchema.text(" line one", [insMark]),
        docSchema.node("hardBreak"),
        docSchema.text("line two", [insMark]),
        docSchema.text(" it."),
      ]),
    ]);
    const rejectTr = EditorState.create({ doc: insertDoc }).tr;
    expect(applyRejectSuggestion(rejectTr, "sug_1")).toBe(true);
    expect(rejectTr.doc.eq(expected)).toBe(true);
    let rejectHardBreaks = 0;
    rejectTr.doc.descendants((node) => {
      if (node.type.name === "hardBreak") rejectHardBreaks++;
      return true;
    });
    expect(rejectHardBreaks).toBe(0);

    const deleteDoc = docSchema.node("doc", null, [
      docSchema.node("paragraph", null, [
        docSchema.text("Ship"),
        docSchema.text(" line one", [delMark]),
        docSchema.node("hardBreak"),
        docSchema.text("line two", [delMark]),
        docSchema.text(" it."),
      ]),
    ]);
    const acceptTr = EditorState.create({ doc: deleteDoc }).tr;
    expect(applyAcceptSuggestion(acceptTr, "sug_2")).toBe(true);
    expect(acceptTr.doc.eq(expected)).toBe(true);
    let acceptHardBreaks = 0;
    acceptTr.doc.descendants((node) => {
      if (node.type.name === "hardBreak") acceptHardBreaks++;
      return true;
    });
    expect(acceptHardBreaks).toBe(0);
  });
});

describe("validateCommenterDocChange (server Commenter ACL)", () => {
  const base = para(
    { type: "text", text: "Hello " },
    { type: "text", text: "world", marks: [{ type: "bold" }] },
    { type: "text", text: " today." },
  );

  it("allows adding own suggestionInsert and suggestionDelete marks", () => {
    const after = para(
      {
        type: "text",
        text: "Hello",
        marks: [
          {
            type: SUGGESTION_DELETE_MARK,
            attrs: mkAttrs("s1", "commenter-1", "Sam"),
          },
        ],
      },
      {
        type: "text",
        text: "Hi",
        marks: [
          {
            type: SUGGESTION_INSERT_MARK,
            attrs: mkAttrs("s1", "commenter-1", "Sam"),
          },
        ],
      },
      { type: "text", text: " " },
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );

    expect(validateCommenterDocChange(base, after, "commenter-1")).toEqual({
      ok: true,
    });
  });

  it("allows commenter to withdraw their own suggestion", () => {
    const withOwn = para(
      {
        type: "text",
        text: "Hello",
        marks: [
          {
            type: SUGGESTION_DELETE_MARK,
            attrs: mkAttrs("s1", "commenter-1", "Sam"),
          },
        ],
      },
      {
        type: "text",
        text: "Hi",
        marks: [
          {
            type: SUGGESTION_INSERT_MARK,
            attrs: mkAttrs("s1", "commenter-1", "Sam"),
          },
        ],
      },
      { type: "text", text: " " },
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );
    expect(validateCommenterDocChange(withOwn, base, "commenter-1")).toEqual({
      ok: true,
    });
  });

  it("rejects direct edit of committed prose (without suggestionInsert)", () => {
    const after = para(
      { type: "text", text: "Sneaky Hello " },
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );
    expect(validateCommenterDocChange(base, after, "commenter-1").ok).toBe(
      false,
    );
  });

  it("rejects silent deletion of committed prose", () => {
    const after = para(
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );
    expect(validateCommenterDocChange(base, after, "commenter-1").ok).toBe(
      false,
    );
  });

  it("rejects formatting changes on committed prose", () => {
    const after = para(
      { type: "text", text: "Hello ", marks: [{ type: "italic" }] },
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );
    expect(validateCommenterDocChange(base, after, "commenter-1").ok).toBe(
      false,
    );
  });

  it("rejects spoofing another authorId", () => {
    const after = para(
      {
        type: "text",
        text: "Spoof ",
        marks: [
          {
            type: SUGGESTION_INSERT_MARK,
            attrs: mkAttrs("s1", "owner-999", "Owner"),
          },
        ],
      },
      { type: "text", text: "Hello " },
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );
    expect(validateCommenterDocChange(base, after, "commenter-1").ok).toBe(
      false,
    );
  });

  it("rejects spoofing authorKind='agent' for a human commenter", () => {
    const after = para(
      {
        type: "text",
        text: "Agent ",
        marks: [
          {
            type: SUGGESTION_INSERT_MARK,
            attrs: mkAttrs("s1", "commenter-1", "Sam", "agent"),
          },
        ],
      },
      { type: "text", text: "Hello " },
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );
    expect(
      validateCommenterDocChange(base, after, "commenter-1", "user"),
    ).toEqual({ ok: false, reason: "author_kind_mismatch" });
  });

  it("rejects accepting or rejecting another author's suggestion", () => {
    const withOther = para(
      {
        type: "text",
        text: "Hello",
        marks: [
          {
            type: SUGGESTION_DELETE_MARK,
            attrs: mkAttrs("s-other", "editor-2", "Bob"),
          },
        ],
      },
      {
        type: "text",
        text: "Hey",
        marks: [
          {
            type: SUGGESTION_INSERT_MARK,
            attrs: mkAttrs("s-other", "editor-2", "Bob"),
          },
        ],
      },
      { type: "text", text: " " },
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );
    const forgedAccept = para(
      { type: "text", text: "Hey " },
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );
    expect(
      validateCommenterDocChange(withOther, forgedAccept, "commenter-1").ok,
    ).toBe(false);
    expect(validateCommenterDocChange(withOther, base, "commenter-1").ok).toBe(
      false,
    );
  });

  it("rejects accepting own suggestion (committing own insert or deleting own delete)", () => {
    const withOwn = para(
      {
        type: "text",
        text: "Hello",
        marks: [
          {
            type: SUGGESTION_DELETE_MARK,
            attrs: mkAttrs("s-own", "commenter-1", "Sam"),
          },
        ],
      },
      {
        type: "text",
        text: "Hey",
        marks: [
          {
            type: SUGGESTION_INSERT_MARK,
            attrs: mkAttrs("s-own", "commenter-1", "Sam"),
          },
        ],
      },
      { type: "text", text: " " },
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );
    const forgedAccept = para(
      { type: "text", text: "Hey " },
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );
    expect(
      validateCommenterDocChange(withOwn, forgedAccept, "commenter-1").ok,
    ).toBe(false);
  });

  it("rejects Commenter B colliding with Commenter A's existing suggestionId", () => {
    const withA = para(
      {
        type: "text",
        text: "Note ",
        marks: [
          {
            type: SUGGESTION_INSERT_MARK,
            attrs: mkAttrs("sug-a", "commenter-a", "Alice"),
          },
        ],
      },
      { type: "text", text: "Hello " },
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );
    const withCollision = para(
      {
        type: "text",
        text: "Note ",
        marks: [
          {
            type: SUGGESTION_INSERT_MARK,
            attrs: mkAttrs("sug-a", "commenter-a", "Alice"),
          },
        ],
      },
      {
        type: "text",
        text: "Hijack ",
        marks: [
          {
            type: SUGGESTION_INSERT_MARK,
            attrs: mkAttrs("sug-a", "commenter-b", "Bob"),
          },
        ],
      },
      { type: "text", text: "Hello " },
      { type: "text", text: "world", marks: [{ type: "bold" }] },
      { type: "text", text: " today." },
    );
    expect(
      validateCommenterDocChange(withA, withCollision, "commenter-b", "user"),
    ).toEqual({ ok: false, reason: "suggestion_id_collision" });
  });

  it("rejects block structure mutations (splitting paragraphs)", () => {
    const split = docSchema.nodeFromJSON({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Hello " }] },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "world", marks: [{ type: "bold" }] },
            { type: "text", text: " today." },
          ],
        },
      ],
    });
    expect(validateCommenterDocChange(base, split, "commenter-1").ok).toBe(
      false,
    );
  });
});
