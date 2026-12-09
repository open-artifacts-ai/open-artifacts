import {
  INBOX_SEARCH_V2_FLAG,
  type Inbox,
  type InboxFacetsResponse,
  type InboxSearchItem,
  type InboxSearchResponse,
  parseInboxQuery,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

const LIVE_ASK_1: InboxSearchItem = {
  id: "ask:c_live_1",
  level: "needs_you",
  kind: "ask",
  urgency: "approval",
  waitingSince: new Date(Date.now() - 4 * 60_000).toISOString(),
  artifact: { id: "a_rel", title: "Release Checklist v0.42" },
  actor: {
    kind: "agent",
    name: "Manager",
    for: "Leo",
    me: false,
    linked: true,
    animal: { id: "jelly", color: 1 },
  },
  text: "Manager asks: Approve production deploy for v0.42.1?",
  href: "/a/a_rel?thread=t_rel",
  createdAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  readAt: null,
  scope: "needs_you",
  folder: { id: "fld_oa", name: "Open Artifacts" },
  snoozed: false,
  agentState: "live",
  agentHarness: "antigravity",
  liveBucket: "live",
  decision: {
    status: "open",
    threadId: "t_rel",
    commentId: "c_live_1",
    question: "Approve production deploy for v0.42.1?",
    answer: null,
    decidedByMe: false,
    changed: false,
  },
};

const LIVE_ASK_2: InboxSearchItem = {
  id: "ask:c_live_2",
  level: "needs_you",
  kind: "ask",
  urgency: "waiting",
  waitingSince: new Date(Date.now() - 12 * 60_000).toISOString(),
  artifact: { id: "a_lib", title: "Library Header Simplification" },
  actor: {
    kind: "agent",
    name: "Design",
    for: "Leo",
    me: false,
    linked: true,
    animal: { id: "rabbit", color: 3 },
  },
  text: "Design asks: Pick single Filter popover vs inline dropdowns?",
  href: "/a/a_lib?thread=t_lib",
  createdAt: new Date(Date.now() - 12 * 60_000).toISOString(),
  readAt: null,
  scope: "needs_you",
  folder: { id: "fld_oa", name: "Open Artifacts" },
  snoozed: false,
  agentState: "live",
  agentHarness: "antigravity",
  liveBucket: "live",
  decision: {
    status: "open",
    threadId: "t_lib",
    commentId: "c_live_2",
    question: "Pick single Filter popover vs inline dropdowns?",
    answer: null,
    decidedByMe: false,
    changed: false,
  },
};

const AWAY_ASK_1: InboxSearchItem = {
  id: "ask:c_away_1",
  level: "needs_you",
  kind: "ask",
  urgency: "plain",
  artifact: { id: "a_oauth", title: "OAuth store move (#1008)" },
  actor: {
    kind: "agent",
    name: "OA Prop5 Opus W",
    me: false,
    linked: true,
    animal: { id: "owl", color: 5 },
  },
  text: "OA Prop5 Opus W asks: Migrate legacy OAuth rows lazily?",
  href: "/a/a_oauth?thread=t_oauth_1",
  createdAt: new Date(Date.now() - 9 * 86_400_000).toISOString(),
  readAt: null,
  scope: "needs_you",
  folder: { id: "fld_infra", name: "Infra" },
  snoozed: false,
  agentState: "away",
  agentHarness: "claude-code",
  liveBucket: "away",
  decision: {
    status: "open",
    threadId: "t_oauth_1",
    commentId: "c_away_1",
    question: "Migrate legacy OAuth rows lazily?",
    answer: null,
    decidedByMe: false,
    changed: false,
  },
};

const AWAY_ASK_2: InboxSearchItem = {
  ...AWAY_ASK_1,
  id: "ask:c_away_2",
  text: "OA Prop5 Opus W asks: Keep fallback KV read for 1 release?",
  href: "/a/a_oauth?thread=t_oauth_2",
  decision: {
    status: "open",
    threadId: "t_oauth_2",
    commentId: "c_away_2",
    question: "Keep fallback KV read for 1 release?",
    answer: null,
    decidedByMe: false,
    changed: false,
  },
};

const MENTION_ITEM: InboxSearchItem = {
  id: "m_1",
  level: "needs_you",
  kind: "mention",
  artifact: { id: "a_edit", title: "Edit Any Artifact" },
  actor: { kind: "user", id: "u_sam", name: "Sam Rivera", me: false },
  text: "Sam Rivera mentioned you: Ready for Stage 1?",
  href: "/a/a_edit?thread=t_edit",
  createdAt: new Date(Date.now() - 25 * 60_000).toISOString(),
  readAt: null,
  scope: "needs_you",
  folder: { id: "fld_oa", name: "Open Artifacts" },
  snoozed: false,
  agentState: null,
  agentHarness: null,
  liveBucket: "live",
};

const LEGACY_INBOX: Inbox = {
  needsYou: [
    {
      id: "ask:c_legacy",
      level: "needs_you",
      kind: "ask",
      urgency: "plain",
      artifact: { id: "a_plan", title: "Release plan" },
      actor: { kind: "user", id: "u_sam", name: "Sam", me: false },
      text: "Sam asks: Legacy ask question?",
      href: "/a/a_plan?thread=t_old",
      createdAt: "2026-11-26T10:00:00.000Z",
      readAt: null,
    },
  ],
  later: [],
  updates: [],
  cursor: null,
  counts: { needsYou: 1, unreadUpdates: 0 },
};

function makeSearchResponse(
  url: URL,
  items: InboxSearchItem[],
  overrides?: Partial<InboxSearchResponse>,
): InboxSearchResponse {
  const q = url.searchParams.get("q") ?? "";
  const scope = (url.searchParams.get("scope") ??
    "needs_you") as InboxSearchResponse["scope"];
  const group = (url.searchParams.get("group") ??
    "date") as InboxSearchResponse["group"];
  const page = Number(url.searchParams.get("page") ?? "1") || 1;
  const pageSize = Number(url.searchParams.get("limit") ?? "25") || 25;
  const parsed = parseInboxQuery(q);

  const liveCount = items.filter((i) => i.liveBucket !== "away").length;
  const awayCount = items.filter((i) => i.liveBucket === "away").length;

  const groups =
    group === "page"
      ? [...new Set(items.map((i) => i.artifact?.id ?? "general"))].map(
          (artId) => {
            const grpItems = items.filter(
              (i) => (i.artifact?.id ?? "general") === artId,
            );
            const head = grpItems[0];
            if (!head) throw new Error("Expected non-empty group");
            return {
              key: artId,
              artifact: head.artifact,
              folder: head.folder,
              count: grpItems.length,
              totalInGroup: grpItems.length,
              latestAt: head.createdAt,
              items: grpItems,
            };
          },
        )
      : undefined;

  return {
    items,
    ...(groups ? { groups } : {}),
    total: overrides?.total ?? items.length,
    page,
    pageSize,
    hasMore: overrides?.hasMore ?? false,
    scope,
    group,
    parsed,
    ...(scope === "needs_you"
      ? {
          splitLiveAway: {
            enabled: true,
            staleDays: 7,
            liveCount,
            awayCount,
          },
        }
      : {}),
    ...overrides,
  };
}

function setupMock(opts?: {
  searchV2?: boolean;
  foldersEnabled?: boolean;
  onSearch?: (url: URL) => Response;
  onFacets?: (url: URL) => Response;
}) {
  const searchV2 = opts?.searchV2 ?? true;
  const foldersEnabled = opts?.foldersEnabled ?? false;
  const searchCalls: URL[] = [];
  const facetCalls: URL[] = [];

  server.use(
    http.get(`*${R.me}`, () => {
      const me = structuredClone(fixtures.me);
      me.flags[INBOX_SEARCH_V2_FLAG] = searchV2;
      me.flags["folders.enabled"] = foldersEnabled;
      me.inbox = { needsYou: 4, unreadUpdates: 2 };
      return HttpResponse.json(me);
    }),
    http.get(`*${R.meInbox}`, () => HttpResponse.json(LEGACY_INBOX)),
    http.get(`*${R.inboxSearch}`, ({ request }) => {
      const url = new URL(request.url);
      searchCalls.push(url);
      if (opts?.onSearch) return opts.onSearch(url);
      const q = url.searchParams.get("q") ?? "";
      const scope = url.searchParams.get("scope") ?? "needs_you";
      let items = [LIVE_ASK_1, LIVE_ASK_2, AWAY_ASK_1, AWAY_ASK_2];
      if (q.includes("agent:live")) {
        items = [LIVE_ASK_1, LIVE_ASK_2];
      } else if (q.includes("type:mention")) {
        items = [MENTION_ITEM];
      } else if (q.includes("is:approval")) {
        items = [LIVE_ASK_1];
      } else if (q.includes("is:snoozed")) {
        items = [{ ...LIVE_ASK_1, id: "ask:snoozed", snoozed: true }];
      } else if (q.includes("nonexistent")) {
        items = [];
      } else if (scope === "updates") {
        items = [
          {
            ...MENTION_ITEM,
            id: "u_1",
            scope: "updates",
            level: "update",
            kind: "reply",
            text: "Design published v2 mockups",
            liveBucket: undefined,
          },
        ];
      }
      return HttpResponse.json(makeSearchResponse(url, items));
    }),
    http.get(`*${R.inboxFacets}`, ({ request }) => {
      const url = new URL(request.url);
      facetCalls.push(url);
      if (opts?.onFacets) return opts.onFacets(url);
      const kind = (url.searchParams.get("kind") ??
        "from") as InboxFacetsResponse["kind"];
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const catalog: Record<
        InboxFacetsResponse["kind"],
        InboxFacetsResponse["facets"]
      > = {
        from: [
          { value: "Manager", label: "Manager", count: 3, actorKind: "agent" },
          { value: "Design", label: "Design", count: 2, actorKind: "agent" },
          {
            value: "Sam Rivera",
            label: "Sam Rivera",
            count: 1,
            actorKind: "user",
          },
        ],
        page: [
          {
            value: "OAuth store move (#1008)",
            label: "OAuth store move (#1008)",
            id: "a_oauth",
            count: 7,
          },
          {
            value: "Release Checklist v0.42",
            label: "Release Checklist v0.42",
            id: "a_rel",
            count: 2,
          },
        ],
        folder: [
          {
            value: "Open Artifacts",
            label: "Open Artifacts",
            id: "fld_oa",
            count: 5,
          },
          { value: "Infra", label: "Infra", id: "fld_infra", count: 2 },
        ],
      };
      const filtered = catalog[kind].filter(
        (f) => !q || f.label.toLowerCase().includes(q),
      );
      return HttpResponse.json({ kind, q, facets: filtered });
    }),
  );

  return { searchCalls, facetCalls };
}

describe("Searchable Inbox UI (#4145 Slice 3A)", () => {
  it("fails closed when inbox.search_v2 is OFF: renders legacy Inbox and makes zero search/facets calls", async () => {
    const { searchCalls, facetCalls } = setupMock({ searchV2: false });
    mount("/inbox");
    await screen.findByRole("tablist", { name: "Inbox views" });
    await screen.findByRole("link", { name: "Sam asks: Legacy ask question?" });
    expect(
      screen.queryByRole("combobox", { name: "Search inbox query" }),
    ).toBeNull();
    expect(searchCalls).toHaveLength(0);
    expect(facetCalls).toHaveLength(0);
  });

  it("renders Searchable Inbox when inbox.search_v2 is ON with live-vs-away fold and 1-click agent:live", async () => {
    const { searchCalls } = setupMock({ searchV2: true });
    const router = mount("/inbox");

    await screen.findByRole("combobox", { name: "Search inbox query" });
    await screen.findByRole("link", {
      name: "Approve production deploy for v0.42.1?",
    });

    // Away/stale (>7d) asks are folded by default.
    const awayToggle = screen.getByRole("button", {
      name: /Away or stale agents \(>7d\) · 2 items/,
    });
    expect(awayToggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("link", { name: "Migrate legacy OAuth rows lazily?" }),
    ).toBeNull();

    // Expanding reveals folded away items.
    fireEvent.click(awayToggle);
    expect(awayToggle).toHaveAttribute("aria-expanded", "true");
    await screen.findByRole("link", {
      name: "Migrate legacy OAuth rows lazily?",
    });

    // 1-click "Only live (agent:live)" filters immediately and syncs URL.
    fireEvent.click(
      screen.getByRole("button", { name: "Only live (agent:live)" }),
    );
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("agent%3Alive"),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Away or stale agents/ }),
      ).toBeNull(),
    );
    expect(
      searchCalls.some((u) => u.searchParams.get("q") === "agent:live"),
    ).toBe(true);
  });

  it("syncs URL params cleanly, falls back safely on invalid params, and resets page on filter change", async () => {
    const { searchCalls } = setupMock({ searchV2: true });
    const router = mount("/inbox?scope=bogus&group=invalid&page=-3");
    await screen.findByRole("combobox", { name: "Search inbox query" });
    await waitFor(() => expect(searchCalls.length).toBeGreaterThan(0));
    expect(searchCalls[0]?.searchParams.get("scope")).toBe("needs_you");
    expect(searchCalls[0]?.searchParams.get("group")).toBe("date");
    expect(searchCalls[0]?.searchParams.get("page")).toBe("1");

    // Click a built-in preset -> updates URL & highlights active preset.
    const rail = screen.getByRole("complementary", {
      name: "Inbox views and presets",
    });
    const blockingBtn = within(rail).getByRole("button", {
      name: "Blocking now",
    });
    fireEvent.click(blockingBtn);
    await waitFor(() =>
      expect(blockingBtn).toHaveAttribute("aria-pressed", "true"),
    );
    expect(router.state.location.searchStr).toContain(
      "q=type%3Aask+agent%3Alive",
    );

    // Token chips render and removing a token updates the query.
    const rmBtn = screen.getByRole("button", { name: "Remove type:ask" });
    fireEvent.click(rmBtn);
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("q=agent%3Alive"),
    );

    // Switching view resets query and sets scope.
    fireEvent.click(within(rail).getByRole("button", { name: /Updates/ }));
    await waitFor(() =>
      expect(router.state.location.searchStr).toBe("?scope=updates"),
    );
    await screen.findByRole("link", { name: /Design published v2 mockups/ });

    // Back navigation restores previous URL state.
    router.history.back();
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("q=agent%3Alive"),
    );
  });

  it("supports interactive qualifier & async facets autocomplete and respects folders.enabled", async () => {
    const { facetCalls } = setupMock({
      searchV2: true,
      foldersEnabled: false,
    });
    const router = mount("/inbox");
    const input = await screen.findByRole("combobox", {
      name: "Search inbox query",
    });

    fireEvent.focus(input);
    const listbox = await screen.findByRole("listbox", {
      name: "Search qualifier suggestions",
    });
    expect(within(listbox).getByText("is:")).toBeInTheDocument();
    expect(within(listbox).getByText("page:")).toBeInTheDocument();
    // folders.enabled is false -> folder: must NOT be suggested or queried.
    expect(within(listbox).queryByText("folder:")).toBeNull();
    expect(
      facetCalls.some((u) => u.searchParams.get("kind") === "folder"),
    ).toBe(false);

    // Typing `page:OAuth` triggers async page facets and inserts quoted page token.
    fireEvent.change(input, { target: { value: "page:OAuth" } });
    const pageOpt = await within(listbox).findByText(
      'page:"OAuth store move (#1008)"',
    );
    expect(pageOpt).toBeInTheDocument();
    expect(within(listbox).getByText("7 items")).toBeInTheDocument();

    // Keyboard Enter selects active option and updates URL.
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("OAuth"),
    );
  });

  it("shows folder: autocomplete and queries folder facets when folders.enabled is true", async () => {
    const { facetCalls } = setupMock({
      searchV2: true,
      foldersEnabled: true,
    });
    mount("/inbox");
    const input = await screen.findByRole("combobox", {
      name: "Search inbox query",
    });
    fireEvent.focus(input);
    const listbox = await screen.findByRole("listbox", {
      name: "Search qualifier suggestions",
    });
    expect(within(listbox).getByText("folder:")).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "folder:Inf" } });
    await within(listbox).findByText("folder:Infra");
    await waitFor(() =>
      expect(
        facetCalls.some(
          (u) =>
            u.searchParams.get("kind") === "folder" &&
            u.searchParams.get("q") === "Inf",
        ),
      ).toBe(true),
    );
  });

  it("toggles Group by Page with collapsible page cards, count badges, and Open page links", async () => {
    const router = mount("/inbox");
    setupMock({ searchV2: true });
    await screen.findByRole("combobox", { name: "Search inbox query" });

    const pageGroupBtn = screen.getByRole("button", { name: "Group: Page" });
    fireEvent.click(pageGroupBtn);
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("group=page"),
    );
    expect(pageGroupBtn).toHaveAttribute("aria-pressed", "true");

    const oauthSection = await screen.findByRole("region", {
      name: "OAuth store move (#1008)",
    });
    expect(within(oauthSection).getByText("2 items")).toBeInTheDocument();
    expect(
      within(oauthSection).getByRole("link", { name: "Open page" }),
    ).toHaveAttribute("href", "/a/a_oauth");

    // Collapse & expand the page group.
    const collapseBtn = within(oauthSection).getByRole("button", {
      name: /OAuth store move/,
    });
    expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(collapseBtn);
    expect(collapseBtn).toHaveAttribute("aria-expanded", "false");
    expect(
      within(oauthSection).queryByRole("link", {
        name: "Migrate legacy OAuth rows lazily?",
      }),
    ).toBeNull();
  });

  it("supports 25/page pagination controls and URL sync", async () => {
    const { searchCalls } = setupMock({
      searchV2: true,
      onSearch: (url) => {
        const page = Number(url.searchParams.get("page") ?? "1");
        const pageItems = Array.from(
          { length: page === 1 ? 25 : 10 },
          (_, i) => ({
            ...LIVE_ASK_1,
            id: `ask:p${page}_${i}`,
            decision: LIVE_ASK_1.decision
              ? {
                  ...LIVE_ASK_1.decision,
                  commentId: `c_p${page}_${i}`,
                  question: `Page ${page} item ${i + 1}`,
                }
              : undefined,
          }),
        );
        return HttpResponse.json(
          makeSearchResponse(url, pageItems, {
            total: 35,
            page,
            pageSize: 25,
            hasMore: page === 1,
          }),
        );
      },
    });
    const router = mount("/inbox");
    await screen.findByRole("link", { name: "Page 1 item 1" });
    expect(document.querySelector("[data-inbox-summary]")).toHaveTextContent(
      "Showing 1-25 of 35",
    );
    expect(
      screen.getByRole("button", { name: "Previous page" }),
    ).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("page=2"),
    );
    await screen.findByRole("link", { name: "Page 2 item 1" });
    expect(document.querySelector("[data-inbox-summary]")).toHaveTextContent(
      "Showing 26-35 of 35",
    );
    expect(searchCalls.some((u) => u.searchParams.get("page") === "2")).toBe(
      true,
    );
  });

  it("supports keyboard shortcuts (/, j/k, Enter, Escape) and ignores them while typing in inputs", async () => {
    setupMock({ searchV2: true });
    const router = mount("/inbox");
    const input = await screen.findByRole("combobox", {
      name: "Search inbox query",
    });
    await screen.findByRole("link", {
      name: "Approve production deploy for v0.42.1?",
    });

    // `/` focuses search and opens autocomplete.
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(input);
    expect(
      screen.getByRole("listbox", { name: "Search qualifier suggestions" }),
    ).toBeInTheDocument();

    // Typing `j` inside input does NOT move row focus.
    fireEvent.keyDown(input, { key: "j" });
    expect(document.querySelector('[data-focused="true"]')).toBeNull();

    // First Escape closes autocomplete, second Escape blurs input.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(
      screen.queryByRole("listbox", { name: "Search qualifier suggestions" }),
    ).toBeNull();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.activeElement).not.toBe(input);

    // `j` focuses first row, second `j` moves to second row, `k` moves back to first.
    fireEvent.keyDown(window, { key: "j" });
    expect(
      document.querySelector('[data-inbox-search-row="ask:c_live_1"]'),
    ).toHaveAttribute("data-focused", "true");
    fireEvent.keyDown(window, { key: "j" });
    expect(
      document.querySelector('[data-inbox-search-row="ask:c_live_2"]'),
    ).toHaveAttribute("data-focused", "true");
    fireEvent.keyDown(window, { key: "k" });
    expect(
      document.querySelector('[data-inbox-search-row="ask:c_live_1"]'),
    ).toHaveAttribute("data-focused", "true");

    // `Enter` opens the focused row's href.
    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/a/a_rel"),
    );
  });

  it("renders zero-search-matches with Clear filters and API error state with Try again", async () => {
    setupMock({ searchV2: true });
    const router = mount("/inbox?q=nonexistent");
    await screen.findByText(/No inbox items match/);
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(router.state.location.searchStr).toBe(""));
    await screen.findByRole("link", {
      name: "Approve production deploy for v0.42.1?",
    });

    // Error state + retry recovery.
    let fail = true;
    setupMock({
      searchV2: true,
      onSearch: (url) => {
        if (fail) {
          return HttpResponse.json(
            { error: { code: "internal", message: "boom" } },
            { status: 500 },
          );
        }
        return HttpResponse.json(makeSearchResponse(url, [LIVE_ASK_1]));
      },
    });
    mount("/inbox?scope=decisions");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't load Inbox.");
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await screen.findByRole("link", {
      name: "Approve production deploy for v0.42.1?",
    });
  });
});
