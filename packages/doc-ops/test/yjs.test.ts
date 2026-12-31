import {
  docFragment,
  docSchema,
  docToYXmlFragment,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyDocOps,
  hasPendingDocUpdates,
  MAX_DOC_BYTES,
  readDoc,
} from "../src/index.ts";
import { connect, ydocOf } from "./helpers.ts";

// The Y.XmlText inside the index-th top-level block.
function blockText(ydoc: Y.Doc, index: number): Y.XmlText {
  const el = docFragment(ydoc).get(index) as Y.XmlElement;
  return el.get(0) as Y.XmlText;
}

describe("read_doc", () => {
  it("returns the live doc as Markdown", () => {
    const ydoc = ydocOf("# Plan\n\n- [x] **ship** it\n");
    expect(readDoc(ydoc)).toBe("# Plan\n\n- [x] **ship** it\n");
  });

  it("an empty doc reads as empty Markdown", () => {
    expect(readDoc(new Y.Doc())).toBe("");
  });

  it("follows edits", () => {
    const ydoc = ydocOf("Hello\n");
    blockText(ydoc, 0).insert(5, " world");
    expect(readDoc(ydoc)).toBe("Hello world\n");
  });
});

describe("edit_doc on a Y.Doc", () => {
  it("applies every op in one transaction with the given origin", () => {
    const ydoc = ydocOf("one two three\n");
    const origins: unknown[] = [];
    ydoc.on("afterTransaction", (t: Y.Transaction) => origins.push(t.origin));
    const result = applyDocOps(
      ydoc,
      [
        { op: "replace", quote: "one", with: "1" },
        { op: "format", quote: "two", mark: "bold" },
        { op: "insert", at: "end", markdown: "## Next" },
      ],
      { origin: "agent" },
    );
    expect(result).toMatchObject({ ok: true, applied: 3, changes: [] });
    if (result.ok) expect(result.changedRange).toEqual({ from: 1, to: 19 });
    expect(origins).toEqual(["agent"]);
    expect(readDoc(ydoc)).toBe("1 **two** three\n\n## Next\n");
  });

  it("a failing op applies nothing", () => {
    const ydoc = ydocOf("one two\n");
    const before = Y.encodeStateVector(ydoc);
    let updates = 0;
    ydoc.on("update", () => updates++);
    const result = applyDocOps(ydoc, [
      { op: "replace", quote: "one", with: "1" },
      { op: "delete", quote: "missing" },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("quote_not_found");
      expect(result.error.opIndex).toBe(1);
    }
    expect(updates).toBe(0);
    expect(Y.encodeStateVector(ydoc)).toEqual(before);
    expect(readDoc(ydoc)).toBe("one two\n");
  });

  it("touches only what changed: other blocks keep their Yjs identity", () => {
    const ydoc = ydocOf("First\n\nSecond\n\nThird\n");
    const second = docFragment(ydoc).get(1);
    const third = docFragment(ydoc).get(2);
    applyDocOps(ydoc, [{ op: "replace", quote: "First", with: "1st" }]);
    expect(docFragment(ydoc).get(1)).toBe(second);
    expect(docFragment(ydoc).get(2)).toBe(third);
  });

  it("an edit to an empty doc fills it", () => {
    const ydoc = new Y.Doc();
    const result = applyDocOps(ydoc, [
      { op: "insert", at: "start", markdown: "# Title\n\nBody" },
    ]);
    expect(result.ok).toBe(true);
    expect(readDoc(ydoc)).toBe("# Title\n\nBody\n");
  });
});

describe("an agent and a person", () => {
  it("a person's edit before the agent's op wins: the agent gets quote_not_found", () => {
    const room = ydocOf("The quick brown fox jumps.\n\nSecond line.\n");
    const person = new Y.Doc();
    connect(room, person);
    // The agent reads the doc.
    expect(readDoc(room)).toContain("quick brown fox");
    // The person changes the sentence before the agent's op arrives.
    const text = blockText(person, 0);
    text.delete(10, 5);
    text.insert(10, "red");
    expect(readDoc(room)).toBe("The quick red fox jumps.\n\nSecond line.\n");
    const result = applyDocOps(room, [
      { op: "replace", quote: "quick brown fox", with: "slow dog" },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("quote_not_found");
      expect(result.error.closest).toContain("quick red fox");
    }
    // Nothing changed: the person's text stands on both sides.
    expect(readDoc(room)).toBe("The quick red fox jumps.\n\nSecond line.\n");
    expect(readDoc(person)).toBe(readDoc(room));
  });

  it("the agent retries with the closest text and both edits stand", () => {
    const room = ydocOf("The quick brown fox.\n");
    const person = new Y.Doc();
    connect(room, person);
    const text = blockText(person, 0);
    text.delete(10, 5);
    text.insert(10, "red");
    const first = applyDocOps(room, [
      { op: "format", quote: "quick brown fox", mark: "bold" },
    ]);
    expect(first.ok).toBe(false);
    const closest = first.ok ? "" : (first.error.closest ?? "");
    const retry = applyDocOps(room, [
      { op: "format", quote: closest, mark: "bold" },
    ]);
    expect(retry.ok).toBe(true);
    expect(readDoc(person)).toBe("The **quick red fox.**\n");
  });

  it("an edit elsewhere in the same block does not block the agent", () => {
    const room = ydocOf("Alpha beta gamma.\n");
    const person = new Y.Doc();
    connect(room, person);
    blockText(person, 0).insert(0, "Hey. ");
    const result = applyDocOps(room, [
      { op: "replace", quote: "gamma", with: "delta" },
    ]);
    expect(result.ok).toBe(true);
    expect(readDoc(person)).toBe("Hey. Alpha beta delta.\n");
  });

  it("concurrent edits to different blocks both survive the merge", () => {
    const room = ydocOf("Agent block.\n\nPerson block.\n");
    const person = new Y.Doc();
    Y.applyUpdate(person, Y.encodeStateAsUpdate(room));
    // Both edit before either sees the other's change.
    blockText(person, 1).insert(13, " Typed offline.");
    const result = applyDocOps(room, [
      { op: "replace", quote: "Agent block.", with: "Agent **edit**." },
    ]);
    expect(result.ok).toBe(true);
    Y.applyUpdate(person, Y.encodeStateAsUpdate(room));
    Y.applyUpdate(room, Y.encodeStateAsUpdate(person));
    const merged = "Agent **edit**.\n\nPerson block. Typed offline.\n";
    expect(readDoc(room)).toBe(merged);
    expect(readDoc(person)).toBe(merged);
  });

  it("concurrent typing in the same block keeps the person's characters", () => {
    const room = ydocOf("one two three\n");
    const person = new Y.Doc();
    Y.applyUpdate(person, Y.encodeStateAsUpdate(room));
    blockText(person, 0).insert(13, " four");
    applyDocOps(room, [{ op: "replace", quote: "one", with: "zero" }]);
    Y.applyUpdate(person, Y.encodeStateAsUpdate(room));
    Y.applyUpdate(room, Y.encodeStateAsUpdate(person));
    expect(readDoc(room)).toBe("zero two three four\n");
    expect(readDoc(person)).toBe(readDoc(room));
  });
});

describe("doc_too_large", () => {
  it("refuses an edit to a doc over the limit, naming it", () => {
    const ydoc = ydocOf(`${"word ".repeat(200)}\n`);
    const size = Y.encodeStateAsUpdate(ydoc).byteLength;
    const result = applyDocOps(
      ydoc,
      [{ op: "insert", at: "end", markdown: "x" }],
      { maxBytes: size - 1 },
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: "doc_too_large", limitBytes: size - 1, sizeBytes: size },
    });
    expect(result.ok || result.error.message).toMatch(/limit/);
  });

  it("refuses an edit that would grow the doc past the limit", () => {
    const ydoc = ydocOf("small\n");
    const size = Y.encodeStateAsUpdate(ydoc).byteLength;
    const before = readDoc(ydoc);
    const result = applyDocOps(
      ydoc,
      [{ op: "insert", at: "end", markdown: "y".repeat(500) }],
      { maxBytes: size + 100 },
    );
    expect(result.ok || result.error.code).toBe("doc_too_large");
    expect(readDoc(ydoc)).toBe(before);
  });

  it("defaults to about 2 MB", () => {
    expect(MAX_DOC_BYTES).toBe(2 * 1024 * 1024);
  });
});

