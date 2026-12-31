// #4400 Slice 1: Images in Docs (docs.images) dashboard component tests.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorContent, useEditor } from "@tiptap/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DocImagePasteDrop,
  insertDocImage,
} from "../src/viewer/doc/DocImageNode";
import { contentExtensions } from "../src/viewer/doc/extensions";

// ProseMirror's scrollIntoView queries getClientRects/getBoundingClientRect, which jsdom omits.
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
  artifactId = "art_test_4400",
  enabled = true,
  canComment = true,
  onComment = null,
}: {
  artifactId?: string;
  enabled?: boolean;
  canComment?: boolean;
  onComment?: ((quote: string) => void) | null;
}) {
  const editor = useEditor({
    extensions: [
      ...contentExtensions(),
      DocImagePasteDrop.configure({
        artifactId,
        enabledRef: { current: enabled },
        canCommentRef: { current: canComment },
        onCommentRef: { current: onComment },
      }),
    ],
    content: "<p>Hello world</p>",
  });
  lastEditor = editor;
  return <EditorContent editor={editor} />;
}

describe("DocImageNode (#4400 Slice 1)", () => {
  const origCreateObjUrl = URL.createObjectURL;
  const origRevokeObjUrl = URL.revokeObjectURL;

  beforeEach(() => {
    lastEditor = null;
    URL.createObjectURL = vi.fn(() => "blob:mock-preview-1");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    URL.createObjectURL = origCreateObjUrl;
    URL.revokeObjectURL = origRevokeObjUrl;
  });

  it("uploads a PNG with CSRF header, shows optimistic preview, and resolves to API URL", async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    render(<Harness />);
    await waitFor(() => expect(lastEditor).not.toBeNull());

    const png = new File(
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
      "arch.png",
      {
        type: "image/png",
      },
    );
    insertDocImage(lastEditor!, png, "art_test_4400");

    expect(await screen.findByText(/Uploading arch\.png/)).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe("/api/v1/artifacts/art_test_4400/doc/images");
    expect((init?.headers as Record<string, string>)?.["X-OA-Request"]).toBe(
      "1",
    );
    expect(init?.credentials).toBe("same-origin");

    resolveFetch(
      new Response(
        JSON.stringify({ imageId: "img_01JFX9K2", mime: "image/png", size: 4 }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      ),
    );

    await waitFor(() => {
      const img = document.querySelector<HTMLImageElement>(
        "figure[data-doc-image] img, [data-doc-image] img",
      );
      expect(img?.getAttribute("src")).toBe(
        "/api/v1/artifacts/art_test_4400/doc/images/img_01JFX9K2",
      );
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-preview-1");
  });

  it("blocks SVG files inline with security copy and Dismiss button without calling fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    render(<Harness />);
    await waitFor(() => expect(lastEditor).not.toBeNull());

    const svg = new File(["<svg></svg>"], "logo.svg", {
      type: "image/svg+xml",
    });
    insertDocImage(lastEditor!, svg, "art_test_4400");

    expect(
      await screen.findByText("Unsupported file type: logo.svg"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/SVG files are blocked for security/),
    ).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(
        screen.queryByText("Unsupported file type: logo.svg"),
      ).not.toBeInTheDocument();
    });
  });

  it("shows Retry and Remove on upload failure, and Retry recovers in place", async () => {
    let attempt = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(
          JSON.stringify({ message: "Network interrupted" }),
          {
            status: 500,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response(
        JSON.stringify({ imageId: "img_retry_ok", mime: "image/png", size: 4 }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    });

    render(<Harness />);
    await waitFor(() => expect(lastEditor).not.toBeNull());

    const png = new File(
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
      "shot.png",
      {
        type: "image/png",
      },
    );
    insertDocImage(lastEditor!, png, "art_test_4400");

    expect(
      await screen.findByText("Could not upload shot.png"),
    ).toBeInTheDocument();
    expect(screen.getByText("Network interrupted")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      const img = document.querySelector<HTMLImageElement>(
        "[data-doc-image] img",
      );
      expect(img?.getAttribute("src")).toBe(
        "/api/v1/artifacts/art_test_4400/doc/images/img_retry_ok",
      );
    });
    expect(attempt).toBe(2);
  });

  it("supports Fit/Wide/Full/Comment/Ask Agent/Delete toolbar without Alt button or popover, and syncs inline caption to alt (#6166)", async () => {
    render(<Harness onComment={vi.fn()} />);
    await waitFor(() => expect(lastEditor).not.toBeNull());

    lastEditor!
      .chain()
      .focus()
      .insertContent({
        type: "docImage",
        attrs: {
          src: "/api/v1/artifacts/art_test_4400/doc/images/img_ready",
          imageId: "img_ready",
          width: "fit",
        },
      })
      .run();

    // Select the docImage node explicitly.
    let imgPos = -1;
    lastEditor!.state.doc.descendants((node, pos) => {
      if (node.type.name === "docImage") {
        imgPos = pos;
        return false;
      }
      return undefined;
    });
    expect(imgPos).toBeGreaterThanOrEqual(0);
    lastEditor!.commands.setNodeSelection(imgPos);

    const toolbar = await screen.findByRole("toolbar", {
      name: "Selected image controls",
    });
    expect(toolbar).toBeInTheDocument();
    expect(
      Array.from(toolbar.querySelectorAll("button")).map((b) => b.textContent),
    ).toEqual(["Fit", "Wide", "Full", "Comment", "Ask Agent", "Delete"]);
    expect(screen.queryByRole("button", { name: "Alt" })).toBeNull();
    expect(document.querySelector(".oa-doc-img-alt-pop")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Wide" }));
    await waitFor(() => {
      const wrapper = document.querySelector("[data-doc-image]");
      expect(wrapper?.getAttribute("data-width")).toBe("wide");
    });

    const getAttrs = () => {
      let attrs: Record<string, unknown> = {};
      lastEditor!.state.doc.descendants((node) => {
        if (node.type.name === "docImage") attrs = node.attrs;
        return undefined;
      });
      return attrs;
    };

    const captionInput = screen.getByLabelText("Image caption");
    fireEvent.change(captionInput, { target: { value: "R2 upload flow" } });
    await waitFor(() => {
      expect(getAttrs()).toMatchObject({
        caption: "R2 upload flow",
        alt: "R2 upload flow",
      });
      const img = document.querySelector<HTMLImageElement>(
        "[data-doc-image] img",
      );
      expect(img?.getAttribute("alt")).toBe("R2 upload flow");
    });

    // Clearing the caption clears both caption and alt (no ghost alt reappears).
    fireEvent.change(captionInput, { target: { value: "" } });
    await waitFor(() => {
      expect(getAttrs()).toMatchObject({ caption: null, alt: null });
      expect((captionInput as HTMLInputElement).value).toBe("");
      const img = document.querySelector<HTMLImageElement>(
        "[data-doc-image] img",
      );
      expect(img?.getAttribute("alt")).toBe("");
    });

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(document.querySelector("[data-doc-image]")).toBeNull();
    });
  });

  it("displays legacy alt-only image in the single Caption field/figcaption and clears both on clear (#6166)", async () => {
    render(<Harness />);
    await waitFor(() => expect(lastEditor).not.toBeNull());

    lastEditor!
      .chain()
      .focus()
      .insertContent({
        type: "docImage",
        attrs: {
          imageId: "img_legacy",
          alt: "Legacy chart",
          caption: null,
          width: "fit",
        },
      })
      .run();

    // Unselected: renders figcaption and <img alt> from legacy alt.
    await waitFor(() => {
      const cap = document.querySelector<HTMLElement>(
        "figcaption.oa-doc-img-caption",
      );
      expect(cap?.textContent).toBe("Legacy chart");
      const img = document.querySelector<HTMLImageElement>(
        "[data-doc-image] img",
      );
      expect(img?.getAttribute("alt")).toBe("Legacy chart");
    });

    // Select the legacy image: Caption input pre-fills with legacy alt.
    let imgPos = -1;
    lastEditor!.state.doc.descendants((node, pos) => {
      if (node.type.name === "docImage") {
        imgPos = pos;
        return false;
      }
      return undefined;
    });
    lastEditor!.commands.setNodeSelection(imgPos);

    const captionInput = (await screen.findByLabelText(
      "Image caption",
    )) as HTMLInputElement;
    expect(captionInput.value).toBe("Legacy chart");

    const getAttrs = () => {
      let attrs: Record<string, unknown> = {};
      lastEditor!.state.doc.descendants((node) => {
        if (node.type.name === "docImage") attrs = node.attrs;
        return undefined;
      });
      return attrs;
    };

    // Editing updates both caption and alt.
    fireEvent.change(captionInput, { target: { value: "Updated chart" } });
    await waitFor(() => {
      expect(getAttrs()).toMatchObject({
        caption: "Updated chart",
        alt: "Updated chart",
      });
      expect(
        document.querySelector("[data-doc-image] img")?.getAttribute("alt"),
      ).toBe("Updated chart");
    });

    // Clearing removes both caption and alt so legacy alt never resurfaces.
    fireEvent.change(captionInput, { target: { value: "" } });
    await waitFor(() => {
      expect(getAttrs()).toMatchObject({ caption: null, alt: null });
      expect(captionInput.value).toBe("");
      expect(
        document.querySelector("[data-doc-image] img")?.getAttribute("alt"),
      ).toBe("");
    });
  });

  it("preserves distinct legacy alt on <img alt> before edit and syncs both once caption is edited (#6166)", async () => {
    render(<Harness />);
    await waitFor(() => expect(lastEditor).not.toBeNull());

    lastEditor!
      .chain()
      .focus()
      .insertContent({
        type: "docImage",
        attrs: {
          imageId: "img_distinct_legacy",
          alt: "Launch traffic chart",
          caption: "Traffic in the week before launch",
          width: "fit",
        },
      })
      .run();

    // Unselected: <figcaption> shows caption, <img alt> preserves distinct legacy alt.
    await waitFor(() => {
      const cap = document.querySelector<HTMLElement>(
        "figcaption.oa-doc-img-caption",
      );
      expect(cap?.textContent).toBe("Traffic in the week before launch");
      const img = document.querySelector<HTMLImageElement>(
        "[data-doc-image] img",
      );
      expect(img?.getAttribute("alt")).toBe("Launch traffic chart");
    });

    // Select the image: inline Caption input shows caption, <img alt> still preserves legacy alt.
    let imgPos = -1;
    lastEditor!.state.doc.descendants((node, pos) => {
      if (node.type.name === "docImage") {
        imgPos = pos;
        return false;
      }
      return undefined;
    });
    lastEditor!.commands.setNodeSelection(imgPos);

    const captionInput = (await screen.findByLabelText(
      "Image caption",
    )) as HTMLInputElement;
    expect(captionInput.value).toBe("Traffic in the week before launch");
    expect(
      document.querySelector("[data-doc-image] img")?.getAttribute("alt"),
    ).toBe("Launch traffic chart");

    // Once edited, both caption and alt (and <img alt>) update together.
    fireEvent.change(captionInput, {
      target: { value: "Updated launch traffic" },
    });
    await waitFor(() => {
      let attrs: Record<string, unknown> = {};
      lastEditor!.state.doc.descendants((node) => {
        if (node.type.name === "docImage") attrs = node.attrs;
        return undefined;
      });
      expect(attrs).toMatchObject({
        caption: "Updated launch traffic",
        alt: "Updated launch traffic",
      });
      expect(
        document.querySelector("[data-doc-image] img")?.getAttribute("alt"),
      ).toBe("Updated launch traffic");
    });
  });
});
