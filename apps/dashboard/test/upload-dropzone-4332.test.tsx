// #4332: the upload DropZone must take every external file drop, and never
// leave Chrome a drop it can turn into "open image in tab".
import { DEFAULT_RUNTIME_FLAGS } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DRAG_SILENCE_MS, DropZone } from "../src/upload/DropZone";
import { OA_ARTIFACTS_MIME } from "../src/upload/fileDrag";
import { installClock } from "./clock";
import { arts, calls, installHarness, mount, server } from "./harness";

installHarness();

type Dt = Partial<Record<"types" | "items" | "files", unknown>>;

const FILES: Dt = { types: ["Files"], items: [], files: [] };

/** jsdom has no DragEvent: a cancelable Event carrying a DataTransfer. */
const fire = (target: EventTarget, type: string, transfer: Dt = FILES) => {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, "dataTransfer", { value: transfer });
  act(() => {
    target.dispatchEvent(e);
  });
  return e;
};

const overlay = () => document.querySelector<HTMLElement>(".up-drop");

describe("DropZone drag lifecycle (#4332)", () => {
  installClock();

  it("a pause past the old 400ms keeps the overlay; past the silence timer it hides but stays mounted, and the next dragover brings it back", async () => {
    render(<DropZone allowed />);
    const node = overlay();
    expect(node).not.toBeNull();
    expect(node?.hidden).toBe(true);

    expect(fire(document.body, "dragenter").defaultPrevented).toBe(true);
    expect(fire(document.body, "dragover").defaultPrevented).toBe(true);
    expect(node?.hidden).toBe(false);
    expect(document.documentElement).toHaveClass("oa-file-drag");

    // The user holds still: no dragover for 1s, well past the old 400ms.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(node?.hidden).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DRAG_SILENCE_MS);
    });
    // Hidden, never unmounted: Chrome may still aim the drop at this node.
    expect(overlay()).toBe(node);
    expect(node?.isConnected).toBe(true);
    expect(node?.hidden).toBe(true);

    // The drag was only paused: the next dragover restores the overlay.
    expect(fire(document.body, "dragover").defaultPrevented).toBe(true);
    expect(node?.hidden).toBe(false);

    // A drop on the overlay node itself bubbles to the window and is taken.
    const drop = fire(node as HTMLElement, "drop", {
      ...FILES,
      files: [new File(["# hi"], "notes.md")],
    });
    expect(drop.defaultPrevented).toBe(true);
    expect(node?.hidden).toBe(true);
    expect(overlay()).toBe(node);
  });

  it("reads a legacy DOMStringList of types", () => {
    render(<DropZone allowed />);
    const types = {
      length: 1,
      0: "Files",
      contains: (t: string) => t === "Files",
    };
    expect(fire(document.body, "dragenter", { types }).defaultPrevented).toBe(
      true,
    );
    expect(overlay()?.hidden).toBe(false);
  });

  it("an artifact drag (thumbnail Files plus the artifact type) draws no overlay and is not claimed", () => {
    render(<DropZone allowed />);
    const art = { types: ["Files", OA_ARTIFACTS_MIME] };
    expect(fire(document.body, "dragenter", art).defaultPrevented).toBe(false);
    expect(fire(document.body, "dragover", art).defaultPrevented).toBe(false);
    expect(overlay()?.hidden).toBe(true);
  });

  it("over the open upload popover: dragenter is cancelled and no overlay covers the popover", async () => {
    render(<DropZone allowed button compact />);
    fireEvent.click(
      screen.getByRole("button", { name: "Upload files or folder" }),
    );
    const title = await screen.findByText("Upload to Library");
    expect(title.closest("[data-upload-popover]")).not.toBeNull();
    // Before #4332 this returned un-cancelled: a release on that update lost
    // the drop to Chrome.
    expect(fire(title, "dragenter").defaultPrevented).toBe(true);
    expect(fire(title, "dragover").defaultPrevented).toBe(true);
    expect(overlay()?.hidden).toBe(true);
  });

  it("a disabled DropZone attaches nothing (the app guard covers it)", () => {
    render(<DropZone allowed={false} />);
    expect(overlay()).toBeNull();
    expect(fire(document.body, "dragover").defaultPrevented).toBe(false);
  });
});

describe("folder targets never claim an external file (#4332)", () => {
  const origWidth = window.innerWidth;
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1280,
    });
    server.use(
      ...createHandlers({
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          "folders.enabled": true,
          "library.dnd_context_menu": true,
        },
      }),
    );
  });
  afterEach(() => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: origWidth,
    });
  });

  it("after a lost artifact dragend, a file dropped on a folder chip uploads and moves nothing", async () => {
    const posts = calls("POST");
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const art = arts[2] ?? arts[0];
    const card = (
      await screen.findByRole("link", { name: art?.title })
    ).closest("article") as HTMLElement;
    expect(card.getAttribute("draggable")).toBe("true");
    const chip = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-folder-chip="FldResearch00003"]',
      );
      if (!el) throw new Error("waiting for the folder chip");
      return el;
    });

    // An artifact drag whose dragend never arrives (its card was replaced).
    const store = new Map<string, string>();
    const types: string[] = [];
    fireEvent.dragStart(card, {
      dataTransfer: {
        types,
        effectAllowed: "all",
        setData: (t: string, v: string) => {
          types.push(t);
          store.set(t, v);
        },
        getData: (t: string) => store.get(t) ?? "",
        setDragImage: () => {},
      },
    });
    expect(document.querySelector("[data-drag-ghost]")).not.toBeNull();

    // A file from the OS, straight onto the chip (no dragenter, so only the
    // chip's own claim is under test).
    fire(chip, "dragover");
    expect(chip).not.toHaveAttribute("data-drop-state");
    fire(chip, "drop", {
      types: ["Files"],
      items: [],
      files: [new File(["# hi"], "notes.md", { type: "text/markdown" })],
    });

    expect(
      await screen.findByRole("dialog", { name: "Create artifact" }),
    ).toBeInTheDocument();
    expect(posts.filter((c) => c.path.endsWith("/folder"))).toEqual([]);
  });
});
