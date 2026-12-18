// #4339: "Needs my answer" inside the Filter popover (Leo's pick: Option B,
// DoR 5Lw3HREA7YQTeYdD State 4) at the Library root, every folder depth and
// Search; `?asks=for_me` in the URL and on the request.
import type { ArtifactSummary } from "@oa/shared";
import { DEFAULT_RUNTIME_FLAGS, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { arts, calls, installHarness, mount, page, server } from "./harness";

installHarness();

const [first, second, ...rest] = arts as [
  ArtifactSummary,
  ArtifactSummary,
  ...ArtifactSummary[],
];
const waiting: ArtifactSummary = { ...first, asksForYou: 2 };

/** The Filter trigger, never the Filter chip of another control. */
const filterTrigger = () =>
  screen.getByRole("button", { name: /^Filter/ }) as HTMLButtonElement;

describe("Library root", () => {
  const serveList = () =>
    server.use(
      http.get(`*${R.artifacts}`, ({ request }) => {
        const asks = new URL(request.url).searchParams.get("asks");
        return page(asks === "for_me" ? [waiting] : [waiting, second], null);
      }),
    );

  it("toggles Needs my answer in the Filter popover: URL, request, badge, chip", async () => {
    serveList();
    const reqs = calls("GET");
    const router = mount("/");
    await screen.findByRole("link", { name: second.title });

    fireEvent.click(filterTrigger());
    const pop = await screen.findByLabelText("Filter Library");
    const attention = within(pop).getByText("Attention");
    expect(attention).toBeVisible();
    const toggle = within(pop).getByRole("button", { name: /Needs my answer/ });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    // The live count of shown pages waiting on me.
    expect(toggle.querySelector("[data-needs-count]")?.textContent).toBe("1");

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ asks: "for_me" }),
    );
    expect(reqs.some((u) => u.search.get("asks") === "for_me")).toBe(true);
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: second.title })).toBeNull(),
    );
    expect(
      document.querySelector(
        "[data-library-filter-trigger] [data-filter-count]",
      )?.textContent,
    ).toBe("1");
    expect(
      document
        .querySelector("[data-library-filter-trigger]")
        ?.classList.contains("libv2-btn-warn-soft"),
    ).toBe(true);
    // #4391: active pill renders INSIDE the filter popover, not as external chip strip.
    const pills = pop.querySelector("[data-popover-active-filters]");
    expect(pills).toHaveTextContent("Needs my answer");

    fireEvent.click(
      within(pop).getByRole("button", { name: "Remove Needs my answer" }),
    );
    await waitFor(() =>
      expect(router.state.location.search).not.toHaveProperty("asks"),
    );
    expect(
      await screen.findByRole("link", { name: second.title }),
    ).toBeVisible();
  });

  it("an old ?filter=needs_answer link reads as ?asks=for_me", async () => {
    serveList();
    const reqs = calls("GET");
    const router = mount("/?filter=needs_answer");
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ asks: "for_me" }),
    );
    await waitFor(() =>
      expect(reqs.some((u) => u.search.get("asks") === "for_me")).toBe(true),
    );
    expect(reqs.some((u) => u.search.has("filter"))).toBe(false);
  });

  it("shows the calm empty state with a one-click Clear filter", async () => {
    server.use(
      http.get(`*${R.artifacts}`, ({ request }) =>
        new URL(request.url).searchParams.get("asks") === "for_me"
          ? page([], null)
          : page([second], null),
      ),
    );
    const router = mount("/?asks=for_me");
    expect(
      await screen.findByRole("heading", {
        name: "Nothing needs your answer in Library",
      }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    await waitFor(() =>
      expect(router.state.location.search).not.toHaveProperty("asks"),
    );
    expect(
      await screen.findByRole("link", { name: second.title }),
    ).toBeVisible();
  });
});

