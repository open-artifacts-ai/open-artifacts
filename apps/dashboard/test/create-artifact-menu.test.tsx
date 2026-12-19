import {
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  R,
  SLIDES_MANIFEST_PATH,
  SlidesManifestSchema,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import {
  calls,
  events,
  installHarness,
  lastClient,
  mount,
  mountHosted,
  server,
} from "./harness";

installHarness();

const setupMe = (
  flags: Record<string, boolean> = {},
  mePatch: Partial<Me> = {},
  docs: "on" | "needs_paid" | null = "on",
) => {
  const mergedFlags = {
    ...DEFAULT_RUNTIME_FLAGS,
    "docs.enabled": true,
    ...flags,
  };
  server.use(
    ...createHandlers({
      events,
      docs: docs ?? undefined,
      flags: mergedFlags,
    }),
    ...events.handlers,
  );
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        ...mePatch,
        instance: {
          ...fixtures.me.instance,
          ...(docs ? { docs } : { docs: undefined }),
          ...mePatch.instance,
        },
        flags: mergedFlags,
      }),
    ),
    http.get(`*${R.meTeammates}`, () => HttpResponse.json({ members: [] })),
  );
};

function mockPhoneViewport(width = 390) {
  const origWidth = window.innerWidth;
  const origMatchMedia = window.matchMedia;
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  window.matchMedia = vi.fn((query: string) => {
    const maxMatch = /max-width:\s*(\d+)px/.exec(query);
    const matches = maxMatch ? width <= Number(maxMatch[1]) : false;
    return {
      matches,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList;
  });
  return () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: origWidth,
    });
    window.matchMedia = origMatchMedia;
  };
}

