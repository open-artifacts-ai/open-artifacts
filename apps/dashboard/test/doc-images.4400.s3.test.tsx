// #4400 Slice 3: images in Suggesting mode. Insert, delete and caption become
// tracked suggestions carried on the docImage node, with Insert/Delete badges
// on the figure and Accept/Reject cards in the shared rail.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { NodeSelection } from "@tiptap/pm/state";
import { EditorContent, useEditor } from "@tiptap/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { SuggestionCard } from "../src/viewer/comments/SuggestionCards";
import type { CommentsApi } from "../src/viewer/comments/useComments";
import { DocImagePasteDrop } from "../src/viewer/doc/DocImageNode";
import type { DocSuggestionsContextValue } from "../src/viewer/doc/DocSuggestionsContext";
import { contentExtensions } from "../src/viewer/doc/extensions";
import {
  acceptSuggestion,
  createSuggestingExtension,
  extractSuggestions,
  rejectSuggestion,
  type SuggestingRuntimeState,
  suggestDeleteImage,
  suggestImageCaption,
  suggestInsertImage,
  undoSuggestionResolution,
} from "../src/viewer/doc/suggestions";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const noRects = () => Object.assign([], { item: () => null });
Range.prototype.getClientRects ??= noRects as never;
Range.prototype.getBoundingClientRect ??= (() =>
  new DOMRect(0, 0, 0, 0)) as never;
Element.prototype.getClientRects ??= noRects as never;

const ME = {
  authorId: "user-1",
  authorName: "Alice",
  authorKind: "user" as const,
};
const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
  vi.restoreAllMocks();
});

function mkEditor() {
  const state: { current: SuggestingRuntimeState } = {
    current: { mode: "editing", author: ME },
  };
  const editor = new Editor({
    extensions: [
      ...contentExtensions(),
      Collaboration.configure({ document: new Y.Doc(), field: "default" }),
      createSuggestingExtension(() => state.current),
    ],
  });
  editors.push(editor);
  editor.commands.setContent("<p>Hello world</p>");
  state.current = { mode: "suggesting", author: ME };
  return { editor, state };
}

const IMG = { imageId: "img1", src: "/api/v1/artifacts/a1/doc/images/img1" };

/** A committed image, written while the mode is still direct editing. */
function withCommittedImage(attrs: Record<string, unknown> = {}) {
  const t = mkEditor();
  t.state.current = { mode: "editing", author: ME };
  t.editor
    .chain()
    .insertContentAt(t.editor.state.doc.content.size, {
      type: "docImage",
      attrs: { ...IMG, alt: "Diagram", caption: "Old", ...attrs },
    })
    .run();
  t.state.current = { mode: "suggesting", author: ME };
  let pos = -1;
  t.editor.state.doc.descendants((n, p) => {
    if (n.type.name === "docImage") pos = p;
    return undefined;
  });
  return { ...t, pos };
}

const imageNode = (editor: Editor) => {
  let node = null as ReturnType<Editor["state"]["doc"]["nodeAt"]>;
  editor.state.doc.descendants((n) => {
    if (n.type.name === "docImage") node = n;
    return undefined;
  });
  return node;
};