describe("Folder view, every depth", () => {
  const TOP = "FldQ4Launch00001";
  const NESTED = "FldDesignSpecs02";
  const childrenOf = (
    onAsks: (id: string) => ArtifactSummary[],
    all: (id: string) => ArtifactSummary[],
  ) => {
    server.use(
      ...createHandlers({
        flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
      }),
    );
    server.use(
      http.get("*/api/v1/folders/:id/children", ({ request, params }) => {
        const id = String(params.id);
        const asks = new URL(request.url).searchParams.get("asks");
        return HttpResponse.json({
          folders: [],
          items: asks === "for_me" ? onAsks(id) : all(id),
          nextCursor: null,
        });
      }),
    );
  };

  it.each([
    ["a top-level folder", TOP, "Q4 Launch"],
    ["a nested folder", NESTED, "Design Specs"],
  ])("filters %s from its Filter popover", async (_l, id, name) => {
    childrenOf(
      () => [waiting],
      () => [waiting, second],
    );
    const reqs = calls("GET");
    const router = mount(`/f/${id}`);
    await screen.findByRole("heading", { level: 1, name });
    await screen.findByRole("link", { name: second.title });

    fireEvent.click(filterTrigger());
    const pop = await screen.findByLabelText("Filter folder");
    const toggle = within(pop).getByRole("button", { name: /Needs my answer/ });
    expect(toggle.querySelector("[data-needs-count]")?.textContent).toBe("1");
    fireEvent.click(toggle);

    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ asks: "for_me" }),
    );
    expect(
      reqs.some(
        (u) =>
          u.path === R.folderChildren(id) && u.search.get("asks") === "for_me",
      ),
    ).toBe(true);
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: second.title })).toBeNull(),
    );
    expect(
      document.querySelector(
        "[data-library-filter-trigger] [data-filter-count]",
      )?.textContent,
    ).toBe("1");
    // #4391: active pill renders INSIDE the filter popover, not as external chip strip.
    const pills = pop.querySelector("[data-popover-active-filters]");
    expect(pills).toHaveTextContent("Needs my answer");
    fireEvent.click(
      within(pop).getByRole("button", { name: "Remove Needs my answer" }),
    );
    await waitFor(() =>
      expect(router.state.location.search).not.toHaveProperty("asks"),
    );
  });

  it("shows the empty state when nothing in the folder waits on me, and clears in one click", async () => {
    childrenOf(
      () => [],
      () => [second],
    );
    const router = mount(`/f/${NESTED}?asks=for_me`);
    expect(
      await screen.findByRole("heading", {
        name: "Nothing needs your answer in Design Specs",
      }),
    ).toBeVisible();
    expect(screen.queryByText("This folder is empty")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    await waitFor(() =>
      expect(router.state.location.search).not.toHaveProperty("asks"),
    );
    expect(
      await screen.findByRole("link", { name: second.title }),
    ).toBeVisible();
  });

  it("has no Filter for a guest", async () => {
    childrenOf(
      () => [],
      () => [second],
    );
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role: "guest" },
          flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
        }),
      ),
    );
    mount(`/f/${TOP}`);
    await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
    expect(document.querySelector("[data-asks-filter-trigger]")).toBeNull();
  });
});

describe("Search", () => {
  it("filters search results from the Filter popover, composing with the query", async () => {
    server.use(
      http.get(`*${R.search}`, ({ request }) => {
        const asks = new URL(request.url).searchParams.get("asks");
        const hits = (asks === "for_me" ? [waiting] : [waiting, second]).map(
          (a) => ({ ...a, snippet: a.title }),
        );
        return page(hits, null);
      }),
    );
    const reqs = calls("GET");
    const router = mount("/search?q=plan");
    await screen.findAllByText(second.title);

    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    const toggle = await screen.findByRole("button", {
      name: /Needs my answer/,
    });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({
        q: "plan",
        asks: "for_me",
      }),
    );
    expect(
      reqs.some(
        (u) =>
          u.path === R.search &&
          u.search.get("asks") === "for_me" &&
          u.search.get("q") === "plan",
      ),
    ).toBe(true);
    await waitFor(() =>
      expect(screen.queryAllByText(second.title)).toHaveLength(0),
    );
    // The active chip, with its one-click remove.
    expect(
      screen.getByRole("button", { name: "Filter: Needs my answer" }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Remove Filter filter" }),
    );
    await waitFor(() =>
      expect(router.state.location.search).not.toHaveProperty("asks"),
    );
  });

  it("?asks=for_me alone is a search", async () => {
    server.use(
      http.get(`*${R.search}`, () =>
        page([{ ...waiting, snippet: waiting.title }], null),
      ),
    );
    const reqs = calls("GET");
    mount("/search?asks=for_me");
    await screen.findAllByText(waiting.title);
    expect(
      reqs.some(
        (u) => u.path === R.search && u.search.get("asks") === "for_me",
      ),
    ).toBe(true);
    expect(rest).toBeDefined();
  });
});
