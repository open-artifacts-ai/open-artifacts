// #4400 Slice 2: inline image toolbar, resize handles, caption, alt, comment/ask.
import {
  docFragment,
  docToMarkdown,
  docToYXmlFragment,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { resolveTextAnchor } from "@oa/shared";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { EditorContent, useEditor } from "@tiptap/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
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

  it("edits the unified caption inline (syncing alt under the hood, no Alt button/popover or Saving chrome)", async () => {
    await mountWithImage();
    expect(screen.queryByRole("button", { name: "Alt" })).toBeNull();
    expect(document.querySelector(".oa-doc-img-alt-pop")).toBeNull();

    fireEvent.change(screen.getByLabelText("Image caption"), {
      target: { value: "Figure 1" },
    });
    await waitFor(() => {
      expect(imageAttrs().caption).toBe("Figure 1");
      expect(imageAttrs().alt).toBe("Figure 1");
      expect(
        document.querySelector("[data-doc-image] img")?.getAttribute("alt"),
      ).toBe("Figure 1");
    });
    fireEvent.change(screen.getByLabelText("Image caption"), {
      target: { value: "" },
    });
    await waitFor(() => {
      expect(imageAttrs().caption).toBeNull();
      expect(imageAttrs().alt).toBeNull();
      expect(
        document.querySelector("[data-doc-image] img")?.getAttribute("alt"),
      ).toBe("");
    });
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

  it("escapes captions with brackets in Comment and Ask Agent anchors so both resolve as exact against exported doc.md (#6166)", async () => {
    const onComment = vi.fn();
    await mountWithImage(
      { onComment },
      { caption: "Q1 [net]", alt: "Q1 [net]" },
    );

    const exportedMd = docToMarkdown(lastEditor!.state.doc);
    expect(exportedMd).toContain("![Q1 \\[net\\]](oa-doc-image://img_ready)");

    // Comment button quotes the escaped Markdown image line and resolves exact.
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(onComment).toHaveBeenCalledWith(
      "> ![Q1 \\[net\\]](oa-doc-image://img_ready)\n\n",
    );
    const commentedExact = String(onComment.mock.calls[0]?.[0] ?? "")
      .replace(/^> /, "")
      .trim();
    expect(
      resolveTextAnchor(exportedMd, {
        kind: "text",
        version: 1,
        exact: commentedExact,
        prefix: "",
        suffix: "",
      }),
    ).toMatchObject({ state: "exact" });

    // Ask Agent anchor uses the exact escaped Markdown line and resolves exact.
    const askAnchor = extractAskAnchor(lastEditor!, false);
    expect(askAnchor.kind).toBe("block");
    if (askAnchor.kind !== "block") {
      throw new Error("Expected block anchor");
    }
    expect(askAnchor.exact).toBe("![Q1 \\[net\\]](oa-doc-image://img_ready)");
    expect(
      resolveTextAnchor(exportedMd, {
        kind: "text",
        version: 1,
        exact: askAnchor.exact,
        prefix: "",
        suffix: "",
      }),
    ).toMatchObject({ state: "exact" });
  });

  it("matches doc.md 1:1 for Comment and Ask Agent on legacy images with distinct alt and caption (#6166)", async () => {
    const onComment = vi.fn();
    await mountWithImage(
      { onComment },
      {
        alt: "Launch [chart]",
        caption: "Traffic in the week before launch",
      },
    );

    const exportedMd = docToMarkdown(lastEditor!.state.doc);
    expect(exportedMd).toContain(
      "![Launch \\[chart\\]](oa-doc-image://img_ready)",
    );

    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const commentedExact = String(onComment.mock.calls[0]?.[0] ?? "")
      .replace(/^> /, "")
      .trim();
    expect(commentedExact).toBe(
      "![Launch \\[chart\\]](oa-doc-image://img_ready)",
    );
    expect(
      resolveTextAnchor(exportedMd, {
        kind: "text",
        version: 1,
        exact: commentedExact,
        prefix: "",
        suffix: "",
      }),
    ).toMatchObject({ state: "exact" });

    const askAnchor = extractAskAnchor(lastEditor!, false);
    expect(askAnchor.kind).toBe("block");
    if (askAnchor.kind !== "block") {
      throw new Error("Expected block anchor");
    }
    expect(askAnchor.exact).toBe(
      "![Launch \\[chart\\]](oa-doc-image://img_ready)",
    );
    expect(
      resolveTextAnchor(exportedMd, {
        kind: "text",
        version: 1,
        exact: askAnchor.exact,
        prefix: "",
        suffix: "",
      }),
    ).toMatchObject({ state: "exact" });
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

  it("persists custom widths when dragged smaller than fit and clamps to 80px (#5785)", async () => {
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
    // Drag right edge left by 100px: 400 - 200 = 200px (0.4 of 500px column).
    fireEvent.pointerDown(right, { clientX: 200, pointerId: 1 });
    fireEvent.pointerMove(right, { clientX: 100, pointerId: 1 });
    fireEvent.pointerUp(right, { clientX: 100, pointerId: 1 });
    await waitFor(() => expect(imageAttrs().width).toBe("200px"));

    const wrapper = document.querySelector<HTMLElement>("[data-doc-image]")!;
    expect(wrapper.getAttribute("data-width")).toBe("200px");
    expect(wrapper.classList.contains("oa-doc-img-custom")).toBe(true);
    expect(wrapper.style.width).toBe("200px");
    expect(wrapper.style.maxWidth).toBe("100%");
    // No preset button is active for a custom width.
    for (const label of ["Fit", "Wide", "Full"]) {
      expect(screen.getByRole("button", { name: label })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
    }

    // Round-trips cleanly through Yjs without schema errors.
    const ydoc = new Y.Doc();
    docToYXmlFragment(lastEditor!.state.doc, docFragment(ydoc));
    const roundTripped = yXmlFragmentToDoc(docFragment(ydoc));
    let persistedWidth: unknown = null;
    roundTripped.descendants((n) => {
      if (n.type.name === "docImage") persistedWidth = n.attrs.width;
      return undefined;
    });
    expect(persistedWidth).toBe("200px");

    // Dragging below 80px clamps cleanly to 80px instead of bouncing to fit.
    fireEvent.pointerDown(right, { clientX: 200, pointerId: 2 });
    fireEvent.pointerUp(right, { clientX: 0, pointerId: 2 });
    await waitFor(() => expect(imageAttrs().width).toBe("80px"));

    // Clicking a toolbar preset switches back cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Wide" }));
    await waitFor(() => expect(imageAttrs().width).toBe("wide"));
    offset.mockRestore();
    client.mockRestore();
  });

  it("arrow keys step custom widths by 20px and can snap back into fit (#5785)", async () => {
    const client = vi
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockReturnValue(500);
    await mountWithImage({}, { width: "200px" });
    const left = document.querySelector<HTMLElement>(
      '.oa-doc-img-handle[data-side="left"]',
    )!;
    fireEvent.keyDown(left, { key: "ArrowLeft" });
    await waitFor(() => expect(imageAttrs().width).toBe("180px"));
    fireEvent.keyDown(left, { key: "ArrowRight" });
    await waitFor(() => expect(imageAttrs().width).toBe("200px"));

    // Stepping into the fit snap zone [0.72, 0.8] snaps to "fit".
    act(() => {
      lastEditor!.commands.updateAttributes("docImage", { width: "350px" });
    });
    await waitFor(() => expect(imageAttrs().width).toBe("350px"));
    fireEvent.keyDown(left, { key: "ArrowRight" });
    await waitFor(() => expect(imageAttrs().width).toBe("fit"));
    client.mockRestore();
  });

  it("clamps a custom width to maxWidth: 100% so narrow viewports never overflow (#5785)", async () => {
    await mountWithImage({}, { width: "480px" });
    const wrapper = document.querySelector<HTMLElement>("[data-doc-image]")!;
    expect(wrapper.classList.contains("oa-doc-img-custom")).toBe(true);
    expect(wrapper.style.width).toBe("480px");
    expect(wrapper.style.maxWidth).toBe("100%");
  });

  it("snaps a dragged width near presets, preserves custom widths, and cleans typed text", () => {
    expect(snapDocImageWidth(50, 500)).toBe("80px");
    expect(snapDocImageWidth(200, 500)).toBe("200px");
    expect(snapDocImageWidth(300, 500)).toBe("300px");
    expect(snapDocImageWidth(360, 500)).toBe("fit");
    expect(snapDocImageWidth(400, 500)).toBe("fit");
    expect(snapDocImageWidth(430, 500)).toBe("430px");
    expect(snapDocImageWidth(480, 500)).toBe("wide");
    expect(snapDocImageWidth(560, 500)).toBe("full");
    expect(snapDocImageWidth(100, 0)).toBe("fit");
    expect(snapDocImageWidth(Number.NaN, 500)).toBe("fit");
    expect(cleanImageText("a\nb")).toBe("a b");
    expect(cleanImageText("   ")).toBeNull();
    expect(cleanImageText("x".repeat(600))).toHaveLength(500);
    expect(docImageSource(null, "img_1")).toBe("![](oa-doc-image://img_1)");
  });
});
