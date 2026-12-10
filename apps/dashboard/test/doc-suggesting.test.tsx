import {
  docFragment,
  docToMarkdown,
  SUGGESTION_DELETE_MARK,
  SUGGESTION_INSERT_MARK,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { COMMENT_STATUS_CHANGED_HEADER, type CommentThread } from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Editor, Extension } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { Plugin } from "@tiptap/pm/state";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { api as apiClient } from "../src/api/client";
import { useSetThreadStatus } from "../src/api/comments";
import { CommentsBody } from "../src/viewer/comments/CommentsBody";
import { SuggestionCard } from "../src/viewer/comments/SuggestionCards";
import {
  type CommentsApi,
  CommentsProvider,
} from "../src/viewer/comments/useComments";
import { DocEditor } from "../src/viewer/doc/DocEditor";
import { DocModeSwitcher } from "../src/viewer/doc/DocModeSwitcher";
import {
  type DocSuggestionsContextValue,
  DocSuggestionsProvider,
} from "../src/viewer/doc/DocSuggestionsContext";
import { contentExtensions } from "../src/viewer/doc/extensions";
import {
  acceptSuggestion,
  createSuggestingExtension,
  type DocMode,
  extractSuggestions,
  rejectSuggestion,
  type SuggestingRuntimeState,
  undoSuggestionResolution,
} from "../src/viewer/doc/suggestions";
import { fakeProviders } from "./doc-fake-provider";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const noRects = () => Object.assign([], { item: () => null });
Range.prototype.getClientRects ??= noRects as never;
Range.prototype.getBoundingClientRect ??= (() =>
  new DOMRect(0, 0, 0, 0)) as never;

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
});

function createSuggestEditor(
  initialHtml = "<p>Hello world</p>",
  initialMode: DocMode = "suggesting",
  author = {
    authorId: "user-1",
    authorName: "Alice",
    authorKind: "user" as const,
  },
) {
  const ydoc = new Y.Doc();
  const stateRef: { current: SuggestingRuntimeState } = {
    current: { mode: initialMode, author },
  };
  const editor = new Editor({
    extensions: [
      ...contentExtensions(),
      Collaboration.configure({ document: ydoc, field: "default" }),
      createSuggestingExtension(() => stateRef.current),
    ],
  });
  editors.push(editor);
  // Seed initial committed content in editing mode, then switch to requested mode.
  stateRef.current = { mode: "editing", author };
  editor.commands.setContent(initialHtml);
  stateRef.current = { mode: initialMode, author };
  return { editor, ydoc, stateRef };
}

function typeText(editor: Editor, from: number, to: number, text: string) {
  editor.commands.setTextSelection({ from, to });
  let handled = false;
  editor.view.someProp("handleTextInput", (fn) => {
    if (fn(editor.view, from, to, text, () => editor.state.tr)) {
      handled = true;
      return true;
    }
    return false;
  });
  return handled;
}

function pressKey(editor: Editor, key: string) {
  const ev = new KeyboardEvent("keydown", { key, cancelable: true });
  let handled = false;
  editor.view.someProp("handleKeyDown", (fn) => {
    if (fn(editor.view, ev)) {
      handled = true;
      return true;
    }
    return false;
  });
  return handled;
}

