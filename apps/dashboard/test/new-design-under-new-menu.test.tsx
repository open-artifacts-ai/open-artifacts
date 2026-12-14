// "New design" lives under + New, never as a standalone toolbar button.
// Design of Record r46pc5wLrD73YuFX; Leo: "we shouldn't have this button
// here, it should be under +New".
import { DEFAULT_RUNTIME_FLAGS, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { calls, events, installHarness, mount, server } from "./harness";

installHarness();

const FOLDER_ID = "FldQ4Launch00001";

function setupMe(flags: Record<string, boolean>) {
  const merged = {
    ...DEFAULT_RUNTIME_FLAGS,
    "docs.enabled": true,
    ...flags,
  };
  server.use(
    ...createHandlers({ events, docs: "on", flags: merged }),
    ...events.handlers,
  );
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        instance: { ...fixtures.me.instance, docs: "on" },
        flags: merged,
      }),
    ),
    http.get(`*${R.meTeammates}`, () => HttpResponse.json({ members: [] })),
  );
}

/** Records POST /api/v1/design and answers with a created design. */
function captureDesignPosts(id: string) {
  const posts: Record<string, unknown>[] = [];
  server.use(
    http.post("*/api/v1/design", async ({ request }) => {
      posts.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json(
        {
          format: "design",
          id,
          version: 1,
          url: `https://example.test/a/${id}`,
        },
        { status: 201 },
      );
    }),
  );
  return posts;
}

/** Files a created design into the folder: preview first, then confirm. */
function captureFolderMoves(id: string) {
  const moves: Record<string, unknown>[] = [];
  server.use(
    http.post(`*${R.moveArtifactFolder(id)}`, async ({ request }) => {
      const body = (await request.json()) as { confirmToken?: string };
      moves.push(body);
      if (!body.confirmToken) {
        return HttpResponse.json({
          preview: true,
          confirmToken: "tok-new-design-1",
          expiresAt: "2026-12-31T00:00:00Z",
          gains: [],
          losses: { people: 0, pages: 0, folders: 0 },
          roleChanges: [],
          trashedOpens: { people: 0, pages: 0, folders: 0 },
          publicLinksLost: { lost: false, pages: 0 },
        });
      }
      return HttpResponse.json({
        ...fixtures.artifacts[0],
        id,
        title: "Untitled design",
      });
    }),
  );
  return moves;
}

let restoreViewport: (() => void) | undefined;
afterEach(() => {
  restoreViewport?.();
  restoreViewport = undefined;
});

function mockPhoneViewport(width = 390) {
  const origWidth = window.innerWidth;
  const origMatchMedia = window.matchMedia;
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  window.matchMedia = vi.fn((query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: max ? width <= Number(max[1]) : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList;
  });
  restoreViewport = () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: origWidth,
    });
    window.matchMedia = origMatchMedia;
  };
}

const openDropdown = (btn: HTMLElement) =>
  fireEvent.pointerDown(btn, { button: 0, pointerType: "mouse" });

async function libraryHeaderNew() {
  return (await waitFor(() => {
    const el = document.querySelector<HTMLButtonElement>(
      '[data-library-header-v2] [data-create-artifact-trigger="header"]',
    );
    expect(el).not.toBeNull();
    return el;
  })) as HTMLButtonElement;
}

/** The item's Beta pill: right-aligned, after the label. */
function expectBetaPill(item: HTMLElement) {
  const pill = item.querySelector("[data-beta-pill]");
  expect(pill).not.toBeNull();
  expect(pill).toHaveTextContent("Beta");
  expect(pill).toHaveClass("oa-beta-pill");
  expect(item.lastElementChild).toBe(pill);
}

