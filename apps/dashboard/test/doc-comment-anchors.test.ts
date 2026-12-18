import {
  docToYXmlFragment,
  markdownToDoc,
  resolvePosition,
} from "@oa/doc-schema";
import type { CommentThread } from "@oa/shared";
import { EditorState } from "@tiptap/pm/state";
import type { DecorationSet, EditorView } from "@tiptap/pm/view";
import { describe, expect, it, vi } from "vitest";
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

function mountAnchorPlugin(
  pmDoc: ReturnType<typeof markdownToDoc>["doc"],
  plugin: ReturnType<typeof createCommentAnchorsPlugin>,
) {
  let pluginView: ReturnType<NonNullable<typeof plugin.spec.view>> | undefined;
  const view = {
    state: EditorState.create({ doc: pmDoc, plugins: [plugin] }),
    dispatch(tr: Parameters<EditorState["apply"]>[0]) {
      const previous = this.state;
      this.state = this.state.apply(tr);
      pluginView?.update?.(this as unknown as EditorView, previous);
    },
  };
  pluginView = plugin.spec.view?.(view as unknown as EditorView);
  return {
    view,
    decorations: () =>
      plugin.props.decorations!.call(plugin, view.state) as DecorationSet,
    destroy: () => pluginView?.destroy?.(),
  };
}

function anchorThreads(n: number): CommentThread[] {
  return Array.from({ length: n }, (_, i) => ({
    id: String(i),
    status: "open",
    anchor: { kind: "text", exact: "target", prefix: "", suffix: "" },
    comments: [],
  })) as unknown as CommentThread[];
}

it("maps 100 large-doc thread ranges without repeated quote scans", () => {
  vi.useFakeTimers();
  const { pmDoc, ydoc } = makeDocPair("repeated target ".repeat(12000));
  const work: { flattened: number; resolved: number; mapped: number }[] = [];
  let threads = anchorThreads(100);
  const plugin = createCommentAnchorsPlugin(() => ({
    ydoc,
    threads,
    selectedThreadId: null,
    draftAnchor: null,
    onWork: (w) => work.push(w),
  }));
  const mounted = mountAnchorPlugin(pmDoc, plugin);
  try {
    vi.runAllTimers();
    expect(work.reduce((n, w) => n + w.flattened, 0)).toBe(1);
    expect(work.reduce((n, w) => n + w.resolved, 0)).toBe(100);
    expect(work.every((w) => w.resolved <= 32)).toBe(true);
    work.length = 0;
    mounted.view.dispatch(
      mounted.view.state.tr.insertText("Remote prefix ", 1),
    );
    expect(work).toEqual([{ flattened: 0, resolved: 0, mapped: 100 }]);
    expect(mounted.decorations().find()).toHaveLength(100);
    work.length = 0;
    threads = threads.map((thread) => ({
      ...thread,
      anchor: { ...thread.anchor },
    }));
    mounted.view.dispatch(
      mounted.view.state.tr.setMeta(COMMENT_ANCHORS_KEY, true),
    );
    expect(work).toEqual([{ flattened: 0, resolved: 0, mapped: 100 }]);
  } finally {
    mounted.destroy();
    ydoc.destroy();
    vi.useRealTimers();
  }
});

it("eventually shows all 150 legal anchors while idle without another edit", () => {
  vi.useFakeTimers();
  const { pmDoc, ydoc } = makeDocPair("A target paragraph.");
  const threads = anchorThreads(150);
  const mounted = mountAnchorPlugin(
    pmDoc,
    createCommentAnchorsPlugin(() => ({
      ydoc,
      threads,
      selectedThreadId: null,
      draftAnchor: null,
    })),
  );
  try {
    vi.runAllTimers();
    expect(mounted.decorations().find()).toHaveLength(150);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    mounted.destroy();
    ydoc.destroy();
    vi.useRealTimers();
  }
});

