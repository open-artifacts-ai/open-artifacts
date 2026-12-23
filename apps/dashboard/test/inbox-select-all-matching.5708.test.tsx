// #5708 Slice 2, design of record 8XEtSP8EBb9fPXMf v1: Gmail-style "Select all
// matching" above the Inbox rows, on top of Slice 1's matchQuery API.
import {
  type InboxBulkBody,
  type InboxSearchItem,
  type InboxSearchResponse,
  parseInboxQuery,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installHarness, lastClient, mount, server } from "./harness";

installHarness();

const realMatchMedia = window.matchMedia;
afterEach(() => {
  window.matchMedia = realMatchMedia;
});

const PAGE = 25;

function update(n: number, extra?: Partial<InboxSearchItem>): InboxSearchItem {
  return {
    id: `u_${n}`,
    level: "update",
    kind: "comment",
    artifact: { id: `a_${n % 2}`, title: n % 2 ? "Roadmap" : "Atlas" },
    actor: { kind: "user", id: "u_sam", name: "Sam Rivera", me: false },
    text: `Update number ${n}`,
    href: `/a/a_${n % 2}?thread=t_${n}`,
    createdAt: new Date(Date.UTC(2026, 11, 1) - n * 60_000).toISOString(),
    readAt: null,
    scope: "updates",
    folder: null,
    snoozed: false,
    agentState: null,
    agentHarness: null,
    project: null,
    ...extra,
  };
}

const request = (n: number) =>
  update(n, {
    id: `r_${n}`,
    level: "needs_you",
    kind: "request",
    scope: "needs_you",
    liveBucket: "live",
  });

type Reply =
  | {
      status?: undefined;
      updated: number;
      skipped?: number;
      remaining?: number;
      updatedIds?: string[];
    }
  | { status: number; code: string }
  | "offline";

function setup(opts?: {
  items?: InboxSearchItem[];
  /** Rows the search matches; defaults to the items served. */
  total?: number;
  totalExact?: boolean;
  reply?: (body: InboxBulkBody) => Reply;
  holdBulk?: () => Promise<void> | undefined;
  holdCount?: () => Promise<void> | undefined;
}) {
  const world = {
    items: opts?.items ?? Array.from({ length: PAGE }, (_, i) => update(i + 1)),
    total: opts?.total ?? 147,
    searches: [] as URL[],
    bulk: [] as InboxBulkBody[],
  };
  server.use(
    http.get(`*${R.me}`, () => {
      const me = structuredClone(fixtures.me);
      me.inbox = { needsYou: 0, unreadUpdates: world.total };
      return HttpResponse.json(me);
    }),
    http.get(`*${R.inboxSearch}`, async ({ request: req }) => {
      const url = new URL(req.url);
      world.searches.push(url);
      const exact = url.searchParams.get("exactTotal") === "1";
      if (exact) await opts?.holdCount?.();
      const limit = Number(url.searchParams.get("limit") ?? PAGE);
      const page = Number(url.searchParams.get("page") ?? 1);
      const q = url.searchParams.get("q") ?? "";
      const scope = (url.searchParams.get("scope") ??
        "needs_you") as InboxSearchResponse["scope"];
      const group = (url.searchParams.get("group") ??
        "date") as InboxSearchResponse["group"];
      const items = world.items.slice(0, Math.min(limit, PAGE));
      const groups =
        group === "page"
          ? [...new Set(items.map((i) => i.artifact?.id ?? ""))].map((id) => {
              const rows = items.filter((i) => i.artifact?.id === id);
              const head = rows[0] as InboxSearchItem;
              return {
                key: id,
                artifact: head.artifact,
                folder: null,
                count: rows.length,
                totalInGroup: rows.length,
                latestAt: head.createdAt,
                items: rows,
              };
            })
          : undefined;
      const body: InboxSearchResponse = {
        items,
        ...(groups ? { groups } : {}),
        total: world.total,
        totalExact: opts?.totalExact ?? true,
        page,
        pageSize: limit,
        hasMore: page * limit < world.total,
        scope,
        group,
        sort: "newest",
        parsed: parseInboxQuery(q),
      };
      return HttpResponse.json(body);
    }),
    http.get(`*${R.inboxFacets}`, () =>
      HttpResponse.json({ kind: "from", q: "", facets: [] }),
    ),
    http.get(`*${R.inboxFilters}`, () => HttpResponse.json({ filters: [] })),
    http.post(`*${R.inboxBulk}`, async ({ request: req }) => {
      const body = (await req.json()) as InboxBulkBody;
      world.bulk.push(body);
      await opts?.holdBulk?.();
      const res = opts?.reply?.(body) ?? {
        updated: body.itemIds?.length ?? world.total,
        updatedIds: body.itemIds ?? world.items.map((i) => i.id),
      };
      if (res === "offline") return HttpResponse.error();
      if (res.status !== undefined) {
        return HttpResponse.json(
          { error: { code: res.code, message: "Server said no." } },
          { status: res.status },
        );
      }
      return HttpResponse.json({
        ok: true,
        action: body.action,
        updated: res.updated,
        affected: res.updated,
        skipped: res.skipped ?? 0,
        remaining: res.remaining ?? 0,
        ...(res.updatedIds ? { updatedIds: res.updatedIds } : {}),
      });
    }),
  );
  return world;
}