describe("tracked image suggestions in the editor (#4400 S3)", () => {
  it("an image inserted in Suggesting mode is a tracked insert, never a direct one", () => {
    const { editor } = mkEditor();
    // A direct insert is refused.
    editor
      .chain()
      .insertContentAt(editor.state.doc.content.size, {
        type: "docImage",
        attrs: IMG,
      })
      .run();
    expect(imageNode(editor)).toBeNull();

    expect(suggestInsertImage(editor.view, IMG, ME)).toBe(true);
    expect(imageNode(editor)?.attrs).toMatchObject({
      imageId: "img1",
      suggestionType: "insert",
      authorId: "user-1",
    });
    const [item] = extractSuggestions(editor.state.doc);
    expect(item).toMatchObject({
      kind: "insert",
      image: { op: "insert", label: "image" },
    });
  });

  it("Accept commits the image; Undo takes it back to a pending insert", () => {
    const { editor } = mkEditor();
    suggestInsertImage(editor.view, IMG, ME);
    const [s] = extractSuggestions(editor.state.doc);
    expect(
      acceptSuggestion(editor, s?.suggestionId as string, s?.authorId),
    ).toBe(true);
    expect(extractSuggestions(editor.state.doc)).toHaveLength(0);
    expect(imageNode(editor)?.attrs).toMatchObject({
      imageId: "img1",
      suggestionType: null,
    });
    expect(
      undoSuggestionResolution(editor, s?.suggestionId as string, s?.authorId),
    ).toBe(true);
    expect(extractSuggestions(editor.state.doc)).toHaveLength(1);
  });

  it("Reject removes a suggested image", () => {
    const { editor } = mkEditor();
    suggestInsertImage(editor.view, IMG, ME);
    const [s] = extractSuggestions(editor.state.doc);
    expect(
      rejectSuggestion(editor, s?.suggestionId as string, s?.authorId),
    ).toBe(true);
    expect(imageNode(editor)).toBeNull();
  });

  it("deleting a selected image (Backspace) is a tracked delete; Reject restores it", () => {
    const { editor, pos } = withCommittedImage();
    editor.view.dispatch(
      editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, pos)),
    );
    const ev = new KeyboardEvent("keydown", {
      key: "Backspace",
      cancelable: true,
    });
    editor.view.someProp("handleKeyDown", (fn) => fn(editor.view, ev));
    expect(imageNode(editor)?.attrs.suggestionType).toBe("delete");
    const [s] = extractSuggestions(editor.state.doc);
    expect(s).toMatchObject({
      kind: "delete",
      image: { op: "delete", label: "Diagram" },
    });
    expect(
      rejectSuggestion(editor, s?.suggestionId as string, s?.authorId),
    ).toBe(true);
    expect(imageNode(editor)?.attrs.suggestionType).toBeNull();
    // And Accept removes it.
    expect(suggestDeleteImage(editor.view, pos, ME)).toBe(true);
    const [s2] = extractSuggestions(editor.state.doc);
    expect(
      acceptSuggestion(editor, s2?.suggestionId as string, s2?.authorId),
    ).toBe(true);
    expect(imageNode(editor)).toBeNull();
  });

  it("withdrawing your own pending insert removes it outright", () => {
    const { editor } = mkEditor();
    suggestInsertImage(editor.view, IMG, ME);
    let pos = -1;
    editor.state.doc.descendants((n, p) => {
      if (n.type.name === "docImage") pos = p;
      return undefined;
    });
    expect(suggestDeleteImage(editor.view, pos, ME)).toBe(true);
    expect(imageNode(editor)).toBeNull();
  });

  it("a caption change is a pending suggestion; Accept applies it, Reject drops it", () => {
    const { editor, pos } = withCommittedImage();
    expect(suggestImageCaption(editor.view, pos, "New caption", ME)).toBe(true);
    expect(imageNode(editor)?.attrs).toMatchObject({
      caption: "Old",
      pendingCaption: "New caption",
      suggestionType: "caption",
    });
    const [s] = extractSuggestions(editor.state.doc);
    expect(s?.image).toMatchObject({
      op: "caption",
      oldCaption: "Old",
      newCaption: "New caption",
    });
    // Editing it again keeps one suggestion.
    expect(suggestImageCaption(editor.view, pos, "Newer", ME)).toBe(true);
    const again = extractSuggestions(editor.state.doc);
    expect(again).toHaveLength(1);
    expect(again[0]?.suggestionId).toBe(s?.suggestionId);
    expect(again[0]?.image?.newCaption).toBe("Newer");

    expect(
      acceptSuggestion(editor, s?.suggestionId as string, s?.authorId),
    ).toBe(true);
    expect(imageNode(editor)?.attrs).toMatchObject({
      caption: "Newer",
      alt: "Newer",
      pendingCaption: null,
      suggestionType: null,
    });
    expect(suggestImageCaption(editor.view, pos, "Third", ME)).toBe(true);
    const [s3] = extractSuggestions(editor.state.doc);
    expect(
      rejectSuggestion(editor, s3?.suggestionId as string, s3?.authorId),
    ).toBe(true);
    expect(imageNode(editor)?.attrs).toMatchObject({
      caption: "Newer",
      alt: "Newer",
      suggestionType: null,
    });
  });

  it("typing the old caption back withdraws the suggestion; an empty one proposes removal", () => {
    const { editor, pos } = withCommittedImage();
    suggestImageCaption(editor.view, pos, "New", ME);
    expect(suggestImageCaption(editor.view, pos, "Old", ME)).toBe(true);
    expect(extractSuggestions(editor.state.doc)).toHaveLength(0);
    expect(suggestImageCaption(editor.view, pos, "", ME)).toBe(true);
    const [s] = extractSuggestions(editor.state.doc);
    expect(s?.image).toMatchObject({ op: "caption", newCaption: "" });
    acceptSuggestion(editor, s?.suggestionId as string, s?.authorId);
    expect(imageNode(editor)?.attrs.caption).toBeNull();
    expect(imageNode(editor)?.attrs.alt).toBeNull();
  });

  it("another author's suggestion on an image blocks yours", () => {
    const { editor, pos } = withCommittedImage();
    suggestImageCaption(editor.view, pos, "Mine", ME);
    const other = { ...ME, authorId: "user-2", authorName: "Bo" };
    expect(suggestDeleteImage(editor.view, pos, other)).toBe(false);
    expect(suggestImageCaption(editor.view, pos, "Theirs", other)).toBe(false);
    expect(extractSuggestions(editor.state.doc)).toHaveLength(1);
  });
});

