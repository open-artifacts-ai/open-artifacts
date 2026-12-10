import {
  type ArtifactSummary,
  DEFAULT_RUNTIME_FLAGS,
  R,
  SNIPPET_MARK,
} from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { installClock } from "./clock";
import {
  arts,
  calls,
  installHarness,
  intersect,
  mount,
  mountHosted,
  page,
  seen,
  server,
  wait,
} from "./harness";

installHarness();
installClock();

const box = () => screen.findByRole("searchbox", { name: "Search artifacts" });
const searchReqs = () => seen.filter((u) => u.pathname.endsWith("/search"));

describe("Search", () => {
  it("renders hostile snippets as text and marks as <mark>", async () => {
    const a = arts[0] as ArtifactSummary;
    const { open, close } = SNIPPET_MARK;
    server.use(
      http.get("*/api/v1/search", () =>
        page(
          [
            {
              ...a,
              snippet: `<img src=x onerror=alert(1)> ${open}hit${close} [x]`,
            },
          ],
          null,
        ),
      ),
    );
    mount("/search?q=hit");
    const card = (await screen.findByRole("link", { name: a.title })).closest(
      "article",
    ) as HTMLElement;
    expect(card.querySelector("img[onerror]")).toBeNull();
    expect(
      within(card).getByText(/<img src=x onerror=alert\(1\)>/),
    ).toBeInTheDocument();
    expect(card.querySelector("mark")?.textContent).toBe("hit");
  });

  it("finds collaborative docs beyond a page of other formats on legacy Markdown links", async () => {
    const artifact = arts[0] as ArtifactSummary;
    server.use(
      http.get("*/api/v1/search", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        return cursor
          ? page(
              [
                {
                  ...artifact,
                  format: "doc",
                  title: "Collaborative writing",
                  snippet: "",
                },
              ],
              null,
            )
          : page(
              [
                {
                  ...artifact,
                  format: "code",
                  title: "Code sample",
                  snippet: "",
                },
              ],
              "next",
            );
      }),
    );
    mount("/search?format=markdown");
    expect(
      await screen.findByRole("link", { name: "Collaborative writing" }),
    ).toBeVisible();
    expect(screen.queryByRole("link", { name: "Code sample" })).toBeNull();
  });

  it("keeps ?q=007 as text", async () => {
    mount("/search?q=007");
    await waitFor(() => expect(searchReqs()).toHaveLength(1));
    expect(searchReqs()[0]?.searchParams.get("q")).toBe("007");
  });

  it("shows a no-results state", async () => {
    mount("/search?q=zzzzqqq");
    expect(await screen.findByText(/No results for/)).toBeInTheDocument();
  });

  it("counts one result in the singular", async () => {
    mount("/search?q=notes");
    expect(await screen.findByText("1 result for “notes”")).toBeInTheDocument();
  });

  it("counts several results in the plural", async () => {
    mount("/search?q=e");
    expect(
      await screen.findByText(/^\d+\+? results for “e”$/),
    ).toBeInTheDocument();
  });

  it("whitespace-only ?q= shows the prompt and makes no request", async () => {
    mount("/search?q=%20%20");
    expect(
      await screen.findByText("Search your artifacts"),
    ).toBeInTheDocument();
    await wait(200);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(searchReqs()).toHaveLength(0);
  });

  it("loads further result pages through the sentinel", async () => {
    server.use(
      http.get("*/api/v1/search", ({ request }) => {
        const c = new URL(request.url).searchParams.get("cursor");
        const hit = (a: ArtifactSummary) => ({ ...a, snippet: a.title });
        return c
          ? page([hit(arts[1] as ArtifactSummary)], null)
          : page([hit(arts[0] as ArtifactSummary)], "c2");
      }),
    );
    mount("/search?q=x");
    await screen.findByRole("link", {
      name: (arts[0] as ArtifactSummary).title,
    });
    intersect();
    expect(
      await screen.findByRole("link", {
        name: (arts[1] as ArtifactSummary).title,
      }),
    ).toBeInTheDocument();
  });

  it("a pending debounced search does not hijack a later navigation", async () => {
    const router = mount("/");
    fireEvent.change(await box(), { target: { value: "notes" } });
    await act(() => router.navigate({ to: "/mine" } as never));
    await wait(400);
    expect(router.state.location.pathname).toBe("/mine");
  });

  it("refining a search replaces history instead of stacking entries", async () => {
    const router = mount("/");
    const input = await box();
    fireEvent.change(input, { target: { value: "no" } });
    await waitFor(() => expect(router.state.location.pathname).toBe("/search"));
    fireEvent.change(input, { target: { value: "notes" } });
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ q: "notes" }),
    );
    await act(async () => router.history.back());
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it("clearing the box on /search returns to the full library (#1640)", async () => {
    const router = mount("/search?q=notes");
    const input = await box();
    input.focus();
    fireEvent.change(input, { target: { value: "" } });
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(router.state.location.searchStr).toBe("");
    expect(await box()).toHaveFocus();
    // The library's own list is back, not the empty search prompt.
    expect(
      await screen.findByRole("link", { name: arts[0]?.title as string }),
    ).toBeInTheDocument();
  });

  it("clearing a scoped search keeps its space and focus (#1642)", async () => {
    const space = "SpEngNpQrSt2uVwX";
    const router = mountHosted(`/search?q=notes&space=${space}`);
    const input = await screen.findByRole("searchbox", {
      name: "Search in Engineering",
    });
    input.focus();
    fireEvent.change(input, { target: { value: "" } });
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(router.state.location.search).toEqual({ space });
    expect(
      await screen.findByRole("searchbox", { name: "Search in Engineering" }),
    ).toHaveFocus();
    expect(
      await screen.findByRole("heading", { name: "Engineering", level: 1 }),
    ).toBeVisible();
  });

  it("Backspace in an empty scoped results box leaves search unscoped and focused (#1642)", async () => {
    const router = mountHosted("/search?space=SpEngNpQrSt2uVwX");
    const input = await screen.findByRole("searchbox", {
      name: "Search in Engineering",
    });
    input.focus();
    fireEvent.keyDown(input, { key: "Backspace" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(router.state.location.searchStr).toBe("");
    expect(await box()).toHaveFocus();
    expect(
      screen.queryByRole("button", { name: "Search everywhere" }),
    ).not.toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { name: "Library", level: 1 }),
    ).toBeVisible();
  });

  it("debounced typing from /f/:folderId navigates to /search?q=...&folderId=... and clearing returns to the folder (#4223)", async () => {
    server.use(
      ...createHandlers({
        hosted: false,
        flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
      }),
    );
    const router = mount("/f/FldQ4Launch00001");
    const input = await screen.findByRole("searchbox", {
      name: "Search in Q4 Launch",
    });
    expect(screen.getAllByRole("searchbox")).toHaveLength(1);
    input.focus();
    fireEvent.change(input, { target: { value: "Meeting" } });
    await wait(300);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/search");
      expect(router.state.location.search).toMatchObject({
        q: "Meeting",
        folderId: "FldQ4Launch00001",
      });
    });
    expect(
      await screen.findByRole("link", { name: "Meeting notes" }),
    ).toBeVisible();

    fireEvent.change(input, { target: { value: "" } });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/f/FldQ4Launch00001"),
    );
    expect(
      await screen.findByRole("searchbox", { name: "Search in Q4 Launch" }),
    ).toHaveFocus();
  });

  it("folder scope chip supersedes space chip on /search and falls back to space on removal (#4223)", async () => {
    const space = "SpEngNpQrSt2uVwX";
    server.use(
      ...createHandlers({
        hosted: true,
        flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
      }),
    );
    const router = mount(
      `/search?q=Meeting&folderId=FldQ4Launch00001&space=${space}`,
    );
    const input = await screen.findByRole("searchbox", {
      name: "Search in Q4 Launch",
    });
    expect(input).toBeVisible();
    const chip = document.querySelector("[data-scope-chip]") as HTMLElement;
    expect(chip).toHaveAttribute("data-scope-kind", "folder");
    expect(chip).toHaveTextContent("in Q4 Launch");

    fireEvent.click(screen.getByRole("button", { name: "Search everywhere" }));
    await waitFor(() => {
      expect(router.state.location.searchStr).not.toContain("folderId=");
      expect(router.state.location.search).toMatchObject({
        q: "Meeting",
        space,
      });
    });
    await waitFor(() => {
      const nextChip = document.querySelector("[data-scope-chip]");
      expect(nextChip).toHaveAttribute("data-scope-kind", "space");
      expect(nextChip).toHaveTextContent("in Engineering");
    });
  });

  it("editing and submitting a folder-scoped query on /search preserves existing space param so removing folder chip falls back to space (#4223)", async () => {
    const space = "SpEngNpQrSt2uVwX";
    server.use(
      ...createHandlers({
        hosted: true,
        flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
      }),
    );
    const router = mount(
      `/search?q=Meeting&folderId=FldQ4Launch00001&space=${space}`,
    );
    const input = await screen.findByRole("searchbox", {
      name: "Search in Q4 Launch",
    });

    // Debounced edit preserves space alongside folderId.
    fireEvent.change(input, { target: { value: "Meetings" } });
    await wait(300);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/search");
      expect(router.state.location.search).toMatchObject({
        q: "Meetings",
        folderId: "FldQ4Launch00001",
        space,
      });
    });

    // Immediate Enter submit also preserves space alongside folderId.
    fireEvent.change(input, { target: { value: "Meeting notes" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({
        q: "Meeting notes",
        folderId: "FldQ4Launch00001",
        space,
      });
    });

    // Clicking × on the folder chip now cleanly falls back to searching the Space.
    fireEvent.click(screen.getByRole("button", { name: "Search everywhere" }));
    await waitFor(() => {
      expect(router.state.location.searchStr).not.toContain("folderId=");
      expect(router.state.location.search).toMatchObject({
        q: "Meeting notes",
        space,
      });
    });
    await waitFor(() => {
      const nextChip = document.querySelector("[data-scope-chip]");
      expect(nextChip).toHaveAttribute("data-scope-kind", "space");
      expect(nextChip).toHaveTextContent("in Engineering");
    });
  });

  it("clearing a search started from /f/:folderId?view=list preserves the folder route query params (#4223)", async () => {
    server.use(
      ...createHandlers({
        hosted: false,
        flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
      }),
    );
    const router = mount("/f/FldQ4Launch00001?view=list");
    const input = await screen.findByRole("searchbox", {
      name: "Search in Q4 Launch",
    });
    expect(router.state.location.search).toEqual({ view: "list" });

    input.focus();
    fireEvent.change(input, { target: { value: "Meeting" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/search");
      expect(router.state.location.search).toMatchObject({
        q: "Meeting",
        folderId: "FldQ4Launch00001",
      });
    });

    // Refining on /search keeps the saved folder query params intact.
    fireEvent.change(input, { target: { value: "Meeting notes" } });
    await wait(300);
    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({
        q: "Meeting notes",
        folderId: "FldQ4Launch00001",
      });
    });

    // Clearing returns to /f/FldQ4Launch00001?view=list with focus preserved.
    fireEvent.change(input, { target: { value: "" } });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/f/FldQ4Launch00001");
      expect(router.state.location.search).toEqual({ view: "list" });
      expect(router.state.location.searchStr).toBe("?view=list");
    });
    expect(
      await screen.findByRole("searchbox", { name: "Search in Q4 Launch" }),
    ).toHaveFocus();

    // Navigating to a different folder without query params does not leak view=list.
    await act(async () => {
      await router.navigate({
        to: "/f/$folderId",
        params: { folderId: "FldResearch00003" },
        search: {},
      } as never);
    });
    const otherInput = await screen.findByRole("searchbox", {
      name: "Search in Research Notes",
    });
    fireEvent.change(otherInput, { target: { value: "Notes" } });
    fireEvent.keyDown(otherInput, { key: "Enter" });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/search");
      expect(router.state.location.search).toMatchObject({
        q: "Notes",
        folderId: "FldResearch00003",
      });
    });
    fireEvent.change(otherInput, { target: { value: "" } });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/f/FldResearch00003");
      expect(router.state.location.searchStr).toBe("");
    });
  });

  it("submitting search on /f/:folderId before folder details finish loading still includes folderId and shows fallback chip (#4223)", async () => {
    let releaseFolder!: () => void;
    const folderGate = new Promise<void>((resolve) => {
      releaseFolder = resolve;
    });
    server.use(
      ...createHandlers({
        hosted: false,
        flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
      }),
    );
    server.use(
      http.get(`*${R.folder("FldQ4Launch00001")}`, async () => {
        await folderGate;
        return HttpResponse.json({
          id: "FldQ4Launch00001",
          spaceId: "usr_demo",
          parentId: null,
          name: "Q4 Launch",
          kind: "normal",
          depth: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          deletedAt: null,
          access: "owner",
          breadcrumb: [
            { id: "FldQ4Launch00001", name: "Q4 Launch", parentId: null },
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
    );

    try {
      const getCalls = calls("GET");
      const router = mount("/f/FldQ4Launch00001");
      const input = await screen.findByRole("searchbox", {
        name: "Search in Folder",
      });
      const chip = document.querySelector("[data-scope-chip]") as HTMLElement;
      expect(chip).toBeTruthy();
      expect(chip).toHaveAttribute("data-scope-kind", "folder");
      expect(chip).toHaveTextContent("in Folder");

      // Submit while folder details are still pending: must still pass folderId.
      fireEvent.change(input, { target: { value: "Meeting" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/search");
        expect(router.state.location.search).toMatchObject({
          q: "Meeting",
          folderId: "FldQ4Launch00001",
        });
      });
      const folderSearchCalls = () =>
        getCalls.filter((c) => c.path.endsWith("/search"));
      await waitFor(() =>
        expect(folderSearchCalls().length).toBeGreaterThan(0),
      );
      expect(
        folderSearchCalls().every(
          (c) => c.search.get("folderId") === "FldQ4Launch00001",
        ),
      ).toBe(true);

      // Once folder details resolve, the chip updates from fallback to the real folder name.
      releaseFolder();
      expect(
        await screen.findByRole("searchbox", { name: "Search in Q4 Launch" }),
      ).toBeVisible();
      expect(document.querySelector("[data-scope-chip]")).toHaveTextContent(
        "in Q4 Launch",
      );
    } finally {
      releaseFolder();
    }
  });
});
