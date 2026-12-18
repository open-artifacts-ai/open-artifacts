import {
  type ArtifactSummary,
  DEFAULT_RUNTIME_FLAGS,
  type Folder,
  type FolderChildren,
  R,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import type { InfiniteData } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fk } from "../src/api/folders";
import { qk } from "../src/api/queries";
import { validateDropTarget } from "../src/folders/FolderDndContext";
import { clampMenuPosition } from "../src/library/ContextMenu";
import {
  arts,
  calls,
  findVisibleToast,
  installHarness,
  lastClient,
  mount,
  mountHosted,
  server,
} from "./harness";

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

function enableFlags(
  opts: {
    dnd?: boolean;
    folders?: boolean;
    hosted?: boolean;
    memory?: boolean;
    /** #4372: keep the seeded demo pages at the Library root (unfiled). */
    rootPages?: boolean;
  } = {},
) {
  const handlers = createHandlers({
    hosted: Boolean(opts.hosted),
    fileDemoPages: !opts.rootPages,
    flags: {
      ...DEFAULT_RUNTIME_FLAGS,
      "folders.enabled": opts.folders ?? true,
      "library.dnd_context_menu": opts.dnd ?? true,
      ...(opts.memory !== undefined ? { "memory.enabled": opts.memory } : {}),
    },
  });
  server.use(...handlers);
}

afterEach(() => {
  vi.useRealTimers();
  setViewport(origInnerWidth, origInnerHeight);
});

