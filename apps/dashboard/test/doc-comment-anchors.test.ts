import { docToYXmlFragment, markdownToDoc } from "@oa/doc-schema";
import type { CommentThread } from "@oa/shared";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  buildDocAnchor,
  COMMENT_ANCHORS_KEY,
  createCommentAnchorsPlugin,
  resolveDocAnchor,
  threadHasOpenAsk,
} from "../src/viewer/doc/commentAnchors";

function makeDocPair(md: string) {
  const pmDoc = markdownToDoc(md).doc;
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment("default");
  docToYXmlFragment(pmDoc, frag);
  return { pmDoc, ydoc, frag };
}

describe("doc comment anchors (#2535)", () => {
  it("builds a SelectionAnchor with Yjs RelativePosition and exact/prefix/suffix", () => {
    const { pmDoc, ydoc } = makeDocPair("Hello world, this is a live doc.");
    // Paragraph starts at pos 1 ("Hello world, this is a live doc.").
    const start = 1 + "Hello ".length;
    const end = start + "world".length;
    const anchor = buildDocAnchor(pmDoc, ydoc, start, end);
    expect(anchor).not.toBeNull();
    expect(anchor?.kind).toBe("text");
    expect(anchor?.exact).toBe("world");
    expect(anchor?.prefix).toBe("Hello ");
    expect(anchor?.suffix).toContain(", this is a live doc.");
    expect(anchor?.yjs?.from).toBeTruthy();
    expect(anchor?.yjs?.to).toBeTruthy();

    const resolved = resolveDocAnchor(pmDoc, ydoc, anchor!);
    expect(resolved).toEqual({ from: start, to: end });
  });

  it("tracks anchor position across concurrent insertions before the selection", () => {
    const { pmDoc, ydoc, frag } = makeDocPair("Alpha target omega.");
    const start = 1 + "Alpha ".length;
    const end = start + "target".length;
    const anchor = buildDocAnchor(pmDoc, ydoc, start, end)!;
    expect(anchor.yjs).toBeDefined();

    // Simulate a concurrent edit prepending "PREFIX " to the same Y.XmlText.
    const yPara = frag.get(0) as Y.XmlElement;
    const yText = yPara.get(0) as Y.XmlText;
    yText.insert(0, "PREFIX ");
    const updatedPmDoc = markdownToDoc("PREFIX Alpha target omega.").doc;

    const resolved = resolveDocAnchor(updatedPmDoc, ydoc, anchor);
    expect(resolved).toEqual({
      from: start + "PREFIX ".length,
      to: end + "PREFIX ".length,
    });
    expect(updatedPmDoc.textBetween(resolved!.from, resolved!.to, "\n")).toBe(
      "target",
    );
  });

  it("falls back to exact/prefix/suffix quote matching when yjs is absent (e.g. agent comments)", () => {
    const { pmDoc, ydoc } = makeDocPair("First foo here.\n\nSecond foo there.");
    const resolved = resolveDocAnchor(pmDoc, ydoc, {
      exact: "foo",
      prefix: "Second ",
      suffix: " there.",
    });
    expect(resolved).not.toBeNull();
    expect(pmDoc.textBetween(resolved!.from, resolved!.to, "\n")).toBe("foo");
    // Must pick the second occurrence, not the first.
    const firstIdx = pmDoc.textContent.indexOf("foo");
    expect(resolved!.from).toBeGreaterThan(firstIdx + 5);
  });

  it("detects open unanswered asks on a thread", () => {
    const base = {
      id: "t1",
      version: 1,
      status: "open",
      anchor: { kind: "text", version: 1, exact: "x", prefix: "", suffix: "" },
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-11-30T00:00:00Z",
      comments: [
        {
          id: "c1",
          body: "Pick one?",
          author: { kind: "agent", name: "Bot" },
          createdAt: "2026-11-30T00:00:00Z",
          ask: {
            question: "Pick one?",
            options: [{ id: "o1", label: "Yes" }],
            withdrawn: false,
          },
        },
      ],
    } as unknown as CommentThread;
    expect(threadHasOpenAsk(base)).toBe(true);
    const answered = {
      ...base,
      comments: [
        {
          ...base.comments[0],
          ask: {
            ...base.comments[0].ask!,
            answer: { optionId: "o1" },
          },
        },
      ],
    } as unknown as CommentThread;
    expect(threadHasOpenAsk(answered)).toBe(false);
  });
});

it("maps 100 large-doc thread ranges without repeated quote scans", () => {
  const { pmDoc, ydoc } = makeDocPair("repeated target ".repeat(12000));
  const work: { flattened: number; resolved: number; mapped: number }[] = [];
  const threads = Array.from({ length: 100 }, (_, i) => ({
    id: String(i),
    status: "open",
    anchor: { kind: "text", exact: "target", prefix: "", suffix: "" },
    comments: [],
  })) as unknown as CommentThread[];
  const plugin = createCommentAnchorsPlugin(() => ({
    ydoc,
    threads,
    selectedThreadId: null,
    draftAnchor: null,
    onWork: (w) => work.push(w),
  }));
  let state = EditorState.create({ doc: pmDoc, plugins: [plugin] });
  expect(work[0]).toEqual({ flattened: 1, resolved: 100, mapped: 0 });
  state = state.apply(state.tr.insertText("Remote-like prefix ", 1));
  expect(work[1]).toEqual({ flattened: 0, resolved: 0, mapped: 100 });
  expect(COMMENT_ANCHORS_KEY.getState(state).find()).toHaveLength(100);
});
