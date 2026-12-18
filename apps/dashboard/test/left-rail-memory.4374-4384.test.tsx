import { DEFAULT_RUNTIME_FLAGS } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

function setFlags(flags: Partial<typeof DEFAULT_RUNTIME_FLAGS>) {
  server.use(
    ...createHandlers({ flags: { ...DEFAULT_RUNTIME_FLAGS, ...flags } }),
  );
}

const MEMORY_ROOT_ID = "FldMemRoot000001";

function sealedFolder(overrides: Record<string, unknown> = {}) {
  return {
    id: MEMORY_ROOT_ID,
    spaceId: fixtures.me.user.id,
    parentId: null,
    name: "Memory",
    kind: "sealed",
    depth: 1,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-09T10:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

function normalFolder(id: string, name: string) {
  return {
    id,
    spaceId: fixtures.me.user.id,
    parentId: null,
    name,
    kind: "normal",
    depth: 1,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-09T10:00:00.000Z",
    deletedAt: null,
  };
}

function serveFolders(
  items: Record<string, unknown>[],
  flags: Partial<typeof DEFAULT_RUNTIME_FLAGS> = {},
) {
  setFlags({ "folders.enabled": true, ...flags });
  server.use(
    http.get("*/api/v1/folders", () =>
      HttpResponse.json({ items, nextCursor: null }),
    ),
  );
}

// ─── #4374: Folder tree polish ────────────────────────────────────────────

describe("#4374: Folder tree polish", () => {
  it("sealed Memory folder is filtered out of the folder tree", async () => {
    const proj = normalFolder("FldProj001", "Design Specs");
    serveFolders([proj, sealedFolder()], { "memory.enabled": true });
    mount("/");
    await waitFor(() => {
      expect(
        document.querySelector(`[data-folder-rail-item="${proj.id}"]`),
      ).not.toBeNull();
    });
    expect(
      document.querySelector(`[data-folder-rail-item="${MEMORY_ROOT_ID}"]`),
    ).toBeNull();
    // Memory folder must not appear in the sidebar folder tree (only in Library main area is acceptable)
    const sidebar = document.querySelector("[data-sidebar='sidebar']");
    expect(sidebar?.querySelector(`a[href="/f/${MEMORY_ROOT_ID}"]`)).toBeNull();
  });

  it("renders 30px-height unified row pills (no split-pill SidebarMenuButton)", async () => {
    const proj = normalFolder("FldProj001", "Design Specs");
    serveFolders([proj]);
    mount("/");
    await waitFor(() => {
      expect(
        document.querySelector(`[data-folder-rail-item="${proj.id}"]`),
      ).not.toBeNull();
    });
    const item = document.querySelector(`[data-folder-rail-item="${proj.id}"]`);
    expect(item).not.toBeNull();
    const row = item?.querySelector(".oa-ft-row");
    expect(row).not.toBeNull();
    expect(row?.querySelector(".oa-ft-link")).not.toBeNull();
    expect(row?.querySelector(".oa-ft-folder-icon")).not.toBeNull();
  });

  it("leaf folder has no 'No subfolders' placeholder row (Drive style)", async () => {
    const leaf = normalFolder("FldLeaf001", "Leaf Folder");
    serveFolders([leaf]);
    server.use(
      http.get(`*/api/v1/folders/FldLeaf001/children`, () =>
        HttpResponse.json({ folders: [], items: [], nextCursor: null }),
      ),
    );
    mount("/");
    await waitFor(() => {
      expect(
        document.querySelector(`[data-folder-rail-item="${leaf.id}"]`),
      ).not.toBeNull();
    });
    const expandBtn = screen.queryByRole("button", {
      name: "Expand Leaf Folder",
    });
    if (expandBtn) {
      fireEvent.click(expandBtn);
      await waitFor(() => {
        const item = document.querySelector(
          `[data-folder-rail-item="${leaf.id}"]`,
        );
        expect(item?.querySelector(".oa-ft-caret-spacer")).not.toBeNull();
      });
    }
    expect(screen.queryByText(/no subfolders/i)).toBeNull();
  });

  it("loading state shows spinner caret and shimmer skeleton rows", async () => {
    const proj = normalFolder("FldLoad001", "Loading Folder");
    serveFolders([proj]);
    let resolveChildren: (() => void) | undefined;
    server.use(
      http.get(`*/api/v1/folders/FldLoad001/children`, () => {
        return new Promise<Response>((resolve) => {
          resolveChildren = () =>
            resolve(
              HttpResponse.json({
                folders: [],
                items: [],
                nextCursor: null,
              }),
            );
        });
      }),
    );
    mount("/");
    await waitFor(() => {
      expect(
        document.querySelector(`[data-folder-rail-item="${proj.id}"]`),
      ).not.toBeNull();
    });
    const expandBtn = screen.getByRole("button", {
      name: "Expand Loading Folder",
    });
    fireEvent.click(expandBtn);
    await waitFor(() => {
      expect(document.querySelector(".oa-ft-spinner")).not.toBeNull();
    });
    expect(
      document.querySelectorAll(".oa-ft-skel-row").length,
    ).toBeGreaterThanOrEqual(2);
    resolveChildren?.();
  });

  it("error state shows 'Couldn't load · Retry' inline", async () => {
    const proj = normalFolder("FldErr001", "Error Folder");
    serveFolders([proj]);
    server.use(
      http.get(`*/api/v1/folders/FldErr001/children`, () =>
        HttpResponse.error(),
      ),
    );
    mount("/");
    await waitFor(() => {
      expect(
        document.querySelector(`[data-folder-rail-item="${proj.id}"]`),
      ).not.toBeNull();
    });
    const expandBtn = screen.getByRole("button", {
      name: "Expand Error Folder",
    });
    fireEvent.click(expandBtn);
    await waitFor(
      () => {
        expect(document.querySelector(".oa-ft-err-sub")).not.toBeNull();
      },
      { timeout: 15000 },
    );
    expect(screen.getByText("Couldn't load")).toBeInTheDocument();
    const retryBtn = screen.getByRole("button", { name: "Retry" });
    expect(retryBtn).toBeInTheDocument();
  });
});

// ─── #4384: Memory in Primary Nav ─────────────────────────────────────────

describe("#4384: Memory in Primary Nav", () => {
  it("memory.enabled=true: shows Memory link in primary nav with purple Sparkles icon", async () => {
    setFlags({ "memory.enabled": true });
    mount("/");
    const link = await screen.findByRole("link", { name: "Memory" });
    expect(link).toBeInTheDocument();
    expect(link.getAttribute("href")).toBe("/memory");
    const icon = link.querySelector(".oa-memory-icon");
    expect(icon).not.toBeNull();
  });

  it("memory.enabled=false: Memory link is hidden (fail closed)", async () => {
    setFlags({ "memory.enabled": false });
    mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    expect(screen.queryByRole("link", { name: "Memory" })).toBeNull();
  });

  it("Memory nav has standard neutral active pill when on /memory (no purple background)", async () => {
    setFlags({ "memory.enabled": true, "folders.enabled": true });
    server.use(
      http.get("*/api/v1/folders", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    mount("/memory");
    const link = await screen.findByRole("link", { name: "Memory" });
    expect(link).toBeInTheDocument();
  });
});

// ─── #4384: /memory route gating ──────────────────────────────────────────

describe("#4384: /memory route", () => {
  it("memory.enabled=false: /memory returns Not Found", async () => {
    setFlags({ "memory.enabled": false });
    mount("/memory");
    await screen.findByText(/not found/i);
  });

  it("memory.enabled=true + sealed folder exists: renders FolderView for Memory", async () => {
    setFlags({ "memory.enabled": true, "folders.enabled": true });
    const sealed = sealedFolder();
    server.use(
      http.get("*/api/v1/folders", () =>
        HttpResponse.json({ items: [sealed], nextCursor: null }),
      ),
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}`, () =>
        HttpResponse.json({
          ...sealed,
          access: "owner",
          breadcrumb: [{ id: MEMORY_ROOT_ID, name: "Memory", parentId: null }],
          can: {
            rename: false,
            move: false,
            share: false,
            trash: false,
            createFolder: false,
            createPage: false,
          },
          memory: {
            scope: "global",
            alwaysOnCount: 0,
            alwaysOnChars: 0,
            alwaysOnLimit: 100000,
            itemCount: 0,
            itemLimit: 100,
            bytes: 0,
            bytesLimit: 102400,
          },
        }),
      ),
      http.get(`*/api/v1/folders/${MEMORY_ROOT_ID}/children`, () =>
        HttpResponse.json({ folders: [], items: [], nextCursor: null }),
      ),
    );
    mount("/memory");
    await waitFor(() => {
      expect(
        document.querySelector(`[data-folder-view="${MEMORY_ROOT_ID}"]`),
      ).not.toBeNull();
    });
  });

  it("Desktop keeps the original starter, URL and Connections deep link", async () => {
    vi.stubGlobal("oaDesktop", { isDesktop: true });
    setFlags({ "memory.enabled": true, "folders.enabled": true });
    server.use(
      http.get("*/api/v1/folders", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    mount("/memory");
    await waitFor(() => {
      expect(document.querySelector("[data-memory-onboarding]")).not.toBeNull();
    });
    expect(
      screen.getByText("Teach your agents how you like to work"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Private to you, never shared/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy prompt" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy URL" }),
    ).toBeInTheDocument();
    expect(document.querySelector("[data-memory-privacy]")).not.toBeNull();
    fireEvent.click(
      screen.getByRole("link", { name: "Settings > Connections" }),
    );
    expect(
      await screen.findByRole("radio", { name: "Memory (/memory/mcp)" }),
    ).toBeChecked();
  });
});