describe("New design under + New (DoR r46pc5wLrD73YuFX)", () => {
  describe("Library header v2", () => {
    it("design.enabled=false: no standalone New Design button and no New design item", async () => {
      setupMe({ "library.header_v2": true, "design.enabled": false });
      mount("/");
      const plus = await libraryHeaderNew();

      expect(screen.queryByRole("button", { name: /new design/i })).toBeNull();
      fireEvent.click(plus);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      expect(
        within(menu).queryByRole("menuitem", { name: /new design/i }),
      ).toBeNull();
      expect(menu.querySelector("[data-beta-pill]")).toBeNull();
    });

    it("design.enabled=true: no standalone button; + New holds New design with a Beta pill that creates a design", async () => {
      setupMe({ "library.header_v2": true, "design.enabled": true });
      const posts = captureDesignPosts("DsgLibrary000001");
      const router = mount("/");
      const plus = await libraryHeaderNew();

      // The header toolbar carries no standalone New Design button.
      const header = document.querySelector(
        "[data-library-header-v2]",
      ) as HTMLElement;
      expect(
        within(header).queryByRole("button", { name: /new design/i }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: /new design/i })).toBeNull();

      fireEvent.click(plus);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      const item = within(menu).getByRole("menuitem", {
        name: /^New design\b/,
      });
      expect(item).toHaveAttribute("data-create-item", "design");
      expectBetaPill(item);
      // 16px Lucide Palette icon.
      expect(item.querySelector("svg.lucide-palette.size-4")).not.toBeNull();
      // Existing items keep their places around it (folders is GA, so New
      // folder sits last).
      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((el) => el.getAttribute("data-create-item")),
      ).toEqual(["doc", "design", "upload", "folder"]);

      fireEvent.click(item);
      await waitFor(() =>
        expect(router.state.location.pathname).toBe("/a/DsgLibrary000001"),
      );
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({
        title: "Untitled design",
        template: "blank",
      });
    });

    it("390px: the + New bottom sheet holds New design with a Beta pill and no extra top-bar button", async () => {
      mockPhoneViewport(390);
      setupMe({ "library.header_v2": true, "design.enabled": true });
      mount("/");
      const plus = await libraryHeaderNew();

      expect(screen.queryByRole("button", { name: /new design/i })).toBeNull();
      fireEvent.click(plus);
      const sheet = await screen.findByRole("menu", {
        name: "Create artifact",
      });
      expect(sheet.closest(".oa-create-sheet")).not.toBeNull();
      expectBetaPill(
        within(sheet).getByRole("menuitem", { name: /^New design\b/ }),
      );
    });
  });

  describe("FolderView legacy + New (library.header_v2 off)", () => {
    it("design.enabled=false: the + New dropdown keeps its items and has no New design", async () => {
      setupMe({
        "folders.enabled": true,
        "library.header_v2": false,
        "design.enabled": false,
      });
      mount(`/f/${FOLDER_ID}`);
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      openDropdown(screen.getByRole("button", { name: /^New$/i }));
      await screen.findByRole("menuitem", { name: /New page/i });
      expect(
        screen.getAllByRole("menuitem").map((el) => el.textContent),
      ).toEqual(["New folder", "New page", "Upload a file"]);
      expect(
        screen.queryByRole("menuitem", { name: /new design/i }),
      ).toBeNull();
    });

    it("design.enabled=true: New design with Beta pill sits after New page and creates a design filed into the folder", async () => {
      setupMe({
        "folders.enabled": true,
        "library.header_v2": false,
        "design.enabled": true,
      });
      const posts = captureDesignPosts("DsgFolder0000001");
      const moves = captureFolderMoves("DsgFolder0000001");
      const router = mount(`/f/${FOLDER_ID}`);
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      expect(screen.queryByRole("button", { name: /new design/i })).toBeNull();

      openDropdown(screen.getByRole("button", { name: /^New$/i }));
      const item = await screen.findByRole("menuitem", {
        name: /^New design\b/,
      });
      expect(
        screen.getAllByRole("menuitem").map((el) => el.textContent),
      ).toEqual(["New folder", "New page", "New design Beta", "Upload a file"]);
      expectBetaPill(item);
      expect(item.querySelector("svg.lucide-palette.size-4")).not.toBeNull();

      fireEvent.click(item);
      await waitFor(() =>
        expect(router.state.location.pathname).toBe("/a/DsgFolder0000001"),
      );
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({
        title: "Untitled design",
        template: "blank",
      });
      expect(moves).toEqual([
        { folderId: FOLDER_ID },
        { folderId: FOLDER_ID, confirmToken: "tok-new-design-1" },
      ]);
      expect(
        calls("POST").filter((p) => p.path === "/api/v1/artifacts"),
      ).toHaveLength(0);
    });

    it("390px: the legacy + New sheet holds New design with a Beta pill", async () => {
      mockPhoneViewport(390);
      setupMe({
        "folders.enabled": true,
        "library.header_v2": false,
        "design.enabled": true,
      });
      const posts = captureDesignPosts("DsgFolderMob0001");
      captureFolderMoves("DsgFolderMob0001");
      const router = mount(`/f/${FOLDER_ID}`);
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      fireEvent.click(
        within(
          document.querySelector("[data-folder-actions]") as HTMLElement,
        ).getByRole("button", { name: /^New$/i }),
      );
      const sheet = await screen.findByRole("dialog", { name: "New" });
      const item = within(sheet).getByRole("button", {
        name: /^New design\b/,
      });
      expectBetaPill(item);

      fireEvent.click(item);
      await waitFor(() =>
        expect(router.state.location.pathname).toBe("/a/DsgFolderMob0001"),
      );
      expect(posts).toHaveLength(1);
    });
  });
});
