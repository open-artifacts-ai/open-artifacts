import { DEFAULT_RUNTIME_FLAGS } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getTransparentDragImage,
  TRANSPARENT_DRAG_IMAGE_SRC,
} from "../src/folders/FolderDndContext";
import { arts, installHarness, mount, server } from "./harness";

installHarness();

const origInnerWidth = window.innerWidth;

function setDesktopViewport() {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: 1280,
  });
}

function enableFlags(dnd: boolean) {
  server.use(
    ...createHandlers({
      // #4372: the root lists unfiled pages; keep the demo pages there.
      fileDemoPages: false,
      flags: {
        ...DEFAULT_RUNTIME_FLAGS,
        "folders.enabled": true,
        "library.dnd_context_menu": dnd,
      },
    }),
  );
}

function makeDataTransfer() {
  const store = new Map<string, string>();
  return {
    types: [] as string[],
    effectAllowed: "all",
    dropEffect: "none",
    setData: (type: string, val: string) => store.set(type, val),
    getData: (type: string) => store.get(type) ?? "",
    setDragImage: vi.fn(),
  };
}

function expectTransparentImage(img: unknown) {
  expect(img).toBeInstanceOf(HTMLImageElement);
  expect(img).not.toBeInstanceOf(HTMLCanvasElement);
  const el = img as HTMLImageElement;
  expect(el.src).toBe(TRANSPARENT_DRAG_IMAGE_SRC);
  expect(el.src.startsWith("data:image/gif;base64,")).toBe(true);
  expect(el.width).toBe(1);
  expect(el.height).toBe(1);
  // Detached: never mounted, so it cannot affect layout.
  expect(el.isConnected).toBe(false);
}

afterEach(() => {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: origInnerWidth,
  });
});

describe("#4328 transparent native drag image", () => {
  it("is a pre-loaded 1x1 transparent GIF HTMLImageElement, not a detached canvas", () => {
    expect(TRANSPARENT_DRAG_IMAGE_SRC).toBe(
      "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
    );
    const img = getTransparentDragImage();
    expectTransparentImage(img);
  });

  it("is created once on module load and reused for every drag", () => {
    const first = getTransparentDragImage();
    const second = getTransparentDragImage();
    expect(first).not.toBeNull();
    expect(second).toBe(first);
  });
});

describe("#4328 Library DnD suppresses the native drag ghost", () => {
  it("card dragstart passes the pre-loaded transparent image to setDragImage at 0,0", async () => {
    setDesktopViewport();
    enableFlags(true);
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });

    const target = arts[2] ?? arts[0];
    const titleLink = await screen.findByRole("link", { name: target.title });
    const card = titleLink.closest("article") as HTMLElement;
    expect(card.getAttribute("draggable")).toBe("true");

    const dt = makeDataTransfer();
    fireEvent.dragStart(card, { dataTransfer: dt, clientX: 120, clientY: 220 });

    expect(dt.setDragImage).toHaveBeenCalledTimes(1);
    const [img, x, y] = dt.setDragImage.mock.calls[0] ?? [];
    expectTransparentImage(img);
    expect(img).toBe(getTransparentDragImage());
    expect([x, y]).toEqual([0, 0]);
    // The custom pill is still the only visible ghost.
    expect(document.querySelector("[data-drag-ghost]")).not.toBeNull();
    fireEvent.dragEnd(card, { dataTransfer: dt });
  });

  it("card title links and thumbnails are draggable=false while the card owns the drag", async () => {
    setDesktopViewport();
    enableFlags(true);
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });

    const cards = await waitFor(() => {
      const els = Array.from(
        document.querySelectorAll<HTMLElement>(
          'article[data-artifact-id][draggable="true"]',
        ),
      );
      if (els.length === 0) throw new Error("Waiting for draggable cards");
      return els;
    });
    for (const card of cards) {
      const links = card.querySelectorAll("a");
      expect(links.length).toBeGreaterThan(0);
      for (const a of links) expect(a.getAttribute("draggable")).toBe("false");
      for (const img of card.querySelectorAll("img")) {
        expect(img.getAttribute("draggable")).toBe("false");
      }
    }
    // At least one draggable card has a thumbnail <img> to cover.
    const thumbs = cards.flatMap((c) =>
      Array.from(c.querySelectorAll(".lib-thumb img")),
    );
    expect(thumbs.length).toBeGreaterThan(0);
  });

  it("list rows: title links are draggable=false and dragstart uses the transparent image", async () => {
    setDesktopViewport();
    enableFlags(true);
    mount("/?view=list");
    await screen.findByRole("heading", { level: 1, name: "Library" });

    const rows = await waitFor(() => {
      const els = Array.from(
        document.querySelectorAll<HTMLElement>(
          'article.lib-row[data-artifact-id][draggable="true"]',
        ),
      );
      if (els.length === 0) throw new Error("Waiting for draggable rows");
      return els;
    });
    for (const row of rows) {
      const links = row.querySelectorAll("a");
      expect(links.length).toBeGreaterThan(0);
      for (const a of links) expect(a.getAttribute("draggable")).toBe("false");
      for (const img of row.querySelectorAll("img")) {
        expect(img.getAttribute("draggable")).toBe("false");
      }
    }

    const row = rows[0] as HTMLElement;
    const dt = makeDataTransfer();
    fireEvent.dragStart(row, { dataTransfer: dt, clientX: 80, clientY: 300 });
    expect(dt.setDragImage).toHaveBeenCalledTimes(1);
    const [img, x, y] = dt.setDragImage.mock.calls[0] ?? [];
    expectTransparentImage(img);
    expect([x, y]).toEqual([0, 0]);
    fireEvent.dragEnd(row, { dataTransfer: dt });
  });

  it("flag off: inner links and thumbnails keep native drag (no draggable attribute)", async () => {
    setDesktopViewport();
    enableFlags(false);
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });

    const titleLink = await screen.findByRole("link", { name: arts[0]?.title });
    const card = titleLink.closest("article") as HTMLElement;
    expect(card.getAttribute("draggable")).toBeNull();
    const all = Array.from(
      document.querySelectorAll<HTMLElement>(
        "article[data-artifact-id] a, article[data-artifact-id] img",
      ),
    );
    expect(all.length).toBeGreaterThan(0);
    for (const el of all) expect(el.getAttribute("draggable")).toBeNull();
  });
});