const $ = <T extends Element = HTMLElement>(sel: string) =>
  document.querySelector(sel) as unknown as T;
const offer = () => $("[data-inbox-match-banner]");
const bar = () => $("[data-inbox-bulk-bar]");
const count = () => $("[data-inbox-bulk-count]");
const notice = () => $("[data-inbox-bulk-notice]");
const header = () => $<HTMLInputElement>("[data-inbox-select-all]");
const rowBox = (id: string) => $(`[data-inbox-row-checkbox="${id}"]`);
const exactSearches = (w: { searches: URL[] }) =>
  w.searches.filter((u) => u.searchParams.get("exactTotal") === "1");
const inBar = (name: string | RegExp) =>
  within(bar()).queryByRole("button", { name });

async function selectPage(path = "/inbox?scope=updates") {
  const router = mount(path);
  await screen.findByText("Update number 1");
  fireEvent.click(header());
  return router;
}

async function expand(path?: string) {
  const router = await selectPage(path);
  fireEvent.click(
    await screen.findByRole("button", { name: /^Select all 147 / }),
  );
  return router;
}

describe("offering Select all matching", () => {
  it("offers the exact total once the whole page is ticked", async () => {
    const world = setup();
    mount("/inbox?scope=updates");
    await screen.findByText("Update number 1");
    expect(exactSearches(world)).toHaveLength(0);

    fireEvent.click(header());
    await screen.findByRole("button", {
      name: "Select all 147 updates matching this view",
    });
    expect(offer()).toHaveTextContent(
      "All 25 updates on this page are selected. Select all 147 updates matching this view",
    );
    expect(offer().textContent).not.toContain("—");
    expect(exactSearches(world)[0]?.searchParams.get("scope")).toBe("updates");
    expect(count()).toHaveTextContent("25 selected");
    // Page selections keep Mute source.
    expect(inBar("Mute source")).not.toBeNull();
  });

  it("does not offer it until every row on the page is ticked", async () => {
    const world = setup();
    mount("/inbox?scope=updates");
    await screen.findByText("Update number 1");
    fireEvent.click(rowBox("u_1"));
    expect(offer()).toBeNull();
    expect(exactSearches(world)).toHaveLength(0);
  });

  it("does not offer it when the page holds every match", async () => {
    setup({ total: PAGE });
    await selectPage();
    expect(bar()).not.toBeNull();
    expect(offer()).toBeNull();
  });

  it("does not offer it while the count is pending", async () => {
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const world = setup({ holdCount: () => held });
    await selectPage();
    await waitFor(() => expect(exactSearches(world)).toHaveLength(1));
    expect(offer()).toBeNull();
    release();
    await waitFor(() => expect(offer()).not.toBeNull());
  });

  it("does not offer a total the server can't call exact", async () => {
    const world = setup({ totalExact: false });
    await selectPage();
    await waitFor(() => expect(exactSearches(world)).toHaveLength(1));
    await waitFor(() => expect(lastClient.isFetching()).toBe(0));
    expect(offer()).toBeNull();
  });

  it("calls them results on a searched view", async () => {
    setup();
    await selectPage("/inbox?scope=updates&q=type%3Acomment");
    await screen.findByRole("button", {
      name: "Select all 147 results matching this view",
    });
  });
});

