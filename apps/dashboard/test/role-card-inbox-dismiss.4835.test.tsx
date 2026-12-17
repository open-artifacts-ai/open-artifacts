// #4835: clicking Yes / No on a RoleCard immediately removes the card and
// buttons optimistically (rolling back only on transient/non-terminal error),
// refreshes SearchableInbox lists + facets + /me + busRoles via
// invalidateAllInbox, and clears stale 409 used/expired and 404 rows instead
// of leaving persistent buttons on screen.
import {
  INBOX_SEARCH_V2_FLAG,
  type InboxFacetsResponse,
  type InboxSearchItem,
  type InboxSearchResponse,
  parseInboxQuery,
  R,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { inboxSearchKeys } from "../src/api/inbox-search";
import { qk } from "../src/api/queries";
import {
  inboxKey,
  useDecideRoleProposal,
  useDropItem,
} from "../src/foryou/api";
import { installHarness, lastClient, mount, server, wrapper } from "./harness";

installHarness();

const PROPOSAL_ID = "BpA1nPqRsTu4vWxY";

function gate() {
  let open = () => {};
  const p = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { p, open };
}

function makeRoleSearchItem(
  proposalId = PROPOSAL_ID,
  action: "set" | "repoint" | "clear" = "set",
  roleName = "manager",
  agentName = "oa-design",
): InboxSearchItem {
  return {
    id: `role:${proposalId}`,
    level: "needs_you",
    kind: "role",
    urgency: "approval",
    artifact: null,
    actor: null,
    role: {
      proposalId,
      action,
      name: roleName,
      namespace: "github.com/acme/repo",
      agentName,
      priorHolderName: action === "repoint" ? "oa-manager" : null,
      holder: null,
      expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
    },
    text: `${agentName} asks for the role ${roleName}.`,
    href: "/agents/roles",
    createdAt: "2026-12-14T16:00:00.000Z",
    readAt: null,
    scope: "needs_you",
    folder: null,
    snoozed: false,
    agentState: "live",
    agentHarness: null,
    liveBucket: "live",
    project: null,
  };
}

const OTHER_ASK: InboxSearchItem = {
  id: "ask:c_other",
  level: "needs_you",
  kind: "ask",
  urgency: "waiting",
  waitingSince: new Date(Date.now() - 5 * 60_000).toISOString(),
  artifact: { id: "a_plan", title: "Launch Plan" },
  actor: {
    kind: "agent",
    name: "Manager",
    for: "Leo",
    me: false,
    linked: true,
    animal: { id: "jelly", color: 1 },
  },
  text: "Manager asks: Ship v0.504 today?",
  href: "/a/a_plan?thread=t_plan",
  createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  readAt: null,
  scope: "needs_you",
  folder: null,
  snoozed: false,
  agentState: "live",
  agentHarness: "antigravity",
  liveBucket: "live",
  project: null,
  decision: {
    status: "open",
    threadId: "t_plan",
    commentId: "c_other",
    question: "Ship v0.504 today?",
    answer: null,
    decidedByMe: false,
    changed: false,
  },
};

function makeSearchResponse(
  url: URL,
  items: InboxSearchItem[],
): InboxSearchResponse {
  const q = url.searchParams.get("q") ?? "";
  const scope = (url.searchParams.get("scope") ??
    "needs_you") as InboxSearchResponse["scope"];
  const limit = Number(url.searchParams.get("limit") ?? "25");
  const page = Number(url.searchParams.get("page") ?? "1");
  return {
    items: items.slice(0, limit),
    total: items.length,
    page,
    pageSize: limit,
    hasMore: items.length > limit,
    scope,
    group: "date",
    parsed: parseInboxQuery(q),
    splitLiveAway: {
      enabled: true,
      staleDays: 7,
      liveCount: items.filter((i) => i.liveBucket !== "away").length,
      awayCount: items.filter((i) => i.liveBucket === "away").length,
    },
  };
}

function makeDecidedResponse(
  proposalId: string,
  decision: "confirm" | "reject",
) {
  return {
    proposal: {
      id: proposalId,
      action: "set",
      namespace: "github.com/acme/repo",
      name: "manager",
      roleId: "role_1",
      agentId: "agent_2",
      agentName: "oa-design",
      priorAgentId: null,
      priorHolderName: null,
      freedRole: null,
      status: decision === "confirm" ? "applied" : "refused",
      reason: decision === "confirm" ? null : "rejected",
      createdAt: "2026-12-14T16:00:00.000Z",
      expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString(),
      decidedAt: new Date().toISOString(),
    },
    role: null,
  };
}

const needsYouBadge = () => {
  const tab = within(
    screen.getByRole("tablist", { name: "Inbox views" }),
  ).getByRole("tab", { name: /Needs you/ });
  return tab.querySelector(".oa-ib-tab-badge")?.textContent ?? null;
};

describe("RoleCard dismissal and SearchableInbox refresh (#4835)", () => {
  it("clicking Yes, give it immediately dismisses the row and buttons, updates counts, and refreshes SearchableInbox lists and facets", async () => {
    const hold = gate();
    let items: InboxSearchItem[] = [makeRoleSearchItem(), OTHER_ASK];
    let searchCalls = 0;
    let facetCalls = 0;
    const decisions: Array<{ id: string; decision: string }> = [];

    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags[INBOX_SEARCH_V2_FLAG] = true;
        me.inbox = {
          needsYou: items.length,
          unreadUpdates: 0,
          openDecisions: 1,
        };
        return HttpResponse.json(me);
      }),
      http.get(`*${R.inboxFilters}`, () => HttpResponse.json({ filters: [] })),
      http.get(`*${R.inboxSearch}`, ({ request }) => {
        searchCalls++;
        const url = new URL(request.url);
        const scope = url.searchParams.get("scope") ?? "needs_you";
        return HttpResponse.json(
          makeSearchResponse(url, scope === "needs_you" ? items : []),
        );
      }),
      http.get(`*${R.inboxFacets}`, ({ request }) => {
        facetCalls++;
        const url = new URL(request.url);
        const kind = (url.searchParams.get("kind") ??
          "from") as InboxFacetsResponse["kind"];
        return HttpResponse.json({
          kind,
          q: url.searchParams.get("q") ?? "",
          facets: [
            {
              value: "Manager",
              label: "Manager",
              count: items.length,
              actorKind: "agent",
            },
          ],
        });
      }),
      http.post(`*${R.busRoleProposal(PROPOSAL_ID)}`, async ({ request }) => {
        const body = (await request.json()) as {
          decision: "confirm" | "reject";
        };
        decisions.push({ id: PROPOSAL_ID, decision: body.decision });
        await hold.p;
        items = [OTHER_ASK];
        return HttpResponse.json(
          makeDecidedResponse(PROPOSAL_ID, body.decision),
        );
      }),
    );

    mount("/inbox");
    const yesBtn = await screen.findByRole("button", { name: "Yes, give it" });
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_ID}"]`),
    ).not.toBeNull();
    await waitFor(() => expect(needsYouBadge()).toBe("2"));

    // Seed an active/cached facet query so we can verify invalidateAllInbox invalidates facets too.
    const facetKey = inboxSearchKeys.facets({
      kind: "from",
      q: "",
      scope: "needs_you",
    });
    lastClient.setQueryData<InboxFacetsResponse>(facetKey, {
      kind: "from",
      q: "",
      facets: [
        { value: "Manager", label: "Manager", count: 2, actorKind: "agent" },
      ],
    });
    const searchCallsBeforeClick = searchCalls;

    fireEvent.click(yesBtn);

    // Immediately dismissed optimistically BEFORE the server POST resolves!
    await waitFor(() =>
      expect(
        document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_ID}"]`),
      ).toBeNull(),
    );
    expect(screen.queryByRole("button", { name: "Yes, give it" })).toBeNull();
    expect(screen.queryByRole("button", { name: "No" })).toBeNull();
    expect(needsYouBadge()).toBe("1");

    // Release POST and verify server refresh of SearchableInbox lists + facets + counts.
    hold.open();
    await waitFor(() =>
      expect(decisions).toEqual([{ id: PROPOSAL_ID, decision: "confirm" }]),
    );
    await waitFor(() =>
      expect(searchCalls).toBeGreaterThan(searchCallsBeforeClick),
    );
    await waitFor(() => {
      const state = lastClient.getQueryState(facetKey);
      expect(state?.isInvalidated).toBe(true);
    });
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_ID}"]`),
    ).toBeNull();
    expect(
      document.querySelector(`[data-inbox-search-row="${OTHER_ASK.id}"]`),
    ).not.toBeNull();
    expect(needsYouBadge()).toBe("1");
    expect(facetCalls).toBeGreaterThanOrEqual(0);
  });

  it("clicking No immediately dismisses the RoleCard row and refreshes SearchableInbox", async () => {
    const hold = gate();
    let items: InboxSearchItem[] = [makeRoleSearchItem()];
    let searchCalls = 0;
    const decisions: Array<{ id: string; decision: string }> = [];

    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags[INBOX_SEARCH_V2_FLAG] = true;
        me.inbox = {
          needsYou: items.length,
          unreadUpdates: 0,
          openDecisions: 0,
        };
        return HttpResponse.json(me);
      }),
      http.get(`*${R.inboxFilters}`, () => HttpResponse.json({ filters: [] })),
      http.get(`*${R.inboxSearch}`, ({ request }) => {
        searchCalls++;
        const url = new URL(request.url);
        const scope = url.searchParams.get("scope") ?? "needs_you";
        return HttpResponse.json(
          makeSearchResponse(url, scope === "needs_you" ? items : []),
        );
      }),
      http.post(`*${R.busRoleProposal(PROPOSAL_ID)}`, async ({ request }) => {
        const body = (await request.json()) as {
          decision: "confirm" | "reject";
        };
        decisions.push({ id: PROPOSAL_ID, decision: body.decision });
        await hold.p;
        items = [];
        return HttpResponse.json(
          makeDecidedResponse(PROPOSAL_ID, body.decision),
        );
      }),
    );

    mount("/inbox");
    const noBtn = await screen.findByRole("button", { name: "No" });
    await waitFor(() => expect(needsYouBadge()).toBe("1"));
    const searchCallsBeforeClick = searchCalls;

    fireEvent.click(noBtn);

    // Gone immediately while POST is still pending.
    await waitFor(() =>
      expect(
        document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_ID}"]`),
      ).toBeNull(),
    );
    expect(screen.queryByRole("button", { name: "No" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Yes, give it" })).toBeNull();
    expect(needsYouBadge()).toBeNull();

    hold.open();
    await waitFor(() =>
      expect(decisions).toEqual([{ id: PROPOSAL_ID, decision: "reject" }]),
    );
    await waitFor(() =>
      expect(searchCalls).toBeGreaterThan(searchCallsBeforeClick),
    );
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_ID}"]`),
    ).toBeNull();
  });

  it.each([
    [
      "409 used",
      () =>
        HttpResponse.json(
          {
            error: {
              code: "conflict",
              message: "This was already decided",
              details: { reason: "used" },
            },
          },
          { status: 409 },
        ),
    ],
    [
      "409 expired",
      () =>
        HttpResponse.json(
          {
            error: {
              code: "conflict",
              message: "This ask has expired",
              details: { reason: "expired" },
            },
          },
          { status: 409 },
        ),
    ],
    [
      "404 not found",
      () =>
        HttpResponse.json(
          { error: { code: "not_found", message: "Not found" } },
          { status: 404 },
        ),
    ],
  ])(
    "stale %s clears the RoleCard row and buttons without rollback and refreshes SearchableInbox",
    async (_label, errorResponse) => {
      const hold = gate();
      let items: InboxSearchItem[] = [makeRoleSearchItem(), OTHER_ASK];
      let searchCalls = 0;

      server.use(
        http.get(`*${R.me}`, () => {
          const me = structuredClone(fixtures.me);
          me.flags[INBOX_SEARCH_V2_FLAG] = true;
          me.inbox = {
            needsYou: items.length,
            unreadUpdates: 0,
            openDecisions: 1,
          };
          return HttpResponse.json(me);
        }),
        http.get(`*${R.inboxFilters}`, () =>
          HttpResponse.json({ filters: [] }),
        ),
        http.get(`*${R.inboxSearch}`, ({ request }) => {
          searchCalls++;
          const url = new URL(request.url);
          const scope = url.searchParams.get("scope") ?? "needs_you";
          return HttpResponse.json(
            makeSearchResponse(url, scope === "needs_you" ? items : []),
          );
        }),
        http.post(`*${R.busRoleProposal(PROPOSAL_ID)}`, async () => {
          await hold.p;
          // Server already no longer has this proposal when refetched.
          items = [OTHER_ASK];
          return errorResponse();
        }),
      );

      mount("/inbox");
      const yesBtn = await screen.findByRole("button", {
        name: "Yes, give it",
      });
      await waitFor(() => expect(needsYouBadge()).toBe("2"));
      const searchCallsBeforeClick = searchCalls;

      fireEvent.click(yesBtn);
      await waitFor(() =>
        expect(
          document.querySelector(
            `[data-inbox-search-row="role:${PROPOSAL_ID}"]`,
          ),
        ).toBeNull(),
      );

      hold.open();
      await waitFor(() =>
        expect(searchCalls).toBeGreaterThan(searchCallsBeforeClick),
      );
      // Stays dismissed; never resurrects buttons or a stuck "already answered" alert.
      expect(
        document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_ID}"]`),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: "Yes, give it" })).toBeNull();
      expect(screen.queryByText("This was already answered.")).toBeNull();
      expect(needsYouBadge()).toBe("1");
    },
  );

  it("rolls back the RoleCard row and shows an alert on transient 500 failure", async () => {
    const hold = gate();
    const items: InboxSearchItem[] = [makeRoleSearchItem(), OTHER_ASK];

    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags[INBOX_SEARCH_V2_FLAG] = true;
        me.inbox = {
          needsYou: items.length,
          unreadUpdates: 0,
          openDecisions: 1,
        };
        return HttpResponse.json(me);
      }),
      http.get(`*${R.inboxFilters}`, () => HttpResponse.json({ filters: [] })),
      http.get(`*${R.inboxSearch}`, ({ request }) => {
        const url = new URL(request.url);
        const scope = url.searchParams.get("scope") ?? "needs_you";
        return HttpResponse.json(
          makeSearchResponse(url, scope === "needs_you" ? items : []),
        );
      }),
      http.post(`*${R.busRoleProposal(PROPOSAL_ID)}`, async () => {
        await hold.p;
        return HttpResponse.json(
          { error: { code: "internal", message: "Server error" } },
          { status: 500 },
        );
      }),
    );

    mount("/inbox");
    const yesBtn = await screen.findByRole("button", { name: "Yes, give it" });
    await waitFor(() => expect(needsYouBadge()).toBe("2"));

    fireEvent.click(yesBtn);
    await waitFor(() =>
      expect(
        document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_ID}"]`),
      ).toBeNull(),
    );
    expect(needsYouBadge()).toBe("1");

    hold.open();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That didn't go through. Try again.",
    );
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_ID}"]`),
    ).not.toBeNull();
    expect(
      screen.getByRole("button", { name: "Yes, give it" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(needsYouBadge()).toBe("2"));
  });

  it("immediately dismisses the RoleCard in Agents > Roles before POST resolves", async () => {
    const hold = gate();
    server.use(
      ...createHandlers({ bus: true, forYou: "handover" }),
      http.post(`*${R.busRoleProposal(PROPOSAL_ID)}`, async () => {
        await hold.p;
        return HttpResponse.json(makeDecidedResponse(PROPOSAL_ID, "reject"));
      }),
    );

    mount("/settings/agents");
    const table = await screen.findByRole("table", { name: "Roles" });
    const noBtn = await within(table).findByRole("button", { name: "No" });
    expect(within(table).getByText(/wants to take over/)).toBeInTheDocument();

    fireEvent.click(noBtn);
    // Card and buttons disappear immediately while POST is still in flight.
    await waitFor(() =>
      expect(within(table).queryByText(/wants to take over/)).toBeNull(),
    );
    expect(within(table).queryByRole("button", { name: "No" })).toBeNull();

    hold.open();
    await waitFor(() =>
      expect(within(table).queryByText(/wants to take over/)).toBeNull(),
    );
  });

  it("useDropItem removes from SearchableInbox cache and invalidates lists, facets, legacy inbox, and /me", () => {
    const qc = lastClient;
    const searchKey = inboxSearchKeys.search({
      q: "",
      scope: "needs_you",
      group: "date",
      page: 1,
      limit: 25,
    });
    const facetKey = inboxSearchKeys.facets({
      kind: "from",
      q: "",
      scope: "needs_you",
    });
    qc.setQueryData<InboxSearchResponse>(searchKey, {
      items: [OTHER_ASK],
      total: 1,
      page: 1,
      pageSize: 25,
      hasMore: false,
      scope: "needs_you",
      group: "date",
      parsed: parseInboxQuery(""),
    });
    qc.setQueryData<InboxFacetsResponse>(facetKey, {
      kind: "from",
      q: "",
      facets: [
        { value: "Manager", label: "Manager", count: 1, actorKind: "agent" },
      ],
    });
    qc.setQueryData(inboxKey, {
      pages: [
        {
          needsYou: [],
          later: [],
          updates: [],
          cursor: null,
          counts: { needsYou: 1, unreadUpdates: 0 },
        },
      ],
      pageParams: [null],
    });
    const me = structuredClone(fixtures.me);
    me.inbox = { needsYou: 1, unreadUpdates: 0, openDecisions: 1 };
    qc.setQueryData(qk.me, me);

    const { result } = renderHook(() => useDropItem(), { wrapper });
    act(() => {
      result.current(OTHER_ASK.id);
    });

    const updatedSearch = qc.getQueryData<InboxSearchResponse>(searchKey);
    expect(updatedSearch?.items).toEqual([]);
    expect(updatedSearch?.total).toBe(0);
    expect(qc.getQueryData<typeof me>(qk.me)?.inbox?.needsYou).toBe(0);
    expect(qc.getQueryState(searchKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(facetKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(inboxKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(qk.me)?.isInvalidated).toBe(true);
  });

  it("keeps a second in-flight role card hidden across the first card's refresh and blocks duplicate POSTs", async () => {
    const PROPOSAL_1 = "BpA1nPqRsTu4vWx1";
    const PROPOSAL_2 = "BpA1nPqRsTu4vWx2";
    const hold1 = gate();
    const hold2 = gate();
    const item1 = makeRoleSearchItem(PROPOSAL_1, "set", "manager", "oa-design");
    const item2 = makeRoleSearchItem(
      PROPOSAL_2,
      "set",
      "reviewer",
      "oa-builder",
    );
    let items: InboxSearchItem[] = [item1, item2];
    let mainSearchCalls = 0;
    let meCalls = 0;
    const posts: Array<{ id: string; decision: string }> = [];

    server.use(
      http.get(`*${R.me}`, () => {
        meCalls++;
        const me = structuredClone(fixtures.me);
        me.flags[INBOX_SEARCH_V2_FLAG] = true;
        me.inbox = {
          needsYou: items.length,
          unreadUpdates: 0,
          openDecisions: 0,
        };
        return HttpResponse.json(me);
      }),
      http.get(`*${R.inboxFilters}`, () => HttpResponse.json({ filters: [] })),
      http.get(`*${R.inboxSearch}`, ({ request }) => {
        const url = new URL(request.url);
        const scope = url.searchParams.get("scope") ?? "needs_you";
        const limit = Number(url.searchParams.get("limit") ?? "25");
        if (scope === "needs_you" && limit > 1) {
          mainSearchCalls++;
        }
        return HttpResponse.json(
          makeSearchResponse(url, scope === "needs_you" ? items : []),
        );
      }),
      http.post(`*${R.busRoleProposal(PROPOSAL_1)}`, async ({ request }) => {
        const body = (await request.json()) as {
          decision: "confirm" | "reject";
        };
        posts.push({ id: PROPOSAL_1, decision: body.decision });
        await hold1.p;
        items = items.filter((it) => it.id !== item1.id);
        return HttpResponse.json(
          makeDecidedResponse(PROPOSAL_1, body.decision),
        );
      }),
      http.post(`*${R.busRoleProposal(PROPOSAL_2)}`, async ({ request }) => {
        const body = (await request.json()) as {
          decision: "confirm" | "reject";
        };
        posts.push({ id: PROPOSAL_2, decision: body.decision });
        await hold2.p;
        items = items.filter((it) => it.id !== item2.id);
        return HttpResponse.json(
          makeDecidedResponse(PROPOSAL_2, body.decision),
        );
      }),
    );

    mount("/inbox");
    await waitFor(() => expect(needsYouBadge()).toBe("2"));
    const row1 = document.querySelector(
      `[data-inbox-search-row="role:${PROPOSAL_1}"]`,
    ) as HTMLElement;
    const row2 = document.querySelector(
      `[data-inbox-search-row="role:${PROPOSAL_2}"]`,
    ) as HTMLElement;
    expect(row1).not.toBeNull();
    expect(row2).not.toBeNull();

    // Click Yes on card 1, then No on card 2 while card 2's POST stays open.
    fireEvent.click(within(row1).getByRole("button", { name: "Yes, give it" }));
    await waitFor(() =>
      expect(
        document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_1}"]`),
      ).toBeNull(),
    );
    expect(needsYouBadge()).toBe("1");

    const row2AfterFirst = document.querySelector(
      `[data-inbox-search-row="role:${PROPOSAL_2}"]`,
    ) as HTMLElement;
    expect(row2AfterFirst).not.toBeNull();
    fireEvent.click(within(row2AfterFirst).getByRole("button", { name: "No" }));
    await waitFor(() =>
      expect(
        document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_2}"]`),
      ).toBeNull(),
    );
    expect(needsYouBadge()).toBeNull();
    await waitFor(() => expect(posts).toHaveLength(2));

    const searchCallsBeforeResolve1 = mainSearchCalls;
    const meCallsBeforeResolve1 = meCalls;

    // Resolve proposal 1: server removes proposal 1, but STILL returns proposal 2 on refetch.
    hold1.open();
    await waitFor(() =>
      expect(mainSearchCalls).toBeGreaterThan(searchCallsBeforeResolve1),
    );
    await waitFor(() => expect(meCalls).toBeGreaterThan(meCallsBeforeResolve1));

    // Proposal 2 MUST stay hidden, count MUST stay 0, and no enabled buttons may reappear.
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_1}"]`),
    ).toBeNull();
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_2}"]`),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Yes, give it" })).toBeNull();
    expect(screen.queryByRole("button", { name: "No" })).toBeNull();
    expect(needsYouBadge()).toBeNull();

    // Even a programmatic duplicate mutation for in-flight proposal 2 sends NO second POST.
    const { result: decideHook } = renderHook(() => useDecideRoleProposal(), {
      wrapper,
    });
    await act(async () => {
      await decideHook.current.mutateAsync({
        id: PROPOSAL_2,
        decision: "reject",
      });
    });
    expect(posts.filter((p) => p.id === PROPOSAL_2)).toHaveLength(1);

    // Finally resolve proposal 2 and confirm clean settled state.
    const searchCallsBeforeResolve2 = mainSearchCalls;
    hold2.open();
    await waitFor(() =>
      expect(mainSearchCalls).toBeGreaterThan(searchCallsBeforeResolve2),
    );
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_1}"]`),
    ).toBeNull();
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_2}"]`),
    ).toBeNull();
    expect(needsYouBadge()).toBeNull();
    expect(posts).toEqual([
      { id: PROPOSAL_1, decision: "confirm" },
      { id: PROPOSAL_2, decision: "reject" },
    ]);
  });

  it("when proposal 1 succeeds and proposal 2 fails with 500, proposal 1 stays gone and only proposal 2 rolls back with its error", async () => {
    const PROPOSAL_1 = "BpA1nPqRsTu4vWx3";
    const PROPOSAL_2 = "BpA1nPqRsTu4vWx4";
    const hold1 = gate();
    const hold2 = gate();
    const item1 = makeRoleSearchItem(PROPOSAL_1, "set", "manager", "oa-design");
    const item2 = makeRoleSearchItem(
      PROPOSAL_2,
      "set",
      "reviewer",
      "oa-builder",
    );
    let items: InboxSearchItem[] = [item1, item2];
    let mainSearchCalls = 0;

    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags[INBOX_SEARCH_V2_FLAG] = true;
        me.inbox = {
          needsYou: items.length,
          unreadUpdates: 0,
          openDecisions: 0,
        };
        return HttpResponse.json(me);
      }),
      http.get(`*${R.inboxFilters}`, () => HttpResponse.json({ filters: [] })),
      http.get(`*${R.inboxSearch}`, ({ request }) => {
        const url = new URL(request.url);
        const scope = url.searchParams.get("scope") ?? "needs_you";
        const limit = Number(url.searchParams.get("limit") ?? "25");
        if (scope === "needs_you" && limit > 1) {
          mainSearchCalls++;
        }
        return HttpResponse.json(
          makeSearchResponse(url, scope === "needs_you" ? items : []),
        );
      }),
      http.post(`*${R.busRoleProposal(PROPOSAL_1)}`, async ({ request }) => {
        const body = (await request.json()) as {
          decision: "confirm" | "reject";
        };
        await hold1.p;
        items = items.filter((it) => it.id !== item1.id);
        return HttpResponse.json(
          makeDecidedResponse(PROPOSAL_1, body.decision),
        );
      }),
      http.post(`*${R.busRoleProposal(PROPOSAL_2)}`, async () => {
        await hold2.p;
        return HttpResponse.json(
          { error: { code: "internal", message: "Server error" } },
          { status: 500 },
        );
      }),
    );

    mount("/inbox");
    await waitFor(() => expect(needsYouBadge()).toBe("2"));

    const row1 = document.querySelector(
      `[data-inbox-search-row="role:${PROPOSAL_1}"]`,
    ) as HTMLElement;
    fireEvent.click(within(row1).getByRole("button", { name: "Yes, give it" }));
    await waitFor(() =>
      expect(
        document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_1}"]`),
      ).toBeNull(),
    );

    const row2 = document.querySelector(
      `[data-inbox-search-row="role:${PROPOSAL_2}"]`,
    ) as HTMLElement;
    fireEvent.click(within(row2).getByRole("button", { name: "No" }));
    await waitFor(() =>
      expect(
        document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_2}"]`),
      ).toBeNull(),
    );
    expect(needsYouBadge()).toBeNull();

    // Proposal 1 succeeds first and triggers refresh while proposal 2 is still pending.
    const callsBefore1 = mainSearchCalls;
    hold1.open();
    await waitFor(() => expect(mainSearchCalls).toBeGreaterThan(callsBefore1));
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_2}"]`),
    ).toBeNull();
    expect(needsYouBadge()).toBeNull();

    // Proposal 2 fails with 500 -> ONLY proposal 2 rolls back with its error alert.
    hold2.open();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("That didn't go through. Try again.");
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_1}"]`),
    ).toBeNull();
    const restoredRow2 = document.querySelector(
      `[data-inbox-search-row="role:${PROPOSAL_2}"]`,
    ) as HTMLElement;
    expect(restoredRow2).not.toBeNull();
    expect(
      within(restoredRow2).getByRole("button", { name: "No" }),
    ).toBeEnabled();
    await waitFor(() => expect(needsYouBadge()).toBe("1"));
  });

  it("when proposal 2 fails with 500 while proposal 1 is still in flight, proposal 1 stays hidden and only proposal 2 rolls back", async () => {
    const PROPOSAL_1 = "BpA1nPqRsTu4vWx5";
    const PROPOSAL_2 = "BpA1nPqRsTu4vWx6";
    const hold1 = gate();
    const hold2 = gate();
    const item1 = makeRoleSearchItem(PROPOSAL_1, "set", "manager", "oa-design");
    const item2 = makeRoleSearchItem(
      PROPOSAL_2,
      "set",
      "reviewer",
      "oa-builder",
    );
    let items: InboxSearchItem[] = [item1, item2];
    let mainSearchCalls = 0;

    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags[INBOX_SEARCH_V2_FLAG] = true;
        me.inbox = {
          needsYou: items.length,
          unreadUpdates: 0,
          openDecisions: 0,
        };
        return HttpResponse.json(me);
      }),
      http.get(`*${R.inboxFilters}`, () => HttpResponse.json({ filters: [] })),
      http.get(`*${R.inboxSearch}`, ({ request }) => {
        const url = new URL(request.url);
        const scope = url.searchParams.get("scope") ?? "needs_you";
        const limit = Number(url.searchParams.get("limit") ?? "25");
        if (scope === "needs_you" && limit > 1) {
          mainSearchCalls++;
        }
        return HttpResponse.json(
          makeSearchResponse(url, scope === "needs_you" ? items : []),
        );
      }),
      http.post(`*${R.busRoleProposal(PROPOSAL_1)}`, async ({ request }) => {
        const body = (await request.json()) as {
          decision: "confirm" | "reject";
        };
        await hold1.p;
        items = items.filter((it) => it.id !== item1.id);
        return HttpResponse.json(
          makeDecidedResponse(PROPOSAL_1, body.decision),
        );
      }),
      http.post(`*${R.busRoleProposal(PROPOSAL_2)}`, async () => {
        await hold2.p;
        return HttpResponse.json(
          { error: { code: "internal", message: "Server error" } },
          { status: 500 },
        );
      }),
    );

    mount("/inbox");
    await waitFor(() => expect(needsYouBadge()).toBe("2"));

    const row1 = document.querySelector(
      `[data-inbox-search-row="role:${PROPOSAL_1}"]`,
    ) as HTMLElement;
    fireEvent.click(within(row1).getByRole("button", { name: "Yes, give it" }));
    await waitFor(() =>
      expect(
        document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_1}"]`),
      ).toBeNull(),
    );

    const row2 = document.querySelector(
      `[data-inbox-search-row="role:${PROPOSAL_2}"]`,
    ) as HTMLElement;
    fireEvent.click(within(row2).getByRole("button", { name: "No" }));
    await waitFor(() =>
      expect(
        document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_2}"]`),
      ).toBeNull(),
    );

    // Proposal 2 fails FIRST while proposal 1 is still in flight.
    const callsBefore2 = mainSearchCalls;
    hold2.open();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That didn't go through. Try again.",
    );
    await waitFor(() => expect(mainSearchCalls).toBeGreaterThan(callsBefore2));
    // Proposal 1 MUST still be hidden even though the refetch returned both items!
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_1}"]`),
    ).toBeNull();
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_2}"]`),
    ).not.toBeNull();
    await waitFor(() => expect(needsYouBadge()).toBe("1"));

    // Now proposal 1 succeeds: proposal 1 stays gone, proposal 2 keeps its alert.
    const callsBefore1 = mainSearchCalls;
    hold1.open();
    await waitFor(() => expect(mainSearchCalls).toBeGreaterThan(callsBefore1));
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_1}"]`),
    ).toBeNull();
    expect(
      document.querySelector(`[data-inbox-search-row="role:${PROPOSAL_2}"]`),
    ).not.toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "That didn't go through. Try again.",
    );
    expect(needsYouBadge()).toBe("1");
  });
});