describe("CreateArtifactMenu (DoR v2 Vi3h2zUWV3yYwz5R)", () => {
  describe("Sidebar Library [+] trigger", () => {
    it("opens from Library and from other routes like /inbox with all enabled flags", async () => {
      setupMe({
        "library.header_v2": true,
        "slides.enabled": true,
        "folders.enabled": true,
        "design.enabled": true,
      });
      mount("/inbox");

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      expect(plusBtn).toBeVisible();
      expect(plusBtn).toHaveAttribute(
        "data-create-artifact-trigger",
        "sidebar",
      );
      expect(plusBtn).toHaveAttribute("title", "New Doc, Slides, Design...");

      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      expect(plusBtn).toHaveAttribute("aria-expanded", "true");

      const items = within(menu).getAllByRole("menuitem");
      expect(items.map((el) => el.getAttribute("data-create-item"))).toEqual([
        "doc",
        "slides",
        "design",
        "upload",
        "folder",
      ]);
      expect(menu.querySelector(".oa-cm-ic.doc")).not.toBeNull();
      expect(menu.querySelector(".oa-cm-ic.slides")).not.toBeNull();
      expect(menu.querySelector(".oa-cm-ic.design")).not.toBeNull();
      expect(within(menu).getByRole("separator")).toBeInTheDocument();
    });

    it("creates a blank Doc from Sidebar [+] on /inbox and navigates to /a/<id>", async () => {
      setupMe({
        "library.header_v2": true,
        "slides.enabled": true,
        "folders.enabled": true,
      });
      const router = mount("/inbox");
      const posts = calls("POST");

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      fireEvent.click(within(menu).getByRole("menuitem", { name: /^Doc\b/ }));

      await waitFor(() =>
        expect(router.state.location.pathname).toMatch(/^\/a\/.+/),
      );
      expect(posts[0]?.path).toBe("/api/v1/artifacts");
      expect(posts[0]?.body).toMatchObject({
        format: "doc",
        title: "Untitled",
        content: "",
      });
    });

    it("creates a valid native Slides deck from Sidebar [+] when slides.enabled is ON", async () => {
      setupMe({ "library.header_v2": true, "slides.enabled": true });
      const router = mount("/");
      const posts = calls("POST");

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /^Slides\b/ }),
      );

      await waitFor(() =>
        expect(router.state.location.pathname).toMatch(/^\/a\/.+/),
      );
      expect(posts[0]?.path).toBe("/api/v1/artifacts");
      const body = posts[0]?.body as {
        format: string;
        title: string;
        entry: string;
        files: Record<string, string>;
      };
      expect(body.format).toBe("slides");
      expect(body.entry).toBe("index.html");
      const html = body.files["index.html"] ?? "";
      expect(html).toContain("<!doctype html>");
      const doc = new DOMParser().parseFromString(html, "text/html");
      const frame = doc.querySelector("#os-frame.os-frame[data-osd-canvas]");
      expect(frame).not.toBeNull();
      const pages = frame?.querySelectorAll(":scope > .os-page") ?? [];
      expect(pages).toHaveLength(1);
      expect(pages[0]?.getAttribute("data-idx")).toBe("0");
      expect(pages[0]?.hasAttribute("hidden")).toBe(false);
      expect(pages[0]?.querySelector('[data-slide-id="title"]')).not.toBeNull();
      expect(doc.querySelector("#os-cur")?.textContent).toBe("1");
      expect(doc.querySelector("#os-total")?.textContent).toBe("1");
      expect(doc.querySelector("script")?.textContent).toContain("ArrowRight");
      const manifest = JSON.parse(body.files[SLIDES_MANIFEST_PATH] ?? "{}");
      expect(SlidesManifestSchema.safeParse(manifest).success).toBe(true);
    });

    it("creates a native Design via POST /api/v1/design (never HTML) when design.enabled is ON", async () => {
      setupMe({
        "library.header_v2": true,
        "design.enabled": true,
      });
      const designPosts: unknown[] = [];
      server.use(
        http.post("*/api/v1/design", async ({ request }) => {
          designPosts.push(await request.json());
          return HttpResponse.json(
            {
              format: "design",
              id: "DsgStarter000001",
              version: 1,
              url: "https://example.test/a/DsgStarter000001",
            },
            { status: 201 },
          );
        }),
      );
      const router = mount("/");
      const artifactPosts = calls("POST");

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /^New design\b/ }),
      );

      await waitFor(() =>
        expect(router.state.location.pathname).toBe("/a/DsgStarter000001"),
      );
      expect(designPosts).toHaveLength(1);
      const payload = designPosts[0] as Record<string, unknown>;
      expect(payload).toMatchObject({
        title: "Untitled design",
        template: "blank",
      });
      expect(typeof payload.requestId).toBe("string");
      expect(payload.requestId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(Object.keys(payload).sort()).toEqual([
        "requestId",
        "template",
        "title",
      ]);
      // Must NOT publish an HTML page to /api/v1/artifacts.
      expect(
        artifactPosts.filter((p) => p.path === "/api/v1/artifacts"),
      ).toHaveLength(0);
    });

    it("opens FolderNameDialog and UploadDialog from Sidebar [+] on /inbox", async () => {
      setupMe({ "library.header_v2": true, "folders.enabled": true });
      mount("/inbox");

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /New folder/ }),
      );

      expect(
        await screen.findByRole("dialog", { name: "New folder" }),
      ).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "New folder" })).toBeNull(),
      );

      // Upload files via Sidebar's hidden file input opens UploadDialog from /inbox.
      fireEvent.click(plusBtn);
      const menu2 = await screen.findByRole("menu", {
        name: "Create artifact",
      });
      fireEvent.click(
        within(menu2).getByRole("menuitem", { name: /Upload files/ }),
      );

      const input = screen.getByTestId(
        "sidebar-create-upload-files",
      ) as HTMLInputElement;
      const sample = new File(["# Hello"], "notes.md", {
        type: "text/markdown",
      });
      fireEvent.change(input, { target: { files: [sample] } });
      expect(await screen.findByDisplayValue("notes")).toBeVisible();
    });

    it("shows the DocsGate modal cleanly on /inbox when docs=needs_paid instead of referencing a missing note", async () => {
      setupMe({ "library.header_v2": true }, {}, "needs_paid");
      mount("/inbox");
      const posts = calls("POST");

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      const docItem = within(menu).getByRole("menuitem", { name: /^Doc\b/ });
      expect(docItem).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(docItem);

      const dialog = await screen.findByRole("dialog", {
        name: "Update this instance to enable Docs",
      });
      expect(dialog).toBeVisible();
      expect(
        within(dialog).getByRole("link", {
          name: "How to update this instance",
        }),
      ).toBeVisible();
      expect(
        within(dialog).getByRole("link", { name: "See hosted plans" }),
      ).toBeVisible();
      expect(
        screen.queryByText(
          "New doc is off on this instance. The note says why.",
        ),
      ).toBeNull();
      expect(posts).toHaveLength(0);

      const closeButtons = within(dialog).getAllByRole("button", {
        name: "Close",
      });
      fireEvent.click(closeButtons[0] as HTMLElement);
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", {
            name: "Update this instance to enable Docs",
          }),
        ).toBeNull(),
      );
    });
  });

  describe("Library Header v2 + New trigger", () => {
    it("opens the exact same shared CreateArtifactMenu and triggers Doc, Slides, New folder, and Upload", async () => {
      setupMe({
        "library.header_v2": true,
        "slides.enabled": true,
        "folders.enabled": true,
      });
      const router = mount("/");
      const posts = calls("POST");

      const headerBtn = (await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(
          '[data-create-artifact-trigger="header"]',
        );
        expect(el).not.toBeNull();
        return el;
      })) as HTMLButtonElement;
      expect(headerBtn).toHaveTextContent("New");

      fireEvent.click(headerBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((el) => el.getAttribute("data-create-item")),
      ).toEqual(["doc", "slides", "upload", "folder"]);

      // New folder opens FolderNameDialog.
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /New folder/ }),
      );
      expect(
        await screen.findByRole("dialog", { name: "New folder" }),
      ).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      // Slides creates a slide deck and navigates.
      fireEvent.click(headerBtn);
      const menu2 = await screen.findByRole("menu", {
        name: "Create artifact",
      });
      fireEvent.click(
        within(menu2).getByRole("menuitem", { name: /^Slides\b/ }),
      );
      await waitFor(() =>
        expect(router.state.location.pathname).toMatch(/^\/a\/.+/),
      );
      expect(posts[0]?.body).toMatchObject({ format: "slides" });
    });

    it("handles docs=needs_paid cleanly by pointing to DocsGate without POSTing", async () => {
      setupMe({ "library.header_v2": true }, {}, "needs_paid");
      mount("/");
      const posts = calls("POST");

      const note = await screen.findByRole("region", {
        name: "Update this instance to enable Docs",
      });
      const headerBtn = document.querySelector<HTMLButtonElement>(
        '[data-create-artifact-trigger="header"]',
      ) as HTMLButtonElement;
      fireEvent.click(headerBtn);

      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      const docItem = within(menu).getByRole("menuitem", { name: /^Doc\b/ });
      expect(docItem).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(docItem);

      await waitFor(() => expect(note).toHaveFocus());
      expect(
        await screen.findByText(
          "New doc is off on this instance. The note says why.",
        ),
      ).toBeVisible();
      expect(posts).toHaveLength(0);
    });
  });

  describe("Quonfig fail-closed flag gating", () => {
    it("leaves Sidebar untouched (no [+] trigger) when library.header_v2 is OFF", async () => {
      setupMe({
        "library.header_v2": false,
        "slides.enabled": true,
        "folders.enabled": true,
        "design.enabled": true,
      });
      mount("/");

      await screen.findByRole("heading", { level: 1, name: "Library" });
      expect(
        screen.queryByRole("button", { name: "Create new artifact" }),
      ).toBeNull();
      expect(
        document.querySelector('[data-create-artifact-trigger="sidebar"]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-create-artifact-trigger="header"]'),
      ).toBeNull();
    });

    it("omits Docs, Slides, Design, and New folder on Workers Free when rollout flags are OFF even with stale Docs capability", async () => {
      setupMe({
        "library.header_v2": true,
        "docs.enabled": false,
        "slides.enabled": false,
        "folders.enabled": false,
      });
      mount("/");

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      expect(plusBtn).toHaveAttribute("title", "Create new artifact");
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });

      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((el) => el.getAttribute("data-create-item")),
      ).toEqual(["upload"]);
      expect(within(menu).queryByText("Slides")).toBeNull();
      expect(within(menu).queryByText("New design")).toBeNull();
      expect(within(menu).queryByText("New folder")).toBeNull();
    });

    it.each([
      ["hosted", { hosted: true, plan: "free" as const }],
      ["workers-paid", { hosted: false, plan: "paid" as const }],
    ])(
      "keeps GA Doc creation on %s when docs.enabled is OFF (#4843)",
      async (_label, instancePatch) => {
        setupMe(
          {
            "library.header_v2": true,
            "docs.enabled": false,
            "slides.enabled": false,
            "folders.enabled": false,
          },
          {
            instance: {
              ...fixtures.me.instance,
              ...instancePatch,
            },
          },
        );
        mount("/");

        const plusBtn = await screen.findByRole("button", {
          name: "Create new artifact",
        });
        fireEvent.click(plusBtn);
        const menu = await screen.findByRole("menu", {
          name: "Create artifact",
        });

        expect(
          within(menu)
            .getAllByRole("menuitem")
            .map((el) => el.getAttribute("data-create-item")),
        ).toEqual(["doc", "upload"]);
      },
    );

    it("gates Slides and New folder independently on slides.enabled and folders.enabled", async () => {
      setupMe({
        "library.header_v2": true,
        "slides.enabled": false,
        "folders.enabled": true,
      });
      mount("/");

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((el) => el.getAttribute("data-create-item")),
      ).toEqual(["doc", "upload", "folder"]);
    });

    it("omits Doc and avoids orphan separator when instance docs are off", async () => {
      setupMe(
        {
          "library.header_v2": true,
          "slides.enabled": false,
          "folders.enabled": true,
        },
        {},
        null,
      );
      mount("/");

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((el) => el.getAttribute("data-create-item")),
      ).toEqual(["upload", "folder"]);
      expect(within(menu).queryByRole("separator")).toBeNull();
    });
  });

  describe("FolderView + New shared menu & loading folder guard", () => {
    it("wires FolderView header + New to shared CreateArtifactMenu scoped to folderId when library.header_v2 is ON", async () => {
      setupMe({
        "library.header_v2": true,
        "folders.enabled": true,
        "slides.enabled": true,
        "design.enabled": true,
      });
      const router = mount("/f/FldQ4Launch00001");
      const posts = calls("POST");

      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      const headerBtn = (await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(
          '[data-folder-actions] [data-create-artifact-trigger="header"]',
        );
        expect(el).not.toBeNull();
        return el;
      })) as HTMLButtonElement;
      expect(headerBtn).toHaveTextContent("New");

      fireEvent.click(headerBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((el) => el.getAttribute("data-create-item")),
      ).toEqual(["doc", "slides", "design", "upload", "folder"]);
      expect(within(menu).getByText("Creates in Q4 Launch")).toBeVisible();

      // Creating a Doc from FolderView + New scopes it to the open folderId.
      fireEvent.click(within(menu).getByRole("menuitem", { name: /^Doc\b/ }));
      await waitFor(() =>
        expect(router.state.location.pathname).toMatch(/^\/a\/.+/),
      );
      expect(posts[0]?.path).toBe("/api/v1/artifacts");
      expect(posts[0]?.body).toMatchObject({
        format: "doc",
        title: "Untitled",
        folderId: "FldQ4Launch00001",
      });
    });

    it("keeps Sidebar [+] hidden while /f/:folderId permissions are loading and scopes to folder once resolved", async () => {
      let releaseFolder!: () => void;
      const folderGate = new Promise<void>((resolve) => {
        releaseFolder = resolve;
      });
      setupMe({
        "library.header_v2": true,
        "folders.enabled": true,
        "slides.enabled": true,
      });
      server.use(
        http.get(`*${R.folder("FldPending000001")}`, async () => {
          await folderGate;
          return HttpResponse.json({
            id: "FldPending000001",
            name: "Pending Folder",
            parentId: null,
            spaceId: fixtures.me.user.id,
            kind: "normal",
            depth: 0,
            ownerId: fixtures.me.user.id,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            deletedAt: null,
            access: "owner",
            breadcrumb: [
              {
                id: "FldPending000001",
                name: "Pending Folder",
                parentId: null,
              },
            ],
            can: {
              rename: true,
              move: true,
              share: true,
              trash: true,
              createFolder: true,
              createPage: true,
            },
          });
        }),
        http.get(`*${R.folderChildren("FldPending000001")}`, () =>
          HttpResponse.json({ folders: [], items: [], nextCursor: null }),
        ),
      );

      mount("/f/FldPending000001");

      // Folder is loading -> Sidebar [+] MUST stay hidden (never fall back to root creation).
      await screen.findByLabelText("Loading folder");
      expect(
        screen.queryByRole("button", { name: "Create new artifact" }),
      ).toBeNull();

      // Once folder permissions resolve, Sidebar [+] appears scoped to Pending Folder.
      releaseFolder();
      await screen.findByRole("heading", { level: 1, name: "Pending Folder" });
      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      expect(within(menu).getByText("Creates in Pending Folder")).toBeVisible();
    });

    it("keeps Sidebar [+] hidden on a read-only folder where the caller cannot create", async () => {
      setupMe({
        "library.header_v2": true,
        "folders.enabled": true,
      });
      server.use(
        http.get(`*${R.folder("FldReadOnly00001")}`, () =>
          HttpResponse.json({
            id: "FldReadOnly00001",
            name: "Read Only Folder",
            parentId: null,
            spaceId: undefined,
            kind: "normal",
            depth: 0,
            ownerId: "other-owner",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            deletedAt: null,
            access: "viewer",
            breadcrumb: [
              {
                id: "FldReadOnly00001",
                name: "Read Only Folder",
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
        http.get(`*${R.folderChildren("FldReadOnly00001")}`, () =>
          HttpResponse.json({ folders: [], items: [], nextCursor: null }),
        ),
      );

      mount("/f/FldReadOnly00001");
      await screen.findByRole("heading", {
        level: 1,
        name: "Read Only Folder",
      });
      expect(
        screen.queryByRole("button", { name: "Create new artifact" }),
      ).toBeNull();
      expect(
        document.querySelector('[data-create-artifact-trigger="header"]'),
      ).toBeNull();
    });

    it("never offers Sidebar [+] CreateArtifactMenu inside a sealed Memory folder", async () => {
      setupMe({
        "library.header_v2": true,
        "folders.enabled": true,
        "memory.enabled": true,
      });
      server.use(
        http.get(`*${R.folder("FldMemSealed0001")}`, () =>
          HttpResponse.json({
            id: "FldMemSealed0001",
            name: "Memory",
            parentId: null,
            spaceId: fixtures.me.user.id,
            kind: "sealed",
            depth: 0,
            ownerId: fixtures.me.user.id,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            deletedAt: null,
            access: "owner",
            breadcrumb: [
              {
                id: "FldMemSealed0001",
                name: "Memory",
                parentId: null,
              },
            ],
            // Even if server capabilities ever reported truthy flags on a sealed folder,
            // AppLayout must fail closed on activeFolder.kind === "sealed".
            can: {
              rename: false,
              move: false,
              share: false,
              trash: false,
              createFolder: true,
              createPage: true,
            },
          }),
        ),
        http.get(`*${R.folderChildren("FldMemSealed0001")}`, () =>
          HttpResponse.json({ folders: [], items: [], nextCursor: null }),
        ),
      );

      mount("/f/FldMemSealed0001");
      await screen.findByRole("heading", { level: 1, name: "Memory" });
      expect(
        screen.queryByRole("button", { name: "Create new artifact" }),
      ).toBeNull();
      expect(
        document.querySelector('[data-create-artifact-trigger="sidebar"]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-create-artifact-trigger="header"]'),
      ).toBeNull();
    });

    it("hides Sidebar [+] immediately when an active folder query refreshes into a 404 error (no stale cached data)", async () => {
      let revoked = false;
      setupMe({
        "library.header_v2": true,
        "folders.enabled": true,
        "slides.enabled": true,
      });
      server.use(
        http.get(`*${R.folder("FldRevoked000001")}`, () => {
          if (revoked) {
            return HttpResponse.json(
              { error: { code: "not_found", message: "Folder not found" } },
              { status: 404 },
            );
          }
          return HttpResponse.json({
            id: "FldRevoked000001",
            name: "Revoked Folder",
            parentId: null,
            spaceId: fixtures.me.user.id,
            kind: "normal",
            depth: 0,
            ownerId: fixtures.me.user.id,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            deletedAt: null,
            access: "owner",
            breadcrumb: [
              {
                id: "FldRevoked000001",
                name: "Revoked Folder",
                parentId: null,
              },
            ],
            can: {
              rename: true,
              move: true,
              share: true,
              trash: true,
              createFolder: true,
              createPage: true,
            },
          });
        }),
        http.get(`*${R.folderChildren("FldRevoked000001")}`, () =>
          HttpResponse.json({ folders: [], items: [], nextCursor: null }),
        ),
      );

      mount("/f/FldRevoked000001");
      await screen.findByRole("heading", { level: 1, name: "Revoked Folder" });
      expect(
        await screen.findByRole("button", { name: "Create new artifact" }),
      ).toBeVisible();

      // Permission refresh returns 404 while stale cached q.data still exists in TanStack Query.
      revoked = true;
      await lastClient.invalidateQueries({ queryKey: ["folders"] });

      await screen.findByText("Folder not found");
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Create new artifact" }),
        ).toBeNull(),
      );
      expect(
        document.querySelector('[data-create-artifact-trigger="sidebar"]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-create-artifact-trigger="header"]'),
      ).toBeNull();
    });

    it("files a Design created inside a private folder (zero access changes) via R.moveArtifactFolder and invalidates folder queries", async () => {
      setupMe({
        "library.header_v2": true,
        "folders.enabled": true,
        "design.enabled": true,
      });
      const designPosts: Record<string, unknown>[] = [];
      const movePosts: Record<string, unknown>[] = [];
      server.use(
        http.post("*/api/v1/design", async ({ request }) => {
          designPosts.push((await request.json()) as Record<string, unknown>);
          return HttpResponse.json(
            {
              format: "design",
              id: "DsgInFolder00001",
              version: 1,
              url: "https://example.test/a/DsgInFolder00001",
            },
            { status: 201 },
          );
        }),
        http.post(
          `*${R.moveArtifactFolder("DsgInFolder00001")}`,
          async ({ request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            movePosts.push(body);
            if (!body.confirmToken) {
              return HttpResponse.json({
                preview: true,
                confirmToken: "tok-design-file-1",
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
              id: "DsgInFolder00001",
              title: "Untitled design",
            });
          },
        ),
      );

      const router = mount("/f/FldQ4Launch00001");
      const invalidateSpy = vi.spyOn(lastClient, "invalidateQueries");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      const headerBtn = (await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(
          '[data-folder-actions] [data-create-artifact-trigger="header"]',
        );
        expect(el).not.toBeNull();
        return el;
      })) as HTMLButtonElement;
      fireEvent.click(headerBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /^New design\b/ }),
      );

      await waitFor(() =>
        expect(router.state.location.pathname).toBe("/a/DsgInFolder00001"),
      );
      expect(designPosts).toHaveLength(1);
      expect(designPosts[0]).toMatchObject({
        title: "Untitled design",
        template: "blank",
      });
      expect(designPosts[0]).not.toHaveProperty("folderId");
      expect(movePosts).toEqual([
        { folderId: "FldQ4Launch00001" },
        { folderId: "FldQ4Launch00001", confirmToken: "tok-design-file-1" },
      ]);
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["folders"] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["artifacts"] });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ["artifact", "DsgInFolder00001"],
      });
    });

    it("NEVER auto-submits confirmToken when filing a newly created Design into a shared folder (access widening) and lets the user keep it private", async () => {
      setupMe({
        "library.header_v2": true,
        "folders.enabled": true,
        "design.enabled": true,
      });
      const movePosts: Array<{
        folderId: string | null;
        confirmToken?: string;
      }> = [];
      server.use(
        http.post("*/api/v1/design", () =>
          HttpResponse.json(
            {
              format: "design",
              id: "DsgSharedKeep001",
              version: 1,
              url: "https://example.test/a/DsgSharedKeep001",
            },
            { status: 201 },
          ),
        ),
        http.post(
          `*${R.moveArtifactFolder("DsgSharedKeep001")}`,
          async ({ request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            movePosts.push(body);
            return HttpResponse.json({
              preview: true,
              confirmToken: "tok-shared-widen-1",
              expiresAt: "2026-12-31T00:00:00Z",
              gains: [{ role: "viewer", people: 3, pages: 1, folders: 0 }],
              losses: { people: 0, pages: 0, folders: 0 },
              roleChanges: [],
              trashedOpens: { people: 0, pages: 0, folders: 0 },
              publicLinksLost: { lost: false, pages: 0 },
            });
          },
        ),
      );

      const router = mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      const headerBtn = (await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(
          '[data-folder-actions] [data-create-artifact-trigger="header"]',
        );
        expect(el).not.toBeNull();
        return el;
      })) as HTMLButtonElement;
      fireEvent.click(headerBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /^New design\b/ }),
      );

      // Must show the access-change confirmation dialog and NEVER auto-submit confirmToken.
      const dialog = await screen.findByRole("dialog", {
        name: 'Move "Untitled design" into Q4 Launch?',
      });
      expect(dialog).toBeVisible();
      expect(
        within(dialog).getByText(
          /3 people will gain Viewer access to 1 page\./i,
        ),
      ).toBeVisible();
      expect(movePosts).toEqual([{ folderId: "FldQ4Launch00001" }]);
      expect(movePosts.some((p) => Boolean(p.confirmToken))).toBe(false);
      expect(router.state.location.pathname).toBe("/f/FldQ4Launch00001");

      // Choosing "Keep private" navigates to the private Design without ever submitting confirmToken.
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Keep private" }),
      );
      await waitFor(() =>
        expect(router.state.location.pathname).toBe("/a/DsgSharedKeep001"),
      );
      expect(movePosts).toEqual([{ folderId: "FldQ4Launch00001" }]);
      expect(
        await screen.findByText("Created private design canvas."),
      ).toBeVisible();
    });

    it("submits confirmToken for a shared folder ONLY after explicit user confirmation and handles preview_stale refresh", async () => {
      setupMe({
        "library.header_v2": true,
        "folders.enabled": true,
        "design.enabled": true,
      });
      const movePosts: Array<{
        folderId: string | null;
        confirmToken?: string;
      }> = [];
      let previewCalls = 0;
      let commitCalls = 0;
      server.use(
        http.post("*/api/v1/design", () =>
          HttpResponse.json(
            {
              format: "design",
              id: "DsgSharedConf001",
              version: 1,
              url: "https://example.test/a/DsgSharedConf001",
            },
            { status: 201 },
          ),
        ),
        http.post(
          `*${R.moveArtifactFolder("DsgSharedConf001")}`,
          async ({ request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            movePosts.push(body);
            if (!body.confirmToken) {
              previewCalls++;
              return HttpResponse.json({
                preview: true,
                confirmToken: `tok-shared-confirm-${previewCalls}`,
                expiresAt: "2026-12-31T00:00:00Z",
                gains: [{ role: "editor", people: 2, pages: 1, folders: 0 }],
                losses: { people: 0, pages: 0, folders: 0 },
                roleChanges: [],
                trashedOpens: { people: 0, pages: 0, folders: 0 },
                publicLinksLost: { lost: false, pages: 0 },
              });
            }
            commitCalls++;
            if (commitCalls === 1) {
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
            return HttpResponse.json({
              ...fixtures.artifacts[0],
              id: "DsgSharedConf001",
              title: "Untitled design",
            });
          },
        ),
      );

      const router = mount("/f/FldQ4Launch00001");
      const invalidateSpy = vi.spyOn(lastClient, "invalidateQueries");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /^New design\b/ }),
      );

      const dialog = await screen.findByRole("dialog", {
        name: 'Move "Untitled design" into Q4 Launch?',
      });
      expect(
        within(dialog).getByText(
          /2 people will gain Editor access to 1 page\./i,
        ),
      ).toBeVisible();
      expect(commitCalls).toBe(0);

      // First explicit confirm hits 409 preview_stale -> shows Refresh preview.
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Move & update access" }),
      );
      const refreshBtn = await within(dialog).findByRole("button", {
        name: "Refresh preview",
      });
      expect(commitCalls).toBe(1);

      // Refreshing preview fetches a new token without auto-submitting it.
      fireEvent.click(refreshBtn);
      const confirmAgain = await within(dialog).findByRole("button", {
        name: "Move & update access",
      });
      expect(previewCalls).toBe(2);
      expect(commitCalls).toBe(1);

      // Second explicit confirm commits with the refreshed token and navigates.
      fireEvent.click(confirmAgain);
      await waitFor(() =>
        expect(router.state.location.pathname).toBe("/a/DsgSharedConf001"),
      );
      expect(movePosts).toEqual([
        { folderId: "FldQ4Launch00001" },
        {
          folderId: "FldQ4Launch00001",
          confirmToken: "tok-shared-confirm-1",
        },
        { folderId: "FldQ4Launch00001" },
        {
          folderId: "FldQ4Launch00001",
          confirmToken: "tok-shared-confirm-2",
        },
      ]);
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["folders"] });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ["artifact", "DsgSharedConf001"],
      });
    });

    it("still navigates to the created Design and warns if filing into the folder fails", async () => {
      setupMe({
        "library.header_v2": true,
        "folders.enabled": true,
        "design.enabled": true,
      });
      server.use(
        http.post("*/api/v1/design", () =>
          HttpResponse.json(
            {
              format: "design",
              id: "DsgFileFail00001",
              version: 1,
              url: "https://example.test/a/DsgFileFail00001",
            },
            { status: 201 },
          ),
        ),
        http.post(`*${R.moveArtifactFolder("DsgFileFail00001")}`, () =>
          HttpResponse.json(
            { error: { code: "not_found", message: "Folder not found" } },
            { status: 404 },
          ),
        ),
      );

      const router = mount("/f/FldQ4Launch00001");
      const invalidateSpy = vi.spyOn(lastClient, "invalidateQueries");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /^New design\b/ }),
      );

      await waitFor(() =>
        expect(router.state.location.pathname).toBe("/a/DsgFileFail00001"),
      );
      expect(
        await screen.findByText(
          "Created design canvas, but couldn't file it into the folder.",
        ),
      ).toBeVisible();
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["folders"] });
    });

    it("shows an over-bound warning and NEVER 'No access changes for this action.' when an overBound-only preview is returned", async () => {
      setupMe({
        "library.header_v2": true,
        "folders.enabled": true,
        "design.enabled": true,
      });
      const movePosts: Array<{
        folderId: string | null;
        confirmToken?: string;
      }> = [];
      server.use(
        http.post("*/api/v1/design", () =>
          HttpResponse.json(
            {
              format: "design",
              id: "DsgOverBound0001",
              version: 1,
              url: "https://example.test/a/DsgOverBound0001",
            },
            { status: 201 },
          ),
        ),
        http.post(
          `*${R.moveArtifactFolder("DsgOverBound0001")}`,
          async ({ request }) => {
            const body = (await request.json()) as {
              folderId: string | null;
              confirmToken?: string;
            };
            movePosts.push(body);
            return HttpResponse.json({
              preview: true,
              confirmToken: "tok-overbound-1",
              expiresAt: "2026-12-31T00:00:00Z",
              gains: [],
              losses: { people: 0, pages: 0, folders: 0 },
              roleChanges: [],
              trashedOpens: { people: 0, pages: 0, folders: 0 },
              publicLinksLost: { lost: false, pages: 0 },
              overBound: true,
            });
          },
        ),
      );

      const router = mount("/f/FldQ4Launch00001");
      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /^New design\b/ }),
      );

      const dialog = await screen.findByRole("dialog", {
        name: 'Move "Untitled design" into Q4 Launch?',
      });
      expect(dialog).toBeVisible();
      const warning = within(dialog).getByRole("alert");
      expect(warning).toHaveAttribute("data-access-preview-overbound", "");
      expect(warning).toHaveTextContent(/too many items or members/i);
      expect(warning).toHaveTextContent(
        /may widen access to existing folder members/i,
      );
      expect(
        within(dialog).queryByText(/No access changes for this action/i),
      ).toBeNull();
      expect(movePosts).toEqual([{ folderId: "FldQ4Launch00001" }]);
      expect(movePosts.some((p) => Boolean(p.confirmToken))).toBe(false);
      expect(router.state.location.pathname).toBe("/f/FldQ4Launch00001");
    });
  });

  describe("Keyboard navigation & Escape focus return", () => {
    it("supports ArrowDown/ArrowUp wrapping, Home/End, and Escape focus return on Sidebar [+]", async () => {
      setupMe({
        "library.header_v2": true,
        "slides.enabled": true,
        "folders.enabled": true,
      });
      mount("/");

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      plusBtn.focus();
      fireEvent.keyDown(plusBtn, { key: "ArrowDown" });

      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      const items = within(menu).getAllByRole("menuitem");
      expect(items).toHaveLength(4); // doc, slides, upload, folder

      await waitFor(() => expect(items[0]).toHaveFocus());

      fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(items[1]).toHaveFocus();

      fireEvent.keyDown(menu, { key: "End" });
      expect(items[3]).toHaveFocus();

      // Wraps from last to first on ArrowDown.
      fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(items[0]).toHaveFocus();

      // Wraps from first to last on ArrowUp.
      fireEvent.keyDown(menu, { key: "ArrowUp" });
      expect(items[3]).toHaveFocus();

      fireEvent.keyDown(menu, { key: "Home" });
      expect(items[0]).toHaveFocus();

      // Escape closes menu and returns focus to Sidebar [+] button.
      fireEvent.keyDown(menu, { key: "Escape" });
      await waitFor(() =>
        expect(
          screen.queryByRole("menu", { name: "Create artifact" }),
        ).toBeNull(),
      );
      expect(plusBtn).toHaveFocus();
      expect(plusBtn).toHaveAttribute("aria-expanded", "false");
    });

    it("returns focus to Library Header v2 + New button on Escape", async () => {
      setupMe({
        "library.header_v2": true,
        "slides.enabled": true,
      });
      mount("/");

      const headerBtn = (await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(
          '[data-create-artifact-trigger="header"]',
        );
        expect(el).not.toBeNull();
        return el;
      })) as HTMLButtonElement;

      fireEvent.click(headerBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });
      const items = within(menu).getAllByRole("menuitem");
      await waitFor(() => expect(items[0]).toHaveFocus());

      fireEvent.keyDown(menu, { key: "Escape" });
      await waitFor(() =>
        expect(
          screen.queryByRole("menu", { name: "Create artifact" }),
        ).toBeNull(),
      );
      expect(headerBtn).toHaveFocus();
    });

    it("restores focus directly to mobile drawer [+] trigger on Escape at 390px without unmounting it", async () => {
      const restoreViewport = mockPhoneViewport(390);
      try {
        setupMe({
          "library.header_v2": true,
          "slides.enabled": true,
          "folders.enabled": true,
        });
        mount("/inbox");

        const navToggle = await screen.findByRole("button", {
          name: "Toggle navigation",
        });
        fireEvent.click(navToggle);

        const plusBtn = await screen.findByRole("button", {
          name: "Create new artifact",
        });
        expect(plusBtn).toBeVisible();
        fireEvent.click(plusBtn);

        const menu = await screen.findByRole("menu", {
          name: "Create artifact",
        });
        const items = within(menu).getAllByRole("menuitem");
        await waitFor(() => expect(items[0]).toHaveFocus());
        expect(plusBtn).toHaveAttribute("aria-expanded", "true");
        // Trigger stays mounted behind the sheet so Escape can restore focus cleanly.
        expect(plusBtn.isConnected).toBe(true);

        fireEvent.keyDown(menu, { key: "Escape" });
        await waitFor(() =>
          expect(
            screen.queryByRole("menu", { name: "Create artifact" }),
          ).toBeNull(),
        );
        await waitFor(() => expect(plusBtn).toHaveFocus());
        expect(navToggle).not.toHaveFocus();
        expect(plusBtn).toHaveAttribute("aria-expanded", "false");

        // Selecting an action from the sheet closes both the sheet and the mobile drawer.
        fireEvent.click(plusBtn);
        const menu2 = await screen.findByRole("menu", {
          name: "Create artifact",
        });
        fireEvent.click(
          within(menu2).getByRole("menuitem", { name: /New folder/ }),
        );
        expect(
          await screen.findByRole("dialog", { name: "New folder" }),
        ).toBeVisible();
        await waitFor(() =>
          expect(
            screen.queryByRole("button", { name: "Create new artifact" }),
          ).toBeNull(),
        );
      } finally {
        restoreViewport();
      }
    });
  });

  describe("Member permission enforcement", () => {
    it("hides Sidebar [+] and Library + New for restricted members", async () => {
      setupMe(
        {
          "library.header_v2": true,
          "slides.enabled": true,
          "folders.enabled": true,
        },
        {
          auth: {
            method: "test",
            cap: "restricted",
            readOnly: true,
            expiresAt: null,
          },
        },
      );
      mount("/");

      await screen.findByRole("heading", { level: 1, name: "Library" });
      expect(
        screen.queryByRole("button", { name: "Create new artifact" }),
      ).toBeNull();
      expect(
        document.querySelector('[data-create-artifact-trigger="header"]'),
      ).toBeNull();
    });

    it("hides Sidebar [+] and Library + New for read-only users", async () => {
      setupMe(
        {
          "library.header_v2": true,
          "slides.enabled": true,
          "folders.enabled": true,
        },
        {
          auth: {
            method: "test",
            cap: null,
            readOnly: true,
            expiresAt: null,
          },
        },
      );
      mount("/");

      await screen.findByRole("heading", { level: 1, name: "Library" });
      expect(
        screen.queryByRole("button", { name: "Create new artifact" }),
      ).toBeNull();
      expect(
        document.querySelector('[data-create-artifact-trigger="header"]'),
      ).toBeNull();
    });

    it("hides Sidebar [+] and Library + New for guests", async () => {
      setupMe(
        {
          "library.header_v2": true,
          "slides.enabled": true,
          "folders.enabled": true,
        },
        {
          user: { ...fixtures.me.user, role: "guest" },
        },
      );
      mount("/shared");

      await screen.findByRole("heading", { level: 1, name: "Shared with you" });
      expect(
        screen.queryByRole("button", { name: "Create new artifact" }),
      ).toBeNull();
      expect(
        document.querySelector('[data-create-artifact-trigger="header"]'),
      ).toBeNull();
    });

    it("hides BOTH Sidebar [+] and Library + New inside a shared space where the user is a viewer", async () => {
      mountHosted(
        "/?space=SpEngNpQrSt2uVwX",
        { tier: "team" },
        (m) => ({
          ...m,
          spaces: (m.spaces ?? []).map((sp) =>
            sp.id === "SpEngNpQrSt2uVwX" ? { ...sp, myRole: "viewer" } : sp,
          ),
          instance: { ...m.instance, docs: "on" },
          flags: {
            ...m.flags,
            "library.header_v2": true,
            "slides.enabled": true,
            "folders.enabled": true,
          },
        }),
        [
          http.get(`*${R.meTeammates}`, () =>
            HttpResponse.json({ members: [] }),
          ),
        ],
      );

      await screen.findByText("View only");
      // Cannot create inside a read-only space from either Library header or Sidebar [+].
      expect(
        document.querySelector('[data-create-artifact-trigger="header"]'),
      ).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Create new artifact" }),
      ).toBeNull();
      expect(
        document.querySelector('[data-create-artifact-trigger="sidebar"]'),
      ).toBeNull();
    });
  });
});