describe("Suggesting mode extension (Tiptap / Yjs)", () => {
  it("marks typed text with suggestionInsert and merges adjacent typing under one suggestionId", () => {
    const { editor, ydoc } = createSuggestEditor("<p>Hello world</p>");
    expect(typeText(editor, 6, 6, " brave")).toBe(true);
    // Caret is now at 12; typing right after reuses the same suggestionId.
    const pos = editor.state.selection.from;
    expect(typeText(editor, pos, pos, " new")).toBe(true);

    const sugs = extractSuggestions(editor.state.doc);
    expect(sugs).toHaveLength(1);
    expect(sugs[0]).toMatchObject({
      authorId: "user-1",
      authorName: "Alice",
      kind: "insert",
      insertedText: " brave new",
      deletedText: "",
    });
    // Synced cleanly inside Y.Doc.
    const yDocRead = yXmlFragmentToDoc(ydoc.getXmlFragment("default"));
    expect(extractSuggestions(yDocRead)).toHaveLength(1);
  });

  it("marks backspaced committed prose with suggestionDelete instead of deleting it", () => {
    const { editor } = createSuggestEditor("<p>Hello world</p>");
    // Place caret after "Hello" (pos 6) and backspace 5 times.
    editor.commands.setTextSelection(6);
    for (let i = 0; i < 5; i++) {
      expect(pressKey(editor, "Backspace")).toBe(true);
    }

    const sugs = extractSuggestions(editor.state.doc);
    expect(sugs).toHaveLength(1);
    expect(sugs[0]).toMatchObject({
      kind: "delete",
      deletedText: "Hello",
      insertedText: "",
    });
    // Committed text is still present in the document, marked as deleted.
    expect(editor.getText()).toBe("Hello world");
  });

  it("groups adjacent delete + insert by the same author into a single Replace suggestion", () => {
    const { editor } = createSuggestEditor("<p>Hello world</p>");
    // Select "Hello" (1..6) and type "Goodbye".
    expect(typeText(editor, 1, 6, "Goodbye")).toBe(true);

    const sugs = extractSuggestions(editor.state.doc);
    expect(sugs).toHaveLength(1);
    expect(sugs[0]).toMatchObject({
      kind: "replace",
      deletedText: "Hello",
      insertedText: "Goodbye",
    });
  });

  it("groups backspace-then-type by the same author into one Replace suggestion", () => {
    const { editor } = createSuggestEditor("<p>Hello world</p>");
    editor.commands.setTextSelection(6);
    for (let i = 0; i < 5; i++) pressKey(editor, "Backspace");
    // Caret is now at 1 (immediately left of suggestionDelete "Hello").
    const pos = editor.state.selection.from;
    typeText(editor, pos, pos, "Hi");

    const sugs = extractSuggestions(editor.state.doc);
    expect(sugs).toHaveLength(1);
    expect(sugs[0]).toMatchObject({
      kind: "replace",
      deletedText: "Hello",
      insertedText: "Hi",
    });
  });

  it("deletes own pending suggestionInsert when backspaced", () => {
    const { editor } = createSuggestEditor("<p>Hello</p>");
    typeText(editor, 6, 6, "!");
    expect(extractSuggestions(editor.state.doc)[0]?.insertedText).toBe("!");
    pressKey(editor, "Backspace");
    expect(extractSuggestions(editor.state.doc)).toEqual([]);
    expect(editor.getText()).toBe("Hello");
  });

  it("Accept commits insertion and removes deletion in one atomic Yjs transaction, and Undo reverses it", () => {
    const { editor, ydoc } = createSuggestEditor("<p>Hello world</p>");
    typeText(editor, 1, 6, "Goodbye");
    const sugId = extractSuggestions(editor.state.doc)[0]?.suggestionId ?? "";
    expect(sugId).toBeTruthy();

    let txCount = 0;
    const onUpdate = () => {
      txCount++;
    };
    ydoc.on("update", onUpdate);
    expect(acceptSuggestion(editor, sugId)).toBe(true);
    ydoc.off("update", onUpdate);

    expect(txCount).toBe(1);
    expect(extractSuggestions(editor.state.doc)).toEqual([]);
    expect(
      docToMarkdown(yXmlFragmentToDoc(ydoc.getXmlFragment("default"))),
    ).toBe("Goodbye world\n");

    // Ctrl/Cmd+Z undo restores the suggestion cleanly.
    expect(editor.commands.undo()).toBe(true);
    const restored = extractSuggestions(editor.state.doc);
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      kind: "replace",
      deletedText: "Hello",
      insertedText: "Goodbye",
    });
  });

  it("Reject removes insertion and unwraps deletion in one atomic Yjs transaction, and Undo reverses it", () => {
    const { editor, ydoc } = createSuggestEditor("<p>Hello world</p>");
    typeText(editor, 1, 6, "Goodbye");
    const sugId = extractSuggestions(editor.state.doc)[0]?.suggestionId ?? "";

    let txCount = 0;
    const onUpdate = () => {
      txCount++;
    };
    ydoc.on("update", onUpdate);
    expect(rejectSuggestion(editor, sugId)).toBe(true);
    ydoc.off("update", onUpdate);

    expect(txCount).toBe(1);
    expect(extractSuggestions(editor.state.doc)).toEqual([]);
    expect(
      docToMarkdown(yXmlFragmentToDoc(ydoc.getXmlFragment("default"))),
    ).toBe("Hello world\n");

    // Undo restores the suggestion.
    expect(editor.commands.undo()).toBe(true);
    expect(extractSuggestions(editor.state.doc)).toHaveLength(1);
  });

  it("undoSuggestionResolution reverts both in-order and out-of-order Accept/Reject atomically", () => {
    const { editor, ydoc } = createSuggestEditor("<p>Alpha and Beta</p>");
    // Suggestion 1: Replace "Alpha" (1..6) with "One"
    typeText(editor, 1, 6, "One");
    const s1 = extractSuggestions(editor.state.doc)[0];
    if (!s1) throw new Error("expected s1");
    // Suggestion 2: Replace "Beta" with "Two"
    const docText = editor.state.doc.textContent;
    const betaOffset = docText.indexOf("Beta") + 1;
    typeText(editor, betaOffset, betaOffset + 4, "Two");
    const allSugs = extractSuggestions(editor.state.doc);
    expect(allSugs).toHaveLength(2);
    const s2 = allSugs[1];
    if (!s2) throw new Error("expected s2");

    // Accept s1, then Accept s2, then Undo s1 OUT OF ORDER!
    expect(acceptSuggestion(editor, s1.suggestionId, s1.authorId)).toBe(true);
    expect(acceptSuggestion(editor, s2.suggestionId, s2.authorId)).toBe(true);
    expect(extractSuggestions(editor.state.doc)).toEqual([]);
    expect(
      docToMarkdown(yXmlFragmentToDoc(ydoc.getXmlFragment("default"))),
    ).toBe("One and Two\n");

    expect(undoSuggestionResolution(editor, s1.suggestionId, s1.authorId)).toBe(
      true,
    );
    const afterUndo1 = extractSuggestions(editor.state.doc);
    expect(afterUndo1).toHaveLength(1);
    expect(afterUndo1[0]).toMatchObject({
      suggestionId: s1.suggestionId,
      kind: "replace",
      deletedText: "Alpha",
      insertedText: "One",
    });

    // Undo s2 as well.
    expect(undoSuggestionResolution(editor, s2.suggestionId, s2.authorId)).toBe(
      true,
    );
    expect(extractSuggestions(editor.state.doc)).toHaveLength(2);
  });

  it("refuses Undo safely when later edits insert text inside an accepted span without marking new prose", () => {
    const { editor, stateRef, ydoc } =
      createSuggestEditor("<p>Hello world</p>");
    // Insert " brave" after "Hello" (pos 6).
    typeText(editor, 6, 6, " brave");
    const sug = extractSuggestions(editor.state.doc)[0];
    if (!sug) throw new Error("expected suggestion");

    expect(acceptSuggestion(editor, sug.suggestionId, sug.authorId)).toBe(true);
    expect(
      docToMarkdown(yXmlFragmentToDoc(ydoc.getXmlFragment("default"))),
    ).toBe("Hello brave world\n");

    // Editor switches to direct editing and types " new" strictly INSIDE "brave" ("bra newve").
    stateRef.current = { ...stateRef.current, mode: "editing" };
    const braveIdx = editor.state.doc.textContent.indexOf("brave");
    // ProseMirror offset is +1 for the paragraph start token; +3 lands between "bra" and "ve".
    const insidePos = braveIdx + 1 + 3;
    editor.view.dispatch(editor.state.tr.insertText(" new", insidePos));
    expect(editor.state.doc.textContent).toBe("Hello bra newve world");

    // Clicking Undo on the resolved card MUST safely return false and add ZERO suggestion marks!
    expect(
      undoSuggestionResolution(editor, sug.suggestionId, sug.authorId),
    ).toBe(false);
    expect(extractSuggestions(editor.state.doc)).toEqual([]);
    expect(editor.state.doc.textContent).toBe("Hello bra newve world");
  });

  it("refuses Undo when a plugin-appended transaction replaces the resolved span with identical text", () => {
    const ydoc = new Y.Doc();
    const author = {
      authorId: "user-1",
      authorName: "Alice",
      authorKind: "user" as const,
    };
    const stateRef: { current: SuggestingRuntimeState } = {
      current: { mode: "editing", author },
    };
    const appendReplacePlugin = Extension.create({
      name: "testAppendReplaceIdentical",
      addProseMirrorPlugins() {
        return [
          new Plugin({
            appendTransaction(transactions, _oldState, newState) {
              for (const tr of transactions) {
                const payload = tr.getMeta("replace-identical") as
                  | { from: number; to: number; text: string }
                  | undefined;
                if (payload) {
                  return newState.tr.insertText(
                    payload.text,
                    payload.from,
                    payload.to,
                  );
                }
              }
              return null;
            },
          }),
        ];
      },
    });
    const editor = new Editor({
      extensions: [
        ...contentExtensions(),
        Collaboration.configure({ document: ydoc, field: "default" }),
        createSuggestingExtension(() => stateRef.current),
        appendReplacePlugin,
      ],
    });
    editors.push(editor);
    editor.commands.setContent("<p>Hello world</p>");
    stateRef.current = { mode: "suggesting", author };

    // Insert " brave" after "Hello", then accept it.
    typeText(editor, 6, 6, " brave");
    const sug = extractSuggestions(editor.state.doc)[0];
    if (!sug) throw new Error("expected suggestion");
    expect(acceptSuggestion(editor, sug.suggestionId, sug.authorId)).toBe(true);
    expect(editor.state.doc.textContent).toBe("Hello brave world");

    // Primary transaction has docChanged === false, but the plugin appends a
    // transaction that replaces " brave" with the exact same text " brave".
    stateRef.current = { mode: "editing", author };
    const start = editor.state.doc.textContent.indexOf(" brave") + 1;
    const primaryTr = editor.state.tr.setMeta("replace-identical", {
      from: start,
      to: start + " brave".length,
      text: " brave",
    });
    expect(primaryTr.docChanged).toBe(false);
    editor.view.dispatch(primaryTr);
    expect(editor.state.doc.textContent).toBe("Hello brave world");

    // Because the appended transaction replaced the resolved span, Undo MUST
    // treat the record as tainted and refuse to remark the replacement text.
    expect(
      undoSuggestionResolution(editor, sug.suggestionId, sug.authorId),
    ).toBe(false);
    expect(extractSuggestions(editor.state.doc)).toEqual([]);
  });

  it("blocks untracked direct formatting (e.g. Bold) while in Suggesting mode", () => {
    const { editor } = createSuggestEditor("<p>Hello world</p>");
    editor.commands.setTextSelection({ from: 1, to: 6 });
    editor.commands.toggleBold();
    expect(editor.isActive("bold")).toBe(false);
  });
});