describe("measured byte cap", () => {
  it("rejects a character shrink that expands link attributes without mutating", () => {
    const doc = ydocOf("abcdefghij\n");
    const before = Y.encodeStateAsUpdate(doc);
    for (let i = 0; i < 3; i++) {
      const result = applyDocOps(
        doc,
        [
          {
            op: "replace",
            quote: "abcdefghij",
            with: `[abcdefghi](https://example.com/${"x".repeat(10000)})`,
          },
        ],
        { maxBytes: before.length - 1 },
      );
      expect(result.ok).toBe(false);
      expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    }
  });
});

it("rejects pending agent state atomically and accepts it after its predecessor arrives", () => {
  const doc = ydocOf("Ready paragraph.\n");
  expect(doc.store.pendingDs).toBeNull();
  expect(doc.store.pendingStructs).toBeNull();
  expect(hasPendingDocUpdates(doc)).toBe(false);
  const remote = new Y.Doc();
  remote.getText("aux").insert(0, "a");
  const vector = Y.encodeStateVector(remote);
  remote.getText("aux").insert(1, "b");
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote, vector));
  const before = Y.encodeStateAsUpdate(doc);
  expect(hasPendingDocUpdates(doc)).toBe(true);
  expect(
    applyDocOps(doc, [{ op: "replace", quote: "Ready", with: "Updated" }]),
  ).toMatchObject({ ok: false, error: { code: "doc_not_ready" } });
  expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
  expect(hasPendingDocUpdates(doc)).toBe(false);
  expect(
    applyDocOps(doc, [{ op: "replace", quote: "Ready", with: "Updated" }]).ok,
  ).toBe(true);
  doc.destroy();
  remote.destroy();
});

