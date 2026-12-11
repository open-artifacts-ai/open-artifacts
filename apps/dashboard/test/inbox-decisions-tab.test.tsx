// #4358: Inbox > Decisions (design of record fLCuN8YEirGdSwqj). The left-rail
// Decisions page folded into a third Inbox tab powered by inbox.search_v2.
import {
  INBOX_SEARCH_V2_FLAG,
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
import {
  applyDecisionPill,
  decisionPillOf,
  legacyDecisionsSearch,
  toInboxUrlSearch,
} from "../src/inbox/searchModel";
import { installHarness, mount, server } from "./harness";

installHarness();

const iso = (minsAgo: number) =>
  new Date(Date.now() - minsAgo * 60_000).toISOString();

const OPEN: InboxSearchItem = {
  id: "ask:c_open",
  level: "needs_you",
  kind: "ask",
  urgency: "plain",
  artifact: { id: "a_att", title: "Document Attachments" },
  actor: { kind: "agent", name: "Product", for: "Leo", me: false },
  text: "Product asks: Where should attachments live?",
  href: "/a/a_att?thread=t_open",
  createdAt: iso(18),
  readAt: null,
  scope: "decisions",
  folder: null,
  snoozed: false,
  agentState: null,
  agentHarness: null,
  decision: {
    status: "open",
    threadId: "t_open",
    commentId: "c_open",
    question: "Where should attachments live?",
    answer: null,
    decidedByMe: false,
    changed: false,
  },
};

const CHANGED: InboxSearchItem = {
  ...OPEN,
  id: "dec:a_set:c_changed",
  level: "update",
  kind: "decision",
  artifact: { id: "a_set", title: "Settings > Experimental" },
  actor: { kind: "user", id: "u_me", name: "Leo", me: true },
  href: "/a/a_set?thread=t_changed",
  createdAt: iso(180),
  decision: {
    status: "decided",
    threadId: "t_changed",
    commentId: "c_changed",
    question: "Tab name for experimental toggles?",
    answer: "Experimental",
    decidedByMe: true,
    changed: true,
    was: { optionId: "labs", label: "Labs", at: "2026-12-09T10:00:00.000Z" },
  },
};

const OWN_WORDS: InboxSearchItem = {
  ...CHANGED,
  id: "dec:a_spec:c_own",
  artifact: { id: "a_spec", title: "Global Decisions Spec" },
  href: "/a/a_spec?thread=t_own",
  createdAt: iso(300),
  decision: {
    status: "decided",
    threadId: "t_own",
    commentId: "c_own",
    question: "Keep Decisions in the left nav?",
    answer: "Fold into Inbox",
    ownWords: true,
    decidedByMe: true,
    changed: false,
  },
};

const BY_OTHER: InboxSearchItem = {
  ...OWN_WORDS,
  id: "dec:a_pick:c_mgr",
  actor: { kind: "agent", name: "Manager", me: false },
  href: "/a/a_pick?thread=t_mgr",
  decision: {
    status: "decided",
    threadId: "t_mgr",
    commentId: "c_mgr",
    question: "Staging gate before merge?",
    answer: "Merge on review",
    decidedByMe: false,
    changed: false,
  },
};

const ALL = [OPEN, CHANGED, OWN_WORDS, BY_OTHER];

function respond(
  url: URL,
  items: InboxSearchItem[],
  over: Partial<InboxSearchResponse> = {},
): InboxSearchResponse {
  const q = url.searchParams.get("q") ?? "";
  return {
    items,
    total: items.length,
    page: Number(url.searchParams.get("page") ?? "1"),
    pageSize: Number(url.searchParams.get("limit") ?? "20"),
    hasMore: false,
    scope: "decisions",
    group: "date",
    parsed: parseInboxQuery(q),
    ...over,
  };
}

/** Server stand-in for scope=decisions: filters by is:, page: and text. */
function filterDecisions(q: string): InboxSearchItem[] {
  const parsed = parseInboxQuery(q);
  return ALL.filter((it) => {
    for (const tok of parsed.tokens) {
      if (tok.kind === "qualifier" && tok.qualifier === "is") {
        if (tok.value === "open" && it.decision?.status !== "open")
          return false;
        if (tok.value === "decided" && it.decision?.status !== "decided")
          return false;
        if (tok.value === "changed" && !it.decision?.changed) return false;
      } else if (tok.kind === "qualifier" && tok.qualifier === "page") {
        if (!it.artifact?.title.toLowerCase().includes(tok.value.toLowerCase()))
          return false;
      } else if (tok.kind === "text") {
        const hay =
          `${it.decision?.question} ${it.decision?.answer ?? ""}`.toLowerCase();
        if (!hay.includes(tok.value.toLowerCase())) return false;
      }
    }
    return true;
  });
}

function setup(opts?: {
  onSearch?: (url: URL) => Response | undefined;
  onFacets?: (url: URL) => Response | undefined;
}) {
  const searchCalls: URL[] = [];
  const facetCalls: URL[] = [];
  server.use(
    http.get(`*${R.me}`, () => {
      const me = structuredClone(fixtures.me);
      me.flags[INBOX_SEARCH_V2_FLAG] = true;
      me.flags["folders.enabled"] = true;
      me.inbox = { needsYou: 4, unreadUpdates: 6 };
      return HttpResponse.json(me);
    }),
    http.get(`*${R.inboxFilters}`, () => HttpResponse.json({ filters: [] })),
    http.get(`*${R.inboxSearch}`, ({ request }) => {
      const url = new URL(request.url);
      searchCalls.push(url);
      const custom = opts?.onSearch?.(url);
      if (custom) return custom;
      const q = url.searchParams.get("q") ?? "";
      const scope = url.searchParams.get("scope");
      const items = scope === "decisions" ? filterDecisions(q) : [];
      return HttpResponse.json(respond(url, items));
    }),
    http.get(`*${R.inboxFacets}`, ({ request }) => {
      const url = new URL(request.url);
      facetCalls.push(url);
      const custom = opts?.onFacets?.(url);
      if (custom) return custom;
      const kind = url.searchParams.get("kind") as InboxFacetsResponse["kind"];
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      if (kind === "from") {
        return HttpResponse.json({
          kind,
          q,
          facets: [{ value: "Product", label: "Product", count: 3 }],
        });
      }
      const pages: InboxFacetsResponse["facets"] = [
        {
          value: "Document Attachments",
          label: "Document Attachments",
          id: "a_att",
          count: 4,
          folder: "Design Reviews",
          latestAt: iso(120),
        },
        {
          value: "Docs Loading State",
          label: "Docs Loading State",
          id: "a_docs",
          count: 1,
          folder: null,
          latestAt: iso(60 * 72),
        },
      ];
      return HttpResponse.json({
        kind,
        q,
        facets: pages.filter((f) => f.label.toLowerCase().includes(q)),
        indexed: 1240,
      });
    }),
  );
  return { searchCalls, facetCalls };
}

const listCalls = (calls: URL[]) =>
  calls.filter(
    (u) =>
      u.searchParams.get("scope") === "decisions" &&
      u.searchParams.get("limit") === "20",
  );

const tablist = () => screen.getByRole("tablist", { name: "Inbox views" });

describe("Inbox > Decisions tab (#4358)", () => {
  it("renders the third tab with the open-ask badge, status pills with counts, and DoR rows", async () => {
    const { searchCalls } = setup();
    mount("/inbox?tab=decisions");

    const list = await screen.findByRole("list", { name: "Decisions" });
    const tabs = within(tablist()).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent?.replace(/\d+/g, ""))).toEqual([
      "Needs you",
      "Updates",
      "Decisions",
    ]);
    const decisionsTab = within(tablist()).getByRole("tab", {
      name: /Decisions/,
    });
    expect(decisionsTab).toHaveAttribute("aria-selected", "true");
    // Badge = open asks waiting on you (is:open on scope=decisions), gold.
    await waitFor(() => expect(decisionsTab).toHaveTextContent("Decisions1"));
    expect(decisionsTab.querySelector(".oa-ib-tab-badge.gold")).not.toBeNull();
    expect(
      within(tablist()).getByRole("tab", { name: /Needs you/ }),
    ).toHaveTextContent("4");

    // Server list call: inbox.search_v2 with scope=decisions, 20 per page.
    const first = listCalls(searchCalls)[0];
    expect(first?.searchParams.get("q")).toBeNull();
    expect(first?.searchParams.get("page")).toBe("1");

    // Pills with server counts; All pressed.
    const pills = screen.getByRole("group", { name: "Decision filter" });
    await waitFor(() =>
      expect(
        within(pills).getByRole("button", { name: /^All/ }),
      ).toHaveTextContent("All4"),
    );
    expect(within(pills).getByRole("button", { name: /^All/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      within(pills).getByRole("button", { name: /Open asks/ }),
    ).toHaveTextContent("1");
    expect(
      within(pills).getByRole("button", { name: /Decided by me/ }),
    ).toHaveTextContent("3");
    expect(
      within(pills).getByRole("button", { name: /Changed/ }),
    ).toHaveTextContent("1");
    expect(
      document.querySelector("[data-decisions-summary]"),
    ).toHaveTextContent("Showing 1-4 of 4");

    // Rows: open ask with gold bar + Waiting on you + Asked by.
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(4);
    const open = rows[0] as HTMLElement;
    expect(open).toHaveClass("is-open");
    expect(open).toHaveTextContent("Waiting on you");
    expect(open).toHaveTextContent("Asked by Product for Leo");
    expect(within(open).getByRole("link")).toHaveAttribute(
      "href",
      "/a/a_att?thread=t_open",
    );

    // Changed decision: answer, purple Changed badge, Was: audit trail.
    const changed = rows[1] as HTMLElement;
    expect(changed).not.toHaveClass("is-open");
    expect(changed).toHaveTextContent("✓ Experimental");
    expect(changed.querySelector("[data-decision-changed]")).toHaveTextContent(
      "Changed",
    );
    expect(changed.querySelector("[data-decision-was]")).toHaveTextContent(
      /^Was: Labs, /,
    );
    expect(changed).toHaveTextContent("You decided");

    expect(rows[2]).toHaveTextContent("Own words");
    expect(rows[3]).toHaveTextContent("Manager decided");

    // Pager: everything fits, no Show more.
    expect(document.querySelector("[data-decisions-pager]")).toHaveTextContent(
      "Showing all 4 decisions",
    );
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("pills and is: tokens stay in sync both ways, and the URL is /inbox?tab=decisions&q=…", async () => {
    const { searchCalls } = setup();
    const router = mount("/inbox?tab=decisions");
    await screen.findByRole("list", { name: "Decisions" });
    const pills = screen.getByRole("group", { name: "Decision filter" });

    fireEvent.click(within(pills).getByRole("button", { name: /Changed/ }));
    await waitFor(() =>
      expect(router.state.location.search).toEqual({
        tab: "decisions",
        q: "is:changed",
      }),
    );
    expect(
      within(pills).getByRole("button", { name: /Changed/ }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      document.querySelector('[data-decisions-token="is:changed"]'),
    ).not.toBeNull();
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Decisions" })).getAllByRole(
          "listitem",
        ),
      ).toHaveLength(1),
    );
    expect(
      listCalls(searchCalls).some(
        (u) => u.searchParams.get("q") === "is:changed",
      ),
    ).toBe(true);
    expect(
      document.querySelector("[data-decisions-summary]"),
    ).toHaveTextContent("1 match");

    // Another pill swaps the status token, keeping the rest.
    await router.navigate({
      to: "/inbox",
      search: { tab: "decisions", q: "is:changed queue" } as never,
    });
    fireEvent.click(within(pills).getByRole("button", { name: /Open asks/ }));
    await waitFor(() =>
      expect(router.state.location.search).toEqual({
        tab: "decisions",
        q: "is:open queue",
      }),
    );

    // Removing the is: token returns the pills to All.
    fireEvent.click(screen.getByRole("button", { name: "Remove is:open" }));
    await waitFor(() =>
      expect(router.state.location.search).toEqual({
        tab: "decisions",
        q: "queue",
      }),
    );
    expect(within(pills).getByRole("button", { name: /^All/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("page: autocomplete fetches live page facets and applies a page: token", async () => {
    const { facetCalls } = setup();
    const router = mount("/inbox?tab=decisions");
    await screen.findByRole("list", { name: "Decisions" });
    const input = screen.getByRole("combobox", { name: "Search decisions" });

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "page:doc" } });
    const pop = await screen.findByRole("listbox", { name: "Matching pages" });
    await waitFor(() =>
      expect(
        facetCalls.some(
          (u) =>
            u.searchParams.get("kind") === "page" &&
            u.searchParams.get("scope") === "decisions" &&
            u.searchParams.get("q") === "doc",
        ),
      ).toBe(true),
    );
    const ac = document.querySelector("[data-decisions-autocomplete]");
    expect(ac).toHaveTextContent(
      "Matching pages (server-fetched · 1,240 artifacts indexed)",
    );
    expect(ac).toHaveTextContent("page:doc");
    const first = await within(pop).findByRole("option", {
      name: /Document Attachments/,
    });
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(first.querySelector("mark")).toHaveTextContent("Doc");
    expect(first).toHaveTextContent("Design Reviews · updated 2 h ago");
    expect(first).toHaveTextContent("4 decisions");
    expect(
      within(pop).getByRole("option", { name: /Docs Loading State/ }),
    ).toHaveTextContent("1 decision");

    // Keyboard: ArrowDown selects the next page, Enter applies it.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(
      within(pop).getByRole("option", { name: /Docs Loading State/ }),
    ).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(router.state.location.search).toEqual({
        tab: "decisions",
        q: 'page:"Document Attachments"',
      }),
    );
    const token = document.querySelector(
      '[data-decisions-token="page:\\"Document Attachments\\""]',
    );
    expect(token).not.toBeNull();
    expect(token?.querySelector(".oa-ibd-token-key")).toHaveTextContent(
      "page:",
    );
    expect(token?.querySelector(".oa-ibd-token-val")).toHaveTextContent(
      '"Document Attachments"',
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Decisions" })).getAllByRole(
          "listitem",
        ),
      ).toHaveLength(1),
    );
  });

  it("the autocomplete's qualifier chips add is: and from: tokens", async () => {
    setup();
    const router = mount("/inbox?tab=decisions");
    await screen.findByRole("list", { name: "Decisions" });
    const input = screen.getByRole("combobox", { name: "Search decisions" });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "page:" } });
    await screen.findByRole("listbox", { name: "Matching pages" });

    fireEvent.click(
      document.querySelector(
        '[data-decisions-qualifier="is:decided"]',
      ) as Element,
    );
    await waitFor(() =>
      expect(router.state.location.search).toEqual({
        tab: "decisions",
        q: "is:decided",
      }),
    );
    expect(
      screen.getByRole("button", { name: /Decided by me/ }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(input).toHaveValue("");

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "page:x" } });
    const fromChip = await waitFor(() => {
      const el = document.querySelector(
        '[data-decisions-qualifier="from:Product"]',
      );
      expect(el).not.toBeNull();
      return el as Element;
    });
    fireEvent.click(fromChip);
    await waitFor(() =>
      expect(router.state.location.search).toEqual({
        tab: "decisions",
        q: "is:decided from:Product",
      }),
    );
  });

  it("typed from:, folder: and date qualifiers become tokens and reach the server", async () => {
    const { searchCalls } = setup();
    const router = mount("/inbox?tab=decisions");
    await screen.findByRole("list", { name: "Decisions" });
    const input = screen.getByRole("combobox", { name: "Search decisions" });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "from:me " } });
    fireEvent.change(input, { target: { value: "folder:none " } });
    fireEvent.change(input, { target: { value: "after:7d queue" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(router.state.location.search).toEqual({
        tab: "decisions",
        q: "from:me folder:none after:7d queue",
      }),
    );
    for (const t of ["from:me", "folder:none", "after:7d"]) {
      expect(
        document.querySelector(`[data-decisions-token="${t}"]`),
      ).not.toBeNull();
    }
    expect(input).toHaveValue("queue");
    await waitFor(() =>
      expect(
        listCalls(searchCalls).some(
          (u) =>
            u.searchParams.get("q") === "from:me folder:none after:7d queue",
        ),
      ).toBe(true),
    );
  });

  it("pages on the server with Show more and never asks for more than 20 rows at once", async () => {
    const many = Array.from({ length: 45 }, (_, i) => ({
      ...BY_OTHER,
      id: `dec:many:${i}`,
      decision: {
        ...(BY_OTHER.decision as NonNullable<InboxSearchItem["decision"]>),
        question: `Question ${i + 1}`,
      },
    }));
    const { searchCalls } = setup({
      onSearch: (url) => {
        if (url.searchParams.get("limit") === "1") return undefined;
        const page = Number(url.searchParams.get("page"));
        const slice = many.slice((page - 1) * 20, page * 20);
        return HttpResponse.json(
          respond(url, slice, { total: 45, hasMore: page * 20 < 45 }),
        );
      },
    });
    mount("/inbox?tab=decisions");
    const list = await screen.findByRole("list", { name: "Decisions" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(20);
    expect(
      document.querySelector("[data-decisions-summary]"),
    ).toHaveTextContent("Showing 1-20 of 45");
    expect(document.querySelector("[data-decisions-pager]")).toHaveTextContent(
      "Showing 1-20 of 45 decisions",
    );

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Decisions" })).getAllByRole(
          "listitem",
        ),
      ).toHaveLength(40),
    );
    expect(document.querySelector("[data-decisions-pager]")).toHaveTextContent(
      "Showing 1-40 of 45 decisions",
    );
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() =>
      expect(
        document.querySelector("[data-decisions-pager]"),
      ).toHaveTextContent("Showing all 45 decisions"),
    );
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(
      listCalls(searchCalls).map((u) => u.searchParams.get("page")),
    ).toEqual(["1", "2", "3"]);
  });

  it("filtered empty state names the tokens and clears them", async () => {
    setup();
    const router = mount(
      `/inbox?tab=decisions&q=${encodeURIComponent('is:changed page:"Trademark Filing Packet"')}`,
    );
    const empty = await waitFor(() => {
      const el = document.querySelector("[data-decisions-empty]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(empty).toHaveTextContent("No decisions match your current filters");
    await waitFor(() =>
      expect(empty).toHaveTextContent(
        'Nothing matched is:changed and page:"Trademark Filing Packet" across 4 decisions.',
      ),
    );
    expect(
      document.querySelector("[data-decisions-summary]"),
    ).toHaveTextContent("0 matches");
    fireEvent.click(
      within(empty).getByRole("button", { name: "Clear filters" }),
    );
    await waitFor(() =>
      expect(router.state.location.search).toEqual({ tab: "decisions" }),
    );
    await screen.findByRole("list", { name: "Decisions" });
  });

  it("shows the 503 retry state, keeps the filters, and recovers on Try again", async () => {
    let fail = true;
    setup({
      onSearch: (url) =>
        fail && url.searchParams.get("limit") === "20"
          ? HttpResponse.json(
              { error: { code: "unavailable", message: "down" } },
              { status: 503 },
            )
          : undefined,
    });
    mount("/inbox?tab=decisions&q=is%3Achanged");
    const alert = await screen.findByRole("alert", {}, { timeout: 4000 });
    expect(alert).toHaveTextContent("Load failed · 503");
    expect(alert).toHaveTextContent("Couldn't load decisions.");
    expect(alert).toHaveTextContent(
      "Your search filters are preserved. Retry to fetch the latest page from inbox.search_v2.",
    );
    expect(
      document.querySelector('[data-decisions-token="is:changed"]'),
    ).not.toBeNull();
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    const list = await screen.findByRole("list", { name: "Decisions" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  });

  it("switches to Needs you and back from the tab bar", async () => {
    setup();
    const router = mount("/inbox?tab=decisions&q=is%3Aopen");
    await screen.findByRole("list", { name: "Decisions" });
    fireEvent.click(within(tablist()).getByRole("tab", { name: /Needs you/ }));
    await waitFor(() => expect(router.state.location.searchStr).toBe(""));
    await screen.findByRole("combobox", { name: "Search inbox query" });
    expect(
      within(tablist()).getByRole("tab", { name: /Needs you/ }),
    ).toHaveAttribute("aria-selected", "true");
    fireEvent.click(within(tablist()).getByRole("tab", { name: /Decisions/ }));
    await waitFor(() =>
      expect(router.state.location.searchStr).toBe("?tab=decisions"),
    );
    await screen.findByRole("combobox", { name: "Search decisions" });
  });
});

describe("Decisions search model helpers (#4358)", () => {
  it("decisionPillOf reads the first positive status token", () => {
    expect(decisionPillOf("")).toBe("all");
    expect(decisionPillOf("queue is:changed")).toBe("changed");
    expect(decisionPillOf("-is:open is:decided")).toBe("decided");
    expect(decisionPillOf("is:unread")).toBe("all");
  });

  it("applyDecisionPill swaps the status token and keeps the rest", () => {
    expect(applyDecisionPill("", "open")).toBe("is:open");
    expect(applyDecisionPill('is:changed page:"Q4 Roadmap"', "decided")).toBe(
      'is:decided page:"Q4 Roadmap"',
    );
    expect(applyDecisionPill("is:open queue", "all")).toBe("queue");
    expect(applyDecisionPill("-is:open", "changed")).toBe(
      "is:changed -is:open",
    );
  });

  it("toInboxUrlSearch addresses the Decisions tab as ?tab=decisions", () => {
    expect(
      toInboxUrlSearch({
        q: "is:open",
        scope: "decisions",
        group: "date",
        page: 1,
      }),
    ).toEqual({ tab: "decisions", q: "is:open" });
    expect(
      toInboxUrlSearch({ q: "", scope: "updates", group: "date", page: 1 }),
    ).toEqual({ scope: "updates" });
  });

  it("legacyDecisionsSearch maps old /decisions params", () => {
    expect(legacyDecisionsSearch({})).toEqual({ tab: "decisions" });
    expect(legacyDecisionsSearch({ q: "  queue " })).toEqual({
      tab: "decisions",
      q: "queue",
    });
    expect(legacyDecisionsSearch({ filter: "mine" })).toEqual({
      tab: "decisions",
      q: "is:decided",
    });
    expect(legacyDecisionsSearch({ filter: "bogus", page: "3" })).toEqual({
      tab: "decisions",
    });
    expect(
      legacyDecisionsSearch({ q: "x", filter: "open", page: "a_plan", foo: 1 }),
    ).toEqual({ tab: "decisions", q: "is:open x page:a_plan" });
  });
});