describe("all-matching mode", () => {
  it("says so, counts everything and hides Mute source and Withdraw", async () => {
    setup({
      items: Array.from({ length: PAGE }, (_, i) =>
        update(i + 1, i === 0 ? { canWithdraw: true, kind: "request" } : {}),
      ),
    });
    await expand();
    expect(offer()).toHaveTextContent(
      "All 147 updates matching this view are selected. Clear selection",
    );
    expect(count()).toHaveTextContent("All 147 selected");
    expect(inBar("Done")).not.toBeNull();
    expect(inBar("Mark read")).not.toBeNull();
    expect(inBar("Mute source")).toBeNull();
    expect(inBar(/Withdraw/)).toBeNull();

    fireEvent.click(
      within(offer()).getByRole("button", { name: "Clear selection" }),
    );
    expect(bar()).toBeNull();
    expect(offer()).toBeNull();
    expect(header()).not.toBeChecked();
    expect(header()).toHaveFocus();
  });

  it("tracks unticked rows by id and sends them as excludedIds", async () => {
    const world = setup();
    await expand();
    fireEvent.click(rowBox("u_2"));
    expect(count()).toHaveTextContent("146 selected");
    expect(count().textContent).not.toContain("All");
    expect(offer()).toHaveTextContent(
      "146 of 147 updates selected. 1 excluded. Clear selection",
    );
    expect(header().indeterminate).toBe(true);
    expect(inBar("Mute source")).toBeNull();

    fireEvent.click(rowBox("u_3"));
    fireEvent.click(rowBox("u_3"));
    fireEvent.click(inBar("Mark read") as HTMLElement);
    await waitFor(() => expect(world.bulk).toHaveLength(1));
    expect(world.bulk[0]).toEqual({
      action: "read",
      matchQuery: { q: "", scope: "updates" },
      excludedIds: ["u_2"],
    });
  });

  it("goes back to a page selection from the header once rows are excluded", async () => {
    setup();
    await expand();
    fireEvent.click(rowBox("u_2"));
    fireEvent.click(header());
    expect(count()).toHaveTextContent("25 selected");
    fireEvent.click(header());
    expect(bar()).toBeNull();
  });

  it("clears everything from the header when nothing is excluded", async () => {
    setup();
    await expand();
    expect(header()).toBeChecked();
    fireEvent.click(header());
    expect(bar()).toBeNull();
  });

  it("excludes a whole page group from its own checkbox", async () => {
    const world = setup();
    mount("/inbox?scope=updates&group=page");
    const roadmap = await screen.findByLabelText("Select all items in Roadmap");
    fireEvent.click(roadmap);
    fireEvent.click(screen.getByLabelText("Select all items in Atlas"));
    fireEvent.click(
      await screen.findByRole("button", { name: /^Select all 147 / }),
    );
    fireEvent.click(roadmap);
    expect(count()).toHaveTextContent("134 selected");
    fireEvent.click(inBar("Done") as HTMLElement);
    await waitFor(() => expect(world.bulk).toHaveLength(1));
    expect(world.bulk[0]).toMatchObject({
      excludedIds: expect.arrayContaining(["u_1", "u_25"]),
    });
    expect(
      (world.bulk[0] as { excludedIds: string[] }).excludedIds,
    ).toHaveLength(13);
  });

  it("keeps exclusions across pages", async () => {
    const world = setup();
    await expand();
    fireEvent.click(rowBox("u_2"));
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() =>
      expect(
        world.searches.some((u) => u.searchParams.get("page") === "2"),
      ).toBe(true),
    );
    await waitFor(() => expect(count()).toHaveTextContent("146 selected"));
  });

  it("resets when the tab changes", async () => {
    setup();
    await expand();
    fireEvent.click(screen.getByRole("tab", { name: /Needs you/ }));
    await waitFor(() => expect(bar()).toBeNull());
    expect(offer()).toBeNull();
  });

  it("resets as soon as the search text changes", async () => {
    setup();
    await expand();
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "atlas" },
    });
    await waitFor(() => expect(offer()).toBeNull());
  });

  it("resets when the matching set changes under it", async () => {
    const world = setup();
    await expand();
    world.total = 150;
    await lastClient.invalidateQueries({ queryKey: ["inbox-search"] });
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("runs the keyboard Done against every match", async () => {
    const world = setup();
    await expand();
    fireEvent.keyDown(window, { key: "e" });
    await waitFor(() => expect(world.bulk).toHaveLength(1));
    expect(world.bulk[0]).toEqual({
      action: "done",
      matchQuery: { q: "", scope: "updates" },
    });
  });

  it("puts the message under the bar inside the phone's fixed bar", async () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 640px)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }));
    setup();
    await selectPage();
    await waitFor(() => expect(offer()).not.toBeNull());
    expect(bar()).toContainElement(offer());
  });
});