describe("DocModeSwitcher pill (Editor, Commenter, Viewer)", () => {
  it("shows Editing / Suggesting / Viewing for Editors", () => {
    const onChange = vi.fn();
    render(
      <DocModeSwitcher
        mode="suggesting"
        canEdit={true}
        canComment={true}
        onChange={onChange}
      />,
    );
    const trigger = screen.getByRole("button", {
      name: /Document mode: Suggesting/i,
    });
    expect(trigger).toHaveAttribute("data-doc-mode", "suggesting");
    expect(trigger.className).toContain("is-suggesting");
  });

  it("locks Commenters out of direct Editing (Suggesting pill active)", () => {
    const onChange = vi.fn();
    render(
      <DocModeSwitcher
        mode="editing"
        canEdit={false}
        canComment={true}
        onChange={onChange}
      />,
    );
    // Even if mode prop was "editing", Commenter is clamped to Suggesting.
    const trigger = screen.getByRole("button", {
      name: /Document mode: Suggesting/i,
    });
    expect(trigger).toHaveAttribute("data-doc-mode", "suggesting");
  });

  it("renders static Viewing-only pill for read-only Viewers", () => {
    const { container } = render(
      <DocModeSwitcher
        mode="viewing"
        canEdit={false}
        canComment={false}
        onChange={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
    const badge = container.querySelector("[data-doc-mode-readonly]");
    expect(badge).not.toBeNull();
    expect(badge).toHaveTextContent("Viewing");
    expect(badge).toHaveAttribute("title", "Document mode: Viewing");
  });
});

describe("DocEditor flag-off vs flag-on behavior", () => {
  it("flag OFF: Commenter with canEdit=false stays read-only with no mode attribute", () => {
    const { make, made } = fakeProviders();
    const statuses: (string | null)[] = [];
    const { container } = render(
      <DocEditor
        artifactId="doc-1"
        title="Plan"
        canEdit={false}
        canComment={true}
        viewerId="commenter-1"
        viewer={{ name: "Sam" }}
        outsider={false}
        suggestingEnabled={false}
        onStatus={(s) => statuses.push(s)}
        makeProvider={make}
      />,
    );
    act(() => {
      made.last?.connect();
      made.last?.frame(
        JSON.stringify({
          type: "hello",
          role: "read",
          reason: "access",
          bytes: 100,
          cap: 2097152,
          version: 1,
        }),
      );
    });
    const root = container.querySelector(".oa-doc");
    expect(root).not.toHaveAttribute("data-doc-mode");
    expect(root).not.toHaveAttribute("data-editable");
    expect(statuses.at(-1)).toBe("view");
  });

  it("flag OFF: neutralizes existing tracked suggestion marks (renders zero suggestion styling)", () => {
    const { make, made } = fakeProviders();
    const { container } = render(
      <DocEditor
        artifactId="doc-flag-off-marks"
        title="Plan"
        canEdit={true}
        canComment={true}
        viewerId="owner-1"
        viewer={{ name: "Leo" }}
        outsider={false}
        suggestingEnabled={false}
        makeProvider={make}
      />,
    );
    act(() => {
      made.last?.connect();
      made.last?.frame(
        JSON.stringify({
          type: "hello",
          role: "edit",
          bytes: 100,
          cap: 2097152,
          version: 1,
        }),
      );
      const ydoc = made.last?.doc;
      if (ydoc) {
        ydoc.transact(() => {
          const frag = docFragment(ydoc);
          const p = new Y.XmlElement("paragraph");
          const t = new Y.XmlText();
          const attrs = {
            suggestionId: "s-hidden",
            authorId: "u-1",
            authorName: "Alice",
            authorKind: "user",
            createdAt: "2026-12-09T04:00:00.000Z",
          };
          t.insert(0, "Old", { [SUGGESTION_DELETE_MARK]: attrs });
          t.insert(3, "New", { [SUGGESTION_INSERT_MARK]: attrs });
          p.insert(0, [t]);
          frag.insert(0, [p]);
        });
      }
    });
    expect(container.textContent).toContain("OldNew");
    expect(container.querySelectorAll(".oa-sug-ins, .oa-sug-del")).toHaveLength(
      0,
    );
    expect(
      container.querySelectorAll(".oa-doc-sug-insert, .oa-doc-sug-delete"),
    ).toHaveLength(0);
    expect(container.querySelectorAll("ins, del")).toHaveLength(0);
    expect(container.querySelectorAll("[data-suggestion-id]")).toHaveLength(0);
  });

  it("flag ON: Commenter with role='suggest' gets editable Suggesting mode without top formatting toolbar", () => {
    const { make, made } = fakeProviders();
    const statuses: (string | null)[] = [];
    const { container } = render(
      <DocEditor
        artifactId="doc-1"
        title="Plan"
        canEdit={false}
        canComment={true}
        viewerId="commenter-1"
        viewer={{ name: "Sam" }}
        outsider={false}
        suggestingEnabled={true}
        docMode="suggesting"
        onStatus={(s) => statuses.push(s)}
        makeProvider={make}
      />,
    );
    act(() => {
      made.last?.connect();
      made.last?.frame(
        JSON.stringify({
          type: "hello",
          role: "suggest",
          bytes: 100,
          cap: 2097152,
          version: 1,
        }),
      );
    });
    const root = container.querySelector(".oa-doc");
    expect(root).toHaveAttribute("data-doc-mode", "suggesting");
    expect(root).toHaveAttribute("data-editable", "");
    expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();
    const bottomBar = screen.getByRole("toolbar", {
      name: "Floating bottom bar",
    });
    expect(bottomBar).toHaveAttribute("data-bar-mode", "suggesting");
    expect(container.querySelector("[data-tool='bold']")).toBeNull();
    expect(statuses.at(-1)).not.toBe("view");
  });
});

describe("SuggestionCard ACL and rendering", () => {
  const mkApi = (canComment = true) =>
    ({
      artifactId: "doc-1",
      guest: false,
      guestName: "",
      outsider: false,
      canComment,
    }) as unknown as CommentsApi;

  const sampleSuggestion = {
    suggestionId: "s-1",
    authorId: "commenter-1",
    authorName: "Sam",
    authorKind: "user" as const,
    createdAt: "2026-12-09T04:00:00.000Z",
    kind: "replace" as const,
    deletedText: "legacy PDF flow",
    insertedText: "unified e-signing flow",
    from: 1,
    to: 20,
  };

  function renderCard(
    docSuggestions: Partial<DocSuggestionsContextValue>,
    canComment = true,
    opts?: {
      pairedThreads?: CommentThread[];
      resolvedOutcome?: "accepted" | "rejected";
      resolvedThreadIds?: readonly string[];
    },
  ) {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const ctx: DocSuggestionsContextValue = {
      suggestions: [sampleSuggestion],
      resolvedSuggestions: [],
      canEdit: true,
      canComment: true,
      viewerId: "owner-1",
      activeSuggestionKey: null,
      selectSuggestion: vi.fn(),
      accept: vi.fn(() => true),
      reject: vi.fn(() => true),
      recordResolvedThread: vi.fn(),
      undo: vi.fn(() => true),
      ...docSuggestions,
    };
    render(
      <QueryClientProvider client={qc}>
        <ul>
          <SuggestionCard
            suggestion={sampleSuggestion}
            pairedThreads={opts?.pairedThreads ?? []}
            resolvedOutcome={opts?.resolvedOutcome}
            resolvedThreadIds={opts?.resolvedThreadIds}
            api={mkApi(canComment)}
            docSuggestions={ctx}
          />
        </ul>
      </QueryClientProvider>,
    );
    return ctx;
  }

  it("shows Accept and Reject for Owners/Editors and triggers atomic callbacks with authorId", () => {
    const ctx = renderCard({ canEdit: true, viewerId: "owner-1" });
    expect(screen.getByText("legacy PDF flow")).toBeTruthy();
    expect(screen.getByText("unified e-signing flow")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(ctx.accept).toHaveBeenCalledWith("s-1", "commenter-1");
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(ctx.reject).toHaveBeenCalledWith("s-1", "commenter-1");
  });

  it("hides Accept/Reject for Commenter viewing another author's suggestion", () => {
    renderCard({
      canEdit: false,
      canComment: true,
      viewerId: "other-commenter",
    });
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reject" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Withdraw" })).toBeNull();
  });

  it("shows Withdraw (not Accept) for Commenter's own suggestion", () => {
    const ctx = renderCard({
      canEdit: false,
      canComment: true,
      viewerId: "commenter-1",
    });
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    const withdraw = screen.getByRole("button", { name: "Withdraw" });
    fireEvent.click(withdraw);
    expect(ctx.reject).toHaveBeenCalledWith("s-1", "commenter-1");
  });

  it("renders Accepted / Rejected resolved pill and Undo button matching the mock", () => {
    const ctxAcc = renderCard({ canEdit: true, viewerId: "owner-1" }, true, {
      resolvedOutcome: "accepted",
    });
    expect(screen.getByText("Accepted")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(ctxAcc.undo).toHaveBeenCalledWith("s-1", "commenter-1");
  });

  it("renders Rejected pill and Undo button when rejected", () => {
    const ctxRej = renderCard({ canEdit: true, viewerId: "owner-1" }, true, {
      resolvedOutcome: "rejected",
    });
    expect(screen.getByText("Rejected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(ctxRej.undo).toHaveBeenCalledWith("s-1", "commenter-1");
  });

  it("keeps pre-existing resolved threads resolved on Undo and only reopens threads resolved by Accept", async () => {
    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, url, body, _s, _sig, extra) => {
        const status = (body as { status?: "open" | "resolved" })?.status;
        if (status === "resolved") {
          extra?.onResponse?.(
            new Response(null, {
              headers: { [COMMENT_STATUS_CHANGED_HEADER]: "1" },
            }),
          );
        }
        return {
          id: url.split("/").pop() ?? "t-open",
          version: 1,
          anchor: { kind: "note", suggestionId: "s-1" },
          status: status ?? "resolved",
          resolvedBy:
            status === "resolved"
              ? { kind: "user", id: "owner-1", name: "Leo", me: true }
              : null,
          resolvedAt: status === "resolved" ? "2026-12-09T04:00:00.000Z" : null,
          createdAt: "2026-12-09T03:30:00.000Z",
          comments: [],
        } as never;
      });
    try {
      const preResolved: CommentThread = {
        id: "t-pre-resolved",
        version: 1,
        anchor: { kind: "note", suggestionId: "s-1" },
        status: "resolved",
        resolvedBy: { kind: "user", id: "u-1", name: "Leo", me: true },
        resolvedAt: "2026-12-09T03:00:00.000Z",
        createdAt: "2026-12-09T02:00:00.000Z",
        comments: [],
      };
      const openThread: CommentThread = {
        id: "t-open",
        version: 1,
        anchor: { kind: "note", suggestionId: "s-1" },
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: "2026-12-09T03:30:00.000Z",
        comments: [],
      };

      // Step 1: Accept resolves openThread and records "t-open" ONLY after the write succeeds.
      const ctxAccept = renderCard(
        { canEdit: true, viewerId: "owner-1" },
        true,
        {
          pairedThreads: [preResolved, openThread],
        },
      );
      fireEvent.click(screen.getByRole("button", { name: "Accept" }));
      expect(ctxAccept.accept).toHaveBeenCalledWith("s-1", "commenter-1");
      await vi.waitFor(() =>
        expect(ctxAccept.recordResolvedThread).toHaveBeenCalledWith(
          "s-1",
          "commenter-1",
          "t-open",
        ),
      );
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0]?.[1]).toContain("t-open");
      expect(sendSpy.mock.calls[0]?.[2]).toEqual({ status: "resolved" });

      sendSpy.mockClear();

      // Step 2: Undo reopens ONLY "t-open", never "t-pre-resolved".
      const resolvedOpenThread: CommentThread = {
        ...openThread,
        status: "resolved",
      };
      renderCard({ canEdit: true, viewerId: "owner-1" }, true, {
        pairedThreads: [preResolved, resolvedOpenThread],
        resolvedOutcome: "accepted",
        resolvedThreadIds: ["t-open"],
      });
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1));
      expect(sendSpy.mock.calls[0]?.[1]).toContain("t-open");
      expect(sendSpy.mock.calls[0]?.[2]).toEqual({ status: "open" });
    } finally {
      sendSpy.mockRestore();
    }
  });

  it("does not record or reopen threads whose resolve write failed or was already resolved concurrently", async () => {
    let releaseOk!: () => void;
    const okGate = new Promise<void>((resolve) => {
      releaseOk = resolve;
    });
    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, url, body, _s, _sig, extra) => {
        const status = (body as { status?: "open" | "resolved" })?.status;
        if (status === "resolved") {
          if (url.includes("t-fail")) {
            throw new Error("network_failure");
          }
          if (url.includes("t-concurrent")) {
            extra?.onResponse?.(
              new Response(null, {
                headers: { [COMMENT_STATUS_CHANGED_HEADER]: "0" },
              }),
            );
            return {
              id: "t-concurrent",
              version: 1,
              anchor: { kind: "note", suggestionId: "s-1" },
              status: "resolved",
              resolvedBy: {
                kind: "user",
                id: "other-u",
                name: "Bob",
                me: false,
              },
              resolvedAt: "2026-12-09T03:59:00.000Z",
              createdAt: "2026-12-09T03:30:00.000Z",
              comments: [],
            } as never;
          }
          await okGate;
          extra?.onResponse?.(
            new Response(null, {
              headers: { [COMMENT_STATUS_CHANGED_HEADER]: "1" },
            }),
          );
          return {
            id: "t-ok",
            version: 1,
            anchor: { kind: "note", suggestionId: "s-1" },
            status: "resolved",
            resolvedBy: { kind: "user", id: "owner-1", name: "Leo", me: true },
            resolvedAt: "2026-12-09T04:00:00.000Z",
            createdAt: "2026-12-09T03:30:00.000Z",
            comments: [],
          } as never;
        }
        return {
          id: url.split("/").pop() ?? "t-ok",
          version: 1,
          anchor: { kind: "note", suggestionId: "s-1" },
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: "2026-12-09T03:30:00.000Z",
          comments: [],
        } as never;
      });
    try {
      const mkOpen = (id: string): CommentThread => ({
        id,
        version: 1,
        anchor: { kind: "note", suggestionId: "s-1" },
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: "2026-12-09T03:30:00.000Z",
        comments: [],
      });
      const threads = [
        mkOpen("t-ok"),
        mkOpen("t-fail"),
        mkOpen("t-concurrent"),
      ];
      const recordedRef = { current: [] as string[] };
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      function StatefulHarness() {
        const [outcome, setOutcome] = useState<"accepted" | undefined>();
        const [resolvedIds, setResolvedIds] = useState<string[]>([]);
        recordedRef.current = resolvedIds;
        const ctx: DocSuggestionsContextValue = {
          suggestions: outcome ? [] : [sampleSuggestion],
          resolvedSuggestions: outcome
            ? [
                {
                  suggestion: sampleSuggestion,
                  outcome,
                  resolvedThreadIds: resolvedIds,
                },
              ]
            : [],
          canEdit: true,
          canComment: true,
          viewerId: "owner-1",
          activeSuggestionKey: null,
          selectSuggestion: vi.fn(),
          accept: () => {
            setOutcome("accepted");
            setResolvedIds([]);
            return true;
          },
          reject: vi.fn(() => true),
          recordResolvedThread: (_sid, _aid, tid) => {
            setResolvedIds((prev) =>
              prev.includes(tid) ? prev : [...prev, tid],
            );
          },
          undo: () => {
            setOutcome(undefined);
            setResolvedIds([]);
            return true;
          },
        };
        return (
          <QueryClientProvider client={qc}>
            <ul>
              <SuggestionCard
                suggestion={sampleSuggestion}
                pairedThreads={threads}
                resolvedOutcome={outcome}
                resolvedThreadIds={resolvedIds}
                api={mkApi(true)}
                docSuggestions={ctx}
              />
            </ul>
          </QueryClientProvider>
        );
      }

      render(<StatefulHarness />);
      fireEvent.click(screen.getByRole("button", { name: "Accept" }));

      // Before t-ok settles, ZERO thread IDs are recorded (even after t-fail & t-concurrent settle).
      await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(3));
      expect(recordedRef.current).toEqual([]);

      // Let t-ok succeed; ONLY t-ok is added to resolvedThreadIds.
      await act(async () => {
        releaseOk();
      });
      await vi.waitFor(() => expect(recordedRef.current).toEqual(["t-ok"]));

      // Click Undo: ONLY t-ok is reopened; t-fail and t-concurrent are NEVER reopened.
      sendSpy.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1));
      expect(sendSpy.mock.calls[0]?.[1]).toContain("t-ok");
      expect(sendSpy.mock.calls[0]?.[2]).toEqual({ status: "open" });
    } finally {
      sendSpy.mockRestore();
    }
  });

  it("reopens zero threads and shows an inline hint when document Undo returns false", async () => {
    const sendSpy = vi.spyOn(apiClient, "send").mockResolvedValue({} as never);
    try {
      const resolvedThread: CommentThread = {
        id: "t-resolved-by-accept",
        version: 1,
        anchor: { kind: "note", suggestionId: "s-1" },
        status: "resolved",
        resolvedBy: { kind: "user", id: "u-1", name: "Leo", me: true },
        resolvedAt: "2026-12-09T04:00:00.000Z",
        createdAt: "2026-12-09T03:30:00.000Z",
        comments: [],
      };
      const ctx = renderCard(
        {
          canEdit: true,
          viewerId: "owner-1",
          undo: vi.fn(() => false),
        },
        true,
        {
          pairedThreads: [resolvedThread],
          resolvedOutcome: "accepted",
          resolvedThreadIds: ["t-resolved-by-accept"],
        },
      );
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(ctx.undo).toHaveBeenCalledWith("s-1", "commenter-1");
      await Promise.resolve();
      expect(sendSpy).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toHaveTextContent(
        /later edits changed this text/i,
      );
    } finally {
      sendSpy.mockRestore();
    }
  });

  it("reopens threads that settle with X-OA-Status-Changed: 1 after Undo was clicked while resolve PATCH was in flight", async () => {
    let releaseChanged!: () => void;
    const changedGate = new Promise<void>((resolve) => {
      releaseChanged = resolve;
    });
    let releaseNoop!: () => void;
    const noopGate = new Promise<void>((resolve) => {
      releaseNoop = resolve;
    });

    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, url, body, _s, _sig, extra) => {
        const status = (body as { status?: "open" | "resolved" })?.status;
        if (status === "resolved") {
          if (url.includes("t-pending-changed")) {
            await changedGate;
            extra?.onResponse?.(
              new Response(null, {
                headers: { [COMMENT_STATUS_CHANGED_HEADER]: "1" },
              }),
            );
            return {
              id: "t-pending-changed",
              version: 1,
              anchor: { kind: "note", suggestionId: "s-1" },
              status: "resolved",
              resolvedBy: {
                kind: "user",
                id: "owner-1",
                name: "Leo",
                me: true,
              },
              resolvedAt: "2026-12-09T04:00:00.000Z",
              createdAt: "2026-12-09T03:30:00.000Z",
              comments: [],
            } as never;
          }
          await noopGate;
          extra?.onResponse?.(
            new Response(null, {
              headers: { [COMMENT_STATUS_CHANGED_HEADER]: "0" },
            }),
          );
          return {
            id: "t-pending-noop",
            version: 1,
            anchor: { kind: "note", suggestionId: "s-1" },
            status: "resolved",
            resolvedBy: { kind: "user", id: "other-u", name: "Bob", me: false },
            resolvedAt: "2026-12-09T03:59:00.000Z",
            createdAt: "2026-12-09T03:30:00.000Z",
            comments: [],
          } as never;
        }
        return {
          id: url.split("/").pop() ?? "t-pending-changed",
          version: 1,
          anchor: { kind: "note", suggestionId: "s-1" },
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: "2026-12-09T03:30:00.000Z",
          comments: [],
        } as never;
      });
    try {
      const mkOpen = (id: string): CommentThread => ({
        id,
        version: 1,
        anchor: { kind: "note", suggestionId: "s-1" },
        status: "open",
        resolvedBy: null,
        resolvedAt: null,
        createdAt: "2026-12-09T03:30:00.000Z",
        comments: [],
      });
      const threads = [mkOpen("t-pending-changed"), mkOpen("t-pending-noop")];
      const recordResolvedThread = vi.fn();
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      function RaceHarness() {
        const [outcome, setOutcome] = useState<"accepted" | undefined>();
        const [resolvedIds, setResolvedIds] = useState<string[]>([]);
        const ctx: DocSuggestionsContextValue = {
          suggestions: outcome ? [] : [sampleSuggestion],
          resolvedSuggestions: outcome
            ? [
                {
                  suggestion: sampleSuggestion,
                  outcome,
                  resolvedThreadIds: resolvedIds,
                },
              ]
            : [],
          canEdit: true,
          canComment: true,
          viewerId: "owner-1",
          activeSuggestionKey: null,
          selectSuggestion: vi.fn(),
          accept: () => {
            setOutcome("accepted");
            setResolvedIds([]);
            return true;
          },
          reject: vi.fn(() => true),
          recordResolvedThread: (sid, aid, tid) => {
            recordResolvedThread(sid, aid, tid);
            setResolvedIds((prev) =>
              prev.includes(tid) ? prev : [...prev, tid],
            );
          },
          undo: () => {
            setOutcome(undefined);
            setResolvedIds([]);
            return true;
          },
        };
        return (
          <QueryClientProvider client={qc}>
            <ul>
              <SuggestionCard
                suggestion={sampleSuggestion}
                pairedThreads={threads}
                resolvedOutcome={outcome}
                resolvedThreadIds={resolvedIds}
                api={mkApi(true)}
                docSuggestions={ctx}
              />
            </ul>
          </QueryClientProvider>
        );
      }

      render(<RaceHarness />);
      fireEvent.click(screen.getByRole("button", { name: "Accept" }));
      await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(2));

      // Click Undo BEFORE either resolve PATCH settles.
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();

      // Now let both in-flight resolve PATCHes complete.
      await act(async () => {
        releaseChanged();
        releaseNoop();
      });

      // t-pending-changed settled with X-OA-Status-Changed: 1 after Undo, so it
      // MUST immediately be reopened; t-pending-noop (0) MUST NOT be reopened.
      await vi.waitFor(() => {
        const openCalls = sendSpy.mock.calls.filter(
          (c) => (c[2] as { status?: string })?.status === "open",
        );
        expect(openCalls).toHaveLength(1);
        expect(openCalls[0]?.[1]).toContain("t-pending-changed");
      });
      expect(recordResolvedThread).not.toHaveBeenCalled();
    } finally {
      sendSpy.mockRestore();
    }
  });

  it("fails closed (changed: false) when X-OA-Status-Changed header is absent even if resolvedBy.me is true", async () => {
    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, url, body, _s, _sig, extra) => {
        // Response omits X-OA-Status-Changed entirely.
        extra?.onResponse?.(new Response(null));
        const status = (body as { status?: "open" | "resolved" })?.status;
        return {
          id: url.split("/").pop() ?? "t-no-header",
          version: 1,
          anchor: { kind: "note", suggestionId: "s-1" },
          status: status ?? "resolved",
          resolvedBy: { kind: "user", id: "owner-1", name: "Leo", me: true },
          resolvedAt: "2026-12-09T04:00:00.000Z",
          createdAt: "2026-12-09T03:30:00.000Z",
          comments: [],
        } as never;
      });
    try {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      let result: { changed: boolean } | undefined;
      function HookProbe() {
        const setStatus = useSetThreadStatus("doc-1");
        return (
          <button
            type="button"
            onClick={() => {
              void setStatus
                .mutateAsync({ thread: "t-no-header", status: "resolved" })
                .then((r) => {
                  result = r;
                });
            }}
          >
            Resolve
          </button>
        );
      }
      render(
        <QueryClientProvider client={qc}>
          <HookProbe />
        </QueryClientProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
      await vi.waitFor(() => expect(result).toBeDefined());
      expect(result?.changed).toBe(false);
    } finally {
      sendSpy.mockRestore();
    }
  });
});

