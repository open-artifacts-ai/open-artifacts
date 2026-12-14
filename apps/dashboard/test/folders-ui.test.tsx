import { DEFAULT_RUNTIME_FLAGS, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fk,
  useDeleteFolderShare,
  useFolderChildren,
  usePutFolderShare,
  useTopFolders,
} from "../src/api/folders";
import { qk, useDeleteArtifact, useRestoreDeleted } from "../src/api/queries";
import { TEAM_FOLDERS_BANNER_KEY } from "../src/folders/TeamFoldersBanner";
import { LIBRARY_VIEW_KEY } from "../src/library/viewPreference";
import {
  arts,
  calls,
  findVisibleToast,
  installHarness,
  intersect,
  lastClient,
  mount,
  mountHosted,
  seen,
  server,
} from "./harness";

installHarness();

const openDropdown = (btn: HTMLElement) =>
  fireEvent.pointerDown(btn, { button: 0, pointerType: "mouse" });

function enableFolders(
  opts: {
    hosted?: boolean;
    flags?: Partial<typeof DEFAULT_RUNTIME_FLAGS>;
  } = {},
) {
  const handlers = createHandlers({
    hosted: Boolean(opts.hosted),
    flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true, ...opts.flags },
  });
  server.use(...handlers);
}

/** Kill-switch: folders.enabled is GA (on by default); pin it off. */
const foldersOff = <M extends { flags: typeof DEFAULT_RUNTIME_FLAGS }>(
  m: M,
) => ({
  ...m,
  flags: { ...m.flags, "folders.enabled": false },
});

/** Serves /me with folders.enabled pinned off (kill-switch). */
const pinFoldersOff = () =>
  server.use(
    http.get("*/api/v1/me", () => HttpResponse.json(foldersOff(fixtures.me))),
  );