it("prioritizes selection and draft while eventually resolving the product's full 500 threads", () => {
  vi.useFakeTimers();
  const { pmDoc, ydoc } = makeDocPair("A target paragraph.");
  const threads = anchorThreads(500);
  const work: { flattened: number; resolved: number; mapped: number }[] = [];
  const mounted = mountAnchorPlugin(
    pmDoc,
    createCommentAnchorsPlugin(() => ({
      ydoc,
      threads,
      selectedThreadId: "499",
      draftAnchor: { kind: "text", exact: "target", prefix: "", suffix: "" },
      onWork: (w) => work.push(w),
    })),
  );
  try {
    const first = mounted.decorations().find();
    expect(first.some((d) => d.spec.threadId === "499")).toBe(true);
    expect(first.some((d) => d.spec.threadId === null)).toBe(true);
    vi.runAllTimers();
    expect(mounted.decorations().find()).toHaveLength(501);
    expect(work.every((w) => w.resolved <= 32)).toBe(true);
    expect(work.reduce((n, w) => n + w.flattened, 0)).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    mounted.destroy();
    ydoc.destroy();
    vi.useRealTimers();
  }
});

it("cancels stale chunks on remote/config changes and cancels remaining work on unmount", () => {
  vi.useFakeTimers();
  const { pmDoc, ydoc } = makeDocPair("A target paragraph.");
  let threads = anchorThreads(500);
  const mounted = mountAnchorPlugin(
    pmDoc,
    createCommentAnchorsPlugin(() => ({
      ydoc,
      threads,
      selectedThreadId: null,
      draftAnchor: null,
    })),
  );
  try {
    mounted.view.dispatch(mounted.view.state.tr.insertText("prefix ", 1));
    threads = threads.slice(0, 10);
    mounted.view.dispatch(
      mounted.view.state.tr.setMeta(COMMENT_ANCHORS_KEY, true),
    );
    vi.runAllTimers();
    expect(mounted.decorations().find()).toHaveLength(10);
    expect(
      mounted
        .decorations()
        .find()
        .every((d) => d.from > 7),
    ).toBe(true);
    threads = anchorThreads(500);
    mounted.view.dispatch(
      mounted.view.state.tr.setMeta(COMMENT_ANCHORS_KEY, true),
    );
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    mounted.destroy();
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
  } finally {
    mounted.destroy();
    ydoc.destroy();
    vi.useRealTimers();
  }
});

it("rejects unrelated ranges and never creates attacker-named roots", () => {
  const { pmDoc, ydoc } = makeDocPair("Alpha target omega.");
  const original = buildDocAnchor(pmDoc, ydoc, 1, 19)!;
  expect(
    resolveDocAnchor(pmDoc, ydoc, { ...original, exact: "target" }),
  ).toEqual({ from: 7, to: 13 });
  const name = btoa(
    String.fromCharCode(
      ...Y.encodeRelativePosition(
        new Y.RelativePosition(null, "foreign", null, 0),
      ),
    ),
  );
  expect(
    resolveDocAnchor(pmDoc, ydoc, {
      ...original,
      exact: "missing",
      yjs: { from: name, to: name },
    }),
  ).toBeNull();
  expect(ydoc.share.has("foreign")).toBe(false);
});

it("does not flatten orphan text in the keystroke transaction", () => {
  const { pmDoc, ydoc } = makeDocPair("An edited paragraph.");
  const work = vi.fn();
  const plugin = createCommentAnchorsPlugin(() => ({
    ydoc,
    selectedThreadId: null,
    draftAnchor: null,
    onWork: work,
    threads: [
      {
        id: "old",
        status: "open",
        comments: [],
        anchor: { kind: "text", exact: "gone", prefix: "", suffix: "" },
      } as unknown as CommentThread,
    ],
  }));
  const state = EditorState.create({ doc: pmDoc, plugins: [plugin] });
  work.mockClear();
  state.apply(state.tr.insertText("!", 3));
  expect(work).toHaveBeenCalledExactlyOnceWith({
    flattened: 0,
    resolved: 0,
    mapped: 0,
  });
});

it("maps server append boundaries without accepting named comment roots", () => {
  const { pmDoc, ydoc, frag } = makeDocPair("First\n\nSecond");
  const end = Y.createRelativePositionFromTypeIndex(frag, 2);
  const start = Y.createRelativePositionFromTypeIndex(frag, 1);
  expect(resolvePosition(pmDoc, ydoc, frag, end)).toBeNull();
  expect(resolvePosition(pmDoc, ydoc, frag, start, true)).toBe(
    pmDoc.firstChild?.nodeSize,
  );
  expect(resolvePosition(pmDoc, ydoc, frag, end, true)).toBe(
    pmDoc.content.size,
  );
});