describe("Library DnD & Context Menu (#4194)", () => {
  describe("Flag OFF (library.dnd_context_menu: false)", () => {
    it("preserves native right-click and renders zero draggable attributes when flag is off", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: false, folders: true });
      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      const titleLink = await screen.findByRole("link", {
        name: arts[0]?.title,
      });
      const card = titleLink.closest("article");
      expect(card).not.toBeNull();
      expect(card?.getAttribute("draggable")).toBeNull();

      // Right-click must NOT be hijacked (defaultPrevented stays false).
      const evt = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 200,
        clientY: 200,
      });
      act(() => {
        card?.dispatchEvent(evt);
      });
      expect(evt.defaultPrevented).toBe(false);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    });
  });

  describe("Flag ON: Drag-and-Drop Artifacts onto Folders", () => {
    it("drags an artifact onto a private folder chip, moves optimistically, and Undo restores it", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      const movePayloads: Array<{ id: string; body: unknown }> = [];
      server.use(
        http.post(
          "*/api/v1/artifacts/:id/folder",
          async ({ params, request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            const id = String(params.id);
            movePayloads.push({ id, body });
            if (!body.confirmToken) {
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-${id}-${body.folderId ?? "root"}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }
            const found = arts.find((a) => a.id === id) ?? arts[0];
            return HttpResponse.json(found);
          },
        ),
      );

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      // arts[2] is unfiled personal artifact; Research Notes (FldResearch00003) is private.
      const unfiledArt = arts[2] ?? arts[0];
      const titleLink = await screen.findByRole("link", {
        name: unfiledArt.title,
      });
      const card = titleLink.closest("article") as HTMLElement;
      expect(card.getAttribute("draggable")).toBe("true");

      const foldersSection = await waitFor(() => {
        const el = document.querySelector("[data-library-folders]");
        if (!el) throw new Error("Waiting for folders section");
        return el as HTMLElement;
      });
      const chip = foldersSection.querySelector(
        '[data-folder-chip="FldResearch00003"]',
      ) as HTMLElement;
      expect(chip).not.toBeNull();

      const dt = makeDataTransfer();
      fireEvent.dragStart(card, {
        dataTransfer: dt,
        clientX: 120,
        clientY: 220,
      });

      // Drag ghost and dragging-src state appear.
      expect(card).toHaveAttribute("data-dragging", "true");
      expect(document.querySelector("[data-drag-ghost]")).not.toBeNull();

      // Drag over valid folder chip shows Drop to move cue.
      fireEvent.dragOver(chip, {
        dataTransfer: dt,
        clientX: 250,
        clientY: 160,
      });
      expect(chip).toHaveAttribute("data-drop-state", "valid");
      expect(within(chip).getByText("Drop to move")).toBeInTheDocument();

      // Drop triggers preview -> immediate commit + Undo toast.
      fireEvent.drop(chip, { dataTransfer: dt });

      const toastTitle = await findVisibleToast(
        /Moved ".*" to Research Notes/i,
      );
      const toastItem = toastTitle.closest(
        "[data-sonner-toast]",
      ) as HTMLElement;
      expect(
        movePayloads.some(
          (p) =>
            p.id === unfiledArt.id &&
            (p.body as { folderId: string | null; confirmToken?: string })
              .folderId === "FldResearch00003" &&
            Boolean((p.body as { confirmToken?: string }).confirmToken),
        ),
      ).toBe(true);

      // Clicking Undo moves the artifact back to its previous folder (null / root).
      const undoBtn = within(toastItem).getByRole("button", { name: "Undo" });
      fireEvent.click(undoBtn);

      await waitFor(() => {
        expect(
          movePayloads.some(
            (p) =>
              p.id === unfiledArt.id &&
              (p.body as { folderId: string | null; confirmToken?: string })
                .folderId === null &&
              Boolean((p.body as { confirmToken?: string }).confirmToken),
          ),
        ).toBe(true);
      });
    });

    it("rolls back optimistic folder cache and shows error toast when commit fails", async () => {
      setViewport(1280, 900);
      enableFlags({ dnd: true, folders: true });

      server.use(
        http.post("*/api/v1/artifacts/:id/folder", async ({ request }) => {
          const body = (await request.json()) as {
            folderId: string | null;
            confirmToken?: string;
          };
          if (!body.confirmToken) {
            return HttpResponse.json({
              preview: true,
              confirmToken: "tok-fail",
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              gains: [],
              losses: { people: 0, pages: 0, folders: 0 },
              roleChanges: [],
              trashedOpens: { people: 0, pages: 0, folders: 0 },
              publicLinksLost: { lost: false, pages: 0 },
            });
          }
          return HttpResponse.json(
            { error: { code: "internal", message: "Move commit failed" } },
            { status: 500 },
          );
        }),
      );

      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      const pageTitle = await screen.findByRole("link", {
        name: arts[0]?.title,
      });
      const card = pageTitle.closest("article") as HTMLElement;
      const subChip = await waitFor(() => {
        const el = document.querySelector(
          '[data-folder-chip="FldDesignSpecs02"]',
        );
        if (!el) throw new Error("Waiting for Design Specs chip");
        return el as HTMLElement;
      });

      const dt = makeDataTransfer();
      fireEvent.dragStart(card, {
        dataTransfer: dt,
        clientX: 100,
        clientY: 180,
      });
      fireEvent.dragOver(subChip, { dataTransfer: dt });
      fireEvent.drop(subChip, { dataTransfer: dt });

      await findVisibleToast(/Move commit failed/i);
      // Card must still be present in Q4 Launch after rollback.
      expect(
        screen.getByRole("link", { name: arts[0]?.title }),
      ).toBeInTheDocument();
    });

    it("invalidates queries on all-rejected commits and preserves unrelated concurrent cache edits instead of restoring stale snapshots (#4200 Codex v2)", async () => {
      setViewport(1280, 900);
      enableFlags({ dnd: true, folders: true });

      const a0 = arts[0];
      const a1 = arts[1];
      let folderChildrenFetches = 0;
      let releaseCommit!: () => void;
      const commitGate = new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });
      let commitStartedResolve!: () => void;
      const commitStarted = new Promise<void>((resolve) => {
        commitStartedResolve = resolve;
      });
      let holdRefetch = false;
      let releaseRefetch!: () => void;
      const refetchGate = new Promise<void>((resolve) => {
        releaseRefetch = resolve;
      });

      const designSpecsFolder: Folder = {
        id: "FldDesignSpecs02",
        spaceId: fixtures.me.user.id,
        parentId: "FldQ4Launch00001",
        name: "Design Specs",
        kind: "normal",
        depth: 2,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        deletedAt: null,
      };

      server.use(
        http.get(`*${R.folderChildren("FldQ4Launch00001")}`, async () => {
          folderChildrenFetches++;
          if (holdRefetch) {
            await refetchGate;
          }
          return HttpResponse.json({
            folders: [designSpecsFolder],
            items: [
              a0,
              folderChildrenFetches === 1
                ? a1
                : { ...a1, title: "Concurrent Server Reconciled Title" },
            ],
            nextCursor: null,
          });
        }),
        http.post("*/api/v1/artifacts/:id/folder", async ({ request }) => {
          const body = (await request.json()) as {
            folderId: string | null;
            confirmToken?: string;
          };
          if (!body.confirmToken) {
            return HttpResponse.json({
              preview: true,
              confirmToken: "tok-all-reject",
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              gains: [],
              losses: { people: 0, pages: 0, folders: 0 },
              roleChanges: [],
              trashedOpens: { people: 0, pages: 0, folders: 0 },
              publicLinksLost: { lost: false, pages: 0 },
            });
          }
          commitStartedResolve();
          await commitGate;
          return HttpResponse.json(
            {
              error: {
                code: "internal",
                message: "All commits rejected",
              },
            },
            { status: 500 },
          );
        }),
      );

      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      await screen.findByRole("link", { name: a0.title });

      const invalidateSpy = vi.spyOn(lastClient, "invalidateQueries");
      const fetchesBeforeDrop = folderChildrenFetches;

      const card = screen
        .getByRole("link", { name: a0.title })
        .closest("article") as HTMLElement;
      const subChip = await waitFor(() => {
        const el = document.querySelector(
          '[data-folder-chip="FldDesignSpecs02"]',
        );
        if (!el) throw new Error("Waiting for Design Specs chip");
        return el as HTMLElement;
      });

      const dt = makeDataTransfer();
      fireEvent.dragStart(card, {
        dataTransfer: dt,
        clientX: 90,
        clientY: 160,
      });
      fireEvent.dragOver(subChip, { dataTransfer: dt });
      fireEvent.drop(subChip, { dataTransfer: dt });

      // Wait for optimistic removal & in-flight commit.
      await commitStarted;
      await waitFor(() => {
        expect(
          screen.queryByRole("link", { name: a0.title }),
        ).not.toBeInTheDocument();
      });

      // Simulate a concurrent edit to an unrelated item (a1) in the folder cache while commit is in flight.
      holdRefetch = true;
      act(() => {
        lastClient.setQueryData<InfiniteData<FolderChildren>>(
          fk.children("FldQ4Launch00001"),
          (old) => {
            if (!old) return old;
            return {
              ...old,
              pages: old.pages.map((p) => ({
                ...p,
                items: p.items.map((it) =>
                  it.id === a1.id
                    ? { ...it, title: "Concurrent Live Cache Edit" }
                    : it,
                ),
              })),
            };
          },
        );
      });
      await screen.findByRole("link", { name: "Concurrent Live Cache Edit" });

      // Reject the commit: failed item (a0) must revert, unrelated item (a1) MUST keep its concurrent edit,
      // AND invalidateQueries must be called even though every commit rejected!
      releaseCommit();
      await findVisibleToast(/All commits rejected/i);

      await waitFor(() => {
        expect(
          screen.getByRole("link", { name: a0.title }),
        ).toBeInTheDocument();
      });
      expect(
        screen.getByRole("link", { name: "Concurrent Live Cache Edit" }),
      ).toBeInTheDocument();
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: fk.all });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["artifacts"] });
      await waitFor(() => {
        expect(folderChildrenFetches).toBeGreaterThan(fetchesBeforeDrop);
      });

      releaseRefetch();
      await screen.findByRole("link", {
        name: "Concurrent Server Reconciled Title",
      });
    });

    it("reports mixed Undo preview failures and tokenless previews explicitly instead of reporting pure success (#4200 Codex v2)", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      const a0 = arts[0];
      const a1 = arts[1];
      let undoMode: "preview-error" | "tokenless" = "preview-error";
      const undoCommittedIds: string[] = [];

      server.use(
        http.post(
          "*/api/v1/artifacts/:id/folder",
          async ({ params, request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            const id = String(params.id);
            const found = arts.find((a) => a.id === id) ?? a0;

            // Forward move into Research Notes: both succeed with zero access changes.
            if (body.folderId === "FldResearch00003") {
              if (!body.confirmToken) {
                return HttpResponse.json({
                  preview: true,
                  confirmToken: `tok-fwd-${id}`,
                  expiresAt: new Date(Date.now() + 600_000).toISOString(),
                  gains: [],
                  losses: { people: 0, pages: 0, folders: 0 },
                  roleChanges: [],
                  trashedOpens: { people: 0, pages: 0, folders: 0 },
                  publicLinksLost: { lost: false, pages: 0 },
                });
              }
              return HttpResponse.json(found);
            }

            // Undo move back to original folder: a0 fails preview (or returns no confirmToken), a1 succeeds.
            if (!body.confirmToken) {
              if (id === a0.id) {
                if (undoMode === "preview-error") {
                  return HttpResponse.json(
                    {
                      error: {
                        code: "forbidden",
                        message: "Cannot preview undo for first page",
                      },
                    },
                    { status: 403 },
                  );
                }
                return HttpResponse.json({
                  preview: true,
                  confirmToken: null,
                  expiresAt: null,
                  gains: [],
                  losses: { people: 0, pages: 0, folders: 0 },
                  roleChanges: [],
                  trashedOpens: { people: 0, pages: 0, folders: 0 },
                  publicLinksLost: { lost: false, pages: 0 },
                });
              }
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-undo-${id}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }
            undoCommittedIds.push(id);
            return HttpResponse.json(found);
          },
        ),
      );

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      // Select two pages and drag both onto Research Notes.
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText(`Select ${a0.title}`));
      fireEvent.click(screen.getByLabelText(`Select ${a1.title}`));

      const card0 = screen
        .getByRole("link", { name: a0.title })
        .closest("article") as HTMLElement;
      const chip = await waitFor(() => {
        const el = document.querySelector(
          '[data-folder-chip="FldResearch00003"]',
        );
        if (!el) throw new Error("Waiting for Research Notes chip");
        return el as HTMLElement;
      });

      const dt = makeDataTransfer();
      fireEvent.dragStart(card0, {
        dataTransfer: dt,
        clientX: 80,
        clientY: 180,
      });
      fireEvent.dragOver(chip, { dataTransfer: dt });
      fireEvent.drop(chip, { dataTransfer: dt });

      const movedToastTitle = await findVisibleToast(
        /Moved 2 pages to Research Notes/i,
      );
      const movedToast = movedToastTitle.closest(
        "[data-sonner-toast]",
      ) as HTMLElement;

      // Case 1: Mixed Undo preview failure (a0 fails preview 403, a1 succeeds).
      fireEvent.click(within(movedToast).getByRole("button", { name: "Undo" }));
      await findVisibleToast(/Undid move for 1 of 2 pages; 1 failed\./i);
      expect(undoCommittedIds).toEqual([a1.id]);

      // Case 2: Tokenless Undo preview (a0 returns preview: true with confirmToken: null, a1 succeeds).
      undoMode = "tokenless";
      undoCommittedIds.length = 0;

      // Repeat drop so we get a fresh Undo button.
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText(`Select ${a0.title}`));
      fireEvent.click(screen.getByLabelText(`Select ${a1.title}`));
      const card0Again = screen
        .getByRole("link", { name: a0.title })
        .closest("article") as HTMLElement;
      const dt2 = makeDataTransfer();
      fireEvent.dragStart(card0Again, {
        dataTransfer: dt2,
        clientX: 80,
        clientY: 180,
      });
      fireEvent.dragOver(chip, { dataTransfer: dt2 });
      fireEvent.drop(chip, { dataTransfer: dt2 });

      const movedToast2Title = await findVisibleToast(
        /Moved 2 pages to Research Notes/i,
      );
      const movedToast2 = movedToast2Title.closest(
        "[data-sonner-toast]",
      ) as HTMLElement;
      fireEvent.click(
        within(movedToast2).getByRole("button", { name: "Undo" }),
      );
      await findVisibleToast(/Undid move for 1 of 2 pages; 1 failed\./i);
      expect(undoCommittedIds).toEqual([a1.id]);
    });

    it("includes total failure count in danger toast title when all pages fail on Undo or Drop (#4200 Codex v3)", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      const a0 = arts[0];
      const a1 = arts[1];
      let forwardFailAll = false;

      server.use(
        http.post(
          "*/api/v1/artifacts/:id/folder",
          async ({ params, request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            const id = String(params.id);
            const found = arts.find((a) => a.id === id) ?? a0;

            if (body.folderId === "FldResearch00003") {
              if (!body.confirmToken) {
                if (forwardFailAll && id === a0.id) {
                  return HttpResponse.json({
                    preview: true,
                    confirmToken: null,
                    expiresAt: null,
                    gains: [],
                    losses: { people: 0, pages: 0, folders: 0 },
                    roleChanges: [],
                    trashedOpens: { people: 0, pages: 0, folders: 0 },
                    publicLinksLost: { lost: false, pages: 0 },
                  });
                }
                return HttpResponse.json({
                  preview: true,
                  confirmToken: `tok-fwd-${id}`,
                  expiresAt: new Date(Date.now() + 600_000).toISOString(),
                  gains: [],
                  losses: { people: 0, pages: 0, folders: 0 },
                  roleChanges: [],
                  trashedOpens: { people: 0, pages: 0, folders: 0 },
                  publicLinksLost: { lost: false, pages: 0 },
                });
              }
              if (forwardFailAll) {
                return HttpResponse.json(
                  {
                    error: {
                      code: "internal",
                      message: "Forward commit rejected",
                    },
                  },
                  { status: 500 },
                );
              }
              return HttpResponse.json(found);
            }

            // Undo: a0 returns tokenless preview, a1 returns valid preview then rejects commit.
            if (!body.confirmToken) {
              if (id === a0.id) {
                return HttpResponse.json({
                  preview: true,
                  confirmToken: null,
                  expiresAt: null,
                  gains: [],
                  losses: { people: 0, pages: 0, folders: 0 },
                  roleChanges: [],
                  trashedOpens: { people: 0, pages: 0, folders: 0 },
                  publicLinksLost: { lost: false, pages: 0 },
                });
              }
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-undo-${id}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }
            return HttpResponse.json(
              {
                error: {
                  code: "internal",
                  message: "Undo commit rejected",
                },
              },
              { status: 500 },
            );
          },
        ),
      );

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      // 1. Move 2 pages cleanly, then click Undo -> 1 tokenless preview + 1 rejected commit = 2 total failed.
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText(`Select ${a0.title}`));
      fireEvent.click(screen.getByLabelText(`Select ${a1.title}`));

      const card0 = screen
        .getByRole("link", { name: a0.title })
        .closest("article") as HTMLElement;
      const chip = await waitFor(() => {
        const el = document.querySelector(
          '[data-folder-chip="FldResearch00003"]',
        );
        if (!el) throw new Error("Waiting for Research Notes chip");
        return el as HTMLElement;
      });

      const dt = makeDataTransfer();
      fireEvent.dragStart(card0, {
        dataTransfer: dt,
        clientX: 80,
        clientY: 180,
      });
      fireEvent.dragOver(chip, { dataTransfer: dt });
      fireEvent.drop(chip, { dataTransfer: dt });

      const movedToastTitle = await findVisibleToast(
        /Moved 2 pages to Research Notes/i,
      );
      const movedToast = movedToastTitle.closest(
        "[data-sonner-toast]",
      ) as HTMLElement;
      fireEvent.click(within(movedToast).getByRole("button", { name: "Undo" }));

      await findVisibleToast(/Could not undo 2 pages/i);

      // 2. Forward drop with 1 tokenless preview + 1 rejected commit -> 2 total failed.
      forwardFailAll = true;
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText(`Select ${a0.title}`));
      fireEvent.click(screen.getByLabelText(`Select ${a1.title}`));
      const card0Again = screen
        .getByRole("link", { name: a0.title })
        .closest("article") as HTMLElement;
      const dt2 = makeDataTransfer();
      fireEvent.dragStart(card0Again, {
        dataTransfer: dt2,
        clientX: 80,
        clientY: 180,
      });
      fireEvent.dragOver(chip, { dataTransfer: dt2 });
      fireEvent.drop(chip, { dataTransfer: dt2 });

      await findVisibleToast(/Could not move 2 pages/i);
    });

    it("preserves original relative sibling order on partial optimistic rollback ([A, B, C] -> [B, C], never [C, B]) (#4200 Codex v3)", async () => {
      setViewport(1280, 900);
      enableFlags({ dnd: true, folders: true });

      const a = arts[0];
      const b = arts[1];
      const c = arts[2];
      let holdRefetch = false;
      let releaseRefetch!: () => void;
      const refetchGate = new Promise<void>((resolve) => {
        releaseRefetch = resolve;
      });

      const designSpecsFolder: Folder = {
        id: "FldDesignSpecs02",
        spaceId: fixtures.me.user.id,
        parentId: "FldQ4Launch00001",
        name: "Design Specs",
        kind: "normal",
        depth: 2,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        deletedAt: null,
      };

      server.use(
        http.get(`*${R.folderChildren("FldQ4Launch00001")}`, async () => {
          if (holdRefetch) {
            await refetchGate;
          }
          return HttpResponse.json({
            folders: [designSpecsFolder],
            items: holdRefetch ? [b, c] : [a, b, c],
            nextCursor: null,
          });
        }),
        http.post(
          "*/api/v1/artifacts/:id/folder",
          async ({ params, request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            const id = String(params.id);
            if (!body.confirmToken) {
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-order-${id}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }
            holdRefetch = true;
            if (id === a.id) {
              return HttpResponse.json(a);
            }
            return HttpResponse.json(
              { error: { code: "internal", message: "Item B move failed" } },
              { status: 500 },
            );
          },
        ),
      );

      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      await screen.findByRole("link", { name: a.title });
      await screen.findByRole("link", { name: b.title });
      await screen.findByRole("link", { name: c.title });

      // Select A and B (leaving C in place) and drag onto Design Specs.
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText(`Select ${a.title}`));
      fireEvent.click(screen.getByLabelText(`Select ${b.title}`));

      const cardA = screen
        .getByRole("link", { name: a.title })
        .closest("article") as HTMLElement;
      const subChip = await waitFor(() => {
        const el = document.querySelector(
          '[data-folder-chip="FldDesignSpecs02"]',
        );
        if (!el) throw new Error("Waiting for Design Specs chip");
        return el as HTMLElement;
      });

      const dt = makeDataTransfer();
      fireEvent.dragStart(cardA, {
        dataTransfer: dt,
        clientX: 80,
        clientY: 180,
      });
      fireEvent.dragOver(subChip, { dataTransfer: dt });
      fireEvent.drop(subChip, { dataTransfer: dt });

      await findVisibleToast(/Moved 1 of 2 pages; 1 failed\./i);

      // Before server refetch resolves, inspect optimistic rollback order directly in cache and DOM:
      // A succeeded (removed), B rolled back BEFORE C -> [B, C], never [C, B]!
      const cached = lastClient.getQueryData<InfiniteData<FolderChildren>>(
        fk.children("FldQ4Launch00001"),
      );
      expect(cached?.pages[0]?.items.map((it) => it.id)).toEqual([b.id, c.id]);

      const renderedIds = Array.from(document.querySelectorAll("article")).map(
        (article) =>
          within(article as HTMLElement)
            .getAllByRole("link")
            .map((l) => l.textContent)
            .find((t) => t === b.title || t === c.title),
      );
      expect(renderedIds).toEqual([b.title, c.title]);

      releaseRefetch();
    });

    it("shows AccessPreviewBox confirmation modal before moving into a shared folder, and handles preview_stale", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      let commitAttempts = 0;
      server.use(
        http.post(
          "*/api/v1/artifacts/:id/folder",
          async ({ params, request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            const id = String(params.id);
            if (!body.confirmToken) {
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-shared-${commitAttempts}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [{ role: "viewer", people: 3, pages: 1, folders: 0 }],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }
            commitAttempts++;
            if (commitAttempts === 1) {
              return HttpResponse.json(
                {
                  error: {
                    code: "preview_stale",
                    message: "Access changed since preview.",
                  },
                },
                { status: 409 },
              );
            }
            const found = arts.find((a) => a.id === id) ?? arts[0];
            return HttpResponse.json(found);
          },
        ),
      );

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      const unfiledArt = arts[2] ?? arts[0];
      const card = (
        await screen.findByRole("link", { name: unfiledArt.title })
      ).closest("article") as HTMLElement;
      const q4Chip = await waitFor(() => {
        const el = document.querySelector(
          '[data-folder-chip="FldQ4Launch00001"]',
        );
        if (!el) throw new Error("Waiting for Q4 Launch chip");
        return el as HTMLElement;
      });

      const dt = makeDataTransfer();
      fireEvent.dragStart(card, {
        dataTransfer: dt,
        clientX: 80,
        clientY: 180,
      });
      fireEvent.dragOver(q4Chip, { dataTransfer: dt });
      fireEvent.drop(q4Chip, { dataTransfer: dt });

      // Confirmation dialog opens BEFORE any commit call!
      const dialog = await screen.findByRole("dialog", {
        name: new RegExp(`Move "${unfiledArt.title}" into Q4 Launch\\?`, "i"),
      });
      expect(commitAttempts).toBe(0);
      expect(
        within(dialog).getByText(/3 people will gain Viewer access to 1 page/i),
      ).toBeInTheDocument();

      // First confirm returns preview_stale -> shows inline Refresh preview button.
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Move & update access" }),
      );
      const refreshBtn = await within(dialog).findByRole("button", {
        name: "Refresh preview",
      });
      fireEvent.click(refreshBtn);

      const confirmAgain = await within(dialog).findByRole("button", {
        name: "Move & update access",
      });
      fireEvent.click(confirmAgain);

      await waitFor(() => {
        expect(commitAttempts).toBe(2);
      });
      await findVisibleToast(/Moved ".*" to Q4 Launch/i);
    });

    it("supports multi-select drag with count badge and moves all selected items", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      const committedIds: string[] = [];
      server.use(
        http.post(
          "*/api/v1/artifacts/:id/folder",
          async ({ params, request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            const id = String(params.id);
            if (!body.confirmToken) {
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-${id}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }
            committedIds.push(id);
            const found = arts.find((a) => a.id === id) ?? arts[0];
            return HttpResponse.json(found);
          },
        ),
      );

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      // Enter selection mode and select two artifacts.
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      const a0 = arts[0];
      const a1 = arts[1];
      fireEvent.click(screen.getByLabelText(`Select ${a0.title}`));
      fireEvent.click(screen.getByLabelText(`Select ${a1.title}`));

      const card0 = screen
        .getByRole("link", { name: a0.title })
        .closest("article") as HTMLElement;
      const chip = await waitFor(() => {
        const el = document.querySelector(
          '[data-folder-chip="FldResearch00003"]',
        );
        if (!el) throw new Error("Waiting for Research Notes chip");
        return el as HTMLElement;
      });

      const dt = makeDataTransfer();
      fireEvent.dragStart(card0, {
        dataTransfer: dt,
        clientX: 90,
        clientY: 200,
      });

      const ghost = document.querySelector("[data-drag-ghost]");
      expect(ghost).not.toBeNull();
      expect(ghost?.textContent).toContain("Move 2 pages");
      expect(
        document.querySelector("[data-drag-ghost-count]")?.textContent,
      ).toBe("2");

      fireEvent.dragOver(chip, { dataTransfer: dt });
      fireEvent.drop(chip, { dataTransfer: dt });

      await findVisibleToast(/Moved 2 pages to Research Notes/i);
      expect(committedIds.sort()).toEqual([a0.id, a1.id].sort());
    });

    it("opens AccessPreviewBox confirmation instead of auto-moving when Undo would change access (#4200 P1)", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      const unfiledArt = arts[2] ?? arts[0];
      let undoCommitCount = 0;

      server.use(
        http.post(
          "*/api/v1/artifacts/:id/folder",
          async ({ params, request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            const id = String(params.id);
            const found = arts.find((a) => a.id === id) ?? arts[0];

            // Forward move into Research Notes: zero access changes.
            if (body.folderId === "FldResearch00003") {
              if (!body.confirmToken) {
                return HttpResponse.json({
                  preview: true,
                  confirmToken: `tok-fwd-${id}`,
                  expiresAt: new Date(Date.now() + 600_000).toISOString(),
                  gains: [],
                  losses: { people: 0, pages: 0, folders: 0 },
                  roleChanges: [],
                  trashedOpens: { people: 0, pages: 0, folders: 0 },
                  publicLinksLost: { lost: false, pages: 0 },
                });
              }
              return HttpResponse.json(found);
            }

            // Undo move back to root (folderId: null): reports access changes!
            if (!body.confirmToken) {
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-undo-access-${id}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [{ role: "viewer", people: 2, pages: 1, folders: 0 }],
                losses: { people: 1, pages: 1, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }
            undoCommitCount++;
            return HttpResponse.json(found);
          },
        ),
      );

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      const card = (
        await screen.findByRole("link", { name: unfiledArt.title })
      ).closest("article") as HTMLElement;
      const chip = await waitFor(() => {
        const el = document.querySelector(
          '[data-folder-chip="FldResearch00003"]',
        );
        if (!el) throw new Error("Waiting for Research Notes chip");
        return el as HTMLElement;
      });

      const dt = makeDataTransfer();
      fireEvent.dragStart(card, {
        dataTransfer: dt,
        clientX: 80,
        clientY: 180,
      });
      fireEvent.dragOver(chip, { dataTransfer: dt });
      fireEvent.drop(chip, { dataTransfer: dt });

      const toastTitle = await findVisibleToast(
        /Moved ".*" to Research Notes/i,
      );
      const toastItem = toastTitle.closest(
        "[data-sonner-toast]",
      ) as HTMLElement;
      fireEvent.click(within(toastItem).getByRole("button", { name: "Undo" }));

      // Access-changing Undo MUST open confirmation dialog and NEVER auto-submit confirmToken!
      const undoDlg = await screen.findByRole("dialog", {
        name: new RegExp(`Move "${unfiledArt.title}" back to`, "i"),
      });
      expect(undoCommitCount).toBe(0);
      expect(
        within(undoDlg).getByText(
          /2 people will gain Viewer access to 1 page/i,
        ),
      ).toBeInTheDocument();
      expect(
        within(undoDlg).getByText(/1 person will lose access to 1 page/i),
      ).toBeInTheDocument();

      // Only after explicit confirmation does the Undo commit execute.
      fireEvent.click(
        within(undoDlg).getByRole("button", { name: "Move & update access" }),
      );
      await waitFor(() => {
        expect(undoCommitCount).toBe(1);
      });
      await findVisibleToast(/Undid move/i);
    });

    it("settles multi-select moves individually on partial failure: preserves succeeded item, invalidates queries, and offers Undo only for succeeded item (#4200 P1)", async () => {
      setViewport(1280, 900);
      enableFlags({ dnd: true, folders: true });

      const a0 = arts[0];
      const a1 = arts[1];
      let a0Moved = false;
      let folderChildrenFetches = 0;
      const undoRequests: string[] = [];

      const designSpecsFolder: Folder = {
        id: "FldDesignSpecs02",
        spaceId: fixtures.me.user.id,
        parentId: "FldQ4Launch00001",
        name: "Design Specs",
        kind: "normal",
        depth: 2,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        deletedAt: null,
      };

      server.use(
        http.get(`*${R.folderChildren("FldQ4Launch00001")}`, () => {
          folderChildrenFetches++;
          return HttpResponse.json({
            folders: [designSpecsFolder],
            items: a0Moved ? [a1] : [a0, a1],
            nextCursor: null,
          });
        }),
        http.post(
          "*/api/v1/artifacts/:id/folder",
          async ({ params, request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            const id = String(params.id);
            const found = arts.find((a) => a.id === id) ?? a0;

            // Undo back to FldQ4Launch00001
            if (body.folderId === "FldQ4Launch00001") {
              if (!body.confirmToken) {
                undoRequests.push(id);
                return HttpResponse.json({
                  preview: true,
                  confirmToken: `tok-undo-${id}`,
                  expiresAt: new Date(Date.now() + 600_000).toISOString(),
                  gains: [],
                  losses: { people: 0, pages: 0, folders: 0 },
                  roleChanges: [],
                  trashedOpens: { people: 0, pages: 0, folders: 0 },
                  publicLinksLost: { lost: false, pages: 0 },
                });
              }
              if (id === a0.id) a0Moved = false;
              return HttpResponse.json(found);
            }

            // Forward move to FldDesignSpecs02
            if (!body.confirmToken) {
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-fwd-${id}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }
            if (id === a0.id) {
              a0Moved = true;
              return HttpResponse.json(found);
            }
            return HttpResponse.json(
              {
                error: {
                  code: "internal",
                  message: "Second page move failed",
                },
              },
              { status: 500 },
            );
          },
        ),
      );

      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      await screen.findByRole("link", { name: a0.title });
      await screen.findByRole("link", { name: a1.title });
      const fetchesBeforeDrop = folderChildrenFetches;

      // Select both pages in FolderView
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText(`Select ${a0.title}`));
      fireEvent.click(screen.getByLabelText(`Select ${a1.title}`));

      const card0 = screen
        .getByRole("link", { name: a0.title })
        .closest("article") as HTMLElement;
      const subChip = await waitFor(() => {
        const el = document.querySelector(
          '[data-folder-chip="FldDesignSpecs02"]',
        );
        if (!el) throw new Error("Waiting for Design Specs chip");
        return el as HTMLElement;
      });

      const dt = makeDataTransfer();
      fireEvent.dragStart(card0, {
        dataTransfer: dt,
        clientX: 80,
        clientY: 180,
      });
      fireEvent.dragOver(subChip, { dataTransfer: dt });
      fireEvent.drop(subChip, { dataTransfer: dt });

      const partialToastTitle = await findVisibleToast(
        /Moved 1 of 2 pages; 1 failed/i,
      );
      const partialToast = partialToastTitle.closest(
        "[data-sonner-toast]",
      ) as HTMLElement;

      // Item 1 (a0) must NOT be rolled back locally; item 2 (a1) stays in Q4 Launch; queries invalidated!
      await waitFor(() => {
        expect(folderChildrenFetches).toBeGreaterThan(fetchesBeforeDrop);
        expect(
          screen.queryByRole("link", { name: a0.title }),
        ).not.toBeInTheDocument();
        expect(
          screen.getByRole("link", { name: a1.title }),
        ).toBeInTheDocument();
      });

      // Undo button restores ONLY item 1 (the succeeded item), never item 2.
      fireEvent.click(
        within(partialToast).getByRole("button", { name: "Undo" }),
      );
      await findVisibleToast(new RegExp(`Undid move for "${a0.title}"`, "i"));
      expect(undoRequests).toEqual([a0.id]);
    });

    it("renders honest per-page bulk access preview breakdown without Math.max undercounting when two pages each lose/gain a viewer (#4200 P1)", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      const a0 = arts[0];
      const a1 = arts[1];

      server.use(
        http.post(
          "*/api/v1/artifacts/:id/folder",
          async ({ params, request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            const id = String(params.id);
            if (!body.confirmToken) {
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-bulk-${id}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [{ role: "viewer", people: 1, pages: 1, folders: 0 }],
                losses: { people: 1, pages: 1, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }
            const found = arts.find((a) => a.id === id) ?? a0;
            return HttpResponse.json(found);
          },
        ),
      );

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText(`Select ${a0.title}`));
      fireEvent.click(screen.getByLabelText(`Select ${a1.title}`));

      const card0 = screen
        .getByRole("link", { name: a0.title })
        .closest("article") as HTMLElement;
      const researchChip = await waitFor(() => {
        const el = document.querySelector(
          '[data-folder-chip="FldResearch00003"]',
        );
        if (!el) throw new Error("Waiting for Research Notes chip");
        return el as HTMLElement;
      });

      const dt = makeDataTransfer();
      fireEvent.dragStart(card0, {
        dataTransfer: dt,
        clientX: 80,
        clientY: 180,
      });
      fireEvent.dragOver(researchChip, { dataTransfer: dt });
      fireEvent.drop(researchChip, { dataTransfer: dt });

      const dlg = await screen.findByRole("dialog", {
        name: /Move 2 pages into Research Notes\?/i,
      });

      // Must NOT undercount into "1 person will lose access to 2 pages" or "1 person will gain Viewer access to 2 pages".
      expect(
        within(dlg).queryByText(/1 person will lose access to 2 pages/i),
      ).not.toBeInTheDocument();
      expect(
        within(dlg).queryByText(/1 person will gain Viewer access to 2 pages/i),
      ).not.toBeInTheDocument();

      // Must show honest per-page breakdown for BOTH pages.
      const item0 = dlg.querySelector(
        `[data-access-preview-item="${a0.id}"]`,
      ) as HTMLElement;
      const item1 = dlg.querySelector(
        `[data-access-preview-item="${a1.id}"]`,
      ) as HTMLElement;
      expect(item0).not.toBeNull();
      expect(item1).not.toBeNull();
      expect(within(item0).getByText(a0.title)).toBeInTheDocument();
      expect(
        within(item0).getByText(/1 person will gain Viewer access to 1 page/i),
      ).toBeInTheDocument();
      expect(
        within(item0).getByText(/1 person will lose access to 1 page/i),
      ).toBeInTheDocument();

      expect(within(item1).getByText(a1.title)).toBeInTheDocument();
      expect(
        within(item1).getByText(/1 person will gain Viewer access to 1 page/i),
      ).toBeInTheDocument();
      expect(
        within(item1).getByText(/1 person will lose access to 1 page/i),
      ).toBeInTheDocument();
    });

    it("spring-expands collapsed left-rail FolderTree row after 600ms hover (fake timers)", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      const rail = await screen.findByRole("navigation", {
        name: "My Artifacts",
      });
      const q4RailLink = await within(rail).findByRole("link", {
        name: "Q4 Launch",
      });
      const q4RailRow = q4RailLink.closest("[data-drop-target]") as HTMLElement;
      const unfiledCard = (
        await screen.findByRole("link", { name: (arts[2] ?? arts[0]).title })
      ).closest("article") as HTMLElement;

      expect(
        within(rail).queryByRole("link", { name: "Design Specs" }),
      ).not.toBeInTheDocument();

      vi.useFakeTimers();
      const dt = makeDataTransfer();
      fireEvent.dragStart(unfiledCard, {
        dataTransfer: dt,
        clientX: 120,
        clientY: 200,
      });
      fireEvent.dragOver(q4RailRow, { dataTransfer: dt });

      // Spring hint shows immediately while armed.
      expect(within(q4RailRow).getByText("Spring 600ms")).toBeInTheDocument();

      // Advance 599ms -> still collapsed.
      act(() => {
        vi.advanceTimersByTime(599);
      });
      expect(
        within(rail).getByRole("button", { name: "Expand Q4 Launch" }),
      ).toHaveAttribute("aria-expanded", "false");

      // Advance final 1ms -> spring-expands at 600ms!
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(
        within(rail).getByRole("button", { name: "Collapse Q4 Launch" }),
      ).toHaveAttribute("aria-expanded", "true");

      fireEvent.dragEnd(unfiledCard);
      vi.useRealTimers();
    });

    it("marks the shared root read-only for a plan-capped manager who can still drag personal pages", async () => {
      setViewport(1280, 900);
      mountHosted("/", true, (me) => ({
        ...me,
        flags: {
          ...me.flags,
          "folders.enabled": true,
          "library.dnd_context_menu": true,
        },
        auth: {
          method: "google",
          readOnly: true,
          cap: "plan",
          expiresAt: null,
        },
      }));
      const nav = await screen.findByRole("navigation", {
        name: "Shared folders",
      });
      const root = within(nav)
        .getByRole("link", { name: "Engineering" })
        .closest("[data-drop-target]") as HTMLElement;
      const card = (
        await screen.findByRole("link", { name: "Landing page" })
      ).closest("article") as HTMLElement;
      const dataTransfer = makeDataTransfer();
      fireEvent.dragStart(card, { dataTransfer });
      fireEvent.dragOver(root, { dataTransfer });
      expect(within(root).getByText("Read-only")).toBeVisible();
      fireEvent.dragEnd(card);
    });

    it("supports breadcrumb drop target inside nested FolderView", async () => {
      setViewport(1280, 900);
      enableFlags({ dnd: true, folders: true });

      mount("/f/FldDesignSpecs02");
      await screen.findByRole("heading", { level: 1, name: "Design Specs" });

      const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" });
      const q4Crumb = within(breadcrumb)
        .getByRole("link", { name: "Q4 Launch" })
        .closest("[data-drop-target]") as HTMLElement;
      const specsPage = (
        await screen.findByRole("link", { name: arts[1]?.title })
      ).closest("article") as HTMLElement;

      const dt = makeDataTransfer();
      fireEvent.dragStart(specsPage, { dataTransfer: dt });
      fireEvent.dragOver(q4Crumb, { dataTransfer: dt });
      expect(q4Crumb).toHaveAttribute("data-drop-state", "valid");
      fireEvent.drop(q4Crumb, { dataTransfer: dt });
      await findVisibleToast(/Moved ".*" to Q4 Launch/i);
    });

    it("rejects invalid drop targets (sealed, already here, cross-space) and blocks drag for viewers", async () => {
      // Pure validator assertions covering all invalid drop reasons.
      const baseDrag = {
        items: [
          {
            id: "a1",
            title: "Doc",
            format: "html" as const,
            spaceId: "sp-personal",
            currentFolderId: "f-cur",
            artifact: arts[0],
          },
        ],
        sourceFolderId: "f-cur",
      };
      expect(
        validateDropTarget(baseDrag, {
          folderId: "f-sealed",
          name: "Signed",
          spaceId: "sp-personal",
          sealed: true,
        }),
      ).toEqual({ valid: false, reason: "Read-only" });
      expect(
        validateDropTarget(baseDrag, {
          folderId: "f-cur",
          name: "Current",
          spaceId: "sp-personal",
        }),
      ).toEqual({ valid: false, reason: "Already here" });
      expect(
        validateDropTarget(baseDrag, {
          folderId: "f-other",
          name: "Acme Space",
          spaceId: "sp-acme",
          isRail: true,
        }),
      ).toEqual({ valid: false, reason: "Different root folder" });

      // Viewer artifact in Library is NOT draggable.
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });
      const viewerArt: ArtifactSummary = {
        ...arts[0],
        id: "art-viewer-only",
        title: "Viewer Only Page",
        access: "viewer",
        can: {
          edit: false,
          share: false,
          setVisibility: false,
          delete: false,
          transfer: false,
          move: false,
          dataWrite: false,
        },
      };
      server.use(
        http.get(`*${R.artifacts}`, () =>
          HttpResponse.json({ items: [viewerArt], nextCursor: null }),
        ),
      );
      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });
      const card = (
        await screen.findByRole("link", { name: "Viewer Only Page" })
      ).closest("article") as HTMLElement;
      expect(card.getAttribute("draggable")).toBe("false");
    });
  });

  describe("Flag ON: Custom Right-Click Context Menu", () => {
    it.each([
      ["MacIntel", "⌘Click"],
      ["Win32", "Ctrl+Click"],
      ["Linux x86_64", "Ctrl+Click"],
    ])(
      "shows the native new tab shortcut on %s",
      async (platform, shortcut) => {
        const platformSpy = vi
          .spyOn(navigator, "platform", "get")
          .mockReturnValue(platform);
        try {
          setViewport(1280, 900);
          enableFlags({ rootPages: true });
          mount("/");
          const card = await screen.findByRole("link", { name: arts[0].title });
          fireEvent.contextMenu(card);
          expect(
            await screen.findByRole("menuitem", { name: "Open in new tab" }),
          ).toHaveTextContent(shortcut);
        } finally {
          platformSpy.mockRestore();
        }
      },
    );

    it("opens Artifact context menu matching ••• 1:1, clamps to viewport, supports keyboard nav, and renames artifact", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      // Pure viewport clamping test near bottom-right corner.
      const clamped = clampMenuPosition(
        { x: 1260, y: 880 },
        { width: 248, height: 300 },
        { width: 1280, height: 900 },
      );
      expect(clamped.left).toBeLessThanOrEqual(1280 - 248 - 8);
      expect(clamped.top).toBeLessThanOrEqual(900 - 300 - 8);

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      const a0 = arts[0];
      const a1 = arts[1];
      const card0 = (
        await screen.findByRole("link", { name: a0.title })
      ).closest("article") as HTMLElement;
      const card1 = (
        await screen.findByRole("link", { name: a1.title })
      ).closest("article") as HTMLElement;

      // Right-click card0 near bottom-right corner.
      fireEvent.contextMenu(card0, { clientX: 1260, clientY: 880 });

      const menu = await screen.findByRole("menu", {
        name: `Actions for ${a0.title}`,
      });
      expect(card0).toHaveAttribute("data-ctx-open", "true");
      expect(
        within(menu).getByRole("menuitem", { name: /Open$/i }),
      ).toBeInTheDocument();
      expect(
        within(menu).getByRole("menuitem", { name: /Open in new tab/i }),
      ).toBeInTheDocument();
      expect(
        within(menu).getByRole("menuitem", { name: /Rename…/i }),
      ).toBeInTheDocument();
      expect(
        within(menu).getByRole("menuitem", { name: /Move to folder…/i }),
      ).toBeInTheDocument();
      expect(
        within(menu).getByRole("menuitem", { name: /Share…/i }),
      ).toBeInTheDocument();
      expect(
        within(menu).getByRole("menuitem", { name: /Copy link/i }),
      ).toBeInTheDocument();
      expect(
        within(menu).getByRole("menuitem", { name: /Archive/i }),
      ).toBeInTheDocument();
      expect(
        within(menu).getByRole("menuitem", { name: /Delete/i }),
      ).toBeInTheDocument();

      // Clamped inside viewport.
      const leftPx = Number.parseFloat(menu.style.left);
      const topPx = Number.parseFloat(menu.style.top);
      expect(leftPx).toBeLessThanOrEqual(1280 - 248);
      expect(topPx).toBeLessThanOrEqual(900 - 100);

      // Keyboard navigation: ArrowDown, End, Home, Escape.
      fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(document.activeElement?.textContent).toContain("Open in new tab");
      fireEvent.keyDown(menu, { key: "End" });
      expect(document.activeElement?.textContent).toContain("Delete");
      fireEvent.keyDown(menu, { key: "Home" });
      expect(document.activeElement?.textContent).toContain("Open");

      // Opening a second right-click menu on card1 immediately replaces card0's menu.
      fireEvent.contextMenu(card1, { clientX: 300, clientY: 300 });
      const menu1 = await screen.findByRole("menu", {
        name: `Actions for ${a1.title}`,
      });
      expect(card0).not.toHaveAttribute("data-ctx-open");
      expect(card1).toHaveAttribute("data-ctx-open", "true");

      // Escape dismisses menu cleanly.
      fireEvent.keyDown(menu1, { key: "Escape" });
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();

      // Click ••• button opens exact same menu actions; Rename… updates title via PATCH.
      const patches = calls("PATCH");
      fireEvent.click(
        screen.getByRole("button", { name: `Actions for ${a0.title}` }),
      );
      const moreMenu = await screen.findByRole("menu", {
        name: `Actions for ${a0.title}`,
      });
      fireEvent.click(
        within(moreMenu).getByRole("menuitem", { name: /Rename…/i }),
      );
      const renameDlg = await screen.findByRole("dialog", {
        name: "Rename page",
      });
      const input = within(renameDlg).getByLabelText("Page title");
      fireEvent.change(input, { target: { value: "Renamed Artifact Title" } });
      fireEvent.click(within(renameDlg).getByRole("button", { name: "Save" }));
      await findVisibleToast(/Renamed to "Renamed Artifact Title"/i);
      expect(
        patches.some((c) => c.path.includes(`/api/v1/artifacts/${a0.id}`)),
      ).toBe(true);
    });

    it("opens Folder menu on right-click, Multi-Select menu when 2+ picked, and minimal Guest menu for viewers", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      // 1. Folder menu on top-level folder chip.
      const q4Chip = await waitFor(() => {
        const el = document.querySelector(
          '[data-folder-chip="FldQ4Launch00001"]',
        );
        if (!el) throw new Error("Waiting for Q4 Launch chip");
        return el as HTMLElement;
      });
      fireEvent.contextMenu(q4Chip, { clientX: 220, clientY: 160 });
      const folderMenu = await screen.findByRole("menu", {
        name: "Actions for Q4 Launch",
      });
      expect(
        within(folderMenu).getByRole("menuitem", { name: /New subfolder…/i }),
      ).toBeInTheDocument();
      expect(
        within(folderMenu).getByRole("menuitem", { name: /Rename…/i }),
      ).toBeInTheDocument();
      expect(
        within(folderMenu).getByRole("menuitem", { name: /Move…/i }),
      ).toBeInTheDocument();
      expect(
        within(folderMenu).getByRole("menuitem", { name: /Merge into…/i }),
      ).toBeInTheDocument();
      expect(
        within(folderMenu).getByRole("menuitem", { name: /Share…/i }),
      ).toBeInTheDocument();
      expect(
        within(folderMenu).getByRole("menuitem", { name: /Move to trash/i }),
      ).toBeInTheDocument();

      // Dismiss on outside click.
      fireEvent.mouseDown(document.body);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();

      // 2. Multi-select menu when 2 items selected.
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText(`Select ${arts[0].title}`));
      fireEvent.click(screen.getByLabelText(`Select ${arts[1].title}`));
      const card0 = screen
        .getByRole("link", { name: arts[0].title })
        .closest("article") as HTMLElement;
      fireEvent.contextMenu(card0, { clientX: 240, clientY: 240 });
      const multiMenu = await screen.findByRole("menu", {
        name: "Actions for 2 pages selected",
      });
      expect(
        within(multiMenu).getByRole("menuitem", {
          name: /Move 2 pages to folder…/i,
        }),
      ).toBeInTheDocument();
      expect(
        within(multiMenu).getByRole("menuitem", { name: /Archive 2 pages/i }),
      ).toBeInTheDocument();
      expect(
        within(multiMenu).getByRole("menuitem", { name: /Delete 2 pages/i }),
      ).toBeInTheDocument();

      // Dismiss on scroll.
      fireEvent.scroll(window);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    });

    it("bulk Move dialog treats fresh preview responses as stale/failed (never moved) and retains failed page IDs in selection on partial failure (#4200 Codex v2)", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      const a0 = arts[0];
      const a1 = arts[1];
      let confirmMode: "fresh-preview" | "partial-failure" = "fresh-preview";

      server.use(
        http.post(
          "*/api/v1/artifacts/:id/folder",
          async ({ params, request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            const id = String(params.id);
            const found = arts.find((a) => a.id === id) ?? a0;

            if (!body.confirmToken) {
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-dlg-${id}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [{ role: "viewer", people: 1, pages: 1, folders: 0 }],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }

            if (confirmMode === "fresh-preview") {
              // Server returns a fresh preview instead of moved ArtifactSummary!
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-fresh-${id}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [{ role: "viewer", people: 2, pages: 1, folders: 0 }],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }

            // Partial failure: a0 moves cleanly, a1 returns a fresh preview (needs re-confirm / failed).
            if (id === a0.id) {
              return HttpResponse.json(found);
            }
            return HttpResponse.json({
              preview: true,
              confirmToken: `tok-retry-${id}`,
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              gains: [{ role: "viewer", people: 2, pages: 1, folders: 0 }],
              losses: { people: 0, pages: 0, folders: 0 },
              roleChanges: [],
              trashedOpens: { people: 0, pages: 0, folders: 0 },
              publicLinksLost: { lost: false, pages: 0 },
            });
          },
        ),
      );

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      // Select both pages and open multi-select bulk Move dialog via context menu.
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText(`Select ${a0.title}`));
      fireEvent.click(screen.getByLabelText(`Select ${a1.title}`));
      expect(screen.getByText("2 selected")).toBeInTheDocument();

      const card0 = screen
        .getByRole("link", { name: a0.title })
        .closest("article") as HTMLElement;
      fireEvent.contextMenu(card0, { clientX: 240, clientY: 240 });
      const multiMenu = await screen.findByRole("menu", {
        name: "Actions for 2 pages selected",
      });
      fireEvent.click(
        within(multiMenu).getByRole("menuitem", {
          name: /Move 2 pages to folder…/i,
        }),
      );

      const dlg = await screen.findByRole("dialog", { name: "Move 2 pages" });
      fireEvent.click(
        await within(dlg).findByRole("button", { name: /Research Notes/i }),
      );
      fireEvent.click(within(dlg).getByRole("button", { name: "Move here" }));
      const confirmBtn = await within(dlg).findByRole("button", {
        name: "Confirm move",
      });

      // (a) Server returns fresh preview on confirm -> MUST NOT count as moved; shows Refresh preview & keeps dialog open!
      fireEvent.click(confirmBtn);
      const refreshBtn = await within(dlg).findByRole("button", {
        name: "Refresh preview",
      });
      expect(within(dlg).getByRole("alert").textContent).toMatch(
        /Access changed since this preview was generated/i,
      );
      expect(
        screen.queryByText(/Moved 2 pages to Research Notes/i),
      ).not.toBeInTheDocument();
      expect(screen.getByText("2 selected")).toBeInTheDocument();

      // (b) Refresh preview, then confirm with partial failure (a0 moves, a1 returns fresh preview).
      confirmMode = "partial-failure";
      fireEvent.click(refreshBtn);
      const confirmRetryBtn = await within(dlg).findByRole("button", {
        name: "Confirm move",
      });
      fireEvent.click(confirmRetryBtn);

      await findVisibleToast(/Moved 1 of 2 pages; 1 failed\./i);
      await waitFor(() => {
        expect(
          screen.queryByRole("dialog", { name: "Move 2 pages" }),
        ).not.toBeInTheDocument();
      });

      // Only the succeeded page (a0) is removed from selection; failed page (a1) stays selected for retry!
      expect(screen.getByText("1 selected")).toBeInTheDocument();
      expect(screen.getByLabelText(`Select ${a0.title}`)).not.toBeChecked();
      expect(screen.getByLabelText(`Select ${a1.title}`)).toBeChecked();
    });

    it("bulk Move dialog accounts for preview-moved pages when remaining confirmed pages fail or return a fresh preview (#4200 Codex v3)", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      const a0 = arts[0];
      const a1 = arts[1];
      const a2 = arts[2];
      let scenario: "two-page-fresh-preview" | "three-page-mixed" =
        "two-page-fresh-preview";

      server.use(
        http.post(
          "*/api/v1/artifacts/:id/folder",
          async ({ params, request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            const id = String(params.id);
            const found = arts.find((a) => a.id === id) ?? a0;

            if (!body.confirmToken) {
              // a0 moves immediately during preview (server returns ArtifactSummary, no confirmation needed).
              if (id === a0.id) {
                return HttpResponse.json(found);
              }
              // Remaining pages require confirmation.
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-prev-${id}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [{ role: "viewer", people: 1, pages: 1, folders: 0 }],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }

            if (scenario === "two-page-fresh-preview") {
              // Confirmed page a1 returns a fresh preview while a0 ALREADY moved during preview!
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-fresh-${id}`,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                gains: [{ role: "viewer", people: 2, pages: 1, folders: 0 }],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }

            // Three-page mixed: a0 moved in preview, a1 succeeds on confirm, a2 fails with 500.
            if (id === a1.id) {
              return HttpResponse.json(found);
            }
            return HttpResponse.json(
              { error: { code: "internal", message: "Third page failed" } },
              { status: 500 },
            );
          },
        ),
      );

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      const invalidateSpy = vi.spyOn(lastClient, "invalidateQueries");

      // Case 1: 2 pages selected; a0 moves during preview, a1 returns fresh preview on confirm.
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText(`Select ${a0.title}`));
      fireEvent.click(screen.getByLabelText(`Select ${a1.title}`));
      expect(screen.getByText("2 selected")).toBeInTheDocument();

      const card0 = screen
        .getByRole("link", { name: a0.title })
        .closest("article") as HTMLElement;
      fireEvent.contextMenu(card0, { clientX: 240, clientY: 240 });
      const multiMenu = await screen.findByRole("menu", {
        name: "Actions for 2 pages selected",
      });
      fireEvent.click(
        within(multiMenu).getByRole("menuitem", {
          name: /Move 2 pages to folder…/i,
        }),
      );

      const dlg = await screen.findByRole("dialog", { name: "Move 2 pages" });
      fireEvent.click(
        await within(dlg).findByRole("button", { name: /Research Notes/i }),
      );
      fireEvent.click(within(dlg).getByRole("button", { name: "Move here" }));
      const confirmBtn = await within(dlg).findByRole("button", {
        name: "Confirm move",
      });
      fireEvent.click(confirmBtn);

      // Must NOT throw before calling onMoved: closes dialog, invalidates queries,
      // shows mixed toast including preview-moved a0, and removes only a0 from selection.
      await findVisibleToast(/Moved 1 of 2 pages; 1 failed\./i);
      await waitFor(() => {
        expect(
          screen.queryByRole("dialog", { name: "Move 2 pages" }),
        ).not.toBeInTheDocument();
      });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: qk.artifact(a0.id),
      });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: qk.artifact(a1.id),
      });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: fk.all });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["artifacts"] });
      expect(screen.getByText("1 selected")).toBeInTheDocument();
      expect(screen.getByLabelText(`Select ${a0.title}`)).not.toBeChecked();
      expect(screen.getByLabelText(`Select ${a1.title}`)).toBeChecked();

      // Case 2: 3 pages selected (a1 is still selected; add a0 & a2):
      // a0 moves in preview, a1 succeeds on confirm, a2 fails -> "Moved 2 of 3 pages; 1 failed."
      scenario = "three-page-mixed";
      fireEvent.click(screen.getByLabelText(`Select ${a0.title}`));
      fireEvent.click(screen.getByLabelText(`Select ${a2.title}`));
      expect(screen.getByText("3 selected")).toBeInTheDocument();

      fireEvent.contextMenu(card0, { clientX: 240, clientY: 240 });
      const multiMenu3 = await screen.findByRole("menu", {
        name: "Actions for 3 pages selected",
      });
      fireEvent.click(
        within(multiMenu3).getByRole("menuitem", {
          name: /Move 3 pages to folder…/i,
        }),
      );

      const dlg3 = await screen.findByRole("dialog", { name: "Move 3 pages" });
      fireEvent.click(
        await within(dlg3).findByRole("button", { name: /Research Notes/i }),
      );
      fireEvent.click(within(dlg3).getByRole("button", { name: "Move here" }));
      fireEvent.click(
        await within(dlg3).findByRole("button", { name: "Confirm move" }),
      );

      await findVisibleToast(/Moved 2 of 3 pages; 1 failed\./i);
      await waitFor(() => {
        expect(
          screen.queryByRole("dialog", { name: "Move 3 pages" }),
        ).not.toBeInTheDocument();
      });
      expect(screen.getByText("1 selected")).toBeInTheDocument();
      expect(screen.getByLabelText(`Select ${a0.title}`)).not.toBeChecked();
      expect(screen.getByLabelText(`Select ${a1.title}`)).not.toBeChecked();
      expect(screen.getByLabelText(`Select ${a2.title}`)).toBeChecked();
    });

    it("shows minimal single-group Guest menu with zero dividers for read-only guests", async () => {
      setViewport(1280, 900);
      enableFlags({ dnd: true, folders: true });

      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json({
            ...fixtures.me,
            user: { ...fixtures.me.user, role: "guest" },
            flags: {
              ...DEFAULT_RUNTIME_FLAGS,
              "folders.enabled": true,
              "library.dnd_context_menu": true,
            },
          }),
        ),
        http.get(`*${R.artifacts}`, () =>
          HttpResponse.json({
            items: [
              {
                ...arts[0],
                id: "guest-art-1",
                title: "Guest Shared Report",
                access: "viewer",
                can: {
                  edit: false,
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

      mount("/shared");
      const guestCard = (
        await screen.findByRole("link", { name: "Guest Shared Report" })
      ).closest("article") as HTMLElement;
      fireEvent.contextMenu(guestCard, { clientX: 200, clientY: 200 });
      const guestMenu = await screen.findByRole("menu", {
        name: "Actions for Guest Shared Report",
      });
      const items = within(guestMenu).getAllByRole("menuitem");
      expect(items.map((el) => el.dataset.ctxAction)).toEqual([
        "open",
        "open-new-tab",
        "copy-link",
      ]);
      expect(
        within(guestMenu).queryByRole("separator"),
      ).not.toBeInTheDocument();
    });

    it("passes through Shift+Right-click to native browser menu and supports Shift+F10 keyboard open", async () => {
      setViewport(1280, 900);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      const a0 = arts[0];
      const card0 = (
        await screen.findByRole("link", { name: a0.title })
      ).closest("article") as HTMLElement;

      // Shift+Right-click must NOT call preventDefault or open custom menu.
      const shiftEvt = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        shiftKey: true,
        clientX: 200,
        clientY: 200,
      });
      act(() => {
        card0.dispatchEvent(shiftEvt);
      });
      expect(shiftEvt.defaultPrevented).toBe(false);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();

      // Shift+F10 on focused card opens custom context menu.
      fireEvent.keyDown(card0, { key: "F10", shiftKey: true });
      expect(
        await screen.findByRole("menu", { name: `Actions for ${a0.title}` }),
      ).toBeInTheDocument();
    });
  });

  describe("Flag ON: Mobile 390px Touch Long-Press & Bottom Action Sheet", () => {
    it("opens Bottom Action Sheet on 500ms touch long-press and cancels cleanly on >8px vertical scroll", async () => {
      setViewport(390, 844);
      enableFlags({ rootPages: true, dnd: true, folders: true });

      mount("/");
      await screen.findByRole("heading", { level: 1, name: "Library" });

      const a0 = arts[0];
      const card0 = (
        await screen.findByRole("link", { name: a0.title })
      ).closest("article") as HTMLElement;

      // Mobile cards must NOT be draggable (preserve touch scrolling).
      expect(card0.getAttribute("draggable")).toBe("false");

      vi.useFakeTimers();

      // Touch down + move >8px vertically -> long-press MUST cancel!
      fireEvent.pointerDown(card0, {
        pointerType: "touch",
        clientX: 100,
        clientY: 200,
      });
      fireEvent.pointerMove(card0, {
        pointerType: "touch",
        clientX: 100,
        clientY: 220,
      });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(document.querySelector("[data-bottom-sheet]")).toBeNull();

      // Steady 500ms touch hold -> opens Bottom Action Sheet!
      fireEvent.pointerDown(card0, {
        pointerType: "touch",
        clientX: 100,
        clientY: 200,
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      const sheet = document.querySelector(
        "[data-bottom-sheet]",
      ) as HTMLElement;
      expect(sheet).not.toBeNull();

      // Exact 7-row mobile 390px Bottom Action Sheet parity with Design of Record:
      // omits Open in new tab, Edit, and Duplicate, with 1 divider before Archive/Delete.
      const sheetActions = Array.from(
        sheet.querySelectorAll<HTMLButtonElement>("[data-ctx-action]"),
      ).map((el) => el.dataset.ctxAction);
      expect(sheetActions).toEqual([
        "open",
        "rename",
        "move",
        "share",
        "copy-link",
        "archive",
        "delete",
      ]);
      expect(sheet.querySelectorAll("hr.oa-ctx-sep")).toHaveLength(1);
      expect(
        within(sheet).getByRole("button", { name: "Move to folder…" }),
      ).toBeInTheDocument();

      vi.useRealTimers();

      // Clicking Move to folder… opens FolderMoveDialog.
      fireEvent.click(
        within(sheet).getByRole("button", { name: "Move to folder…" }),
      );
      expect(
        await screen.findByRole("dialog", { name: `Move "${a0.title}"` }),
      ).toBeInTheDocument();
    });
  });

  describe("Sealed subfolder chip indicator", () => {
    it("shows Read-only drop tag on sealed subfolder chip", async () => {
      setViewport(1280, 900);
      enableFlags({ dnd: true, folders: true, memory: true });

      const sealedFolder: Folder = {
        id: "FldSealed0000099",
        spaceId: fixtures.me.user.id,
        parentId: "FldQ4Launch00001",
        name: "Signed Contracts",
        kind: "sealed",
        depth: 2,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        deletedAt: null,
      };
      server.use(
        http.get(`*${R.folderChildren("FldQ4Launch00001")}`, () =>
          HttpResponse.json({
            folders: [sealedFolder],
            items: [arts[0]],
            nextCursor: null,
          }),
        ),
      );

      mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      const card = (
        await screen.findByRole("link", { name: arts[0].title })
      ).closest("article") as HTMLElement;
      const sealedChip = (
        await screen.findByRole("link", { name: "Signed Contracts" })
      ).closest("[data-drop-target]") as HTMLElement;

      const dt = makeDataTransfer();
      fireEvent.dragStart(card, { dataTransfer: dt });
      fireEvent.dragOver(sealedChip, { dataTransfer: dt });
      expect(sealedChip).toHaveAttribute("data-drop-state", "invalid");
      expect(within(sealedChip).getByText("Read-only")).toBeInTheDocument();
    });
  });
});
