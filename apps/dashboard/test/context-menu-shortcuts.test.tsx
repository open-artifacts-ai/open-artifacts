import { DEFAULT_RUNTIME_FLAGS } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ContextMenuSpec,
  LibraryContextMenuProvider,
  useLibraryContextMenu,
} from "../src/library/ContextMenu";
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

function AutoOpenMenu({ spec }: { spec: ContextMenuSpec }) {
  const { openMenu } = useLibraryContextMenu();
  useEffect(() => {
    openMenu(spec);
  }, [openMenu, spec]);
  return null;
}

function renderOpenMenu(spec: ContextMenuSpec) {
  setViewport(1280, 900);
  return render(
    <LibraryContextMenuProvider>
      <AutoOpenMenu spec={spec} />
    </LibraryContextMenuProvider>,
  );
}

function buildSpySpec(overrides?: { disabledIds?: string[] }) {
  const disabled = new Set(overrides?.disabledIds ?? []);
  const spies = {
    open: vi.fn(),
    edit: vi.fn(),
    rename: vi.fn(),
    move: vi.fn(),
    share: vi.fn(),
    copy: vi.fn(),
    archive: vi.fn(),
    del: vi.fn(),
  };
  const spec: ContextMenuSpec = {
    targetId: "artifact:test-1",
    title: "Quarterly Memo",
    metaLabel: "Artifact",
    anchor: { x: 100, y: 100 },
    mode: "menu",
    groups: [
      [
        {
          id: "open",
          label: "Open",
          icon: null,
          shortcut: "Enter",
          disabled: disabled.has("open"),
          onSelect: spies.open,
        },
        {
          id: "edit",
          label: "Edit",
          icon: null,
          shortcut: "E",
          disabled: disabled.has("edit"),
          onSelect: spies.edit,
        },
        {
          id: "rename",
          label: "Rename…",
          icon: null,
          shortcut: "F2",
          disabled: disabled.has("rename"),
          onSelect: spies.rename,
        },
        {
          id: "move",
          label: "Move to folder…",
          icon: null,
          shortcut: "M",
          disabled: disabled.has("move"),
          onSelect: spies.move,
        },
        {
          id: "share",
          label: "Share…",
          icon: null,
          shortcut: "S",
          disabled: disabled.has("share"),
          onSelect: spies.share,
        },
        {
          id: "copy",
          label: "Copy link",
          icon: null,
          shortcut: "C",
          disabled: disabled.has("copy"),
          onSelect: spies.copy,
        },
      ],
      [
        {
          id: "archive",
          label: "Archive",
          icon: null,
          shortcut: "A",
          disabled: disabled.has("archive"),
          onSelect: spies.archive,
        },
        {
          id: "delete",
          label: "Delete",
          icon: null,
          shortcut: "⌫",
          danger: true,
          disabled: disabled.has("delete"),
          onSelect: spies.del,
        },
      ],
    ],
  };
  return { spec, spies };
}

afterEach(() => {
  vi.useRealTimers();
  setViewport(origInnerWidth, origInnerHeight);
});

describe("Context menu keyboard shortcuts (#4472)", () => {
  const cases: Array<
    [string, string, keyof ReturnType<typeof buildSpySpec>["spies"]]
  > = [
    ["e", "Edit (lowercase e)", "edit"],
    ["E", "Edit (uppercase E without Shift, e.g. Caps Lock)", "edit"],
    ["F2", "Rename (F2)", "rename"],
    ["m", "Move to folder (m)", "move"],
    ["s", "Share (s)", "share"],
    ["c", "Copy link (c)", "copy"],
    ["a", "Archive (a)", "archive"],
    ["Backspace", "Delete (Backspace -> ⌫)", "del"],
    ["Delete", "Delete (Delete -> ⌫)", "del"],
  ];

  for (const [key, label, spyKey] of cases) {
    it(`triggers ${label} and closes menu`, async () => {
      const { spec, spies } = buildSpySpec();
      renderOpenMenu(spec);
      const menu = await screen.findByRole("menu", {
        name: "Actions for Quarterly Memo",
      });

      fireEvent.keyDown(menu, { key });

      expect(spies[spyKey]).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    });
  }

  it("ignores disabled items and leaves menu open", async () => {
    const { spec, spies } = buildSpySpec({
      disabledIds: ["edit", "rename", "delete"],
    });
    renderOpenMenu(spec);
    const menu = await screen.findByRole("menu", {
      name: "Actions for Quarterly Memo",
    });

    fireEvent.keyDown(menu, { key: "e" });
    fireEvent.keyDown(menu, { key: "F2" });
    fireEvent.keyDown(menu, { key: "Backspace" });

    expect(spies.edit).not.toHaveBeenCalled();
    expect(spies.rename).not.toHaveBeenCalled();
    expect(spies.del).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("ignores modifier combos (Cmd/Ctrl/Alt/Shift) and key repeat", async () => {
    const { spec, spies } = buildSpySpec();
    renderOpenMenu(spec);
    const menu = await screen.findByRole("menu", {
      name: "Actions for Quarterly Memo",
    });

    fireEvent.keyDown(menu, { key: "c", metaKey: true });
    fireEvent.keyDown(menu, { key: "c", ctrlKey: true });
    fireEvent.keyDown(menu, { key: "a", altKey: true });
    fireEvent.keyDown(menu, { key: "E", shiftKey: true });
    fireEvent.keyDown(menu, { key: "Backspace", repeat: true });

    expect(spies.copy).not.toHaveBeenCalled();
    expect(spies.archive).not.toHaveBeenCalled();
    expect(spies.edit).not.toHaveBeenCalled();
    expect(spies.del).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("does not hijack Enter or Space away from the focused menuitem", async () => {
    const { spec, spies } = buildSpySpec();
    renderOpenMenu(spec);
    const menu = await screen.findByRole("menu", {
      name: "Actions for Quarterly Memo",
    });

    // Move focus to the second item ("Edit"), leaving "Open" (shortcut: Enter) unfocused.
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    const editBtn = screen.getByRole("menuitem", { name: /Edit/ });
    expect(document.activeElement).toBe(editBtn);

    // keyDown(Enter) and keyDown(Space) on the focused item must NOT fire Open ("Enter" hint).
    fireEvent.keyDown(editBtn, { key: "Enter" });
    fireEvent.keyDown(editBtn, { key: " " });
    expect(spies.open).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeInTheDocument();

    // Native button click (triggered by browser on Enter/Space) activates the focused item.
    fireEvent.click(editBtn);
    expect(spies.edit).toHaveBeenCalledTimes(1);
    expect(spies.open).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("works end-to-end on a real Library artifact context menu", async () => {
    setViewport(1280, 900);
    enableFlags();
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const a0 = arts[0];
    const titleLink = await screen.findByRole("link", { name: a0?.title });
    const card = titleLink.closest("article") as HTMLElement;
    fireEvent.contextMenu(card, { clientX: 200, clientY: 200 });
    const menu = await screen.findByRole("menu", {
      name: `Actions for ${a0?.title}`,
    });

    // Copy link ("C") is always present and enabled on artifact cards.
    fireEvent.keyDown(menu, { key: "c" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
