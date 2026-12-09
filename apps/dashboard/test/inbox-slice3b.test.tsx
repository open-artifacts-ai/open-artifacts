import {
  INBOX_BULK_MAX_ITEMS,
  INBOX_SAVED_FILTERS_MAX,
  INBOX_SEARCH_V2_FLAG,
  type Inbox,
  type InboxBulkBody,
  type InboxSavedFilter,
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

const LIVE_1: InboxSearchItem = {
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

const LIVE_2: InboxSearchItem = {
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

const AWAY_1: InboxSearchItem = {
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

const AWAY_2: InboxSearchItem = {
  ...AWAY_1,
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

const SEED_FILTERS: InboxSavedFilter[] = [
  {
    id: "flt_oa",
    name: "Open Artifacts asks",
    query: 'folder:"Open Artifacts" type:ask',
    position: 0,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
  },
  {
    id: "flt_design",
    name: "Design reviews",
    query: "from:Design after:3d",
    position: 1,
    createdAt: "2026-12-08T11:00:00.000Z",
    updatedAt: "2026-12-08T11:00:00.000Z",
  },
];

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
            const head = grpItems[0] as InboxSearchItem;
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
  initialFilters?: InboxSavedFilter[];
  items?: InboxSearchItem[];
  failFiltersGet?: boolean;
  failFilterCreate?: {
    status: number;
    code: string;
    message: string;
    details?: unknown;
  };
  failBulk?: boolean;
  paginate?: boolean;
}) {
  const searchV2 = opts?.searchV2 ?? true;
  let filters = structuredClone(opts?.initialFilters ?? SEED_FILTERS);
  let items = structuredClone(opts?.items ?? [LIVE_1, LIVE_2, AWAY_1, AWAY_2]);
  let failFiltersGet = opts?.failFiltersGet ?? false;

  const searchCalls: URL[] = [];
  const filterRequests: {
    method: string;
    path: string;
    csrf: string | null;
    body?: unknown;
  }[] = [];
  const bulkRequests: { csrf: string | null; body: InboxBulkBody }[] = [];

  server.use(
    http.get(`*${R.me}`, () => {
      const me = structuredClone(fixtures.me);
      me.flags[INBOX_SEARCH_V2_FLAG] = searchV2;
      me.flags["folders.enabled"] = true;
      me.inbox = { needsYou: items.length, unreadUpdates: 1 };
      return HttpResponse.json(me);
    }),
    http.get(`*${R.meInbox}`, () => HttpResponse.json(LEGACY_INBOX)),
    http.get(`*${R.inboxSearch}`, ({ request }) => {
      const url = new URL(request.url);
      searchCalls.push(url);
      const q = url.searchParams.get("q") ?? "";
      const page = Number(url.searchParams.get("page") ?? "1") || 1;
      if (opts?.paginate) {
        const pageItems = items.slice((page - 1) * 25, page * 25);
        return HttpResponse.json(
          makeSearchResponse(url, pageItems, {
            total: items.length,
            hasMore: page * 25 < items.length,
          }),
        );
      }
      let out = items;
      if (q.includes("from:Design")) {
        out = items.filter((i) => i.actor?.name === "Design");
      } else if (q.includes("agent:live")) {
        out = items.filter((i) => i.agentState === "live");
      }
      return HttpResponse.json(makeSearchResponse(url, out));
    }),
    http.get(`*${R.inboxFacets}`, ({ request }) => {
      const url = new URL(request.url);
      const kind = url.searchParams.get("kind") ?? "from";
      return HttpResponse.json({ kind, q: "", facets: [] });
    }),
    http.get(`*${R.inboxFilters}`, ({ request }) => {
      filterRequests.push({
        method: "GET",
        path: new URL(request.url).pathname,
        csrf: request.headers.get("x-oa-request"),
      });
      if (failFiltersGet) {
        return HttpResponse.json(
          {
            error: { code: "internal", message: "Filters service unavailable" },
          },
          { status: 500 },
        );
      }
      return HttpResponse.json({ filters });
    }),
    http.post(`*${R.inboxFilters}`, async ({ request }) => {
      const payload = (await request.json()) as { name: string; query: string };
      filterRequests.push({
        method: "POST",
        path: new URL(request.url).pathname,
        csrf: request.headers.get("x-oa-request"),
        body: payload,
      });
      if (opts?.failFilterCreate) {
        return HttpResponse.json(
          {
            error: {
              code: opts.failFilterCreate.code,
              message: opts.failFilterCreate.message,
              ...(opts.failFilterCreate.details
                ? { details: opts.failFilterCreate.details }
                : {}),
            },
          },
          { status: opts.failFilterCreate.status },
        );
      }
      const nowIso = "2026-12-09T12:00:00.000Z";
      const created: InboxSavedFilter = {
        id: `flt_${filters.length + 1}`,
        name: payload.name.trim(),
        query: payload.query.trim(),
        position: filters.length,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      filters = [...filters, created];
      return HttpResponse.json(created, { status: 201 });
    }),
    http.patch("*/api/v1/me/inbox/filters/:id", async ({ params, request }) => {
      const id = String(params.id);
      const payload = (await request.json()) as {
        name?: string;
        query?: string;
      };
      filterRequests.push({
        method: "PATCH",
        path: new URL(request.url).pathname,
        csrf: request.headers.get("x-oa-request"),
        body: payload,
      });
      const existing = filters.find((f) => f.id === id);
      if (!existing) {
        return HttpResponse.json(
          { error: { code: "not_found", message: "Not found" } },
          { status: 404 },
        );
      }
      const updated: InboxSavedFilter = {
        ...existing,
        ...(payload.name !== undefined ? { name: payload.name.trim() } : {}),
        ...(payload.query !== undefined ? { query: payload.query.trim() } : {}),
        updatedAt: "2026-12-09T12:05:00.000Z",
      };
      filters = filters.map((f) => (f.id === id ? updated : f));
      return HttpResponse.json(updated);
    }),
    http.delete("*/api/v1/me/inbox/filters/:id", ({ params, request }) => {
      const id = String(params.id);
      filterRequests.push({
        method: "DELETE",
        path: new URL(request.url).pathname,
        csrf: request.headers.get("x-oa-request"),
      });
      filters = filters.filter((f) => f.id !== id);
      return new HttpResponse(null, { status: 204 });
    }),
    http.post(`*${R.inboxBulk}`, async ({ request }) => {
      const payload = (await request.json()) as InboxBulkBody;
      bulkRequests.push({
        csrf: request.headers.get("x-oa-request"),
        body: payload,
      });
      if (opts?.failBulk) {
        return HttpResponse.json(
          { error: { code: "internal", message: "Bulk triage failed" } },
          { status: 500 },
        );
      }
      if (payload.action === "done" && payload.itemIds) {
        const drop = new Set(payload.itemIds);
        items = items.filter((i) => !drop.has(i.id));
      }
      return HttpResponse.json({
        ok: true,
        action: payload.action,
        updated: payload.itemIds?.length ?? 1,
        skipped: 0,
      });
    }),
  );

  return {
    searchCalls,
    filterRequests,
    bulkRequests,
    setFailFiltersGet: (val: boolean) => {
      failFiltersGet = val;
    },
  };
}

describe("Searchable Inbox Slice 3B: Saved Filters, Bulk Triage & Shortcuts (#4145)", () => {
  it("stays strictly behind inbox.search_v2: flag-off makes zero saved-filter or bulk calls", async () => {
    const { filterRequests, bulkRequests } = setupMock({ searchV2: false });
    mount("/inbox");

    await screen.findByText("Sam asks: Legacy ask question?");
    expect(document.querySelector("[data-inbox-search-v2]")).toBeNull();
    expect(document.querySelector("[data-inbox-saved-rail]")).toBeNull();
    expect(document.querySelector("[data-inbox-select-all]")).toBeNull();
    expect(filterRequests).toHaveLength(0);
    expect(bulkRequests).toHaveLength(0);
  });

  it("lists saved filters, applies query to URL on click, and creates/renames/deletes with CSRF header", async () => {
    const { filterRequests } = setupMock();
    const router = mount("/inbox?q=type%3Aask%20agent%3Alive");

    const rail = await screen.findByRole("complementary", {
      name: "Inbox views and saved filters",
    });
    const savedSection = within(rail);
    expect(
      await savedSection.findByRole("button", { name: "Open Artifacts asks" }),
    ).toBeInTheDocument();
    expect(
      savedSection.getByRole("button", { name: "Design reviews" }),
    ).toBeInTheDocument();

    // Open Save filter popover from search bar: prefilled with current query.
    fireEvent.click(screen.getByRole("button", { name: "Save filter" }));
    const nameInput = screen.getByLabelText("Saved filter name");
    const queryInput = screen.getByLabelText("Saved filter query");
    expect(queryInput).toHaveValue("type:ask agent:live");

    // Client-side validation: empty name shows error and blocks POST.
    fireEvent.click(screen.getByRole("button", { name: "Save to rail" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Filter name is required",
    );
    expect(filterRequests.filter((r) => r.method === "POST")).toHaveLength(0);

    // Submit valid filter.
    fireEvent.change(nameInput, { target: { value: "Live prod gates" } });
    fireEvent.click(screen.getByRole("button", { name: "Save to rail" }));

    const newBtn = await savedSection.findByRole("button", {
      name: "Live prod gates",
    });
    expect(newBtn).toBeInTheDocument();
    const postCall = filterRequests.find((r) => r.method === "POST");
    expect(postCall?.csrf).toBe("1");
    expect(postCall?.body).toEqual({
      name: "Live prod gates",
      query: "type:ask agent:live",
    });

    // Click saved filter "Design reviews" -> updates URL ?q=... and highlights active.
    const designBtn = savedSection.getByRole("button", {
      name: "Design reviews",
    });
    fireEvent.click(designBtn);
    await waitFor(() => {
      expect(router.state.location.searchStr).toContain("from%3ADesign");
    });
    expect(designBtn).toHaveAttribute("aria-pressed", "true");

    // Rename saved filter.
    fireEvent.click(
      savedSection.getByRole("button", { name: "Rename Design reviews" }),
    );
    const editName = screen.getByLabelText("Saved filter name");
    expect(editName).toHaveValue("Design reviews");
    fireEvent.change(editName, { target: { value: "Design syncs" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(
      await savedSection.findByRole("button", { name: "Design syncs" }),
    ).toBeInTheDocument();
    const patchCall = filterRequests.find((r) => r.method === "PATCH");
    expect(patchCall?.csrf).toBe("1");
    expect(patchCall?.body).toEqual({
      name: "Design syncs",
      query: "from:Design after:3d",
    });

    // Delete with 2-step confirmation (cancel does not delete; confirm deletes).
    fireEvent.click(
      savedSection.getByRole("button", { name: "Delete Design syncs" }),
    );
    const confirmBox = document.querySelector(
      '[data-inbox-saved-confirm="flt_design"]',
    ) as HTMLElement;
    expect(confirmBox).not.toBeNull();
    fireEvent.click(within(confirmBox).getByRole("button", { name: "Cancel" }));
    expect(filterRequests.filter((r) => r.method === "DELETE")).toHaveLength(0);

    fireEvent.click(
      savedSection.getByRole("button", { name: "Delete Design syncs" }),
    );
    const confirmBox2 = document.querySelector(
      '[data-inbox-saved-confirm="flt_design"]',
    ) as HTMLElement;
    fireEvent.click(
      within(confirmBox2).getByRole("button", { name: "Delete" }),
    );

    await waitFor(() => {
      expect(
        savedSection.queryByRole("button", { name: "Design syncs" }),
      ).not.toBeInTheDocument();
    });
    const deleteCall = filterRequests.find((r) => r.method === "DELETE");
    expect(deleteCall?.csrf).toBe("1");
  });

  it("shows clear 409 limit error on create and supports error + Retry + empty states for saved filters", async () => {
    const mock = setupMock({
      initialFilters: [],
      failFiltersGet: true,
      failFilterCreate: {
        status: 409,
        code: "conflict",
        message: `Maximum of ${INBOX_SAVED_FILTERS_MAX} saved filters reached`,
        details: { reason: "filter_limit", limit: INBOX_SAVED_FILTERS_MAX },
      },
    });
    mount("/inbox?q=is%3Aapproval");

    const rail = await screen.findByRole("complementary", {
      name: "Inbox views and saved filters",
    });
    const savedSection = within(rail);

    // Error state shown on initial load failure.
    const errAlert = await savedSection.findByRole("alert");
    expect(errAlert).toHaveTextContent("Couldn't load saved filters.");

    // Retry recovers cleanly into empty state.
    mock.setFailFiltersGet(false);
    fireEvent.click(savedSection.getByRole("button", { name: "Retry" }));
    expect(
      await savedSection.findByText("No saved filters yet."),
    ).toBeInTheDocument();

    // Creating when capped at 50 shows clear 409 error and keeps popover open.
    fireEvent.click(savedSection.getByRole("button", { name: "+ Save" }));
    fireEvent.change(screen.getByLabelText("Saved filter name"), {
      target: { value: "Filter #51" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save to rail" }));

    const limitErr = await screen.findByRole("alert");
    expect(limitErr).toHaveTextContent("maximum of 50 saved filters");
    expect(screen.getByLabelText("Saved filter name")).toHaveValue(
      "Filter #51",
    );
  });

  it("supports row checkboxes, Select-All indeterminate state, Group-by-Page select, and clears selection on filter/page change", async () => {
    const manyItems = Array.from({ length: 30 }, (_, idx) => ({
      ...LIVE_1,
      id: `ask:pg_${idx}`,
      decision: LIVE_1.decision
        ? {
            ...LIVE_1.decision,
            commentId: `pg_${idx}`,
            question: `Gate #${idx + 1}: approve rollout?`,
          }
        : undefined,
    }));
    setupMock({ items: manyItems, paginate: true });
    mount("/inbox");

    await screen.findByText("Gate #1: approve rollout?");
    const selectAll = screen.getByLabelText(
      "Select all visible items",
    ) as HTMLInputElement;
    expect(selectAll.checked).toBe(false);
    expect(selectAll.indeterminate).toBe(false);

    // Select a single row -> Bulk bar appears, Select-All becomes indeterminate.
    const firstCb = document.querySelector(
      '[data-inbox-row-checkbox="ask:pg_0"]',
    ) as HTMLInputElement;
    fireEvent.click(firstCb);
    expect(document.querySelector("[data-inbox-bulk-count]")).toHaveTextContent(
      "1 selected",
    );
    expect(selectAll.checked).toBe(false);
    expect(selectAll.indeterminate).toBe(true);

    // Select-All selects all 25 visible items on page 1.
    fireEvent.click(selectAll);
    expect(document.querySelector("[data-inbox-bulk-count]")).toHaveTextContent(
      "25 selected",
    );
    expect(selectAll.checked).toBe(true);
    expect(selectAll.indeterminate).toBe(false);

    // Navigating to page 2 clears selection so stale page-1 IDs cannot be triaged.
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await screen.findByText("Gate #26: approve rollout?");
    expect(document.querySelector("[data-inbox-bulk-bar]")).toBeNull();
    expect(selectAll.checked).toBe(false);

    // Switch to Group: Page (resets to page 1 with 25 items) and test group checkbox selection + indeterminate state.
    fireEvent.click(screen.getByRole("button", { name: "Group: Page" }));
    await screen.findByText("Gate #1: approve rollout?");
    const groupCb = await waitFor(() => {
      const el = document.querySelector(
        '[data-inbox-group-checkbox="a_rel"]',
      ) as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el as HTMLInputElement;
    });

    fireEvent.click(groupCb);
    expect(document.querySelector("[data-inbox-bulk-count]")).toHaveTextContent(
      "25 selected",
    );
    expect(groupCb.checked).toBe(true);

    // Uncheck one row in group -> group checkbox becomes indeterminate.
    const row1Cb = document.querySelector(
      '[data-inbox-row-checkbox="ask:pg_0"]',
    ) as HTMLInputElement;
    fireEvent.click(row1Cb);
    expect(groupCb.checked).toBe(false);
    expect(groupCb.indeterminate).toBe(true);
    expect(document.querySelector("[data-inbox-bulk-count]")).toHaveTextContent(
      "24 selected",
    );

    // Changing filter clears selection.
    const rail = screen.getByRole("complementary", {
      name: "Inbox views and saved filters",
    });
    fireEvent.click(
      within(rail).getByRole("button", { name: /Blocking now/i }),
    );
    await waitFor(() => {
      expect(document.querySelector("[data-inbox-bulk-bar]")).toBeNull();
    });
  });

  it("caps Select-All at 50 items cleanly when more than 50 rows are visible", async () => {
    const items55 = Array.from({ length: 55 }, (_, idx) => ({
      ...LIVE_1,
      id: `ask:cap_${idx}`,
      decision: LIVE_1.decision
        ? {
            ...LIVE_1.decision,
            commentId: `cap_${idx}`,
            question: `Bulk cap item #${idx + 1}`,
          }
        : undefined,
    }));
    setupMock({ items: items55 });
    mount("/inbox");

    await screen.findByText("Bulk cap item #1");
    fireEvent.click(screen.getByLabelText("Select all visible items"));
    expect(document.querySelector("[data-inbox-bulk-count]")).toHaveTextContent(
      `${INBOX_BULK_MAX_ITEMS} selected`,
    );
    expect(screen.getByRole("status")).toHaveTextContent("first 50 items");
  });

  it("executes bulk done, read, snooze presets, and mute_source with CSRF header and cache invalidation", async () => {
    const { bulkRequests, searchCalls } = setupMock();
    mount("/inbox");

    await screen.findByText("Approve production deploy for v0.42.1?");
    const callsBefore = searchCalls.length;

    // Select both live rows and mark read.
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="ask:c_live_1"]',
      ) as HTMLElement,
    );
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="ask:c_live_2"]',
      ) as HTMLElement,
    );
    fireEvent.click(screen.getByRole("button", { name: "Mark read" }));

    await waitFor(() => {
      expect(bulkRequests).toHaveLength(1);
    });
    expect(bulkRequests[0]?.csrf).toBe("1");
    expect(bulkRequests[0]?.body).toEqual({
      action: "read",
      itemIds: ["ask:c_live_1", "ask:c_live_2"],
    });
    // Selection cleared and search + presets invalidated.
    await waitFor(() => {
      expect(document.querySelector("[data-inbox-bulk-bar]")).toBeNull();
      expect(searchCalls.length).toBeGreaterThan(callsBefore);
    });

    // Select first row and Snooze -> Tomorrow.
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="ask:c_live_1"]',
      ) as HTMLElement,
    );
    const bulkToolbar = screen.getByRole("toolbar", {
      name: "Bulk triage actions",
    });
    fireEvent.click(
      within(bulkToolbar).getByRole("button", { name: "Snooze" }),
    );
    const snoozeMenu = screen.getByRole("menu", { name: "Snooze duration" });
    expect(
      within(snoozeMenu).getByRole("menuitem", { name: /In 1 hour/i }),
    ).toBeInTheDocument();
    expect(
      within(snoozeMenu).getByRole("menuitem", { name: /In 4 hours/i }),
    ).toBeInTheDocument();
    expect(
      within(snoozeMenu).getByRole("menuitem", { name: /Next week/i }),
    ).toBeInTheDocument();
    fireEvent.click(
      within(snoozeMenu).getByRole("menuitem", { name: /Tomorrow/i }),
    );

    await waitFor(() => {
      expect(bulkRequests).toHaveLength(2);
    });
    expect(bulkRequests[1]?.body).toMatchObject({
      action: "snooze",
      until: "tomorrow",
      itemIds: ["ask:c_live_1"],
    });

    // Mute source.
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="ask:c_live_2"]',
      ) as HTMLElement,
    );
    fireEvent.click(screen.getByRole("button", { name: "Mute source" }));
    await waitFor(() => {
      expect(bulkRequests).toHaveLength(3);
    });
    expect(bulkRequests[2]?.body).toEqual({
      action: "mute_source",
      itemIds: ["ask:c_live_2"],
    });

    // Done removes item and refetches.
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="ask:c_live_1"]',
      ) as HTMLElement,
    );
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(bulkRequests).toHaveLength(4);
    });
    expect(bulkRequests[3]?.body).toEqual({
      action: "done",
      itemIds: ["ask:c_live_1"],
    });
    await waitFor(() => {
      expect(
        screen.queryByText("Approve production deploy for v0.42.1?"),
      ).not.toBeInTheDocument();
    });
  });

  it("preserves selection and displays inline error banner when bulk triage fails", async () => {
    setupMock({ failBulk: true });
    mount("/inbox");

    await screen.findByText("Approve production deploy for v0.42.1?");
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="ask:c_live_1"]',
      ) as HTMLElement,
    );
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Bulk triage failed");
    // Selection is preserved so user can retry without re-selecting.
    expect(document.querySelector("[data-inbox-bulk-count]")).toHaveTextContent(
      "1 selected",
    );
    expect(
      (
        document.querySelector(
          '[data-inbox-row-checkbox="ask:c_live_1"]',
        ) as HTMLInputElement
      ).checked,
    ).toBe(true);
  });

  it("supports keyboard shortcuts (j -> x -> e, j -> h) and strictly ignores them while typing in inputs", async () => {
    const { bulkRequests } = setupMock();
    mount("/inbox");

    await screen.findByText("Approve production deploy for v0.42.1?");
    const searchInput = screen.getByRole("combobox", {
      name: "Search inbox query",
    });

    // Typing x, e, h inside the search input must NOT select, archive, or open snooze.
    searchInput.focus();
    fireEvent.keyDown(searchInput, { key: "j" });
    fireEvent.keyDown(searchInput, { key: "x" });
    fireEvent.keyDown(searchInput, { key: "e" });
    fireEvent.keyDown(searchInput, { key: "h" });
    expect(document.querySelector("[data-inbox-bulk-bar]")).toBeNull();
    expect(bulkRequests).toHaveLength(0);
    searchInput.blur();

    // Outside inputs: j highlights row 0, x toggles selection, e triggers Done.
    fireEvent.keyDown(window, { key: "j" });
    const row0 = document.querySelector(
      '[data-inbox-search-row="ask:c_live_1"]',
    );
    expect(row0).toHaveAttribute("data-focused", "true");

    fireEvent.keyDown(window, { key: "x" });
    expect(row0).toHaveAttribute("data-selected", "true");
    expect(document.querySelector("[data-inbox-bulk-count]")).toHaveTextContent(
      "1 selected",
    );

    fireEvent.keyDown(window, { key: "e" });
    await waitFor(() => {
      expect(bulkRequests).toHaveLength(1);
    });
    expect(bulkRequests[0]?.body).toEqual({
      action: "done",
      itemIds: ["ask:c_live_1"],
    });
    await waitFor(() => {
      expect(
        screen.queryByText("Approve production deploy for v0.42.1?"),
      ).not.toBeInTheDocument();
    });

    // Now highlight the remaining row with j and press h -> selects row and opens Snooze menu.
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "h" });
    const snoozeMenu = await screen.findByRole("menu", {
      name: "Snooze duration",
    });
    fireEvent.click(
      within(snoozeMenu).getByRole("menuitem", { name: /In 4 hours/i }),
    );
    await waitFor(() => {
      expect(bulkRequests).toHaveLength(2);
    });
    expect(bulkRequests[1]?.body).toMatchObject({
      action: "snooze",
      until: "4h",
      itemIds: ["ask:c_live_2"],
    });
  });
});
