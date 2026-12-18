// #4400 Slice 2: inline image toolbar, resize handles, caption, alt, comment/ask.
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { EditorContent, useEditor } from "@tiptap/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractAskAnchor } from "../src/viewer/doc/DocBottomBar";
import {
  cleanImageText,
  DOC_ASK_AGENT_EVENT,
  DocImagePasteDrop,
  docImageSource,
  snapDocImageWidth,
} from "../src/viewer/doc/DocImageNode";
import { contentExtensions } from "../src/viewer/doc/extensions";

if (typeof Range !== "undefined") {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  }
}
if (typeof Element !== "undefined" && !Element.prototype.getClientRects) {
  Element.prototype.getClientRects = () =>
    ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {},
    }) as unknown as DOMRectList;
}

let lastEditor: ReturnType<typeof useEditor> | null = null;

function Harness({
  enabled = true,
  editable = true,
  canComment = true,
  onComment = null,
  directEditing,
}: {
  directEditing?: boolean;
  enabled?: boolean;
  editable?: boolean;
  canComment?: boolean;
  onComment?: ((quote: string) => void) | null;
}) {
  const editor = useEditor({
    extensions: [
      ...contentExtensions(),
      DocImagePasteDrop.configure({
        artifactId: "art_s2",
        enabledRef: { current: enabled },
        canCommentRef: { current: canComment },
        ...(directEditing === undefined
          ? {}
          : { directEditingRef: { current: directEditing } }),
        onCommentRef: { current: onComment },
      }),
    ],
    editable,
    content: "<p>Hello world</p>",
  });
  lastEditor = editor;
  return <EditorContent editor={editor} />;
}

function imageAttrs(): Record<string, unknown> {
  let attrs: Record<string, unknown> = {};
  lastEditor!.state.doc.descendants((node) => {
    if (node.type.name === "docImage") attrs = node.attrs;
    return undefined;
  });
  return attrs;
}

async function mountWithImage(
  props: Parameters<typeof Harness>[0] = {},
  attrs: Record<string, unknown> = {},
) {
  render(<Harness {...props} />);
  await waitFor(() => expect(lastEditor).not.toBeNull());
  act(() => {
    lastEditor!
      .chain()
      .insertContent({
        type: "docImage",
        attrs: { imageId: "img_ready", width: "fit", ...attrs },
      })
      .run();
  });
  let pos = -1;
  lastEditor!.state.doc.descendants((node, p) => {
    if (node.type.name === "docImage") pos = p;
    return undefined;
  });
  act(() => {
    lastEditor!.commands.setNodeSelection(pos);
  });
  await waitFor(() =>
    expect(document.querySelector("[data-doc-image]")).not.toBeNull(),
  );
}