describe("image suggestion cards (#4400 S3)", () => {
  const api = {
    artifactId: "doc-1",
    guest: false,
    guestName: "",
    outsider: false,
    canComment: true,
  } as unknown as CommentsApi;
  const base = {
    suggestionId: "s-1",
    authorId: "commenter-1",
    authorName: "Sam",
    authorKind: "user" as const,
    createdAt: "2026-12-09T04:00:00.000Z",
    from: 1,
    to: 2,
  };

  function card(
    suggestion: Parameters<typeof SuggestionCard>[0]["suggestion"],
  ) {
    const ctx = {
      suggestions: [suggestion],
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
    } as DocSuggestionsContextValue;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ul>
          <SuggestionCard
            suggestion={suggestion}
            pairedThreads={[]}
            api={api}
            docSuggestions={ctx}
          />
        </ul>
      </QueryClientProvider>,
    );
    return ctx;
  }

  it("shows Insert image with Accept and Reject", () => {
    const ctx = card({
      ...base,
      kind: "insert",
      deletedText: "",
      insertedText: "R2 flow",
      image: {
        op: "insert",
        label: "R2 flow",
        imageId: "i",
        oldCaption: "",
        newCaption: "",
      },
    });
    expect(screen.getByText("Insert image:")).toBeTruthy();
    expect(screen.getByText("R2 flow")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(ctx.accept).toHaveBeenCalledWith("s-1", "commenter-1");
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(ctx.reject).toHaveBeenCalledWith("s-1", "commenter-1");
  });

  it("shows Delete image and Caption: old to new", () => {
    card({
      ...base,
      kind: "delete",
      deletedText: "old-flow.png",
      insertedText: "",
      image: {
        op: "delete",
        label: "old-flow.png",
        imageId: "i",
        oldCaption: "",
        newCaption: "",
      },
    });
    expect(screen.getByText("Delete image:")).toBeTruthy();
    expect(screen.getByText("old-flow.png")).toBeTruthy();
  });

  it("shows a caption change", () => {
    card({
      ...base,
      kind: "replace",
      deletedText: "Old",
      insertedText: "New",
      image: {
        op: "caption",
        label: "Diagram",
        imageId: "i",
        oldCaption: "Old",
        newCaption: "New",
      },
    });
    expect(screen.getByText("Caption:")).toBeTruthy();
    expect(screen.getByText("Old")).toBeTruthy();
    expect(screen.getByText("New")).toBeTruthy();
  });
});

let lastEditor: ReturnType<typeof useEditor> | null = null;
const viewState: { current: SuggestingRuntimeState } = {
  current: { mode: "suggesting", author: ME },
};

function Harness({ enabled = true }: { enabled?: boolean }) {
  const editor = useEditor({
    extensions: [
      ...contentExtensions(),
      DocImagePasteDrop.configure({
        artifactId: "a1",
        enabledRef: { current: enabled },
        canCommentRef: { current: true },
        directEditingRef: { current: false },
        getSuggestingState: () => viewState.current,
      }),
      createSuggestingExtension(() => viewState.current),
    ],
    editable: true,
    content: "<p>Hello world</p>",
  });
  lastEditor = editor;
  return <EditorContent editor={editor} />;
}

async function mountSuggesting(
  attrs: Record<string, unknown> = {},
  enabled = true,
) {
  render(<Harness enabled={enabled} />);
  await waitFor(() => expect(lastEditor).not.toBeNull());
  viewState.current = { mode: "editing", author: ME };
  act(() => {
    lastEditor!
      .chain()
      .insertContentAt(lastEditor!.state.doc.content.size, {
        type: "docImage",
        attrs: { ...IMG, alt: "Diagram", caption: "Old", ...attrs },
      })
      .run();
  });
  viewState.current = { mode: "suggesting", author: ME };
  let pos = -1;
  lastEditor!.state.doc.descendants((n, p) => {
    if (n.type.name === "docImage") pos = p;
    return undefined;
  });
  act(() => {
    lastEditor!.commands.setNodeSelection(pos);
  });
  await waitFor(() =>
    expect(document.querySelector("[data-doc-image]")).not.toBeNull(),
  );
}

const attrsNow = () => imageNode(lastEditor as Editor)?.attrs ?? {};