it("recognizes pending deletes and normal empty V2 update representations", () => {
  const doc = new Y.Doc();
  const remote = new Y.Doc();
  remote.getText("aux").insert(0, "a");
  const vector = Y.encodeStateVector(remote);
  remote.getText("aux").delete(0, 1);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote, vector));
  expect(hasPendingDocUpdates(doc)).toBe(true);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
  expect(hasPendingDocUpdates(doc)).toBe(false);
  const empty = new Y.Doc();
  doc.store.pendingDs = Y.encodeStateAsUpdateV2(empty);
  expect(hasPendingDocUpdates(doc)).toBe(false);
  doc.store.pendingDs = null;
  doc.destroy();
  remote.destroy();
  empty.destroy();
});

describe("empty tables in Yjs round-trip (#6150)", () => {
  function emptyTableDoc(includeSurrounding = true): Y.Doc {
    const { doc, paragraph, table, tableRow, tableHeader, tableCell } =
      docSchema.nodes;
    const emptyTable = table.create(null, [
      tableRow.create(null, [
        tableHeader.create(null, [paragraph.create()]),
        tableHeader.create(null, [paragraph.create()]),
        tableHeader.create(null, [paragraph.create()]),
      ]),
      tableRow.create(null, [
        tableCell.create(null, [paragraph.create()]),
        tableCell.create(null, [paragraph.create()]),
        tableCell.create(null, [paragraph.create()]),
      ]),
    ]);
    const blocks = includeSurrounding
      ? [
          paragraph.create(null, docSchema.text("Top")),
          emptyTable,
          paragraph.create(null, docSchema.text("Bottom")),
        ]
      : [emptyTable];
    const ydoc = new Y.Doc();
    docToYXmlFragment(doc.create(null, blocks), docFragment(ydoc));
    return ydoc;
  }

  it("reads empty tables as GFM Markdown and deletes/replaces them cleanly in Yjs", () => {
    const ydoc = emptyTableDoc(true);
    expect(readDoc(ydoc)).toBe(
      "Top\n\n|  |  |  |\n| --- | --- | --- |\n|  |  |  |\n\nBottom\n",
    );

    const replaced = applyDocOps(ydoc, [
      {
        op: "replace",
        tableIndex: 0,
        with: "| Col A | Col B |\n| --- | --- |\n| 1 | 2 |",
      },
    ]);
    expect(replaced.ok).toBe(true);
    expect(readDoc(ydoc)).toBe(
      "Top\n\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n\nBottom\n",
    );

    const deleted = applyDocOps(ydoc, [{ op: "delete", tableIndex: 0 }]);
    expect(deleted.ok).toBe(true);
    expect(readDoc(ydoc)).toBe("Top\n\nBottom\n");
    ydoc.destroy();
  });

  it("deletes the sole empty table in a Y.Doc leaving a valid ProseMirror doc", () => {
    const ydoc = emptyTableDoc(false);
    expect(readDoc(ydoc)).toBe("|  |  |  |\n| --- | --- | --- |\n|  |  |  |\n");
    const deleted = applyDocOps(ydoc, [{ op: "delete", tableIndex: 0 }]);
    expect(deleted.ok).toBe(true);
    const pm = yXmlFragmentToDoc(docFragment(ydoc));
    expect(() => pm.check()).not.toThrow();
    expect(pm.childCount).toBe(1);
    expect(pm.firstChild?.type.name).toBe("paragraph");
    expect(readDoc(ydoc)).toBe("");
    ydoc.destroy();
  });
});
