import { docToMarkdown, yXmlFragmentToDoc } from "@oa/doc-schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { SuggestionCard } from "../src/viewer/comments/SuggestionCards";
import type { CommentsApi } from "../src/viewer/comments/useComments";
import { DocEditor } from "../src/viewer/doc/DocEditor";
import { DocModeSwitcher } from "../src/viewer/doc/DocModeSwitcher";
import type { DocSuggestionsContextValue } from "../src/viewer/doc/DocSuggestionsContext";
import { contentExtensions } from "../src/viewer/doc/extensions";
import {
  acceptSuggestion,
  createSuggestingExtension,
  type DocMode,
  extractSuggestions,
  rejectSuggestion,
  type SuggestingRuntimeState,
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
    expect(screen.queryByRole("toolbar")).toBeNull();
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
  ) {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const ctx: DocSuggestionsContextValue = {
      suggestions: [sampleSuggestion],
      canEdit: true,
      canComment: true,
      viewerId: "owner-1",
      activeSuggestionId: null,
      selectSuggestion: vi.fn(),
      accept: vi.fn(),
      reject: vi.fn(),
      ...docSuggestions,
    };
    render(
      <QueryClientProvider client={qc}>
        <ul>
          <SuggestionCard
            suggestion={sampleSuggestion}
            pairedThread={undefined}
            api={mkApi(canComment)}
            docSuggestions={ctx}
          />
        </ul>
      </QueryClientProvider>,
    );
    return ctx;
  }

  it("shows Accept and Reject for Owners/Editors and triggers atomic callbacks", () => {
    const ctx = renderCard({ canEdit: true, viewerId: "owner-1" });
    expect(screen.getByText("legacy PDF flow")).toBeTruthy();
    expect(screen.getByText("unified e-signing flow")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(ctx.accept).toHaveBeenCalledWith("s-1");
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(ctx.reject).toHaveBeenCalledWith("s-1");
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
    expect(ctx.reject).toHaveBeenCalledWith("s-1");
  });
});
