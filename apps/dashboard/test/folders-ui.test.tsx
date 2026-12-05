import { DEFAULT_RUNTIME_FLAGS, R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import {
  arts,
  calls,
  findVisibleToast,
  installHarness,
  lastClient,
  mount,
  seen,
  server,
} from "./harness";

installHarness();

const openDropdown = (btn: HTMLElement) =>
  fireEvent.pointerDown(btn, { button: 0, pointerType: "mouse" });

function enableFolders(opts: { hosted?: boolean } = {}) {
  const handlers = createHandlers({
    hosted: Boolean(opts.hosted),
    flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
  });
  server.use(...handlers);
}

describe("Folders UI (#1499 Slice 1 PR 5)", () => {
  describe("when folders.enabled is false (default)", () => {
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
      enableFolders();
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
      enableFolders();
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
      await screen.findByText("Shared Doc");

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

    it("locks SpacePicker and displays folder badge in UploadDialog when opened from a folder", async () => {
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
      expect(within(dlg).getByText(/Uploading to/i)).toBeInTheDocument();
      expect(within(dlg).getByText("Q4 Launch")).toBeInTheDocument();
      const spaceTrigger = within(dlg).getByRole("combobox");
      expect(spaceTrigger).toBeDisabled();
    });
  });
});
