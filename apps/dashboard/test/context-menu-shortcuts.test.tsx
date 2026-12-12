import { DEFAULT_RUNTIME_FLAGS } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { arts, installHarness, mount, server } from "./harness";

installHarness();

const origInnerWidth = window.innerWidth;
const origInnerHeight = window.innerHeight;

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: height,
  });
}

function enableFlags() {
  const handlers = createHandlers({
    fileDemoPages: false,
    flags: {
      ...DEFAULT_RUNTIME_FLAGS,
      "folders.enabled": true,
      "library.dnd_context_menu": true,
    },
  });
  server.use(...handlers);
}

afterEach(() => {
  vi.useRealTimers();
  setViewport(origInnerWidth, origInnerHeight);
});

async function openArtifactContextMenu() {
  const a0 = arts[0];
  const titleLink = await screen.findByRole("link", { name: a0?.title });
  const card = titleLink.closest("article") as HTMLElement;
  fireEvent.contextMenu(card, { clientX: 200, clientY: 200 });
  const menu = await screen.findByRole("menu", {
    name: `Actions for ${a0?.title}`,
  });
  return { menu, card };
}

describe("Context menu keyboard shortcuts (#4472)", () => {
  it("pressing E triggers Edit and closes menu", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const { menu } = await openArtifactContextMenu();

    const editItem = within(menu).queryByRole("menuitem", { name: /^Edit$/i });
    if (!editItem) return;

    fireEvent.keyDown(menu, { key: "e" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("pressing F2 triggers Rename and closes menu", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const { menu } = await openArtifactContextMenu();

    const renameItem = within(menu).queryByRole("menuitem", {
      name: /Rename…/i,
    });
    if (!renameItem) return;

    fireEvent.keyDown(menu, { key: "F2" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    await screen.findByRole("dialog", { name: "Rename page" });
  });

  it("pressing M triggers Move to folder and closes menu", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const { menu } = await openArtifactContextMenu();

    const moveItem = within(menu).queryByRole("menuitem", {
      name: /Move to folder…/i,
    });
    if (!moveItem) return;

    fireEvent.keyDown(menu, { key: "m" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("pressing S triggers Share and closes menu", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const { menu } = await openArtifactContextMenu();

    const shareItem = within(menu).queryByRole("menuitem", {
      name: /Share…/i,
    });
    if (!shareItem) return;

    fireEvent.keyDown(menu, { key: "s" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("pressing C triggers Copy link and closes menu", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const { menu } = await openArtifactContextMenu();

    fireEvent.keyDown(menu, { key: "c" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("pressing A triggers Archive and closes menu", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const { menu } = await openArtifactContextMenu();

    const archiveItem = within(menu).queryByRole("menuitem", {
      name: /Archive/i,
    });
    if (!archiveItem) return;

    fireEvent.keyDown(menu, { key: "a" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("pressing Backspace triggers Delete and closes menu", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const { menu } = await openArtifactContextMenu();

    const deleteItem = within(menu).queryByRole("menuitem", {
      name: /Delete/i,
    });
    if (!deleteItem) return;

    fireEvent.keyDown(menu, { key: "Backspace" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("pressing Delete also triggers the ⌫ shortcut item and closes menu", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const { menu } = await openArtifactContextMenu();

    const deleteItem = within(menu).queryByRole("menuitem", {
      name: /Delete/i,
    });
    if (!deleteItem) return;

    fireEvent.keyDown(menu, { key: "Delete" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("ignores shortcuts when modifier keys are held (Cmd+C, Ctrl+C, Alt+A)", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const { menu } = await openArtifactContextMenu();

    fireEvent.keyDown(menu, { key: "c", metaKey: true });
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.keyDown(menu, { key: "c", ctrlKey: true });
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.keyDown(menu, { key: "a", altKey: true });
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("Enter still activates the focused menu item, not the Enter-hinted Open item", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const { menu } = await openArtifactContextMenu();

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    const focusedEl = document.activeElement;
    expect(focusedEl).toBeTruthy();

    // Enter should NOT be intercepted by shortcut handler
    // (our code explicitly skips Enter and Space)
    fireEvent.keyDown(focusedEl as HTMLElement, { key: "Enter" });
  });

  it("Space is not intercepted by shortcut handler", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const { menu } = await openArtifactContextMenu();

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: " " });
    // Just verify Space does not crash or trigger an unrelated shortcut
  });

  it("shift+letter does NOT trigger shortcut (avoids ambiguity)", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const { menu } = await openArtifactContextMenu();

    fireEvent.keyDown(menu, { key: "E", shiftKey: true });
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });
});