describe("docImage inline controls (#4400 Slice 2)", () => {
  beforeEach(() => {
    lastEditor = null;
  });
  afterEach(() => vi.restoreAllMocks());

  it("flag off: no toolbar, handles or caption input; the figure and caption still render", async () => {
    await mountWithImage({ enabled: false }, { caption: "Fig 1" });
    expect(screen.queryByRole("toolbar")).toBeNull();
    expect(document.querySelector(".oa-doc-img-handle")).toBeNull();
    expect(screen.queryByLabelText("Image caption")).toBeNull();
    expect(screen.getByText("Fig 1").tagName).toBe("FIGCAPTION");
    // An image written as doc.md carries only imageId: the src is derived.
    expect(
      document.querySelector("[data-doc-image] img")?.getAttribute("src"),
    ).toBe("/api/v1/artifacts/art_s2/doc/images/img_ready");
  });

  it("flag on: Fit / Wide / Full presets update the width attr", async () => {
    await mountWithImage();
    expect(screen.getByRole("toolbar")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Wide" }));
    await waitFor(() => expect(imageAttrs().width).toBe("wide"));
    fireEvent.click(screen.getByRole("button", { name: "Full" }));
    await waitFor(() => expect(imageAttrs().width).toBe("full"));
    fireEvent.click(screen.getByRole("button", { name: "Fit" }));
    await waitFor(() => expect(imageAttrs().width).toBe("fit"));
  });

  it("edits the caption inline and the alt text in a popover, never showing Saving", async () => {
    await mountWithImage();
    fireEvent.change(screen.getByLabelText("Image caption"), {
      target: { value: "Figure 1" },
    });
    await waitFor(() => expect(imageAttrs().caption).toBe("Figure 1"));
    fireEvent.change(screen.getByLabelText("Image caption"), {
      target: { value: "" },
    });
    await waitFor(() => expect(imageAttrs().caption).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Alt" }));
    fireEvent.change(screen.getByLabelText(/Alt text/), {
      target: { value: "  R2 flow " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(imageAttrs().alt).toBe("R2 flow"));
    expect(document.body.textContent).not.toMatch(/Saving|Saved/);
  });

  it("drag handles snap to a preset; arrow keys step the presets", async () => {
    const offset = vi
      .spyOn(HTMLElement.prototype, "offsetWidth", "get")
      .mockReturnValue(400);
    const client = vi
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockReturnValue(500);
    await mountWithImage();
    const right = document.querySelector<HTMLElement>(
      '.oa-doc-img-handle[data-side="right"]',
    )!;
    // 400 + 2 * 100 = 600 on a 500 column: past the edge, so full.
    fireEvent.pointerDown(right, { clientX: 0, pointerId: 1 });
    fireEvent.pointerMove(right, { clientX: 100, pointerId: 1 });
    fireEvent.pointerUp(right, { clientX: 100, pointerId: 1 });
    await waitFor(() => expect(imageAttrs().width).toBe("full"));

    const left = document.querySelector<HTMLElement>(
      '.oa-doc-img-handle[data-side="left"]',
    )!;
    // Dragging the left edge right by 20 shrinks: 400 - 40 = 360 / 500 = fit.
    fireEvent.pointerDown(left, { clientX: 0, pointerId: 1 });
    fireEvent.pointerUp(left, { clientX: 20, pointerId: 1 });
    await waitFor(() => expect(imageAttrs().width).toBe("fit"));

    fireEvent.keyDown(left, { key: "ArrowRight" });
    await waitFor(() => expect(imageAttrs().width).toBe("wide"));
    fireEvent.keyDown(left, { key: "ArrowLeft" });
    await waitFor(() => expect(imageAttrs().width).toBe("fit"));
    offset.mockRestore();
    client.mockRestore();
  });

  it("Comment hands the image's doc.md line, quoted, to the composer; Ask Agent fires the event", async () => {
    const onComment = vi.fn();
    const asked = vi.fn();
    window.addEventListener(DOC_ASK_AGENT_EVENT, asked);
    await mountWithImage({ onComment }, { alt: "R2 flow" });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(onComment).toHaveBeenCalledWith(
      "> ![R2 flow](oa-doc-image://img_ready)\n\n",
    );
    fireEvent.click(screen.getByRole("button", { name: "Ask Agent" }));
    expect(asked).toHaveBeenCalledTimes(1);
    window.removeEventListener(DOC_ASK_AGENT_EVENT, asked);
  });

  it("Ask Agent anchors on the selected image's doc.md line", async () => {
    await mountWithImage({}, { alt: "R2 flow" });
    const anchor = extractAskAnchor(lastEditor!, false);
    expect(anchor).toMatchObject({
      kind: "block",
      exact: "![R2 flow](oa-doc-image://img_ready)",
    });
    expect(anchor.label).toContain("R2 flow");
  });

  it("Delete removes the image", async () => {
    await mountWithImage();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(document.querySelector("[data-doc-image]")).toBeNull(),
    );
  });

  it("a viewer (read-only, cannot comment) gets no controls and cannot mutate", async () => {
    await mountWithImage({ editable: false, canComment: false });
    expect(screen.queryByRole("toolbar")).toBeNull();
    expect(screen.queryByLabelText("Image caption")).toBeNull();
    expect(document.querySelector(".oa-doc-img-handle")).toBeNull();
    expect(imageAttrs().width).toBe("fit");
  });

  it("a commenter (read-only) gets Comment and Ask Agent only", async () => {
    await mountWithImage({ editable: false, onComment: vi.fn() });
    expect(screen.getByRole("button", { name: "Comment" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Ask Agent" }),
    ).toBeInTheDocument();
    for (const name of ["Fit", "Wide", "Full", "Alt", "Delete"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByLabelText("Image caption")).toBeNull();
    expect(document.querySelector(".oa-doc-img-handle")).toBeNull();
  });

  it("a suggesting commenter (editable, not direct editing) gets Comment and Ask Agent only", async () => {
    await mountWithImage({ directEditing: false, onComment: vi.fn() });
    expect(screen.getByRole("button", { name: "Comment" })).toBeInTheDocument();
    for (const name of ["Fit", "Wide", "Full", "Alt", "Delete"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByLabelText("Image caption")).toBeNull();
    expect(document.querySelector(".oa-doc-img-handle")).toBeNull();
    expect(imageAttrs().width).toBe("fit");
  });

  it("snaps a dragged width to the three presets and cleans typed text", () => {
    expect(snapDocImageWidth(300, 500)).toBe("fit");
    expect(snapDocImageWidth(480, 500)).toBe("wide");
    expect(snapDocImageWidth(560, 500)).toBe("full");
    expect(snapDocImageWidth(100, 0)).toBe("fit");
    expect(cleanImageText("a\nb")).toBe("a b");
    expect(cleanImageText("   ")).toBeNull();
    expect(cleanImageText("x".repeat(600))).toHaveLength(500);
    expect(docImageSource(null, "img_1")).toBe("![](oa-doc-image://img_1)");
  });
});
