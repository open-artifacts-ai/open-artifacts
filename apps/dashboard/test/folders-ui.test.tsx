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
  });
});
