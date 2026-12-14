import { DEFAULT_RUNTIME_FLAGS, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import {
  arts,
  findVisibleToast,
  installHarness,
  mount,
  server,
} from "./harness";

installHarness();

const openDropdown = (btn: HTMLElement) =>
  fireEvent.pointerDown(btn, { button: 0, pointerType: "mouse" });

function enableFolders() {
  const handlers = createHandlers({
    hosted: false,
    flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
  });
  server.use(...handlers);
}

describe("Folders Slice 2A — Stacks Parity UI (#1499)", () => {
  describe("Viewer title folder pill", () => {
    it("hides the folder pill when folders.enabled is false (kill-switch)", async () => {
      const a = arts[0];
      if (!a) throw new Error("expected fixture artifact");
      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json({
            ...fixtures.me,
            flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": false },
          }),
        ),
        http.get(`*${R.artifact(a.id)}`, () =>
          HttpResponse.json({
            ...a,
            folder: {
              id: "FldQ4Launch00001",
              name: "Q4 Launch",
              parentId: null,
            },
          }),
        ),
      );
      mount(`/a/${a.id}`);
      await screen.findByRole("heading", { level: 1, name: a.title });
      expect(
        document.querySelector("[data-viewer-folder-pill]"),
      ).not.toBeInTheDocument();
    });

    it("shows clickable folder pill with Open + Move popover for owner when folders.enabled is true", async () => {
      enableFolders();
      const a = arts[0];
      if (!a) throw new Error("expected fixture artifact");
      server.use(
        http.get(`*${R.artifact(a.id)}`, () =>
          HttpResponse.json({
            ...a,
            access: "owner",
            folder: {
              id: "FldQ4Launch00001",
              name: "Q4 Launch",
              parentId: null,
            },
          }),
        ),
        http.post(`*${R.suggestFolder}`, () =>
          HttpResponse.json({
            suggestions: [
              {
                folder: {
                  id: "FldResearch00002",
                  name: "Research Notes",
                  parentId: null,
                },
                path: "Research Notes",
                score: 0.8,
                reason: "Matches folder name in title",
              },
            ],
            suggestedNewName: "Launch Brief",
          }),
        ),
      );
      mount(`/a/${a.id}`);
      await screen.findByRole("heading", { level: 1, name: a.title });

      const pill = await waitFor(() => {
        const el = document.querySelector("[data-viewer-folder-pill]");
        expect(el).toBeTruthy();
        return el as HTMLElement;
      });
      expect(pill).toHaveTextContent("Q4 Launch");

      openDropdown(pill);
      const openItem = await screen.findByRole("menuitem", {
        name: "Open folder",
      });
      expect(openItem).toBeInTheDocument();
      const moveItem = await screen.findByRole("menuitem", {
        name: "Move to folder…",
      });
      fireEvent.click(moveItem);

      // Smart suggestions & contextual "+ New folder" appear in Move dialog.
      const dialog = await screen.findByRole("dialog", {
        name: new RegExp(`Move "${a.title}"`),
      });
      await within(dialog).findByText("Suggested folders");
      const suggestionsBox = dialog.querySelector(
        "[data-folder-suggestions]",
      ) as HTMLElement;
      expect(suggestionsBox).toBeTruthy();
      expect(
        within(suggestionsBox).getByRole("button", { name: "Research Notes" }),
      ).toBeInTheDocument();
      expect(
        within(dialog).getByRole("button", { name: /New "Launch Brief"/i }),
      ).toBeInTheDocument();
    });

    it("renders read-only jump pill (no Move popover) for a viewer without move rights", async () => {
      enableFolders();
      const a = arts[0];
      if (!a) throw new Error("expected fixture artifact");
      server.use(
        http.get(`*${R.artifact(a.id)}`, () =>
          HttpResponse.json({
            ...a,
            access: "viewer",
            owner: {
              id: "someone-else",
              name: "Other Owner",
              email: "o@t.test",
            },
            folder: {
              id: "FldQ4Launch00001",
              name: "Q4 Launch",
              parentId: null,
            },
          }),
        ),
      );
      mount(`/a/${a.id}`);
      await screen.findByRole("heading", { level: 1, name: a.title });

      const pill = await waitFor(() => {
        const el = document.querySelector("[data-viewer-folder-pill]");
        expect(el).toBeTruthy();
        return el as HTMLElement;
      });
      expect(pill).toHaveAttribute("aria-label", "Open folder Q4 Launch");
      expect(pill).not.toHaveAttribute("aria-haspopup");
    });
  });

  describe("Folder merge + Undo in FolderView", () => {
    it("previews and commits a folder merge and fires undoMergeFolder on Undo toast click", async () => {
      enableFolders();
      let undoBody: unknown = null;
      server.use(
        http.post(
          `*${R.mergeFolder("FldQ4Launch00001")}`,
          async ({ request }) => {
            const body = (await request.json()) as {
              targetFolderId: string;
              confirmToken?: string;
            };
            if (!body.confirmToken) {
              return HttpResponse.json({
                preview: true,
                confirmToken: "tok-merge-123",
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }
            return HttpResponse.json({
              targetFolder: {
                id: body.targetFolderId,
                name: "Research Notes",
                parentId: null,
                kind: "normal",
                depth: 1,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                deletedAt: null,
              },
              mergedFolderId: "FldQ4Launch00001",
              movedArtifacts: 2,
              movedSubfolders: 0,
              undoToken: "undo-tok-xyz",
              undoExpiresAt: new Date(Date.now() + 300_000).toISOString(),
            });
          },
        ),
        http.post(`*${R.undoMergeFolder}`, async ({ request }) => {
          undoBody = await request.json();
          return HttpResponse.json({
            restoredFolder: {
              id: "FldQ4Launch00001",
              name: "Q4 Launch",
              parentId: null,
              kind: "normal",
              depth: 1,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              deletedAt: null,
            },
            restoredArtifacts: 2,
            restoredSubfolders: 0,
          });
        }),
      );

      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      const menuBtn = screen.getByRole("button", { name: "Folder menu" });
      openDropdown(menuBtn);
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "Merge into…" }),
      );

      const dialog = await screen.findByRole("dialog", {
        name: /Merge "Q4 Launch" into/i,
      });
      // Click "Research Notes" to select it as destination
      const targetBtn = await within(dialog).findByRole("button", {
        name: /Research Notes/i,
      });
      fireEvent.click(targetBtn);

      fireEvent.click(
        within(dialog).getByRole("button", { name: "Merge here" }),
      );
      const confirmBtn = await within(dialog).findByRole("button", {
        name: "Confirm merge",
      });
      fireEvent.click(confirmBtn);

      const toastEl = await findVisibleToast(
        /Merged "Q4 Launch" into "Research Notes"/i,
      );
      const toastContainer = (toastEl.closest("li") ??
        toastEl.parentElement ??
        document.body) as HTMLElement;
      const undoBtn = within(toastContainer).getByRole("button", {
        name: "Undo",
      });
      fireEvent.click(undoBtn);

      await waitFor(() => {
        expect(undoBody).toEqual({ undoToken: "undo-tok-xyz" });
      });
    });
  });
});
