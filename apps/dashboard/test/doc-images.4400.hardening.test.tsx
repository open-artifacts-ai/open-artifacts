// #4400 S2 hardening: the image src comes from the imageId route only, and an
// upload in flight never puts editor-local attrs into the synced Y doc.
import {
  docFragment,
  docToYXmlFragment,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { render, waitFor } from "@testing-library/react";
import { EditorContent, useEditor } from "@tiptap/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  DocImagePasteDrop,
  docImageDisplaySrc,
  docImageRoute,
  insertDocImage,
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

function Harness() {
  const editor = useEditor({
    extensions: [
      ...contentExtensions(),
      DocImagePasteDrop.configure({
        artifactId: "art_mine",
        enabledRef: { current: true },
      }),
    ],
    content: "<p>Hello world</p>",
  });
  lastEditor = editor;
  return <EditorContent editor={editor} />;
}

function ed() {
  if (!lastEditor) throw new Error("no editor");
  return lastEditor;
}

const ROUTE = "/api/v1/artifacts/art_mine/doc/images/img_ok1";

function insert(attrs: Record<string, unknown>) {
  lastEditor?.chain().focus().insertContent({ type: "docImage", attrs }).run();
}

describe("docImageRoute", () => {
  it("builds this artifact's route from a valid imageId only", () => {
    expect(docImageRoute("art_mine", "img_ok1")).toBe(ROUTE);
    expect(docImageRoute("art_mine", null)).toBeNull();
    expect(docImageRoute("art_mine", "../x")).toBeNull();
    expect(docImageRoute(undefined, "img_ok1")).toBeNull();
  });
});

describe("DocImage view src (#4400 S2)", () => {
  beforeEach(() => {
    lastEditor = null;
  });

  it.each([
    "https://evil.example/x.png",
    "javascript:alert(1)",
    "data:image/svg+xml,<svg/>",
    "/api/v1/artifacts/art_other/doc/images/img_ok1",
  ])("renders the route, not src %s, when imageId is set", async (src) => {
    render(<Harness />);
    await waitFor(() => expect(lastEditor).not.toBeNull());
    insert({ src, imageId: "img_ok1" });
    await waitFor(() => {
      expect(
        document.querySelector("[data-doc-image] img")?.getAttribute("src"),
      ).toBe(ROUTE);
    });
  });

  it("renders a safe external https:// src with referrerpolicy=no-referrer when imageId is null (#6161)", async () => {
    expect(
      docImageDisplaySrc("art_mine", null, "https://cdn.example.com/pic.png"),
    ).toBe("https://cdn.example.com/pic.png");
    expect(
      docImageDisplaySrc(
        "art_mine",
        "img_ok1",
        "https://cdn.example.com/pic.png",
      ),
    ).toBe(ROUTE);
    render(<Harness />);
    await waitFor(() => expect(lastEditor).not.toBeNull());
    insert({ src: "https://cdn.example.com/pic.png", alt: "Chart" });
    await waitFor(() => {
      const img = document.querySelector("[data-doc-image] img");
      expect(img?.getAttribute("src")).toBe("https://cdn.example.com/pic.png");
      expect(img?.getAttribute("referrerpolicy")).toBe("no-referrer");
    });
  });

  it.each([
    "javascript:alert(1)",
    "data:image/svg+xml;base64,PHN2Zy8+",
    "data:text/html,<script>alert(1)</script>",
    "http://insecure.example/x.png",
    "file:///etc/passwd",
    "blob:http://x/1",
    "/api/v1/artifacts/art_other/doc/images/img_ok1",
  ])("renders no image for unsafe src %s without an imageId", async (src) => {
    expect(docImageDisplaySrc("art_mine", null, src)).toBeNull();
    render(<Harness />);
    await waitFor(() => expect(lastEditor).not.toBeNull());
    insert({ src });
    await waitFor(() => {
      expect(document.querySelector("[data-doc-image]")).not.toBeNull();
    });
    expect(document.querySelector("[data-doc-image] img")).toBeNull();
  });
});

describe("an upload in flight (#4400 S2)", () => {
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  beforeEach(() => {
    lastEditor = null;
    URL.createObjectURL = vi.fn(() => "blob:mock-preview-1");
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });

  it("keeps upload state out of the doc that y-prosemirror syncs", async () => {
    let resolveFetch!: (res: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () => new Promise<Response>((r) => (resolveFetch = r)),
    );
    render(<Harness />);
    await waitFor(() => expect(lastEditor).not.toBeNull());
    const file = new File([new Uint8Array([0x89, 0x50])], "a.png", {
      type: "image/png",
    });
    insertDocImage(ed(), file, "art_mine");
    await waitFor(() =>
      expect(document.querySelector('[data-state="uploading"]')).not.toBeNull(),
    );

    // What the collaboration binding writes while the placeholder shows.
    const ydoc = new Y.Doc();
    docToYXmlFragment(ed().state.doc, docFragment(ydoc));
    expect(() => yXmlFragmentToDoc(docFragment(ydoc))).not.toThrow();
    let imageNodes = 0;
    ed().state.doc.descendants((n) => {
      if (n.type.name === "docImage") imageNodes += 1;
    });
    expect(imageNodes).toBe(0);

    resolveFetch(
      new Response(
        JSON.stringify({ imageId: "img_done", mime: "image/png", size: 2 }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      ),
    );
    await waitFor(() => {
      expect(
        document.querySelector("[data-doc-image] img")?.getAttribute("src"),
      ).toBe("/api/v1/artifacts/art_mine/doc/images/img_done");
    });
    const after = new Y.Doc();
    docToYXmlFragment(ed().state.doc, docFragment(after));
    const read = yXmlFragmentToDoc(docFragment(after));
    let found: Record<string, unknown> | null = null;
    read.descendants((n) => {
      if (n.type.name === "docImage") found = n.attrs;
    });
    expect(found).toMatchObject({ imageId: "img_done" });
  });

  it("keeps a failed upload's error out of the synced doc too", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ message: "boom" }), { status: 500 }),
    );
    render(<Harness />);
    await waitFor(() => expect(lastEditor).not.toBeNull());
    insertDocImage(
      ed(),
      new File([new Uint8Array([1])], "b.png", { type: "image/png" }),
      "art_mine",
    );
    await waitFor(() =>
      expect(document.querySelector('[data-state="error"]')).not.toBeNull(),
    );
    const ydoc = new Y.Doc();
    docToYXmlFragment(ed().state.doc, docFragment(ydoc));
    expect(() => yXmlFragmentToDoc(docFragment(ydoc))).not.toThrow();
  });
});