describe("Folders UI (#1499 Slice 1 PR 5)", () => {
  it("folders.enabled on by default (GA): the first folder request waits for /me", async () => {
    const order: string[] = [];
    server.events.on("response:mocked", ({ request }) => {
      if (new URL(request.url).pathname === R.me) order.push("me:done");
    });
    server.events.on("request:start", ({ request }) => {
      if (new URL(request.url).pathname === R.folders) order.push("folders");
    });
    mount("/");
    await waitFor(() => expect(order).toContain("folders"));
    expect(order.indexOf("me:done")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("me:done")).toBeLessThan(order.indexOf("folders"));
  });

  describe("when folders.enabled is false (kill-switch)", () => {
    beforeEach(pinFoldersOff);

    it("renders zero folder UI on Library and fires zero /api/v1/folders calls", async () => {
      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });
      expect(
        screen.queryByRole("button", { name: /new folder/i }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("navigation", { name: "My Artifacts" }),
      ).not.toBeInTheDocument();
      expect(seen.filter((u) => u.pathname.includes("/folders"))).toEqual([]);
    });

    it("fails closed on /f/:folderId with Not Found and zero folder API calls", async () => {
      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: /not found/i });
      expect(seen.filter((u) => u.pathname.includes("/folders"))).toEqual([]);
    });

    it("does not request ?inherited=1 on artifact Share panel", async () => {
      mount(`/a/${arts[0]?.id}?panel=open&tab=share`);
      await screen.findByRole("heading", { name: "People" });
      expect(
        seen.filter((u) => u.searchParams.get("inherited") === "1"),
      ).toEqual([]);
    });

    it("keeps Spaces rail label untouched and renders no transition banner on hosted installs", async () => {
      localStorage.removeItem(TEAM_FOLDERS_BANNER_KEY);
      mountHosted("/", true, foldersOff);
      await screen.findByRole("heading", { level: 1, name: "Library" });
      const spacesNav = await screen.findByRole("navigation", {
        name: "Spaces",
      });
      expect(
        within(spacesNav).getByRole("link", { name: "Personal" }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("navigation", { name: "Team folders" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("navigation", { name: "My Artifacts" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText("Spaces are now team folders"),
      ).not.toBeInTheDocument();
      expect(seen.filter((u) => u.pathname.includes("/folders"))).toEqual([]);
    });
  });

  describe("when folders.enabled is true", () => {
    it("renders rail folder tree, expands chevrons, and auto-expands along the active path", async () => {
      enableFolders();
      mount("/");

      const rail = await screen.findByRole("navigation", {
        name: "My Artifacts",
      });
      await within(rail).findByRole("link", { name: "Q4 Launch" });
      expect(
        within(rail).getByRole("link", { name: "Research Notes" }),
      ).toBeInTheDocument();
      // Nested subfolder is collapsed until chevron is clicked.
      expect(
        within(rail).queryByRole("link", { name: "Design Specs" }),
      ).not.toBeInTheDocument();

      fireEvent.click(
        within(rail).getByRole("button", { name: "Expand Q4 Launch" }),
      );
      await within(rail).findByRole("link", { name: "Design Specs" });

      // Clicking nested folder navigates and keeps ancestor expanded along active path (Gap 19).
      fireEvent.click(within(rail).getByRole("link", { name: "Design Specs" }));
      await screen.findByRole("heading", { level: 1, name: "Design Specs" });
      const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
      expect(
        within(breadcrumb).getByRole("link", { name: "My Artifacts" }),
      ).toBeInTheDocument();
      expect(
        within(breadcrumb).getByRole("link", { name: "Q4 Launch" }),
      ).toBeInTheDocument();
      expect(within(breadcrumb).getByText("Design Specs")).toHaveAttribute(
        "aria-current",
        "page",
      );
    });

    it("creates and renames a folder via single-field dialogs and opens the New menu", async () => {
      // The legacy FolderView New dropdown; v2's CreateArtifactMenu is covered elsewhere.
      enableFolders({ flags: { "library.header_v2": false } });
      mount("/f/FldQ4Launch00001");

      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      // New menu (Gap 1): New folder, New page, Upload a file
      openDropdown(screen.getByRole("button", { name: /^New$/i }));
      expect(
        await screen.findByRole("menuitem", { name: /New page/i }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: /Upload a file/i }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("menuitem", { name: /New folder/i }));

      const createDialog = await screen.findByRole("dialog", {
        name: "New folder",
      });
      fireEvent.change(within(createDialog).getByLabelText("Folder name"), {
        target: { value: "Launch Assets" },
      });
      fireEvent.click(
        within(createDialog).getByRole("button", { name: "Create" }),
      );
      await findVisibleToast(/Created "Launch Assets"/);
      await screen.findByRole("link", { name: "Launch Assets" });

      // Rename via Folder menu by folder name (Gap 1 as-drawn)
      openDropdown(screen.getByRole("button", { name: "Folder menu" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
      const renameDialog = await screen.findByRole("dialog", {
        name: "Rename folder",
      });
      fireEvent.change(within(renameDialog).getByLabelText("Folder name"), {
        target: { value: "Q4 Launch Updated" },
      });
      fireEvent.click(
        within(renameDialog).getByRole("button", { name: "Save" }),
      );
      await findVisibleToast(/Renamed to "Q4 Launch Updated"/);
      await screen.findByRole("heading", {
        level: 1,
        name: "Q4 Launch Updated",
      });
    });

    it("moves a folder one level at a time with preview and confirmToken", async () => {
      enableFolders();
      const postCalls = calls("POST");
      mount("/f/FldResearch00003");

      await screen.findByRole("heading", { level: 1, name: "Research Notes" });
      openDropdown(screen.getByRole("button", { name: "Folder menu" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Move…" }));

      const dlg = await screen.findByRole("dialog", {
        name: 'Move "Research Notes"',
      });
      // Navigate one level into Q4 Launch (which has a direct share for bob@example.com)
      fireEvent.click(
        await within(dlg).findByRole("button", { name: "Q4 Launch" }),
      );
      fireEvent.click(within(dlg).getByRole("button", { name: "Move here" }));

      // Preview step shows access gain summary
      await within(dlg).findByText(/will gain Editor access/i);
      fireEvent.click(
        within(dlg).getByRole("button", { name: "Confirm move" }),
      );
      await findVisibleToast(/Moved to Q4 Launch/);

      const moveRequests = postCalls.filter((c) =>
        c.path.endsWith("/api/v1/folders/FldResearch00003/move"),
      );
      expect(moveRequests).toHaveLength(2);
      expect(
        (moveRequests[0]?.body as Record<string, unknown>)?.confirmToken,
      ).toBeUndefined();
      expect(
        typeof (moveRequests[1]?.body as Record<string, unknown>)?.confirmToken,
      ).toBe("string");
    });

    it("handles preview_stale and folder_too_large errors cleanly in Move dialog", async () => {
      enableFolders();
      let attempts = 0;
      server.use(
        http.post(
          `*${R.moveFolder("FldResearch00003")}`,
          async ({ request }) => {
            const body = (await request.json()) as { confirmToken?: string };
            if (!body.confirmToken) {
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-${++attempts}`,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
                gains: [],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }
            if (attempts === 1) {
              return HttpResponse.json(
                {
                  error: { code: "preview_stale", message: "Preview expired" },
                },
                { status: 409 },
              );
            }
            return HttpResponse.json(
              {
                error: {
                  code: "folder_too_large",
                  message: "Folder exceeds move limit",
                },
              },
              { status: 409 },
            );
          },
        ),
      );
      mount("/f/FldResearch00003");

      await screen.findByRole("heading", { level: 1, name: "Research Notes" });
      openDropdown(screen.getByRole("button", { name: "Folder menu" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Move…" }));
      const dlg = await screen.findByRole("dialog", {
        name: 'Move "Research Notes"',
      });
      fireEvent.click(
        await within(dlg).findByRole("button", { name: "Q4 Launch" }),
      );
      fireEvent.click(within(dlg).getByRole("button", { name: "Move here" }));
      fireEvent.click(
        await within(dlg).findByRole("button", { name: "Confirm move" }),
      );
      await within(dlg).findByText(/Access changed since this preview/i);

      // Refresh preview re-runs preview and allows retry -> hits folder_too_large
      fireEvent.click(
        within(dlg).getByRole("button", { name: "Refresh preview" }),
      );
      fireEvent.click(
        await within(dlg).findByRole("button", { name: "Confirm move" }),
      );
      await within(dlg).findByText(/Folder exceeds move limit/i);
    });

    it("shows inherited shares with lock icon in Folder Share dialog and confirms widening share", async () => {
      enableFolders();
      const putCalls = calls("PUT");
      mount("/f/FldDesignSpecs02");

      await screen.findByRole("heading", { level: 1, name: "Design Specs" });
      openDropdown(screen.getByRole("button", { name: "Folder menu" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Share…" }));

      const dlg = await screen.findByRole("dialog", {
        name: 'Share "Design Specs"',
      });
      // Inherited share from Q4 Launch (Gap 15)
      await within(dlg).findByText("bob@example.com");
      expect(within(dlg).getByText("from Q4 Launch")).toBeInTheDocument();

      // Add a new direct share -> widening preview -> confirmToken
      fireEvent.change(within(dlg).getByLabelText("Email address"), {
        target: { value: "carol@example.com" },
      });
      fireEvent.click(within(dlg).getByRole("button", { name: "Share" }));
      await within(dlg).findByText(/will gain Editor access/i);
      fireEvent.click(
        within(dlg).getByRole("button", { name: "Confirm share" }),
      );
      await findVisibleToast(/Shared with carol@example.com/);

      const sharePuts = putCalls.filter((c) =>
        c.path.endsWith("/api/v1/folders/FldDesignSpecs02/shares"),
      );
      expect(sharePuts).toHaveLength(2);
      expect(
        (sharePuts[0]?.body as Record<string, unknown>)?.confirmToken,
      ).toBeUndefined();
      expect(
        typeof (sharePuts[1]?.body as Record<string, unknown>)?.confirmToken,
      ).toBe("string");
    });

    it("shows inherited folder shares inline in artifact Share panel", async () => {
      enableFolders();
      mount(`/a/${arts[0]?.id}?panel=open&tab=share`);
      await screen.findByRole("heading", { name: "People" });
      await screen.findByText("from Q4 Launch");
    });

    it("shows trashed folders in Trash and restores them", async () => {
      enableFolders();
      const postCalls = calls("POST");
      mount("/trash");

      await screen.findByText("Old Drafts");
      fireEvent.click(
        screen.getByRole("button", { name: "Restore Old Drafts" }),
      );
      await findVisibleToast(/Restored "Old Drafts"/);
      await waitFor(() => {
        expect(
          postCalls.some((c) =>
            c.path.endsWith("/api/v1/folders/FldOldDrafts0004/restore"),
          ),
        ).toBe(true);
      });
    });

    it("moves a folder to trash via Folder menu", async () => {
      enableFolders();
      const postCalls = calls("POST");
      mount("/f/FldResearch00003");

      await screen.findByRole("heading", { level: 1, name: "Research Notes" });
      openDropdown(screen.getByRole("button", { name: "Folder menu" }));
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "Move to trash" }),
      );
      const confirm = await screen.findByRole("alertdialog", {
        name: 'Move "Research Notes" to Trash?',
      });
      fireEvent.click(
        within(confirm).getByRole("button", { name: "Move to trash" }),
      );
      await findVisibleToast(/Moved "Research Notes" to Trash/);
      await waitFor(() => {
        expect(
          postCalls.some((c) =>
            c.path.endsWith("/api/v1/folders/FldResearch00003/trash"),
          ),
        ).toBe(true);
      });
    });

    it("row-only Editor on another person's My Artifacts folder sees NO Rename/Move/Share/Trash/New/Move-to-folder controls", async () => {
      enableFolders({ flags: { "library.dnd_context_menu": false } });
      const sharedFolderId = "FldSharedRowOnly1";
      server.use(
        http.get(`*${R.folder(sharedFolderId)}`, () =>
          HttpResponse.json({
            id: sharedFolderId,
            parentId: null,
            name: "Alice Shared Folder",
            kind: "normal",
            depth: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            deletedAt: null,
            access: "editor",
            breadcrumb: [
              {
                id: sharedFolderId,
                name: "Alice Shared Folder",
                parentId: null,
              },
            ],
            can: {
              rename: false,
              move: false,
              share: false,
              trash: false,
              createFolder: false,
              createPage: false,
            },
          }),
        ),
        http.get(`*${R.folderChildren(sharedFolderId)}`, () =>
          HttpResponse.json({
            folders: [
              {
                id: "FldSubRowOnly0002",
                parentId: sharedFolderId,
                name: "Nested Notes",
                kind: "normal",
                depth: 2,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                deletedAt: null,
              },
            ],
            items: [
              {
                ...arts[0],
                id: "ArtRowOnly000001",
                title: "Shared Doc",
                access: "editor",
                can: {
                  edit: true,
                  share: false,
                  setVisibility: false,
                  delete: false,
                  transfer: false,
                  move: false,
                  dataWrite: false,
                },
              },
            ],
            nextCursor: null,
          }),
        ),
      );
      mount(`/f/${sharedFolderId}`);

      await screen.findByRole("heading", {
        level: 1,
        name: "Alice Shared Folder",
      });
      await screen.findByRole("link", { name: "Nested Notes" });
      await screen.findByRole("link", { name: "Shared Doc" });

      expect(
        screen.queryByRole("button", { name: "Folder menu" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /^New$/i }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Actions for Nested Notes" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Actions for Shared Doc" }),
      ).not.toBeInTheDocument();
    });

    it("immediately unmounts open FolderNameDialog and hides Share inherited rows on live folders.enabled true -> false transition", async () => {
      enableFolders();
      mount("/");

      await screen.findByRole("heading", { level: 1, name: "Library" });
      fireEvent.click(
        await screen.findByRole("button", { name: /New folder/i }),
      );
      await screen.findByRole("dialog", { name: "New folder" });

      // Flip folders.enabled -> false mid-session.
      server.use(
        ...createHandlers({
          flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": false },
        }),
      );
      await lastClient.invalidateQueries({ queryKey: ["me"] });

      await waitFor(() => {
        expect(
          screen.queryByRole("dialog", { name: "New folder" }),
        ).not.toBeInTheDocument();
      });

      // Now test Share panel inherited rows disappearing on true -> false flip.
      enableFolders();
      mount(`/a/${arts[0]?.id}?panel=open&tab=share`);
      await screen.findByText("from Q4 Launch");

      server.use(
        ...createHandlers({
          flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": false },
        }),
      );
      await lastClient.invalidateQueries({ queryKey: ["me"] });

      await waitFor(() => {
        expect(screen.queryByText("from Q4 Launch")).not.toBeInTheDocument();
      });
    });

    it("shows explicit error with Retry in FolderShareDialog and Share panel when inherited shares fail, and paginates with Load more", async () => {
      enableFolders();
      let failInherited = true;
      server.use(
        http.get(`*${R.folderShares("FldDesignSpecs02")}`, ({ request }) => {
          const url = new URL(request.url);
          if (url.searchParams.get("inherited") === "1") {
            if (failInherited) {
              return HttpResponse.json(
                { error: { code: "internal", message: "boom" } },
                { status: 500 },
              );
            }
            const cursor = url.searchParams.get("cursor");
            if (!cursor) {
              return HttpResponse.json({
                inherited: [
                  {
                    email: "page1@example.com",
                    role: "viewer",
                    createdAt: new Date().toISOString(),
                    from: { id: "FldQ4Launch00001", name: "Q4 Launch" },
                  },
                ],
                nextCursor: "cursor-page-2",
              });
            }
            return HttpResponse.json({
              inherited: [
                {
                  email: "page2@example.com",
                  role: "editor",
                  createdAt: new Date().toISOString(),
                  from: { id: "FldQ4Launch00001", name: "Q4 Launch" },
                },
              ],
              nextCursor: null,
            });
          }
          return HttpResponse.json([]);
        }),
      );

      mount("/f/FldDesignSpecs02");
      await screen.findByRole("heading", { level: 1, name: "Design Specs" });
      openDropdown(screen.getByRole("button", { name: "Folder menu" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Share…" }));

      const dlg = await screen.findByRole("dialog", {
        name: 'Share "Design Specs"',
      });
      await within(dlg).findByText(
        /Could not load who has access to this folder/i,
      );
      expect(
        within(dlg).queryByText(
          /Only people with access to this space can open this folder/i,
        ),
      ).not.toBeInTheDocument();

      // Retry succeeds and loads page 1, then Load more fetches page 2.
      failInherited = false;
      fireEvent.click(within(dlg).getByRole("button", { name: "Retry" }));
      await within(dlg).findByText("page1@example.com");
      fireEvent.click(
        within(dlg).getByRole("button", {
          name: /Load more inherited access/i,
        }),
      );
      await within(dlg).findByText("page2@example.com");

      // Artifact Share panel error state when ?inherited=1 fails.
      server.use(
        http.get(`*${R.shares(arts[0]?.id ?? "")}`, ({ request }) => {
          const url = new URL(request.url);
          if (url.searchParams.get("inherited") === "1") {
            return HttpResponse.json(
              { error: { code: "internal", message: "boom" } },
              { status: 500 },
            );
          }
          return HttpResponse.json([]);
        }),
      );
      mount(`/a/${arts[0]?.id}?panel=open&tab=share`);
      await screen.findByText(/Could not load folder access/i);
    });

    it("paginates folder children past the first page via Load more", async () => {
      enableFolders();
      server.use(
        http.get(`*${R.folderChildren("FldQ4Launch00001")}`, ({ request }) => {
          const cursor = new URL(request.url).searchParams.get("cursor");
          if (!cursor) {
            return HttpResponse.json({
              folders: [
                {
                  id: "FldPageOne000001",
                  spaceId: "usr_demo",
                  parentId: "FldQ4Launch00001",
                  name: "Folder Page 1",
                  kind: "normal",
                  depth: 2,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  deletedAt: null,
                },
              ],
              items: [],
              nextCursor: "o1",
            });
          }
          return HttpResponse.json({
            folders: [
              {
                id: "FldPageTwo000002",
                spaceId: "usr_demo",
                parentId: "FldQ4Launch00001",
                name: "Folder Page 2",
                kind: "normal",
                depth: 2,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                deletedAt: null,
              },
            ],
            items: [],
            nextCursor: null,
          });
        }),
      );
      mount("/f/FldQ4Launch00001");
      await screen.findByRole("link", { name: "Folder Page 1" });
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
      await screen.findByRole("link", { name: "Folder Page 2" });
    });

    it("preselects the open folder in UploadDialog's Folder picker, Space left changeable (#4329)", async () => {
      enableFolders({ hosted: true });
      const file = new File(["# hello"], "notes.md", {
        type: "text/markdown",
      });
      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      const input = document.querySelector(
        'input[data-testid="upload-files"]',
      ) as HTMLInputElement;
      expect(input).toBeTruthy();
      fireEvent.change(input, { target: { files: [file] } });

      const dlg = await screen.findByRole("dialog", {
        name: "Create artifact",
      });
      expect(within(dlg).queryByText(/Uploading to/i)).not.toBeInTheDocument();
      expect(
        within(dlg).getByRole("combobox", { name: "Folder" }),
      ).toHaveTextContent("Q4 Launch");
      expect(
        within(dlg).getByText("Inherits access from Q4 Launch."),
      ).toBeInTheDocument();
      expect(
        within(dlg).queryByText(/Only you can see it/i),
      ).not.toBeInTheDocument();
      expect(
        within(dlg).getByRole("combobox", { name: "Space" }),
      ).toBeEnabled();
    });

    it("cancels scheduled folder query retries when folders.enabled flips false mid-session", async () => {
      vi.useFakeTimers();
      try {
        let fetches = 0;
        let onFirstFetch!: () => void;
        const firstFetch = new Promise<void>((resolve) => {
          onFirstFetch = resolve;
        });
        server.use(
          http.get(`*${R.folders}`, () => {
            fetches++;
            if (fetches === 1) onFirstFetch();
            return HttpResponse.json(
              { error: { code: "internal", message: "transient" } },
              { status: 500 },
            );
          }),
        );
        const qc = new QueryClient({
          defaultOptions: {
            queries: { retry: 2, retryDelay: 50 },
          },
        });
        const baseMe = {
          user: {
            id: "usr_demo",
            email: "demo@example.com",
            name: "Demo",
            role: "admin",
          },
          instance: {
            name: "Acme",
            tier: "team",
            features: ["spaces"],
            docs: "off",
          },
          auth: { readOnly: false, cap: null },
          personalSpaceId: "usr_demo",
          spaces: [],
        };
        qc.setQueryData(qk.me, {
          ...baseMe,
          flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
        });

        function Probe() {
          useTopFolders();
          return null;
        }

        render(
          <QueryClientProvider client={qc}>
            <Probe />
          </QueryClientProvider>,
        );

        await firstFetch;
        expect(fetches).toBe(1);

        // Flip folders.enabled off before the retry timer fires.
        act(() => {
          qc.setQueryData(qk.me, {
            ...baseMe,
            flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": false },
          });
        });

        // Advance well past retryDelay; zero additional /api/v1/folders fetches may occur.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(250);
        });
        expect(fetches).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("shows Move to folder and New folder for plan-capped personal owner, hides Move to folder on sealed pages", async () => {
      enableFolders({
        hosted: true,
        flags: { "library.dnd_context_menu": false },
      });
      const sealedArt = {
        ...arts[0],
        id: "ArtSealed0000001",
        title: "Memory Note",
        access: "owner" as const,
        space: {
          id: "usr_demo",
          kind: "personal" as const,
          name: "Personal",
          publicLinks: true,
        },
        can: {
          edit: true,
          share: false,
          setVisibility: false,
          delete: true,
          transfer: false,
          move: false,
          dataWrite: true,
        },
      };
      const cappedPersonalArt = {
        ...arts[0],
        id: "ArtPlanCap000001",
        title: "Plan Capped Personal Page",
        access: "viewer" as const,
        owner: { id: "usr_demo", email: "demo@example.com", name: "Demo" },
        space: {
          id: "usr_demo",
          kind: "personal" as const,
          name: "Personal",
          publicLinks: true,
        },
        can: {
          edit: false,
          share: true,
          setVisibility: true,
          delete: false,
          transfer: false,
          move: false,
          dataWrite: false,
        },
      };

      // Case 1: uncapped owner with sealed page -> Move to folder is hidden.
      server.use(
        http.get(`*${R.artifacts}`, () =>
          HttpResponse.json({ items: [sealedArt], nextCursor: null }),
        ),
      );
      mount("/");
      openDropdown(
        await screen.findByRole("button", { name: "Actions for Memory Note" }),
      );
      await screen.findByRole("menuitem", { name: "Delete" });
      expect(
        screen.queryByRole("menuitem", { name: "Move to folder…" }),
      ).not.toBeInTheDocument();

      // Case 2: plan-capped personal owner -> New folder at personal root AND Move to folder are shown.
      const planMe = (
        m: Parameters<NonNullable<Parameters<typeof mountHosted>[2]>>[0],
      ) => ({
        ...m,
        auth: m.auth
          ? { ...m.auth, readOnly: true, cap: "plan" as const }
          : m.auth,
        flags: {
          ...m.flags,
          "folders.enabled": true,
          "library.dnd_context_menu": false,
        },
      });
      const cappedPersonalForMe = (userId: string) => ({
        ...cappedPersonalArt,
        owner: { ...cappedPersonalArt.owner, id: userId },
        space: {
          id: userId,
          kind: "personal" as const,
          name: "Personal",
          publicLinks: true,
        },
      });
      let sharedSpaceId = "";
      mountHosted(
        "/",
        true,
        (m) => {
          const shared = m.spaces?.find((s) => s.kind === "shared");
          if (shared) sharedSpaceId = shared.id;
          return planMe(m);
        },
        [
          http.get(`*${R.artifacts}`, () =>
            HttpResponse.json({
              items: [cappedPersonalForMe(arts[0]?.owner.id ?? "usr_demo")],
              nextCursor: null,
            }),
          ),
        ],
      );
      const cappedActions = await screen.findByRole("button", {
        name: "Actions for Plan Capped Personal Page",
      });
      await screen.findByRole("button", { name: /New folder/i });
      openDropdown(cappedActions);
      await screen.findByRole("menuitem", { name: "Move to folder…" });

      // Plan-capped manager in a shared space -> New folder is hidden.
      expect(sharedSpaceId).toBeTruthy();
      mountHosted(`/?space=${sharedSpaceId}`, true, planMe, [
        http.get(`*${R.artifacts}`, () =>
          HttpResponse.json({ items: [], nextCursor: null }),
        ),
      ]);
      await screen.findByRole("heading", {
        level: 1,
        name: /Engineering|Design|Product/i,
      });
      expect(
        screen.queryByRole("button", { name: /New folder/i }),
      ).not.toBeInTheDocument();
    });

    it("disables sealed folders as destinations in FolderMoveDialog", async () => {
      enableFolders();
      server.use(
        http.get(`*${R.folders}`, () =>
          HttpResponse.json({
            items: [
              {
                id: "FldMemory0000001",
                spaceId: "usr_demo",
                parentId: null,
                name: "Memory",
                kind: "sealed",
                depth: 1,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                deletedAt: null,
              },
              {
                id: "FldNormal0000001",
                spaceId: "usr_demo",
                parentId: null,
                name: "Projects",
                kind: "normal",
                depth: 1,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                deletedAt: null,
              },
            ],
            nextCursor: null,
          }),
        ),
      );
      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      openDropdown(screen.getByRole("button", { name: "Folder menu" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Move…" }));

      const dlg = await screen.findByRole("dialog", {
        name: 'Move "Q4 Launch"',
      });
      const sealedBtn = await within(dlg).findByRole("button", {
        name: /Memory.*Sealed/i,
      });
      expect(sealedBtn).toBeDisabled();
      const normalBtn = within(dlg).getByRole("button", { name: "Projects" });
      expect(normalBtn).toBeEnabled();
    });

    it("retries fetchNextPage (not refetch) when Load more inherited shares fails in FolderShareDialog and Share panel", async () => {
      enableFolders();
      let failFolderNext = true;
      let folderNextAttempts = 0;
      let folderFirstAttempts = 0;
      server.use(
        http.get(`*${R.folderShares("FldQ4Launch00001")}`, ({ request }) => {
          const url = new URL(request.url);
          if (url.searchParams.get("inherited") !== "1") {
            return HttpResponse.json([]);
          }
          const cursor = url.searchParams.get("cursor");
          if (!cursor) {
            folderFirstAttempts++;
            return HttpResponse.json({
              inherited: [
                {
                  email: "first@example.com",
                  role: "viewer",
                  createdAt: new Date().toISOString(),
                  from: { id: "FldTop0000000001", name: "Top" },
                },
              ],
              nextCursor: "c2",
            });
          }
          folderNextAttempts++;
          if (failFolderNext) {
            return HttpResponse.json(
              { error: { code: "bad_request", message: "page 2 failed" } },
              { status: 400 },
            );
          }
          return HttpResponse.json({
            inherited: [
              {
                email: "second@example.com",
                role: "editor",
                createdAt: new Date().toISOString(),
                from: { id: "FldTop0000000001", name: "Top" },
              },
            ],
            nextCursor: null,
          });
        }),
      );

      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      openDropdown(screen.getByRole("button", { name: "Folder menu" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Share…" }));

      const dlg = await screen.findByRole("dialog", {
        name: 'Share "Q4 Launch"',
      });
      await within(dlg).findByText("first@example.com");
      expect(folderFirstAttempts).toBe(1);

      fireEvent.click(
        within(dlg).getByRole("button", {
          name: /Load more inherited access/i,
        }),
      );
      await within(dlg).findByText(/Could not load more inherited access/i);
      const nextBeforeRetry = folderNextAttempts;
      expect(nextBeforeRetry).toBeGreaterThanOrEqual(1);

      // Clicking Retry must retry fetchNextPage (cursor=c2), NOT refetch page 1.
      failFolderNext = false;
      fireEvent.click(within(dlg).getByRole("button", { name: "Retry" }));
      await within(dlg).findByText("second@example.com");
      expect(folderNextAttempts).toBe(nextBeforeRetry + 1);
      expect(folderFirstAttempts).toBe(1);

      // Same for artifact Share panel.
      let failArtNext = true;
      let artNextAttempts = 0;
      let artFirstAttempts = 0;
      const artId = arts[0]?.id ?? "";
      server.use(
        http.get(`*${R.shares(artId)}`, ({ request }) => {
          const url = new URL(request.url);
          if (url.searchParams.get("inherited") !== "1") {
            return HttpResponse.json([]);
          }
          const cursor = url.searchParams.get("cursor");
          if (!cursor) {
            artFirstAttempts++;
            return HttpResponse.json({
              inherited: [
                {
                  email: "art1@example.com",
                  role: "viewer",
                  createdAt: new Date().toISOString(),
                  from: { id: "FldQ4Launch00001", name: "Q4 Launch" },
                },
              ],
              nextCursor: "a2",
            });
          }
          artNextAttempts++;
          if (failArtNext) {
            return HttpResponse.json(
              { error: { code: "bad_request", message: "next failed" } },
              { status: 400 },
            );
          }
          return HttpResponse.json({
            inherited: [
              {
                email: "art2@example.com",
                role: "editor",
                createdAt: new Date().toISOString(),
                from: { id: "FldQ4Launch00001", name: "Q4 Launch" },
              },
            ],
            nextCursor: null,
          });
        }),
      );

      mount(`/a/${artId}?panel=open&tab=share`);
      await screen.findByText("art1@example.com");
      expect(artFirstAttempts).toBe(1);
      fireEvent.click(
        screen.getByRole("button", { name: /Load more folder access/i }),
      );
      await screen.findByText(/Could not load folder access/i);
      const artNextBeforeRetry = artNextAttempts;
      expect(artNextBeforeRetry).toBeGreaterThanOrEqual(1);

      failArtNext = false;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByText("art2@example.com");
      expect(artNextAttempts).toBe(artNextBeforeRetry + 1);
      expect(artFirstAttempts).toBe(1);
    });

    it("invalidates folder children on delete/restore and artifacts on folder share mutations", async () => {
      enableFolders();
      const artId = arts[0]?.id ?? "ArtTest000000001";
      server.use(
        http.delete(
          `*${R.artifact(artId)}`,
          () => new HttpResponse(null, { status: 204 }),
        ),
        http.post(`*${R.restoreDeleted(artId)}`, () =>
          HttpResponse.json(arts[0]),
        ),
        http.put(`*${R.folderShares("FldQ4Launch00001")}`, () =>
          HttpResponse.json({
            email: "new@example.com",
            role: "viewer",
            createdAt: new Date().toISOString(),
          }),
        ),
        http.delete(
          `*${R.folderShare("FldQ4Launch00001", "new@example.com")}`,
          () => new HttpResponse(null, { status: 204 }),
        ),
      );

      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const spy = vi.spyOn(qc, "invalidateQueries");

      let runDelete!: () => Promise<unknown>;
      let runRestore!: () => Promise<unknown>;
      let runPutShare!: () => Promise<unknown>;
      let runDelShare!: () => Promise<unknown>;

      function Mutations() {
        const del = useDeleteArtifact(artId);
        const restore = useRestoreDeleted();
        const putShare = usePutFolderShare("FldQ4Launch00001");
        const delShare = useDeleteFolderShare("FldQ4Launch00001");
        runDelete = () => del.mutateAsync();
        runRestore = () =>
          restore.mutateAsync({
            ...(arts[0] as NonNullable<(typeof arts)[0]>),
            deletedAt: new Date().toISOString(),
            purgeAt: new Date().toISOString(),
            space: { id: "usr_demo", name: "Personal", personal: true },
          });
        runPutShare = () =>
          putShare.mutateAsync({ email: "new@example.com", role: "viewer" });
        runDelShare = () => delShare.mutateAsync("new@example.com");
        return null;
      }

      render(
        <QueryClientProvider client={qc}>
          <Mutations />
        </QueryClientProvider>,
      );

      await act(async () => {
        await runDelete();
      });
      expect(spy).toHaveBeenCalledWith({ queryKey: fk.childrenAll });

      spy.mockClear();
      await act(async () => {
        await runRestore();
      });
      expect(spy).toHaveBeenCalledWith({ queryKey: fk.childrenAll });

      spy.mockClear();
      await act(async () => {
        await runPutShare();
      });
      expect(spy).toHaveBeenCalledWith({ queryKey: ["artifacts"] });

      spy.mockClear();
      await act(async () => {
        await runDelShare();
      });
      expect(spy).toHaveBeenCalledWith({ queryKey: ["artifacts"] });
    });

    it("does not cancel or stall an open FolderView children query when collapsing the sidebar folder", async () => {
      let aborted = false;
      let resolveFetch!: () => void;
      const fetchPending = new Promise<void>((resolve) => {
        resolveFetch = resolve;
      });
      let onStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => {
        onStarted = resolve;
      });
      server.use(
        http.get(
          `*${R.folderChildren("FldQ4Launch00001")}`,
          async ({ request }) => {
            request.signal.addEventListener("abort", () => {
              aborted = true;
            });
            onStarted();
            await fetchPending;
            return HttpResponse.json({
              folders: [
                {
                  id: "FldDesignSpecs01",
                  spaceId: "usr_demo",
                  parentId: "FldQ4Launch00001",
                  name: "Design Specs",
                  kind: "normal",
                  depth: 2,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  deletedAt: null,
                },
              ],
              items: [],
              nextCursor: null,
            });
          },
        ),
      );

      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      qc.setQueryData(qk.me, {
        user: {
          id: "usr_demo",
          email: "demo@example.com",
          name: "Demo",
          role: "admin",
        },
        instance: {
          name: "Acme",
          tier: "team",
          features: ["spaces"],
          docs: "off",
        },
        auth: { readOnly: false, cap: null },
        personalSpaceId: "usr_demo",
        spaces: [],
        flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
      });

      function DualObservers({
        sidebarExpanded,
      }: {
        sidebarExpanded: boolean;
      }) {
        // Sidebar node observer (toggles enabled on collapse)
        useFolderChildren("FldQ4Launch00001", { enabled: sidebarExpanded });
        // Active FolderView observer sharing the exact same query key
        const view = useFolderChildren("FldQ4Launch00001", { enabled: true });
        const name = view.data?.pages[0]?.folders[0]?.name;
        return (
          <div>
            <span data-testid="view-status">{view.status}</span>
            {name && <span>{name}</span>}
          </div>
        );
      }

      const { rerender } = render(
        <QueryClientProvider client={qc}>
          <DualObservers sidebarExpanded={true} />
        </QueryClientProvider>,
      );

      await fetchStarted;
      expect(screen.getByTestId("view-status")).toHaveTextContent("pending");

      // Collapse the sidebar folder while the shared children query is still in flight.
      rerender(
        <QueryClientProvider client={qc}>
          <DualObservers sidebarExpanded={false} />
        </QueryClientProvider>,
      );

      expect(aborted).toBe(false);
      resolveFetch();

      await screen.findByText("Design Specs");
      expect(screen.getByTestId("view-status")).toHaveTextContent("success");
      expect(aborted).toBe(false);
    });

    it("retries fetchNextPage (not refetch) when Trash folder load-more fails", async () => {
      enableFolders();
      let firstAttempts = 0;
      let nextAttempts = 0;
      let failNext = true;
      const nowIso = new Date().toISOString();
      const purgeIso = new Date(Date.now() + 86_400_000 * 30).toISOString();

      server.use(
        http.get(`*${R.trash}`, ({ request }) => {
          const url = new URL(request.url);
          const fc = url.searchParams.get("folderCursor");
          if (!fc) {
            firstAttempts++;
            return HttpResponse.json({
              items: [],
              nextCursor: null,
              folders: [
                {
                  id: "FldTrashPage1001",
                  name: "Trashed Folder 1",
                  spaceId: "usr_demo",
                  parentId: null,
                  deletedAt: nowIso,
                  purgeAt: purgeIso,
                  space: { id: "usr_demo", name: "Personal", personal: true },
                },
              ],
              nextFolderCursor: "fc2",
            });
          }
          nextAttempts++;
          if (failNext) {
            return HttpResponse.json(
              {
                error: { code: "bad_request", message: "folder page 2 failed" },
              },
              { status: 400 },
            );
          }
          return HttpResponse.json({
            items: [],
            nextCursor: null,
            folders: [
              {
                id: "FldTrashPage2002",
                name: "Trashed Folder 2",
                spaceId: "usr_demo",
                parentId: null,
                deletedAt: nowIso,
                purgeAt: purgeIso,
                space: { id: "usr_demo", name: "Personal", personal: true },
              },
            ],
            nextFolderCursor: null,
          });
        }),
      );

      mount("/trash");
      await screen.findByText("Trashed Folder 1");
      expect(firstAttempts).toBe(1);

      // Trigger load-more sentinel -> folderCursor=fc2 fails.
      intersect();
      await screen.findByText("Couldn't load Trash.");
      const nextBeforeRetry = nextAttempts;
      expect(nextBeforeRetry).toBeGreaterThanOrEqual(1);

      // Clicking Retry must call fetchNextPage (folderCursor=fc2), NOT refetch page 1.
      failNext = false;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByText("Trashed Folder 2");
      expect(nextAttempts).toBe(nextBeforeRetry + 1);
      expect(firstAttempts).toBe(1);
    });

    it("hides the empty-space banner when folders.enabled is true and the space has top-level folders", async () => {
      let personalId = "";
      mountHosted(
        "/",
        true,
        (m) => {
          personalId = m.personalSpaceId ?? m.user.id;
          return {
            ...m,
            flags: { ...m.flags, "folders.enabled": true },
          };
        },
        [
          http.get(`*${R.artifacts}`, () =>
            HttpResponse.json({ items: [], nextCursor: null }),
          ),
          http.get(`*${R.folders}`, () =>
            HttpResponse.json({
              items: [
                {
                  id: "FldSharedTop0001",
                  spaceId: personalId || "usr_demo",
                  parentId: null,
                  name: "Shared Folder",
                  kind: "normal",
                  depth: 1,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  deletedAt: null,
                },
              ],
              nextCursor: null,
            }),
          ),
        ],
      );

      // Navigate into Personal space explicitly where "Only you can see what's here" would appear if empty.
      await waitFor(() => expect(personalId).toBeTruthy());
      mountHosted(
        `/?space=${personalId}`,
        true,
        (m) => ({
          ...m,
          flags: { ...m.flags, "folders.enabled": true },
        }),
        [
          http.get(`*${R.artifacts}`, () =>
            HttpResponse.json({ items: [], nextCursor: null }),
          ),
          http.get(`*${R.folders}`, () =>
            HttpResponse.json({
              items: [
                {
                  id: "FldSharedTop0001",
                  spaceId: personalId,
                  parentId: null,
                  name: "Shared Folder",
                  kind: "normal",
                  depth: 1,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  deletedAt: null,
                },
              ],
              nextCursor: null,
            }),
          ),
        ],
      );

      const main = await screen.findByRole("main");
      await within(main).findByRole("link", { name: "Shared Folder" });
      expect(
        within(main).queryByText(/Only you can see what's here/i),
      ).not.toBeInTheDocument();
      expect(
        within(main).queryByText(/Your personal space/i),
      ).not.toBeInTheDocument();
    });

    it("renders 'Shared with me' linking to /shared in FolderView breadcrumb when folder.spaceId is omitted (direct share)", async () => {
      enableFolders({ hosted: true });
      server.use(
        http.get(`*${R.folder("FldDirectShare01")}`, () =>
          HttpResponse.json({
            id: "FldDirectShare01",
            parentId: null,
            name: "Partner Folder",
            kind: "normal",
            depth: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            deletedAt: null,
            access: "viewer",
            breadcrumb: [
              {
                id: "FldDirectShare01",
                name: "Partner Folder",
                parentId: null,
              },
            ],
            can: {
              rename: false,
              move: false,
              share: false,
              trash: false,
              createFolder: false,
              createPage: false,
            },
          }),
        ),
        http.get(`*${R.folderChildren("FldDirectShare01")}`, () =>
          HttpResponse.json({ folders: [], items: [], nextCursor: null }),
        ),
      );

      mount("/f/FldDirectShare01");
      await screen.findByRole("heading", { level: 1, name: "Partner Folder" });

      const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
      const rootLink = within(breadcrumb).getByRole("link", {
        name: "Shared with me",
      });
      expect(rootLink).toHaveAttribute("href", "/shared");
      expect(
        within(breadcrumb).queryByRole("link", { name: "My Artifacts" }),
      ).not.toBeInTheDocument();
    });

    it("labels rail as My Artifacts + Team folders, keeps Inbox, and shows one-time dismissible transition banner on hosted installs", async () => {
      localStorage.removeItem(TEAM_FOLDERS_BANNER_KEY);
      enableFolders({ hosted: true });
      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      // Primary rail still includes Inbox.
      const primary = screen.getByRole("navigation", { name: "Primary" });
      expect(
        await within(primary).findByRole("link", { name: /Inbox/i }),
      ).toBeInTheDocument();

      // Personal space stays My Artifacts with FolderTree nested under it.
      const personalNav = await screen.findByRole("navigation", {
        name: "My Artifacts",
      });
      expect(
        within(personalNav).getByRole("link", { name: "My Artifacts" }),
      ).toBeInTheDocument();
      await within(personalNav).findByRole("link", { name: "Q4 Launch" });

      // Shared spaces section is labeled "Team folders" instead of "Spaces".
      const teamNav = screen.getByRole("navigation", { name: "Team folders" });
      expect(within(teamNav).getByText("Team folders")).toBeInTheDocument();
      expect(
        screen.queryByRole("navigation", { name: "Spaces" }),
      ).not.toBeInTheDocument();

      // One-time dismissible transition banner renders on Library.
      const bannerTitle = await screen.findByText(
        "Spaces are now team folders",
      );
      const status = bannerTitle.closest('[role="status"]');
      expect(status).not.toBeNull();
      fireEvent.click(
        within(status as HTMLElement).getByRole("button", { name: "Dismiss" }),
      );
      expect(
        screen.queryByText("Spaces are now team folders"),
      ).not.toBeInTheDocument();
      expect(localStorage.getItem(TEAM_FOLDERS_BANNER_KEY)).toBe("1");

      // Stays dismissed on a fresh mount.
      cleanup();
      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });
      expect(
        screen.queryByText("Spaces are now team folders"),
      ).not.toBeInTheDocument();
      localStorage.removeItem(TEAM_FOLDERS_BANNER_KEY);
    });

    it("does not show the Team folders transition banner when the install has no Spaces feature", async () => {
      localStorage.removeItem(TEAM_FOLDERS_BANNER_KEY);
      enableFolders({ hosted: false });
      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });
      expect(
        screen.queryByText("Spaces are now team folders"),
      ).not.toBeInTheDocument();
    });

    it("defaults FolderView to grid preview cards and switches to list with ?view= and oa.library.view persistence", async () => {
      localStorage.removeItem(LIBRARY_VIEW_KEY);
      enableFolders();
      const router = mount("/f/FldQ4Launch00001");

      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      const group = screen.getByRole("group", { name: "View layout" });
      const gridBtn = within(group).getByRole("button", { name: "Grid view" });
      const listBtn = within(group).getByRole("button", { name: "List view" });

      // Default is preview grid (ArtifactCard).
      expect(gridBtn).toHaveAttribute("aria-pressed", "true");
      expect(listBtn).toHaveAttribute("aria-pressed", "false");
      await waitFor(() => {
        expect(document.querySelectorAll(".lib-card").length).toBeGreaterThan(
          0,
        );
      });
      const folderGrid = document.querySelector(".lib-card")?.parentElement;
      // #4507: the same two-column phone grid Library uses.
      expect(folderGrid?.className).toContain("max-[600px]:grid-cols-2");
      expect(folderGrid?.className).not.toContain("max-[600px]:grid-cols-1");
      expect(document.querySelectorAll(".lib-row")).toHaveLength(0);
      expect(
        document.querySelector("[data-library-list-header]"),
      ).not.toBeInTheDocument();

      // Switch to List -> renders ArtifactRow, updates URL ?view=list and oa.library.view.
      fireEvent.click(listBtn);
      await waitFor(() => {
        expect(router.state.location.search).toMatchObject({ view: "list" });
      });
      expect(localStorage.getItem(LIBRARY_VIEW_KEY)).toBe("list");
      expect(listBtn).toHaveAttribute("aria-pressed", "true");
      expect(gridBtn).toHaveAttribute("aria-pressed", "false");
      expect(document.querySelectorAll(".lib-row").length).toBeGreaterThan(0);
      expect(document.querySelectorAll(".lib-card")).toHaveLength(0);
      expect(
        document.querySelector("[data-library-list-header]"),
      ).toBeInTheDocument();

      // Persists across navigating into another folder without ?view=.
      cleanup();
      mount("/f/FldDesignSpecs02");
      await screen.findByRole("heading", { level: 1, name: "Design Specs" });
      await waitFor(() => {
        expect(document.querySelectorAll(".lib-row").length).toBeGreaterThan(0);
      });
      expect(screen.getByRole("button", { name: "List view" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      // Persists back on root Library too.
      cleanup();
      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });
      await waitFor(() => {
        expect(document.querySelectorAll(".lib-row").length).toBeGreaterThan(0);
      });

      // Switch back to Grid in FolderView -> updates URL ?view=grid and oa.library.view.
      cleanup();
      const router2 = mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      fireEvent.click(screen.getByRole("button", { name: "Grid view" }));
      await waitFor(() => {
        expect(router2.state.location.search).toMatchObject({ view: "grid" });
      });
      expect(localStorage.getItem(LIBRARY_VIEW_KEY)).toBe("grid");
      expect(document.querySelectorAll(".lib-card").length).toBeGreaterThan(0);
      expect(document.querySelectorAll(".lib-row")).toHaveLength(0);
      localStorage.removeItem(LIBRARY_VIEW_KEY);
    });

    it("honors ?view=list query param over default grid and works when library.header_v2 is ON", async () => {
      localStorage.removeItem(LIBRARY_VIEW_KEY);
      server.use(
        ...createHandlers({
          hosted: false,
          flags: {
            ...DEFAULT_RUNTIME_FLAGS,
            "folders.enabled": true,
            "library.header_v2": true,
          },
        }),
      );
      mount("/f/FldQ4Launch00001?view=list");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      await waitFor(() => {
        expect(document.querySelectorAll(".lib-row").length).toBeGreaterThan(0);
      });
      expect(screen.getByRole("button", { name: "List view" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      // Invalid ?view= falls back cleanly to grid when localStorage is empty.
      cleanup();
      mount("/f/FldQ4Launch00001?view=bogus");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      await waitFor(() => {
        expect(document.querySelectorAll(".lib-card").length).toBeGreaterThan(
          0,
        );
      });
      expect(screen.getByRole("button", { name: "Grid view" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(document.querySelectorAll(".lib-row")).toHaveLength(0);
    });

    it("renders grid vs list loading skeletons in FolderView matching active view", async () => {
      localStorage.removeItem(LIBRARY_VIEW_KEY);
      enableFolders();
      let resolveChildren!: () => void;
      const childrenGate = new Promise<void>((resolve) => {
        resolveChildren = resolve;
      });
      server.use(
        http.get(`*${R.folderChildren("FldQ4Launch00001")}`, async () => {
          await childrenGate;
          return HttpResponse.json({
            folders: [],
            items: [],
            nextCursor: null,
          });
        }),
      );

      // Default grid skeleton: 6 card-height placeholders in a grid container.
      mount("/f/FldQ4Launch00001");
      const gridStatus = await screen.findByRole("status", {
        name: "Loading folder contents",
      });
      expect(gridStatus.className).toContain("grid");
      expect(gridStatus.className).toContain("max-[600px]:grid-cols-2");
      expect(gridStatus.className).not.toContain("max-[600px]:grid-cols-1");
      expect(gridStatus.querySelectorAll(".h-\\[180px\\]")).toHaveLength(6);

      // List skeleton when ?view=list: 3 row-height placeholders in a flex-col list container.
      cleanup();
      mount("/f/FldQ4Launch00001?view=list");
      const listStatus = await screen.findByRole("status", {
        name: "Loading folder contents",
      });
      expect(listStatus.className).toContain("flex-col");
      expect(listStatus.querySelectorAll(".h-11")).toHaveLength(3);

      resolveChildren();
    });

    it("#4193: renders compact 38px subfolder chips with size-6 overflow menu and long-name truncation matching Library", async () => {
      enableFolders({ flags: { "library.dnd_context_menu": false } });
      server.use(
        http.get(`*${R.folderChildren("FldQ4Launch00001")}`, () =>
          HttpResponse.json({
            folders: [
              {
                id: "FldSubChip000001",
                spaceId: "usr_demo",
                parentId: "FldQ4Launch00001",
                name: "M3 Specs",
                kind: "normal",
                depth: 2,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                deletedAt: null,
              },
              {
                id: "FldSubChip000002",
                spaceId: "usr_demo",
                parentId: "FldQ4Launch00001",
                name: "A very long nested folder title that must truncate cleanly inside the compact chip",
                kind: "normal",
                depth: 2,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                deletedAt: null,
              },
              {
                id: "FldSubSealed0003",
                spaceId: "usr_demo",
                parentId: "FldQ4Launch00001",
                name: "Memory",
                kind: "sealed",
                depth: 2,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                deletedAt: null,
              },
            ],
            items: [arts[0]],
            nextCursor: null,
          }),
        ),
      );
      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      const list = await screen.findByRole("list", { name: "Subfolders" });
      expect(list.className).toContain(
        "grid-cols-[repeat(auto-fill,minmax(180px,1fr))]",
      );
      expect(list.className).toContain("gap-[var(--oa-space-2)]");
      expect(list.className).not.toContain("divide-y");

      const chip = list.querySelector(
        '[data-folder-chip="FldSubChip000001"]',
      ) as HTMLElement;
      expect(chip).toBeTruthy();
      expect(chip.className).toContain("h-[38px]");
      expect(chip.className).toContain("rounded-md");
      expect(chip.className).toContain("border");

      // Long name truncates inside min-w-0 chip.
      const longLink = within(list).getByRole("link", {
        name: /A very long nested folder title/,
      });
      expect(longLink.querySelector("span")?.className).toContain("truncate");

      // Editable subfolder chip keeps compact size-6 ghost overflow menu; sealed omits it.
      const menuBtn = within(chip).getByRole("button", {
        name: "Actions for M3 Specs",
      });
      expect(menuBtn.className).toContain("size-6");
      expect(
        within(list).queryByRole("button", { name: "Actions for Memory" }),
      ).not.toBeInTheDocument();

      // Clicking overflow menu opens Rename/Move/Merge/Share/Trash actions.
      openDropdown(menuBtn);
      expect(
        await screen.findByRole("menuitem", { name: "Rename" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Move…" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Merge into…" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Share…" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Move to trash" }),
      ).toBeInTheDocument();
    });

    it("#4193: folds Select inline into FolderView header with zero extra row at rest and toggles Done + Selection actions bar", async () => {
      enableFolders();
      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      await waitFor(() => {
        expect(document.querySelectorAll(".lib-card").length).toBeGreaterThan(
          0,
        );
      });

      // #4382: Select sits in Row 2 LibraryToolbarV2 ([data-library-toolbar-v2]) alongside Filter/Sort/View.
      const actions = document.querySelector(
        "[data-library-toolbar-v2]",
      ) as HTMLElement;
      expect(actions).toBeTruthy();
      const allSelectBtns = screen.getAllByRole("button", { name: "Select" });
      expect(allSelectBtns).toHaveLength(1);
      const selectBtn = within(actions).getByRole("button", { name: "Select" });
      expect(selectBtn).toHaveAttribute("aria-pressed", "false");
      expect(
        screen.queryByRole("group", { name: "Selection actions" }),
      ).not.toBeInTheDocument();

      // Clicking Select switches header button to Done and opens Folder View Selection actions bar above Pages heading.
      fireEvent.click(selectBtn);
      const doneBtn = within(actions).getByRole("button", { name: "Done" });
      expect(doneBtn).toHaveAttribute("aria-pressed", "true");
      expect(doneBtn.className).toContain("libv2-btn-accent-soft");

      const bar = screen.getByRole("group", { name: "Selection actions" });
      expect(bar.className).toContain("libv2-folder-sel-bar");
      const pagesHeading = screen.getByRole("heading", {
        level: 2,
        name: "Pages",
      });
      // Selection bar renders ABOVE the Pages heading (Section 5 DoR).
      expect(
        bar.compareDocumentPosition(pagesHeading) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(within(bar).getByText("0 selected")).toBeInTheDocument();
      expect(
        within(bar).getByRole("button", { name: "Archive" }),
      ).toBeDisabled();
      const deleteBtn = within(bar).getByRole("button", { name: "Delete" });
      expect(deleteBtn).toBeDisabled();
      expect(deleteBtn.className).toContain("libv2-btn-danger-outline");
      const cancelBtn = within(bar).getByRole("button", { name: "Cancel" });
      expect(cancelBtn.className).toContain("ml-auto");

      // Selecting a page via checkbox updates count, outlines card, and enables actions.
      const checkboxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
      const manageableBox = checkboxes.find((c) => !c.disabled);
      expect(manageableBox).toBeTruthy();
      fireEvent.click(manageableBox as HTMLInputElement);
      expect(within(bar).getByText("1 selected")).toBeInTheDocument();
      expect(manageableBox?.closest("article")).toHaveAttribute(
        "data-selected",
        "true",
      );
      expect(
        within(bar).getByRole("button", { name: "Archive" }),
      ).toBeEnabled();
      expect(deleteBtn).toBeEnabled();

      // Clicking Cancel exits selection mode and reverts header button back to Select.
      fireEvent.click(cancelBtn);
      expect(
        screen.queryByRole("group", { name: "Selection actions" }),
      ).not.toBeInTheDocument();
      expect(
        within(actions).getByRole("button", { name: "Select" }),
      ).toHaveAttribute("aria-pressed", "false");
      expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();

      // Re-entering Select starts fresh at 0 selected, and clicking Done exits cleanly.
      fireEvent.click(within(actions).getByRole("button", { name: "Select" }));
      expect(screen.getByText("0 selected")).toBeInTheDocument();
      fireEvent.click(within(actions).getByRole("button", { name: "Done" }));
      expect(
        screen.queryByRole("group", { name: "Selection actions" }),
      ).not.toBeInTheDocument();
      expect(
        within(actions).getByRole("button", { name: "Select" }),
      ).toHaveAttribute("aria-pressed", "false");
    });

    it("#4193: clicking a page title in Grid and List while selecting toggles selection once and keeps /f/:folderId URL unchanged", async () => {
      enableFolders();
      const router = mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      await waitFor(() => {
        expect(document.querySelectorAll(".lib-card").length).toBeGreaterThan(
          0,
        );
      });

      const actions = document.querySelector(
        "[data-library-toolbar-v2]",
      ) as HTMLElement;
      fireEvent.click(within(actions).getByRole("button", { name: "Select" }));
      const bar = screen.getByRole("group", { name: "Selection actions" });
      expect(within(bar).getByText("0 selected")).toBeInTheDocument();

      // Grid view: click the page title link -> toggles selection on, outlines card, URL stays on /f/FldQ4Launch00001.
      const firstCard = document.querySelector(".lib-card") as HTMLElement;
      const gridTitleLink = within(firstCard).getByRole("link");
      fireEvent.click(gridTitleLink);
      expect(router.state.location.pathname).toBe("/f/FldQ4Launch00001");
      expect(within(bar).getByText("1 selected")).toBeInTheDocument();
      expect(firstCard).toHaveAttribute("data-selected", "true");
      // #4252 P3: FolderView keeps base selection bar & card rendering (no root-Library mobile Selected cue, trailing order-last checkbox, or .libv2-lib-sel-bar).
      expect(bar.className).toContain("libv2-folder-sel-bar");
      expect(bar.className).not.toContain("libv2-lib-sel-bar");
      expect(firstCard.querySelector("[data-card-selected-cue]")).toBeNull();
      const gridSelectControl = firstCard.querySelector(
        "[data-card-select-control]",
      ) as HTMLElement;
      expect(gridSelectControl).toBeTruthy();
      expect(gridSelectControl.className).not.toContain(
        "max-[600px]:order-last",
      );
      expect(gridSelectControl.className).not.toContain("max-[600px]:ml-auto");
      const gridTitleRow = firstCard.querySelector(
        "[data-card-title-row]",
      ) as HTMLElement;
      const gridIcon = gridTitleRow.querySelector("svg") as SVGElement;
      expect(
        within(gridSelectControl)
          .getByRole("checkbox")
          .compareDocumentPosition(gridIcon) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        gridIcon.compareDocumentPosition(gridTitleLink) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      // Clicking the same title link again toggles it back off cleanly.
      fireEvent.click(gridTitleLink);
      expect(router.state.location.pathname).toBe("/f/FldQ4Launch00001");
      expect(within(bar).getByText("0 selected")).toBeInTheDocument();
      expect(firstCard).not.toHaveAttribute("data-selected");

      // Switch to List view and verify clicking the row title link also toggles selection without navigating.
      fireEvent.click(screen.getByRole("button", { name: "List view" }));
      await waitFor(() => {
        expect(document.querySelectorAll(".lib-row").length).toBeGreaterThan(0);
      });
      const firstRow = document.querySelector(".lib-row") as HTMLElement;
      const rowTitleCell = firstRow.querySelector(
        "[data-row-title-cell]",
      ) as HTMLElement;
      expect(rowTitleCell).toBeTruthy();
      const rowCheckboxEl = within(rowTitleCell).getByRole("checkbox");
      const rowIconEl = rowTitleCell.querySelector("svg") as SVGElement;
      const listTitleLink = within(rowTitleCell).getByRole("link");
      expect(
        rowCheckboxEl.compareDocumentPosition(rowIconEl) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        rowIconEl.compareDocumentPosition(listTitleLink) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      fireEvent.click(listTitleLink);
      expect(router.state.location.pathname).toBe("/f/FldQ4Launch00001");
      expect(within(bar).getByText("1 selected")).toBeInTheDocument();
      expect(firstRow).toHaveAttribute("data-selected", "true");

      // Clicking the checkbox directly toggles once (no double-toggle).
      const rowCheckbox = within(firstRow).getByRole("checkbox");
      fireEvent.click(rowCheckbox);
      expect(within(bar).getByText("0 selected")).toBeInTheDocument();
      expect(firstRow).not.toHaveAttribute("data-selected");

      // Pressing Enter on the focused Folder View checkbox toggles selection once.
      fireEvent.keyDown(rowCheckbox, { key: "Enter" });
      expect(within(bar).getByText("1 selected")).toBeInTheDocument();
      expect(firstRow).toHaveAttribute("data-selected", "true");
      fireEvent.keyDown(rowCheckbox, { key: "Enter" });
      expect(within(bar).getByText("0 selected")).toBeInTheDocument();
      expect(firstRow).not.toHaveAttribute("data-selected");
    });

    it("#4193: root Library selection bar remains untouched (no Folder View bar class, ml-auto Cancel, or outlined Delete)", async () => {
      // The legacy root bar; v2's outlined Delete is #4252 P3 in library-header-v2.test.tsx.
      enableFolders({ flags: { "library.header_v2": false } });
      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      const bar = screen.getByRole("group", { name: "Selection actions" });
      expect(bar.className).not.toContain("libv2-folder-sel-bar");
      expect(
        within(bar).getByRole("button", { name: "Delete" }).className,
      ).not.toContain("libv2-btn-danger-outline");
      expect(
        within(bar).getByRole("button", { name: "Cancel" }).className,
      ).not.toContain("ml-auto");
    });

    it("#4193: hides inline Select button when folder has no manageable pages", async () => {
      enableFolders();
      server.use(
        http.get(`*${R.folderChildren("FldQ4Launch00001")}`, () =>
          HttpResponse.json({
            folders: [
              {
                id: "FldSubOnly000001",
                spaceId: "usr_demo",
                parentId: "FldQ4Launch00001",
                name: "Only Subfolder",
                kind: "normal",
                depth: 2,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                deletedAt: null,
              },
            ],
            items: [],
            nextCursor: null,
          }),
        ),
      );
      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      await screen.findByRole("link", { name: "Only Subfolder" });
      expect(
        screen.queryByRole("button", { name: "Select" }),
      ).not.toBeInTheDocument();
    });

    it("#4223: consolidates folder search into top SearchBox with removable in <Folder> chip (× & Backspace), Scope to folder restore, and zero duplicate search bar", async () => {
      enableFolders();
      const searchUrls: string[] = [];
      server.use(
        http.get("*/api/v1/search", ({ request }) => {
          searchUrls.push(request.url);
          return HttpResponse.json({ items: [], nextCursor: null });
        }),
      );
      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      // Zero duplicate in-page search bar inside FolderView; only AppLayout's single top SearchBox.
      expect(document.querySelector("[data-folder-search-bar]")).toBeNull();
      expect(screen.getAllByRole("searchbox")).toHaveLength(1);

      const chip = (await waitFor(() => {
        const el = document.querySelector("[data-scope-chip]");
        expect(el).toBeTruthy();
        return el;
      })) as HTMLElement;
      expect(chip).toHaveAttribute("data-scope-kind", "folder");
      expect(chip.textContent).toContain("in Q4 Launch");
      expect(chip.className).toContain("max-w-[45%]");
      const input = screen.getByRole("searchbox", {
        name: "Search in Q4 Launch",
      }) as HTMLInputElement;
      expect(input.placeholder).toBe("Search Q4 Launch");
      expect(
        screen.queryByRole("button", { name: "Scope to folder" }),
      ).not.toBeInTheDocument();
      // Rest state must fire zero /api/v1/search calls.
      expect(searchUrls).toEqual([]);

      // Backspace while text is present keeps the folder scope chip.
      fireEvent.change(input, { target: { value: "a" } });
      fireEvent.keyDown(input, { key: "Backspace" });
      expect(document.querySelector("[data-scope-chip]")).toBeInTheDocument();
      fireEvent.change(input, { target: { value: "" } });

      // Clicking × removes folder scope, reveals Scope to folder, and keeps input focused.
      fireEvent.click(
        screen.getByRole("button", { name: "Search everywhere" }),
      );
      expect(document.querySelector("[data-scope-chip]")).toBeNull();
      expect(input.placeholder).toBe("Search titles and content");
      expect(input).toHaveAccessibleName("Search artifacts");
      expect(input).toHaveFocus();
      const restoreBtn = screen.getByRole("button", {
        name: "Scope to folder",
      });
      expect(restoreBtn).toBeInTheDocument();

      // Clicking Scope to folder restores the chip and keeps input focused.
      fireEvent.click(restoreBtn);
      expect(document.querySelector("[data-scope-chip]")).toBeInTheDocument();
      expect(input.placeholder).toBe("Search Q4 Launch");
      expect(input).toHaveAccessibleName("Search in Q4 Launch");
      expect(input).toHaveFocus();

      // Backspace on empty input removes the chip and reveals Scope to folder.
      fireEvent.keyDown(input, { key: "Backspace" });
      expect(document.querySelector("[data-scope-chip]")).toBeNull();
      expect(input.placeholder).toBe("Search titles and content");
      expect(input).toHaveAccessibleName("Search artifacts");
      expect(
        screen.getByRole("button", { name: "Scope to folder" }),
      ).toBeInTheDocument();
    });

    it("#4223: truncates long folder names cleanly in top SearchBox chip and drops 'in' below 640px", async () => {
      enableFolders();
      const longName =
        "Q4 2026 Enterprise Architecture & Design Reviews Super Long Title";
      server.use(
        http.get(`*${R.folder("FldLongName00001")}`, () =>
          HttpResponse.json({
            id: "FldLongName00001",
            spaceId: "usr_demo",
            parentId: null,
            name: longName,
            kind: "normal",
            depth: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            deletedAt: null,
            access: "owner",
            breadcrumb: [
              { id: "FldLongName00001", name: longName, parentId: null },
            ],
            can: {
              rename: true,
              move: true,
              share: true,
              trash: true,
              createFolder: true,
              createPage: true,
            },
          }),
        ),
        http.get(`*${R.folderChildren("FldLongName00001")}`, () =>
          HttpResponse.json({ folders: [], items: [], nextCursor: null }),
        ),
      );

      // Desktop: shows `in <longName>` with truncate + max-w-[45%].
      mount("/f/FldLongName00001");
      await screen.findByRole("heading", { level: 1, name: longName });
      const desktopChip = document.querySelector(
        "[data-scope-chip]",
      ) as HTMLElement;
      expect(desktopChip).toBeTruthy();
      expect(desktopChip.className).toContain("max-w-[45%]");
      const desktopLabel = desktopChip.querySelector("span") as HTMLElement;
      expect(desktopLabel.className).toContain("truncate");
      expect(desktopLabel.textContent).toBe(`in ${longName}`);
      expect(desktopLabel).toHaveAttribute("title", longName);

      // Mobile (<640px): drops `in ` prefix and uses short `"Search"` placeholder.
      cleanup();
      const real = window.matchMedia;
      window.matchMedia = ((query: string) => ({
        ...real(query),
        matches: query.includes("max-width: 639px"),
        media: query,
      })) as typeof window.matchMedia;
      try {
        mount("/f/FldLongName00001");
        await screen.findByRole("heading", { level: 1, name: longName });
        const mobileBox = await screen.findByRole("searchbox", {
          name: `Search in ${longName}`,
        });
        expect(mobileBox).toHaveAttribute("placeholder", "Search");
        const mobileLabel = document.querySelector(
          "[data-scope-chip] span",
        ) as HTMLElement;
        expect(mobileLabel.textContent).toBe(longName);
        expect(mobileLabel.className).toContain("truncate");
      } finally {
        window.matchMedia = real;
      }
    });

    it("#4223: top SearchBox submits folder-scoped search to /search?q=...&folderId=..., unscopes to all Library, and returns to /f/:folderId on clear", async () => {
      enableFolders();
      const searchParamsSeen: URLSearchParams[] = [];
      server.events.on("request:start", ({ request }) => {
        if (request.url.includes("/api/v1/search")) {
          searchParamsSeen.push(new URL(request.url).searchParams);
        }
      });

      const router = mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      const input = await screen.findByRole("searchbox", {
        name: "Search in Q4 Launch",
      });

      // Scoped search for "Meeting" navigates to /search?q=Meeting&folderId=FldQ4Launch00001
      // and matches descendant page "Meeting notes" inside Design Specs.
      fireEvent.change(input, { target: { value: "Meeting" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/search");
        expect(router.state.location.search).toMatchObject({
          q: "Meeting",
          folderId: "FldQ4Launch00001",
        });
      });
      expect(
        await screen.findByRole("link", { name: "Meeting notes" }),
      ).toBeInTheDocument();
      expect(document.querySelector("[data-scope-chip]")).toHaveTextContent(
        "in Q4 Launch",
      );
      const scopedCall = searchParamsSeen.find(
        (p) =>
          p.get("q") === "Meeting" && p.get("folderId") === "FldQ4Launch00001",
      );
      expect(scopedCall).toBeTruthy();

      // Clearing the unfiltered folder-scoped search returns to /f/FldQ4Launch00001 with focus preserved.
      input.focus();
      fireEvent.change(input, { target: { value: "" } });
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/f/FldQ4Launch00001");
      });
      expect(
        await screen.findByRole("heading", { level: 1, name: "Q4 Launch" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("searchbox", { name: "Search in Q4 Launch" }),
      ).toHaveFocus();

      // Scoped search for outside-folder page ("Parser script") yields no results in Q4 Launch,
      // and clicking × on the top SearchBox chip unscopes to search all of Library.
      fireEvent.change(input, { target: { value: "Parser" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/search");
        expect(router.state.location.search).toMatchObject({
          q: "Parser",
          folderId: "FldQ4Launch00001",
        });
      });
      expect(
        await screen.findByText(/No results for “Parser”/),
      ).toBeInTheDocument();

      fireEvent.click(
        screen.getByRole("button", { name: "Search everywhere" }),
      );
      await waitFor(() => {
        expect(router.state.location.search).toMatchObject({ q: "Parser" });
        expect(router.state.location.searchStr).not.toContain("folderId=");
      });
      expect(
        await screen.findByRole("link", { name: "Parser script" }),
      ).toBeInTheDocument();
      expect(document.querySelector("[data-scope-chip]")).toBeNull();
      const unscopedCall = searchParamsSeen.find(
        (p) => p.get("q") === "Parser" && !p.has("folderId"),
      );
      expect(unscopedCall).toBeTruthy();
    });

    it("#4223: unscoping on /f/:folderId searches everywhere, and navigating to another folder resets unscoped state", async () => {
      enableFolders();
      const router = mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      await screen.findByRole("searchbox", {
        name: "Search in Q4 Launch",
      });
      fireEvent.click(
        screen.getByRole("button", { name: "Search everywhere" }),
      );
      expect(document.querySelector("[data-scope-chip]")).toBeNull();

      // Navigate into Design Specs -> unscoped state resets and in Design Specs chip appears.
      await router.navigate({ to: "/f/FldDesignSpecs02" as string });
      await screen.findByRole("heading", { level: 1, name: "Design Specs" });
      const nextInput = (await screen.findByRole("searchbox", {
        name: "Search in Design Specs",
      })) as HTMLInputElement;
      expect(nextInput.value).toBe("");
      const chip = document.querySelector("[data-scope-chip]") as HTMLElement;
      expect(chip?.textContent).toContain("in Design Specs");
      expect(
        screen.queryByRole("button", { name: "Scope to folder" }),
      ).not.toBeInTheDocument();

      // Unscope on Design Specs and search -> navigates to /search?q=Parser without folderId.
      fireEvent.click(
        screen.getByRole("button", { name: "Search everywhere" }),
      );
      fireEvent.change(nextInput, { target: { value: "Parser" } });
      fireEvent.keyDown(nextInput, { key: "Enter" });
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/search");
        expect(router.state.location.searchStr).not.toContain("folderId=");
      });
      expect(
        await screen.findByRole("link", { name: "Parser script" }),
      ).toBeInTheDocument();
    });

    it("#4198 / #4223: /search?q=...&folderId=... supports folder scope chip when folders.enabled is on and ignores folderId when off", async () => {
      enableFolders();
      const router = mount("/search?q=Meeting&folderId=FldQ4Launch00001");
      expect(
        await screen.findByRole("heading", { level: 1, name: "Search" }),
      ).toBeInTheDocument();
      const chip = await screen.findByText("in: Q4 Launch");
      expect(chip).toBeInTheDocument();
      expect(document.querySelector("[data-scope-chip]")).toHaveTextContent(
        "in Q4 Launch",
      );
      expect(
        await screen.findByRole("link", { name: "Meeting notes" }),
      ).toBeInTheDocument();

      fireEvent.click(
        screen.getByRole("button", {
          name: "Remove folder scope to search all of Library",
        }),
      );
      await waitFor(() => {
        expect(router.state.location.searchStr).not.toContain("folderId=");
      });
      expect(document.querySelector("[data-scope-chip]")).toBeNull();
    });

    it("#4198 / #4223: /search?q=...&folderId=... and /f/:folderId fail closed with zero folder chip or folder requests when folders.enabled is off", async () => {
      pinFoldersOff();
      const folderCalls: string[] = [];
      const searchCalls: string[] = [];
      server.events.on("request:start", ({ request }) => {
        if (request.url.includes("/api/v1/folders"))
          folderCalls.push(request.url);
        if (request.url.includes("/api/v1/search"))
          searchCalls.push(request.url);
      });
      mount("/search?q=Meeting&folderId=FldQ4Launch00001");
      expect(
        await screen.findByRole("heading", {
          level: 1,
          name: "Page not found",
        }),
      ).toBeInTheDocument();
      expect(document.querySelector("[data-folder-scope-chip]")).toBeNull();
      expect(document.querySelector("[data-scope-chip]")).toBeNull();
      expect(folderCalls).toEqual([]);
      expect(searchCalls).toEqual([]);

      cleanup();
      mount("/f/FldQ4Launch00001");
      expect(
        await screen.findByRole("heading", {
          level: 1,
          name: "Page not found",
        }),
      ).toBeInTheDocument();
      expect(document.querySelector("[data-scope-chip]")).toBeNull();
      expect(folderCalls).toEqual([]);
    });

    it("#4223: Backspace in an empty folder-scoped /search box returns to Library unscoped and focused", async () => {
      enableFolders();
      const router = mount("/search?folderId=FldQ4Launch00001");
      const input = await screen.findByRole("searchbox", {
        name: "Search in Q4 Launch",
      });
      input.focus();
      fireEvent.keyDown(input, { key: "Backspace" });
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/");
      });
      expect(router.state.location.searchStr).toBe("");
      expect(
        await screen.findByRole("searchbox", { name: "Search artifacts" }),
      ).toHaveFocus();
      expect(document.querySelector("[data-scope-chip]")).toBeNull();
    });
  });
});

it.each([false, true])(
  "legacy folder New page respects docs.enabled=%s even when server Docs capability is on",
  async (enabled) => {
    server.use(
      ...createHandlers({
        docs: "on",
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          "folders.enabled": true,
          "library.header_v2": false,
          "docs.enabled": enabled,
        },
      }),
    );
    const postCalls = calls("POST");
    const pick = vi.spyOn(HTMLInputElement.prototype, "click");
    try {
      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      openDropdown(screen.getByRole("button", { name: /^New$/i }));
      fireEvent.click(
        await screen.findByRole("menuitem", { name: /New page/i }),
      );
      if (enabled) {
        await waitFor(() =>
          expect(postCalls.some((c) => c.path === R.artifacts)).toBe(true),
        );
        expect(pick).not.toHaveBeenCalled();
      } else {
        expect(pick).toHaveBeenCalledOnce();
        expect(postCalls.some((c) => c.path === R.artifacts)).toBe(false);
      }
    } finally {
      pick.mockRestore();
    }
  },
);
