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
import { describe, expect, it } from "vitest";
import {
  calls,
  events,
  installHarness,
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
  server.use(
    ...createHandlers({ events, docs: docs ?? undefined }),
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
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          ...flags,
        },
      }),
    ),
    http.get(`*${R.meTeammates}`, () => HttpResponse.json({ members: [] })),
    http.get(`*${R.folders}`, () =>
      HttpResponse.json({ items: [], nextCursor: null }),
    ),
  );
};

describe("CreateArtifactMenu (DoR v2 Vi3h2zUWV3yYwz5R)", () => {
  describe("Sidebar Library [+] trigger", () => {
    it("opens from Library and from other routes like /inbox with all enabled flags", async () => {
      setupMe({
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
      setupMe({ "slides.enabled": true, "folders.enabled": true });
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
      setupMe({ "slides.enabled": true });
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
      expect(body.files["index.html"]).toContain("<!doctype html>");
      const manifest = JSON.parse(body.files[SLIDES_MANIFEST_PATH] ?? "{}");
      expect(SlidesManifestSchema.safeParse(manifest).success).toBe(true);
    });

    it("opens FolderNameDialog and UploadDialog from Sidebar [+] on /inbox", async () => {
      setupMe({ "folders.enabled": true });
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
        name: "Docs need Cloudflare's Workers Paid plan",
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
    it("omits Slides, Design, and New folder when flags are OFF (prod default)", async () => {
      setupMe({
        "library.header_v2": true,
        "slides.enabled": false,
        "folders.enabled": false,
      });
      mount("/");

      const plusBtn = await screen.findByRole("button", {
        name: "Create new artifact",
      });
      expect(plusBtn).toHaveAttribute("title", "New Doc...");
      fireEvent.click(plusBtn);
      const menu = await screen.findByRole("menu", { name: "Create artifact" });

      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((el) => el.getAttribute("data-create-item")),
      ).toEqual(["doc", "upload"]);
      expect(within(menu).queryByText("Slides")).toBeNull();
      expect(within(menu).queryByText("Design")).toBeNull();
      expect(within(menu).queryByText("New folder")).toBeNull();
    });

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

  describe("Keyboard navigation & Escape focus return", () => {
    it("supports ArrowDown/ArrowUp wrapping, Home/End, and Escape focus return on Sidebar [+]", async () => {
      setupMe({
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

    it("hides Library + New inside a shared space where the user is a viewer", async () => {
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

      await screen.findByText("You're a viewer");
      // Cannot create inside a read-only space.
      expect(
        document.querySelector('[data-create-artifact-trigger="header"]'),
      ).toBeNull();
    });
  });
});