describe("CommentsBody suggestion sidebar edge cases (#4142)", () => {
  function makeThread(
    id: string,
    suggestionId: string,
    body: string,
    authorName: string,
    createdAt: string,
  ): CommentThread {
    return {
      id,
      version: 1,
      anchor: { kind: "note", suggestionId },
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt,
      comments: [
        {
          id: `c-${id}`,
          author: { kind: "user", id: `u-${id}`, name: authorName, me: false },
          body,
          createdAt,
          editedAt: null,
          typed: true,
          can: { edit: false, delete: false },
          reactions: [],
        },
      ],
    };
  }

  function makeCommentsApi(threads: CommentThread[]): CommentsApi {
    return {
      enabled: true,
      shown: true,
      viewerId: "owner-1",
      viewerName: "Leo",
      canComment: true,
      canMention: false,
      canShare: false,
      capped: false,
      guest: false,
      outsider: false,
      artifactId: "doc-1",
      version: 1,
      pinFormat: null,
      contentHash: null,
      mode: "select",
      pinChosen: false,
      setMode: () => {},
      older: false,
      open: threads.length,
      listedOpen: threads.length,
      loading: false,
      error: null,
      refetch: () => {},
      threads,
      live: {
        kept: new Set(),
        tint: new Set(),
        arrived: [],
        announce: { text: "", n: 0 },
      },
      ordered: threads,
      orphans: [],
      positions: new Map(),
      active: null,
      select: () => {},
      reveal: () => {},
      revealed: { id: null, tick: 0 },
      revealDone: { current: 0 },
      draft: null,
      pinBeside: null,
      cancelDraft: () => {},
      draftSeed: null,
      reopenDraft: () => {},
      setDraftDirty: () => {},
      draftText: { current: "" },
      setDraftText: () => {},
      showResolved: false,
      setShowResolved: () => {},
      view: "comments",
      setView: () => {},
      chatText: "",
      setChatText: () => {},
      chatDraftId: 1,
      clearChatDraft: () => {},
      chatSending: false,
      markChatSending: () => {},
      decisions: [],
      openDecision: null,
      setOpenDecision: () => {},
      guestName: "",
      setGuestName: () => {},
      onSelect: () => {},
      onPositions: () => {},
      onOpen: () => {},
      onPin: () => {},
      onEscape: () => {},
      hasSelection: false,
      onSelection: () => {},
      commentOnSelection: () => {},
      dropDraft: () => {},
      onAway: () => {},
      resync: () => {},
    } as unknown as CommentsApi;
  }

  it("displays ALL replies when two concurrent first-reply threads share the same suggestionId", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const t1 = makeThread(
      "t-1",
      "s-concurrent",
      "Reply from Alice",
      "Alice",
      "2026-12-09T04:00:01.000Z",
    );
    const t2 = makeThread(
      "t-2",
      "s-concurrent",
      "Simultaneous reply from Bob",
      "Bob",
      "2026-12-09T04:00:02.000Z",
    );
    const suggestion = {
      suggestionId: "s-concurrent",
      authorId: "commenter-1",
      authorName: "Sam",
      authorKind: "user" as const,
      createdAt: "2026-12-09T04:00:00.000Z",
      kind: "insert" as const,
      deletedText: "",
      insertedText: "Extra clause",
      from: 1,
      to: 13,
    };
    const ctx: DocSuggestionsContextValue = {
      suggestions: [suggestion],
      resolvedSuggestions: [],
      canEdit: true,
      canComment: true,
      viewerId: "owner-1",
      activeSuggestionKey: null,
      selectSuggestion: vi.fn(),
      accept: vi.fn(() => true),
      reject: vi.fn(() => true),
      undo: vi.fn(() => true),
    };
    render(
      <QueryClientProvider client={qc}>
        <CommentsProvider value={makeCommentsApi([t1, t2])}>
          <DocSuggestionsProvider value={ctx}>
            <CommentsBody heading={false} />
          </DocSuggestionsProvider>
        </CommentsProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText("Reply from Alice")).toBeTruthy();
    expect(screen.getByText("Simultaneous reply from Bob")).toBeTruthy();
  });

  it("renders separate cards when two distinct authors share the same suggestionId", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const ctx: DocSuggestionsContextValue = {
      suggestions: [
        {
          suggestionId: "dup-id",
          authorId: "author-a",
          authorName: "Alice",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
          kind: "insert",
          deletedText: "",
          insertedText: "Alice text",
          from: 1,
          to: 11,
        },
        {
          suggestionId: "dup-id",
          authorId: "author-b",
          authorName: "Bob",
          authorKind: "user",
          createdAt: "2026-12-09T04:01:00.000Z",
          kind: "insert",
          deletedText: "",
          insertedText: "Bob text",
          from: 15,
          to: 23,
        },
      ],
      resolvedSuggestions: [],
      canEdit: true,
      canComment: true,
      viewerId: "owner-1",
      activeSuggestionKey: null,
      selectSuggestion: vi.fn(),
      accept: vi.fn(() => true),
      reject: vi.fn(() => true),
      undo: vi.fn(() => true),
    };
    const { container } = render(
      <QueryClientProvider client={qc}>
        <CommentsProvider value={makeCommentsApi([])}>
          <DocSuggestionsProvider value={ctx}>
            <CommentsBody heading={false} />
          </DocSuggestionsProvider>
        </CommentsProvider>
      </QueryClientProvider>,
    );
    const cards = container.querySelectorAll("[data-suggestion-card='dup-id']");
    expect(cards).toHaveLength(2);
    expect(screen.getByText("Alice text")).toBeTruthy();
    expect(screen.getByText("Bob text")).toBeTruthy();
  });

  it("does not let a resolved session card or colliding author steal another author's threads", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const threadA: CommentThread = {
      ...makeThread(
        "t-a",
        "shared-sid",
        "Alice resolved discussion",
        "Alice",
        "2026-12-09T04:00:01.000Z",
      ),
      status: "resolved",
    };
    const threadB = makeThread(
      "t-b",
      "shared-sid",
      "Bob open discussion",
      "Bob",
      "2026-12-09T04:05:00.000Z",
    );
    const accept = vi.fn(() => true);
    const ctx: DocSuggestionsContextValue = {
      suggestions: [
        {
          suggestionId: "shared-sid",
          authorId: "author-b",
          authorName: "Bob",
          authorKind: "user",
          createdAt: "2026-12-09T04:05:00.000Z",
          kind: "insert",
          deletedText: "",
          insertedText: "Bob text",
          from: 20,
          to: 28,
        },
      ],
      resolvedSuggestions: [
        {
          suggestion: {
            suggestionId: "shared-sid",
            authorId: "author-a",
            authorName: "Alice",
            authorKind: "user",
            createdAt: "2026-12-09T04:00:00.000Z",
            kind: "insert",
            deletedText: "",
            insertedText: "Alice text",
            from: 1,
            to: 11,
          },
          outcome: "accepted",
          resolvedThreadIds: ["t-a"],
        },
      ],
      canEdit: true,
      canComment: true,
      viewerId: "owner-1",
      activeSuggestionKey: null,
      selectSuggestion: vi.fn(),
      accept,
      reject: vi.fn(() => true),
      undo: vi.fn(() => true),
    };
    const { container } = render(
      <QueryClientProvider client={qc}>
        <CommentsProvider value={makeCommentsApi([threadA, threadB])}>
          <DocSuggestionsProvider value={ctx}>
            <CommentsBody heading={false} />
          </DocSuggestionsProvider>
        </CommentsProvider>
      </QueryClientProvider>,
    );
    const cardA = container.querySelector(
      "[data-suggestion-card='shared-sid'][data-suggestion-author='author-a']",
    );
    const cardB = container.querySelector(
      "[data-suggestion-card='shared-sid'][data-suggestion-author='author-b']",
    );
    expect(cardA?.textContent).toContain("Alice resolved discussion");
    expect(cardA?.textContent).not.toContain("Bob open discussion");
    expect(cardB?.textContent).toContain("Bob open discussion");
    expect(cardB?.textContent).not.toContain("Alice resolved discussion");

    // Accepting Bob's card triggers accept with Bob's authorId and resolves ONLY "t-b", never touching Alice's thread.
    const sendSpy = vi.spyOn(apiClient, "send").mockResolvedValue({
      ...threadB,
      status: "resolved",
      resolvedBy: { kind: "user", id: "owner-1", name: "Leo", me: true },
    } as never);
    try {
      const acceptBtn = cardB?.querySelector<HTMLButtonElement>(
        "button[data-accept='shared-sid']",
      );
      expect(acceptBtn).not.toBeNull();
      if (acceptBtn) fireEvent.click(acceptBtn);
      expect(accept).toHaveBeenCalledWith("shared-sid", "author-b");
      await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1));
      expect(sendSpy.mock.calls[0]?.[1]).toContain("t-b");
      expect(sendSpy.mock.calls[0]?.[2]).toEqual({ status: "resolved" });
    } finally {
      sendSpy.mockRestore();
    }
  });

  it("restricts a sole resolved card strictly to its resolvedThreadIds and leaves other open threads standalone", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const resolvedThread: CommentThread = {
      ...makeThread(
        "t-resolved",
        "sole-sid",
        "Resolved with suggestion",
        "Alice",
        "2026-12-09T04:00:01.000Z",
      ),
      status: "resolved",
    };
    const openOtherThread = makeThread(
      "t-open-other",
      "sole-sid",
      "Open unrelated thread",
      "Bob",
      "2026-12-09T04:05:00.000Z",
    );
    const ctx: DocSuggestionsContextValue = {
      suggestions: [],
      resolvedSuggestions: [
        {
          suggestion: {
            suggestionId: "sole-sid",
            authorId: "author-a",
            authorName: "Alice",
            authorKind: "user",
            createdAt: "2026-12-09T04:00:00.000Z",
            kind: "insert",
            deletedText: "",
            insertedText: "Alice text",
            from: 1,
            to: 11,
          },
          outcome: "accepted",
          resolvedThreadIds: ["t-resolved"],
        },
      ],
      canEdit: true,
      canComment: true,
      viewerId: "owner-1",
      activeSuggestionKey: null,
      selectSuggestion: vi.fn(),
      accept: vi.fn(() => true),
      reject: vi.fn(() => true),
      recordResolvedThread: vi.fn(),
      undo: vi.fn(() => true),
    };
    const { container } = render(
      <QueryClientProvider client={qc}>
        <CommentsProvider
          value={makeCommentsApi([resolvedThread, openOtherThread])}
        >
          <DocSuggestionsProvider value={ctx}>
            <CommentsBody heading={false} />
          </DocSuggestionsProvider>
        </CommentsProvider>
      </QueryClientProvider>,
    );
    const resolvedCard = container.querySelector(
      "[data-suggestion-card='sole-sid'][data-suggestion-resolved='accepted']",
    );
    expect(resolvedCard).not.toBeNull();
    expect(resolvedCard?.textContent).toContain("Resolved with suggestion");
    expect(resolvedCard?.textContent).not.toContain("Open unrelated thread");
    // The open thread absent from resolvedThreadIds remains visible as a standalone thread.
    expect(screen.getByText("Open unrelated thread")).toBeTruthy();
  });

  it("reports only actually displayed threads when the Suggestions-only rail filter hides regular comments", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const pairedThread = makeThread(
      "th-paired",
      "s-filter",
      "Paired suggestion comment",
      "Sam",
      "2026-12-09T04:00:01.000Z",
    );
    const regularThread: CommentThread = {
      id: "th-regular",
      anchor: { kind: "note" },
      version: 1,
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-12-09T04:00:02.000Z",
      comments: [
        {
          id: "c-regular",
          body: "Regular standalone comment",
          author: { kind: "user", id: "u-2", name: "Bob", me: false },
          createdAt: "2026-12-09T04:00:02.000Z",
          editedAt: null,
          typed: true,
          can: { edit: false, delete: false },
        },
      ],
    };
    const lateRegularThread: CommentThread = {
      id: "th-regular-late",
      anchor: { kind: "note" },
      version: 1,
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-12-09T04:00:05.000Z",
      comments: [
        {
          id: "c-regular-late",
          body: "Late regular comment",
          author: { kind: "user", id: "u-2", name: "Bob", me: false },
          createdAt: "2026-12-09T04:00:05.000Z",
          editedAt: null,
          typed: true,
          can: { edit: false, delete: false },
        },
      ],
    };
    const ctx: DocSuggestionsContextValue = {
      suggestions: [
        {
          suggestionId: "s-filter",
          authorId: "author-1",
          authorName: "Sam",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
          kind: "insert",
          deletedText: "",
          insertedText: "Suggested text",
          from: 1,
          to: 15,
        },
      ],
      resolvedSuggestions: [],
      canEdit: true,
      canComment: true,
      viewerId: "owner-1",
      activeSuggestionKey: null,
      selectSuggestion: vi.fn(),
      accept: vi.fn(() => true),
      reject: vi.fn(() => true),
      undo: vi.fn(() => true),
    };
    const onDisplayed = vi.fn<(threads: readonly CommentThread[]) => void>();
    const lastDisplayedIds = () => {
      const last = onDisplayed.mock.calls.at(-1)?.[0] ?? [];
      return last.map((t) => t.id);
    };

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <CommentsProvider
          value={makeCommentsApi([pairedThread, regularThread])}
        >
          <DocSuggestionsProvider value={ctx}>
            <CommentsBody heading={false} onDisplayedThreads={onDisplayed} />
          </DocSuggestionsProvider>
        </CommentsProvider>
      </QueryClientProvider>,
    );

    // Default "All" filter displays both paired and regular threads.
    expect(lastDisplayedIds()).toEqual(["th-paired", "th-regular"]);

    // Switching to "Suggestions" hides regular comments and excludes them from displayedThreads.
    fireEvent.click(screen.getByRole("tab", { name: /Suggestions/i }));
    expect(screen.queryByText("Regular standalone comment")).toBeNull();
    expect(lastDisplayedIds()).toEqual(["th-paired"]);

    // A newly arrived regular comment while on "Suggestions" filter is NOT reported as displayed.
    rerender(
      <QueryClientProvider client={qc}>
        <CommentsProvider
          value={makeCommentsApi([
            pairedThread,
            regularThread,
            lateRegularThread,
          ])}
        >
          <DocSuggestionsProvider value={ctx}>
            <CommentsBody heading={false} onDisplayedThreads={onDisplayed} />
          </DocSuggestionsProvider>
        </CommentsProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByText("Late regular comment")).toBeNull();
    expect(lastDisplayedIds()).toEqual(["th-paired"]);

    // Switching to "Comments" displays only standalone regular comments (not paired suggestion thread).
    fireEvent.click(screen.getByRole("tab", { name: /^Comments$/i }));
    expect(screen.getByText("Late regular comment")).toBeTruthy();
    expect(lastDisplayedIds()).toEqual(["th-regular", "th-regular-late"]);

    // Switching back to "All" displays everything.
    fireEvent.click(screen.getByRole("tab", { name: /^All/i }));
    expect(lastDisplayedIds()).toEqual([
      "th-paired",
      "th-regular",
      "th-regular-late",
    ]);
  });
});
