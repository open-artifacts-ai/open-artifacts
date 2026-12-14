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
}: {
  artifactId?: string;
  enabled?: boolean;
}) {
  const editor = useEditor({
    extensions: [
      ...contentExtensions(),
      DocImagePasteDrop.configure({
        artifactId,
        enabledRef: { current: enabled },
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

  it("supports Fit/Wide/Full width presets, Alt popover, and Delete when selected", async () => {
    render(<Harness />);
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

    fireEvent.click(screen.getByRole("button", { name: "Wide" }));
    await waitFor(() => {
      const wrapper = document.querySelector("[data-doc-image]");
      expect(wrapper?.getAttribute("data-width")).toBe("wide");
    });

    fireEvent.click(screen.getByRole("button", { name: "Alt" }));
    const altInput = screen.getByLabelText(/Alt text/);
    fireEvent.change(altInput, { target: { value: "R2 upload flow" } });
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => {
      const img = document.querySelector<HTMLImageElement>(
        "[data-doc-image] img",
      );
      expect(img?.getAttribute("alt")).toBe("R2 upload flow");
    });

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(document.querySelector("[data-doc-image]")).toBeNull();
    });
  });
});
