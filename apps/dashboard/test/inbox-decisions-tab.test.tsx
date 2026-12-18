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
import { isDecisionSearch } from "../src/inbox/searchModel";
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
  project: null,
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
    pageSize: Number(url.searchParams.get("limit") ?? "25"),
    hasMore: false,
    scope: url.searchParams.get("scope") as InboxSearchResponse["scope"],
    group: "date",
    parsed: parseInboxQuery(q),
    ...over,
  };
}

/** Server stand-in for scope=all: filters by is:, page: and text. */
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
      me.inbox = { needsYou: 4, unreadUpdates: 6, openDecisions: 1 };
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
      const items = scope === "all" ? filterDecisions(q) : [];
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
      u.searchParams.get("scope") === "all" &&
      u.searchParams.get("limit") === "25",
  );

const tablist = () => screen.getByRole("tablist", { name: "Inbox views" });

describe("Past decisions in the two-tab Inbox (#4666)", () => {
  it("searches all Inbox, keeps both tab counts, and links to the original thread", async () => {
    const { searchCalls } = setup();
    mount("/inbox?q=is%3Adecided");
    const link = await screen.findByRole("link", {
      name: CHANGED.decision?.question,
    });
    expect(link).toHaveAttribute("href", CHANGED.href);
    const tabs = within(tablist()).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Needs you4", "Updates6"]);
    expect(tablist().querySelector('[aria-selected="true"]')).toBeNull();
    expect(tablist().querySelectorAll(".gold")).toHaveLength(1);
    expect(screen.getByText("All Inbox")).toBeVisible();
    expect(screen.getByText("Decided: Experimental")).toBeVisible();
    expect(screen.getByText("Changed")).toBeVisible();
    expect(screen.getByText("Was: Labs")).toBeVisible();
    expect(screen.getByText("Decided: Fold into Inbox")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Decided/ })).toBeNull();
    expect(listCalls(searchCalls)).toHaveLength(1);
    expect(
      searchCalls.some((u) => u.searchParams.get("scope") === "decisions"),
    ).toBe(false);
  });

  it("allows marking search results without offering triage on settled asks", async () => {
    setup();
    mount("/inbox?q=is%3Achanged");
    await screen.findByText("Was: Labs");
    fireEvent.click(screen.getByRole("checkbox", { name: /Select Tab name/ }));
    expect(screen.getByText("1 selected")).toBeVisible();
    fireEvent.keyDown(window, { key: "h" });
    expect(screen.queryByRole("menu", { name: "Snooze duration" })).toBeNull();
    const actions = screen.getByRole("toolbar", {
      name: "Bulk triage actions",
    });
    expect(within(actions).getAllByRole("button")).toHaveLength(1);
    fireEvent.click(
      within(actions).getByRole("button", { name: "Clear selection" }),
    );
    expect(screen.queryByText("1 selected")).toBeNull();
  });

  it.each(["needs_you", "updates"])(
    "returns to %s on clearing history",
    async (scope) => {
      setup();
      const router = mount(`/inbox?scope=${scope}&q=is%3Achanged`);
      await screen.findByText("Was: Labs");
      expect(screen.queryByText("Decided: Fold into Inbox")).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: "Remove is:changed" }),
      );
      await waitFor(() =>
        expect(router.state.location.search).toEqual(
          scope === "updates" ? { scope } : {},
        ),
      );
      expect(
        within(tablist()).getByRole("tab", { selected: true }),
      ).toHaveAttribute("data-inbox-view", scope);
    },
  );

  it("keeps the free text on a tab click", async () => {
    setup();
    const router = mount("/inbox?q=is%3Adecided%20Experimental");
    await screen.findByText("Was: Labs");
    fireEvent.click(within(tablist()).getByRole("tab", { name: /Updates/ }));
    await waitFor(() =>
      expect(router.state.location.search).toEqual({
        q: "Experimental",
        scope: "updates",
      }),
    );
  });

  it("ignores negated and quoted decision terms", () => {
    expect(isDecisionSearch('-is:changed "is:decided"')).toBe(false);
  });

  it("pages on the server with Prev/Next pagination", async () => {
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
        const limit = Number(url.searchParams.get("limit") ?? "25");
        const slice = many.slice((page - 1) * limit, page * limit);
        return HttpResponse.json(
          respond(url, slice, { total: 45, hasMore: page * limit < 45 }),
        );
      },
    });
    mount("/inbox?tab=decisions");
    const list = await screen.findByRole("list", { name: "Inbox items" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(25);
    expect(
      document.querySelector("[data-inbox-footer-pager]"),
    ).toHaveTextContent("1-25 of 45");

    // Next page.
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Inbox items" })).getAllByRole(
          "listitem",
        ),
      ).toHaveLength(20),
    );
    expect(
      document.querySelector("[data-inbox-footer-pager]"),
    ).toHaveTextContent("26-45 of 45");

    // Pages sent to the server.
    expect(
      listCalls(searchCalls).map((u) => u.searchParams.get("page")),
    ).toEqual(["1", "2"]);
  });

  it("filtered empty state shows message and clears them", async () => {
    setup();
    const router = mount(
      `/inbox?tab=decisions&q=${encodeURIComponent('is:changed page:"Trademark Filing Packet"')}`,
    );
    const empty = await waitFor(() => {
      const el = document.querySelector("[data-inbox-empty]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(empty).toHaveTextContent("No matching results");
    fireEvent.click(
      within(empty).getByRole("button", { name: "Clear filters" }),
    );
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    await screen.findByText("Nothing is waiting on you.");
  });

  it("shows the error state and recovers on Retry", async () => {
    let fail = true;
    setup({
      onSearch: (url) =>
        fail && url.searchParams.get("limit") === "25"
          ? HttpResponse.json(
              { error: { code: "unavailable", message: "down" } },
              { status: 503 },
            )
          : undefined,
    });
    mount("/inbox?tab=decisions&q=is%3Achanged");
    const alert = await screen.findByRole("alert", {}, { timeout: 4000 });
    expect(alert).toHaveTextContent("Couldn’t load results");
    expect(
      document.querySelector('[data-inbox-token="is:changed"]'),
    ).not.toBeNull();
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    const list = await screen.findByRole("list", { name: "Inbox items" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  });
});