describe("acting on every match", () => {
  it("shows progress and removes loaded rows at once, then reports the count", async () => {
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const world = setup({
      holdBulk: () => held,
      reply: () => ({ updated: 147, updatedIds: ["u_1", "u_2"] }),
    });
    await expand();
    fireEvent.click(inBar("Done") as HTMLElement);
    expect(notice()).toHaveTextContent("Updating 147 items…");
    expect(bar()).toBeNull();
    await waitFor(() =>
      expect(screen.queryByText("Update number 1")).toBeNull(),
    );
    expect(header()).toBeDisabled();

    world.items = [update(30)];
    world.total = 0;
    release();
    await waitFor(() => expect(notice()).toHaveTextContent("147 updated"));
    expect(
      within(notice()).getByRole("button", { name: "Undo" }),
    ).toBeInTheDocument();
  });

  it("reports skipped rows", async () => {
    setup({ reply: () => ({ updated: 145, skipped: 2 }) });
    await expand();
    fireEvent.click(inBar("Mark read") as HTMLElement);
    await waitFor(() =>
      expect(notice()).toHaveTextContent("145 updated · 2 skipped"),
    );
  });

  it("says how many are left past the server's per-action limit", async () => {
    setup({
      total: 12540,
      reply: () => ({
        updated: 500,
        remaining: 12040,
        updatedIds: ["u_1"],
      }),
    });
    await selectPage();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Select all 12,540 updates matching this view",
      }),
    );
    expect(count()).toHaveTextContent("All 12,540 selected");
    fireEvent.click(inBar("Done") as HTMLElement);
    await waitFor(() =>
      expect(notice()).toHaveTextContent(
        "500 updated · 12,040 not reached. One action covers 500 items. Select all again for the rest.",
      ),
    );
  });

  it("does not promise a second pass for Mark read", async () => {
    setup({
      total: 700,
      reply: () => ({ updated: 500, remaining: 200 }),
    });
    await selectPage();
    fireEvent.click(
      await screen.findByRole("button", { name: /^Select all 700 / }),
    );
    fireEvent.click(inBar("Mark read") as HTMLElement);
    await waitFor(() =>
      expect(notice()).toHaveTextContent(
        "500 updated · 200 not reached. One action covers the newest 500 items.",
      ),
    );
    expect(notice().textContent).not.toContain("again");
    expect(within(notice()).queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("undoes Done in batches of 50 and restores the selection", async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `u_${i + 1}`);
    const world = setup({
      reply: (body) =>
        body.action === "done"
          ? { updated: 120, updatedIds: ids }
          : { updated: body.itemIds?.length ?? 0 },
    });
    await expand();
    fireEvent.click(rowBox("u_2"));
    fireEvent.click(inBar("Done") as HTMLElement);
    await waitFor(() => expect(notice()).toHaveTextContent("120 updated"));
    fireEvent.click(within(notice()).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(world.bulk).toHaveLength(4));
    expect(
      world.bulk.slice(1).map((b) => [b.action, b.itemIds?.length]),
    ).toEqual([
      ["unread", 50],
      ["unread", 50],
      ["unread", 20],
    ]);
    await waitFor(() => expect(notice()).toHaveTextContent("Changes undone."));
    await waitFor(() => expect(count()).toHaveTextContent("146 selected"));
  });

  it("snoozes every match and undoes with unsnooze", async () => {
    const world = setup({
      items: Array.from({ length: PAGE }, (_, i) => request(i + 1)),
      reply: (body) =>
        body.action === "snooze"
          ? { updated: 147, updatedIds: ["r_1", "r_2"] }
          : { updated: 2 },
    });
    mount("/inbox");
    await screen.findByText("Update number 1");
    fireEvent.click(header());
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Select all 147 items matching this view",
      }),
    );
    fireEvent.click(inBar("Snooze") as HTMLElement);
    fireEvent.click($('[data-inbox-snooze-option="tomorrow"]'));
    await waitFor(() => expect(world.bulk).toHaveLength(1));
    expect(world.bulk[0]).toMatchObject({
      action: "snooze",
      until: "tomorrow",
      matchQuery: { q: "", scope: "needs_you" },
    });
    expect(world.bulk[0]).not.toHaveProperty("itemIds");
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(world.bulk).toHaveLength(2));
    expect(world.bulk[1]).toEqual({
      action: "unsnooze",
      itemIds: ["r_1", "r_2"],
    });
  });

  it("marks done rows unread again from the Done view", async () => {
    const world = setup({
      items: Array.from({ length: PAGE }, (_, i) =>
        update(i + 1, { doneAt: "2026-11-30T00:00:00.000Z" }),
      ),
    });
    await expand("/inbox?scope=updates&q=is%3Adone");
    fireEvent.click(inBar("Mark unread") as HTMLElement);
    await waitFor(() => expect(world.bulk).toHaveLength(1));
    expect(world.bulk[0]).toEqual({
      action: "unread",
      matchQuery: { q: "is:done", scope: "updates" },
    });
  });

  it("restores the selection when the server refuses", async () => {
    setup({ reply: () => ({ status: 403, code: "forbidden" }) });
    await expand();
    fireEvent.click(rowBox("u_2"));
    fireEvent.click(inBar("Done") as HTMLElement);
    await waitFor(() =>
      expect(notice()).toHaveTextContent(
        "Couldn’t apply changes. Your selection is restored.",
      ),
    );
    expect(count()).toHaveTextContent("146 selected");
    expect(screen.getByText("Update number 1")).toBeInTheDocument();
  });

  it("names the limit when the server rate limits", async () => {
    setup({ reply: () => ({ status: 429, code: "rate_limited" }) });
    await expand();
    fireEvent.click(inBar("Done") as HTMLElement);
    await waitFor(() => expect(count()).not.toBeNull());
    await waitFor(() =>
      expect(notice()).toHaveTextContent(
        "Server said no. Your selection is restored.",
      ),
    );
  });

  it.each([
    ["the response is lost", "offline" as const],
    ["the server fails", { status: 500, code: "internal" }],
  ])("asks for a refresh before anything else when %s", async (_, reply) => {
    const world = setup({ reply: () => reply });
    await expand();
    fireEvent.click(inBar("Done") as HTMLElement);
    await waitFor(() => expect(notice()).toHaveTextContent("Status unknown."));
    expect(bar()).toBeNull();
    expect(header()).toBeDisabled();
    expect(rowBox("u_1")).toBeDisabled();
    fireEvent.keyDown(window, { key: "e" });
    expect(world.bulk).toHaveLength(1);

    fireEvent.click(
      within(notice()).getByRole("button", { name: "Refresh Inbox" }),
    );
    await waitFor(() => expect(header()).not.toBeDisabled());
    expect(notice()).toBeNull();
    expect(world.bulk).toHaveLength(1);
  });
});
