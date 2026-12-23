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
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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

const changeSort = () => {
  fireEvent.click(screen.getByRole("button", { name: /^Sort:/ }));
  fireEvent.click($('[data-inbox-sort-option="unread"]'));
};

/** A Needs-you view whose whole page is `rows`, expanded to all matching. */
async function expandNeedsYou(
  rows: (n: number) => InboxSearchItem,
  path = "/inbox",
) {
  const world = setup({
    items: Array.from({ length: PAGE }, (_, i) => rows(i + 1)),
  });
  mount(path);
  await screen.findByText("Update number 1");
  fireEvent.click(header());
  fireEvent.click(
    await screen.findByRole("button", { name: /^Select all 147 / }),
  );
  return world;
}

const mention = (n: number) => ({
  ...request(n),
  kind: "mention" as const,
});
const ask = (n: number) => ({ ...request(n), kind: "ask" as const });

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

  it.each([
    ["all-matching", true],
    ["page", false],
  ])("resets a %s selection when the sort changes", async (_, all) => {
    setup();
    await (all ? expand() : selectPage());
    expect(bar()).not.toBeNull();
    changeSort();
    await waitFor(() => expect(bar()).toBeNull());
    expect(header()).not.toBeChecked();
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
      within(notice()).getByRole("button", { name: "Reopen as unread" }),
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

  it("discloses the 500 limit before acting, and only past it", async () => {
    setup({ total: 501 });
    await selectPage();
    fireEvent.click(
      await screen.findByRole("button", { name: /^Select all 501 / }),
    );
    const cap = "Only the newest 500 selected items will be processed.";
    expect(offer()).toHaveTextContent(cap);
    fireEvent.click(rowBox("u_2"));
    expect(offer()).not.toHaveTextContent(cap);
  });

  it("acts on 500, counts the rest and offers Select all again", async () => {
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const world = setup({
      total: 12540,
      holdBulk: () => held,
      reply: () => ({ updated: 500, remaining: 12040, updatedIds: ["u_1"] }),
    });
    await selectPage();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Select all 12,540 updates matching this view",
      }),
    );
    expect(count()).toHaveTextContent("All 12,540 selected");
    fireEvent.click(rowBox("u_2"));
    fireEvent.click(inBar("Done") as HTMLElement);
    expect(notice()).toHaveTextContent("Updating 500 items…");
    world.total = 12040;
    release();
    await waitFor(() =>
      expect(notice()).toHaveTextContent("500 updated · 12,040 not reached."),
    );
    expect(
      within(notice()).getByRole("button", { name: "Reopen as unread" }),
    ).toBeInTheDocument();
    fireEvent.click(
      within(notice()).getByRole("button", { name: "Select all again" }),
    );
    // The unticked row stays unticked.
    await waitFor(() => expect(count()).toHaveTextContent("12,039 selected"));
    expect(notice()).toBeNull();
    expect(world.bulk).toHaveLength(1);
  });

  it("points Mark read at the Unread filter instead", async () => {
    setup({ total: 700, reply: () => ({ updated: 500, remaining: 200 }) });
    await selectPage();
    fireEvent.click(
      await screen.findByRole("button", { name: /^Select all 700 / }),
    );
    fireEvent.click(inBar("Mark read") as HTMLElement);
    await waitFor(() =>
      expect(notice()).toHaveTextContent(
        "500 updated · 200 not reached. Filter by Unread to reach older updates.",
      ),
    );
    expect(
      within(notice()).queryByRole("button", { name: "Select all again" }),
    ).toBeNull();
    expect(
      within(notice()).queryByRole("button", { name: /Undo|Reopen/ }),
    ).toBeNull();
  });

  it("offers Select all again for Mark read on the Unread filter", async () => {
    setup({ total: 700, reply: () => ({ updated: 500, remaining: 200 }) });
    await selectPage("/inbox?scope=updates&q=is%3Aunread");
    fireEvent.click(
      await screen.findByRole("button", { name: /^Select all 700 / }),
    );
    fireEvent.click(inBar("Mark read") as HTMLElement);
    await waitFor(() =>
      expect(notice()).toHaveTextContent("500 updated · 200 not reached."),
    );
    expect(notice()).not.toHaveTextContent("Filter by Unread");
    expect(
      within(notice()).getByRole("button", { name: "Select all again" }),
    ).toBeInTheDocument();
  });

  const ids = Array.from({ length: 120 }, (_, i) => `u_${i + 1}`);
  const reopen = async () => {
    await expand();
    fireEvent.click(rowBox("u_2"));
    fireEvent.click(inBar("Done") as HTMLElement);
    await waitFor(() => expect(notice()).toHaveTextContent("120 updated"));
    expect(within(notice()).queryByRole("button", { name: "Undo" })).toBeNull();
    fireEvent.click(
      within(notice()).getByRole("button", { name: "Reopen as unread" }),
    );
  };

  it("reopens Done rows as unread in batches of 50", async () => {
    const world = setup({
      reply: (body) =>
        body.action === "done"
          ? { updated: 120, updatedIds: ids }
          : { updated: body.itemIds?.length ?? 0 },
    });
    await reopen();
    await waitFor(() => expect(world.bulk).toHaveLength(4));
    expect(
      world.bulk.slice(1).map((b) => [b.action, b.itemIds?.length]),
    ).toEqual([
      ["unread", 50],
      ["unread", 50],
      ["unread", 20],
    ]);
    await waitFor(() =>
      expect(notice()).toHaveTextContent("120 reopened as unread."),
    );
    await waitFor(() => expect(count()).toHaveTextContent("146 selected"));
  });

  it("reports the confirmed count when some rows are skipped", async () => {
    setup({
      reply: (body) =>
        body.action === "done"
          ? { updated: 120, updatedIds: ids }
          : { updated: (body.itemIds?.length ?? 0) - 1, skipped: 1 },
    });
    await reopen();
    await waitFor(() =>
      expect(notice()).toHaveTextContent("117 reopened as unread · 3 skipped."),
    );
  });

  it("reports what was reopened when a later batch is refused", async () => {
    let batch = 0;
    const world = setup({
      reply: (body) => {
        if (body.action === "done") return { updated: 120, updatedIds: ids };
        return batch++ === 0
          ? { updated: 50 }
          : { status: 403, code: "forbidden" };
      },
    });
    await reopen();
    await waitFor(() =>
      expect(notice()).toHaveTextContent(
        "50 reopened as unread. The rest could not be reopened.",
      ),
    );
    expect(world.bulk).toHaveLength(3);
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

  it("keeps the recovery notice when the restored total has drifted", async () => {
    const world = setup({
      reply: (body) =>
        body.action === "done"
          ? { updated: 2, updatedIds: ["u_1", "u_2"] }
          : { updated: 2 },
    });
    await expand();
    fireEvent.click(inBar("Done") as HTMLElement);
    await waitFor(() => expect(notice()).toHaveTextContent("2 updated"));
    world.total = 146;
    fireEvent.click(
      within(notice()).getByRole("button", { name: "Reopen as unread" }),
    );
    await waitFor(() => expect(world.bulk).toHaveLength(2));
    await waitFor(() => expect(lastClient.isFetching()).toBe(0));
    await waitFor(() => expect(bar()).toBeNull());
    expect(notice()).toHaveTextContent("2 reopened as unread.");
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

// What every match allows comes from the view, not from the 25 rows loaded.
describe("actions offered for every match", () => {
  const all = "/inbox?scope=all";

  // The server marks only updates Done, and Needs you holds none.
  it("offers Snooze and no Done on Needs you", async () => {
    const world = await expandNeedsYou(request);
    expect(inBar("Done")).toBeNull();
    expect(inBar("Snooze")).not.toBeNull();
    fireEvent.keyDown(window, { key: "e" });
    expect(world.bulk).toHaveLength(0);
    expect(count()).toHaveTextContent("All 147 selected");
  });

  it("offers Done across tabs even when the page is all asks", async () => {
    const world = await expandNeedsYou(ask, all);
    expect(inBar("Done")).not.toBeNull();
    fireEvent.keyDown(window, { key: "e" });
    await waitFor(() => expect(world.bulk).toHaveLength(1));
  });

  it("offers Snooze across tabs when the page is all mentions", async () => {
    await expandNeedsYou(mention, all);
    expect(inBar("Snooze")).not.toBeNull();
  });

  it.each(["type%3Aask", "type%3Arequest"])(
    "offers no Done for %s",
    async (q) => {
      const world = await expandNeedsYou(request, `${all}&q=${q}`);
      expect(inBar("Done")).toBeNull();
      expect(inBar("Snooze")).not.toBeNull();
      fireEvent.keyDown(window, { key: "e" });
      expect(world.bulk).toHaveLength(0);
    },
  );

  it("offers Done and no Snooze for mentions only", async () => {
    await expandNeedsYou(mention, `${all}&q=type%3Amention`);
    expect(inBar("Done")).not.toBeNull();
    expect(inBar("Snooze")).toBeNull();
    fireEvent.keyDown(window, { key: "h" });
    expect($("[data-inbox-snooze-menu]")).toBeNull();
  });

  it("offers no Snooze on Updates, whatever is loaded", async () => {
    setup({
      items: Array.from({ length: PAGE }, (_, i) =>
        update(i + 1, i === 0 ? { kind: "request" } : {}),
      ),
    });
    await expand();
    expect(inBar("Done")).not.toBeNull();
    expect(inBar("Snooze")).toBeNull();
  });

  it("still reads the rows themselves for a page selection", async () => {
    setup({
      items: Array.from({ length: PAGE }, (_, i) => ask(i + 1)),
      total: PAGE,
    });
    await selectPage("/inbox");
    expect(inBar("Done")).toBeNull();
    expect(inBar("Snooze")).not.toBeNull();
  });
});

describe("feedback stays in view on a phone", () => {
  it.each([
    ["pins", true],
    ["leaves", false],
  ])(
    "%s the notice when its place is offscreen (phone: %s)",
    async (_, phone) => {
      const watchers: ((e: { isIntersecting: boolean }[]) => void)[] = [];
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          constructor(cb: (e: { isIntersecting: boolean }[]) => void) {
            watchers.push(cb);
          }
          observe() {}
          disconnect() {}
          unobserve() {}
        },
      );
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: phone && query === "(max-width: 640px)",
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
      }));
      setup();
      await expand();
      fireEvent.click(inBar("Done") as HTMLElement);
      await waitFor(() => expect(notice()).toHaveTextContent("147 updated"));
      const offscreen = (isIntersecting: boolean) =>
        act(() => {
          for (const cb of watchers) cb([{ isIntersecting }]);
        });
      offscreen(false);
      expect($("[data-pinned]") !== null).toBe(phone);
      offscreen(true);
      expect($("[data-pinned]")).toBeNull();
    },
  );
});
