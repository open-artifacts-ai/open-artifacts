// #4372: with folders on, the unfiltered Library root (All, Mine) asks for
// `unfiled=true`, so filed pages live only in their folders; with folders and
// no unfiled pages it shows the calm "Everything is organized in your folders"
// card below the Folders strip (DoR NMA6WY4FvwqGdMzC). Shared with me, Team, a
// filter, Search and folders off stay cross-folder.
import { type ArtifactSummary, DEFAULT_RUNTIME_FLAGS, R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { http } from "msw";
import { describe, expect, it } from "vitest";
import {
  arts,
  type Call,
  calls,
  installHarness,
  mount,
  page,
  server,
} from "./harness";

installHarness();

// The demo seed files the first two personal pages into Q4 Launch and Design
// Specs; the third stays at the root.
const [filedA, filedB, root] = arts as [
  ArtifactSummary,
  ArtifactSummary,
  ArtifactSummary,
];

const withFolders = (on: boolean) =>
  server.use(
    ...createHandlers({
      flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": on },
      seedFolders: true,
    }),
  );

/** The Library list requests (not a folder's children). */
const listCalls = (reqs: Call[]) =>
  reqs.filter((c) => c.path === R.artifacts && !c.search.has("folderId"));

const settle = async (reqs: Call[]) => {
  await waitFor(() => expect(listCalls(reqs).length).toBeGreaterThan(0));
  return listCalls(reqs);
};

describe("Library root with folders on (#4372)", () => {
  it.each(["/", "/mine"])(
    "asks for unfiled pages and hides filed ones on %s",
    async (path) => {
      withFolders(true);
      const reqs = calls("GET");
      mount(path);
      expect(
        await screen.findByRole("link", { name: root.title }),
      ).toBeVisible();
      for (const c of await settle(reqs))
        expect(c.search.get("unfiled")).toBe("true");
      expect(document.querySelector("[data-library-folders]")).not.toBeNull();
      expect(
        screen.getByRole("heading", { name: "Unfiled artifacts" }),
      ).toBeVisible();
      expect(screen.queryByRole("link", { name: filedA.title })).toBeNull();
      expect(screen.queryByRole("link", { name: filedB.title })).toBeNull();
      expect(
        document.querySelector("[data-library-organized-empty]"),
      ).toBeNull();
    },
  );

  it("shows the calm All filed card below Folders when every page is filed", async () => {
    withFolders(true);
    server.use(
      http.get(`*${R.artifacts}`, ({ request }) => {
        const q = new URL(request.url).searchParams;
        if (q.get("unfiled") === "true" && !q.has("folderId"))
          return page([], null);
        return undefined;
      }),
    );
    const router = mount("/");
    const card = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        "[data-library-organized-empty]",
      );
      if (!el) throw new Error("waiting for the organized card");
      return el;
    });
    expect(
      within(card).getByRole("heading", {
        name: "Everything is organized in your folders",
      }),
    ).toBeVisible();
    expect(card).toHaveTextContent(
      "Unfiled artifacts added to Library root appear here. Open a folder above or search across all folders anytime.",
    );
    // Below the Folders strip, which stays clickable.
    const folders = document.querySelector("[data-library-folders]");
    expect(folders).not.toBeNull();
    expect(
      (folders as Node).compareDocumentPosition(card) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Not the first-run onboarding.
    expect(screen.queryByText("No artifacts yet")).toBeNull();

    fireEvent.click(
      within(card).getByRole("button", { name: /Search all artifacts/ }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe("/search"));
  });

  it("keeps the first-run empty state when there are no folders", async () => {
    server.use(
      ...createHandlers({
        flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
        seedFolders: false,
      }),
    );
    // Ahead of the mock list: the latest server.use wins.
    server.use(http.get(`*${R.artifacts}`, () => page([], null)));
    mount("/");
    expect(await screen.findByText("No artifacts yet")).toBeVisible();
    expect(document.querySelector("[data-library-organized-empty]")).toBeNull();
  });

  it.each([
    "/shared",
    "/team",
    "/?format=html",
    "/?asks=for_me",
    "/?audience=team",
  ])("stays cross-folder on %s", async (path) => {
    withFolders(true);
    const reqs = calls("GET");
    mount(path);
    for (const c of await settle(reqs))
      expect(c.search.has("unfiled")).toBe(false);
  });

  it("shows filed pages again under a filter", async () => {
    withFolders(true);
    mount("/?format=html");
    // Landing page (html) is filed in Q4 Launch, and matches the filter.
    expect(
      await screen.findByRole("link", { name: filedA.title }),
    ).toBeVisible();
    expect(document.querySelector("[data-library-organized-empty]")).toBeNull();
  });
});

describe("Library root with folders off (#4372)", () => {
  it("never asks for unfiled pages", async () => {
    withFolders(false);
    const reqs = calls("GET");
    mount("/");
    expect(
      await screen.findByRole("link", { name: filedA.title }),
    ).toBeVisible();
    // Before /me loads the flag reads its GA default; the list the page
    // settles on is cross-folder.
    expect((await settle(reqs)).at(-1)?.search.has("unfiled")).toBe(false);
    expect(document.querySelector("[data-library-organized-empty]")).toBeNull();
  });
});