describe("the figure in Suggesting mode (#4400 S3)", () => {
  it("offers Ask Agent and a suggested delete, with no direct-edit controls", async () => {
    await mountSuggesting();
    expect(screen.getByRole("button", { name: "Ask Agent" })).toBeTruthy();
    for (const name of ["Fit", "Wide", "Full", "Alt"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(document.querySelector(".oa-doc-img-handle")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Suggest delete" }));
    await waitFor(() => expect(attrsNow().suggestionType).toBe("delete"));
    expect(attrsNow().authorId).toBe("user-1");
    await waitFor(() =>
      expect(screen.getByText(/Suggested delete/).textContent).toContain(
        "Alice",
      ),
    );
    expect(document.querySelector(".oa-doc-img-sug-delete")).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/Saving|Saved/);
  });

  it("a caption typed there becomes a pending suggestion on blur", async () => {
    await mountSuggesting();
    const input = screen.getByLabelText("Suggest a caption");
    fireEvent.change(input, { target: { value: "Proposed" } });
    expect(attrsNow().pendingCaption).toBeNull();
    fireEvent.blur(input);
    await waitFor(() => expect(attrsNow().pendingCaption).toBe("Proposed"));
    expect(attrsNow().caption).toBe("Old");
    expect(attrsNow().suggestionType).toBe("caption");
  });

  it("suggesting a caption on a legacy alt-only image pre-fills alt and syncs both on accept (#6166)", async () => {
    await mountSuggesting({ alt: "Legacy chart", caption: null });
    const input = screen.getByLabelText(
      "Suggest a caption",
    ) as HTMLInputElement;
    expect(input.value).toBe("Legacy chart");
    fireEvent.change(input, { target: { value: "Refined chart" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(attrsNow().pendingCaption).toBe("Refined chart"),
    );
    const [s] = extractSuggestions(lastEditor!.state.doc);
    expect(s?.image).toMatchObject({
      op: "caption",
      oldCaption: "Legacy chart",
      newCaption: "Refined chart",
    });
    act(() => {
      acceptSuggestion(lastEditor!, s?.suggestionId as string, s?.authorId);
    });
    await waitFor(() => {
      expect(attrsNow()).toMatchObject({
        caption: "Refined chart",
        alt: "Refined chart",
        suggestionType: null,
        pendingCaption: null,
      });
    });
  });

  it("preserves distinct legacy alt on <img alt> until a caption suggestion is accepted (#6166)", async () => {
    await mountSuggesting({
      alt: "Launch traffic chart",
      caption: "Traffic in the week before launch",
    });
    expect(
      document.querySelector("[data-doc-image] img")?.getAttribute("alt"),
    ).toBe("Launch traffic chart");

    const input = screen.getByLabelText(
      "Suggest a caption",
    ) as HTMLInputElement;
    expect(input.value).toBe("Traffic in the week before launch");
    fireEvent.change(input, { target: { value: "Refined launch traffic" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(attrsNow().pendingCaption).toBe("Refined launch traffic"),
    );
    // Still preserves legacy alt while suggestion is pending.
    expect(
      document.querySelector("[data-doc-image] img")?.getAttribute("alt"),
    ).toBe("Launch traffic chart");

    const [s] = extractSuggestions(lastEditor!.state.doc);
    act(() => {
      acceptSuggestion(lastEditor!, s?.suggestionId as string, s?.authorId);
    });
    await waitFor(() => {
      expect(attrsNow()).toMatchObject({
        caption: "Refined launch traffic",
        alt: "Refined launch traffic",
        suggestionType: null,
        pendingCaption: null,
      });
      expect(
        document.querySelector("[data-doc-image] img")?.getAttribute("alt"),
      ).toBe("Refined launch traffic");
    });
  });

  it("shows the Insert badge on a suggested image", async () => {
    await mountSuggesting({
      suggestionType: "insert",
      suggestionId: "s-9",
      authorId: "user-2",
      authorName: "Product",
    });
    expect(screen.getByText(/\+ Suggested insert/).textContent).toContain(
      "Product",
    );
    expect(document.querySelector(".oa-doc-img-sug-insert")).not.toBeNull();
    // Another author's pending image offers no delete or caption.
    expect(screen.queryByRole("button", { name: "Suggest delete" })).toBeNull();
    expect(screen.queryByLabelText("Suggest a caption")).toBeNull();
  });

  it("flag off: no badge, no suggestion controls", async () => {
    await mountSuggesting(
      {
        suggestionType: "insert",
        suggestionId: "s-9",
        authorId: "user-2",
        authorName: "Product",
      },
      false,
    );
    expect(screen.queryByText(/Suggested insert/)).toBeNull();
    expect(screen.queryByRole("toolbar")).toBeNull();
    expect(document.querySelector(".oa-doc-img-sug-insert")).toBeNull();
  });
});
