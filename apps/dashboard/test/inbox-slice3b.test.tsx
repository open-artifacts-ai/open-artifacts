import {
  INBOX_BULK_MAX_ITEMS,
  INBOX_SAVED_FILTERS_MAX,
  type Inbox,
  type InboxBulkBody,
  type InboxSavedFilter,
  type InboxSearchItem,
  type InboxSearchResponse,
  parseInboxQuery,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClient } from "@tanstack/react-query";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { beginTriage } from "../src/api/inbox-optimistic";
import { inboxSearchKeys } from "../src/api/inbox-search";
import { qk } from "../src/api/queries";
import { inboxKey } from "../src/foryou/api";
import { installHarness, lastClient, mount, server } from "./harness";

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
  project: null,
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
  project: null,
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
  project: null,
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

// #4433 hide_done_show_withdraw: Done is never offered on asks, so tests that
// exercise Done use notifications (mentions), alone or mixed with asks.
const MENTION_1: InboxSearchItem = {
  id: "m_live_1",
  level: "needs_you",
  kind: "mention",
  artifact: { id: "a_notes", title: "Release Notes Draft" },
  actor: { kind: "user", id: "u_sam", name: "Sam Rivera", me: false },
  text: "Sam Rivera mentioned you: Ship notes for v0.42.1?",
  href: "/a/a_notes?thread=t_notes",
  createdAt: new Date(Date.now() - 6 * 60_000).toISOString(),
  readAt: null,
  scope: "needs_you",
  folder: { id: "fld_oa", name: "Open Artifacts" },
  snoozed: false,
  agentState: null,
  agentHarness: null,
  liveBucket: "live",
  project: null,
};

const MENTION_2: InboxSearchItem = {
  ...MENTION_1,
  id: "m_live_2",
  artifact: { id: "a_spec", title: "Header Spec" },
  text: "Sam Rivera mentioned you: Review header spacing?",
  href: "/a/a_spec?thread=t_spec",
  createdAt: new Date(Date.now() - 14 * 60_000).toISOString(),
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
  palette?: boolean;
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
  delayBulk?: (body: InboxBulkBody) => Promise<void>;
  bulkResult?: (payload: InboxBulkBody) => {
    updated: number;
    skipped: number;
    removeIds?: string[];
  };
  paginate?: boolean;
  delaySearch?: (url: URL) => Promise<void> | undefined;
  delayFiltersGet?: () => Promise<void> | undefined;
  delayFilterCreate?: () => Promise<void> | undefined;
  delayFilterPatch?: (id: string) => Promise<void> | undefined;
  delayFilterDelete?: (id: string) => Promise<void> | undefined;
}) {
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
      me.flags["app.command_palette"] = opts?.palette ?? false;
      me.inbox = {
        needsYou: items.filter((i) => i.level === "needs_you" && !i.snoozed)
          .length,
        unreadUpdates: items.filter((i) => i.level === "update" && !i.readAt)
          .length,
      };
      return HttpResponse.json(me);
    }),
    http.get(`*${R.meInbox}`, () => HttpResponse.json(LEGACY_INBOX)),
    http.get(`*${R.inboxSearch}`, async ({ request }) => {
      const url = new URL(request.url);
      searchCalls.push(url);
      await opts?.delaySearch?.(url);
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
    http.get(`*${R.inboxFilters}`, async ({ request }) => {
      filterRequests.push({
        method: "GET",
        path: new URL(request.url).pathname,
        csrf: request.headers.get("x-oa-request"),
      });
      await opts?.delayFiltersGet?.();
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
      await opts?.delayFilterCreate?.();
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
      await opts?.delayFilterPatch?.(id);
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
    http.delete(
      "*/api/v1/me/inbox/filters/:id",
      async ({ params, request }) => {
        const id = String(params.id);
        filterRequests.push({
          method: "DELETE",
          path: new URL(request.url).pathname,
          csrf: request.headers.get("x-oa-request"),
        });
        await opts?.delayFilterDelete?.(id);
        filters = filters.filter((f) => f.id !== id);
        return new HttpResponse(null, { status: 204 });
      },
    ),
    http.post(`*${R.inboxBulk}`, async ({ request }) => {
      const payload = (await request.json()) as InboxBulkBody;
      bulkRequests.push({
        csrf: request.headers.get("x-oa-request"),
        body: payload,
      });
      await opts?.delayBulk?.(payload);
      if (opts?.failBulk) {
        return HttpResponse.json(
          { error: { code: "internal", message: "Bulk triage failed" } },
          { status: 500 },
        );
      }
      if (opts?.bulkResult) {
        const res = opts.bulkResult(payload);
        if (res.removeIds?.length) {
          const drop = new Set(res.removeIds);
          items = items.filter((i) => !drop.has(i.id));
        }
        return HttpResponse.json({
          ok: true,
          action: payload.action,
          updated: res.updated,
          skipped: res.skipped,
          ...(payload.action === "withdraw" && res.skipped
            ? { updatedIds: res.removeIds }
            : {}),
        });
      }
      if (
        (payload.action === "done" || payload.action === "withdraw") &&
        payload.itemIds
      ) {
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
  it("lists saved filters in Saved filters popover, pins/unpins to presets bar, applies query, and creates/renames/deletes with CSRF header", async () => {
    window.localStorage.clear();
    const { filterRequests } = setupMock();
    const router = mount("/inbox?q=type%3Aask%20agent%3Alive");

    const savedTrigger = await screen.findByRole("button", {
      name: /Saved filters/,
    });
    expect(
      screen.queryByRole("complementary", {
        name: "Inbox views and saved filters",
      }),
    ).toBeNull();
    fireEvent.click(savedTrigger);

    const savedDialog = screen.getByRole("dialog", { name: "Saved filters" });
    const savedSection = within(savedDialog);
    expect(
      await savedSection.findByRole("button", { name: "Open Artifacts asks" }),
    ).toBeInTheDocument();
    expect(
      savedSection.getByRole("button", { name: "Design reviews" }),
    ).toBeInTheDocument();

    // Pin "Open Artifacts asks" to quick presets strip via star toggle, then unpin.
    const pinBtn = savedSection.getByRole("button", {
      name: "Pin Open Artifacts asks to preset bar",
    });
    fireEvent.click(pinBtn);
    expect(
      document.querySelector('[data-inbox-pinned-saved="flt_oa"]'),
    ).toHaveTextContent("Open Artifacts asks");
    fireEvent.click(
      savedSection.getByRole("button", {
        name: "Unpin Open Artifacts asks from preset bar",
      }),
    );
    expect(
      document.querySelector('[data-inbox-pinned-saved="flt_oa"]'),
    ).toBeNull();

    // Close popover, then open inline Save form via contextual Save filter button on filter bar.
    fireEvent.click(savedTrigger);
    fireEvent.click(screen.getByRole("button", { name: "Save filter" }));
    const saveDialog = screen.getByRole("dialog", { name: "Saved filters" });
    const nameInput = within(saveDialog).getByLabelText("Saved filter name");
    const queryInput = within(saveDialog).getByLabelText("Saved filter query");
    expect(queryInput).toHaveValue("type:ask agent:live");

    // Client-side validation: empty name shows error and blocks POST.
    fireEvent.click(
      within(saveDialog).getByRole("button", { name: "Save filter" }),
    );
    expect(within(saveDialog).getByRole("alert")).toHaveTextContent(
      "Filter name is required",
    );
    expect(filterRequests.filter((r) => r.method === "POST")).toHaveLength(0);

    // Submit valid filter (pinned by default -> shows dashed chip on presets strip).
    fireEvent.change(nameInput, { target: { value: "Live prod gates" } });
    fireEvent.click(
      within(saveDialog).getByRole("button", { name: "Save filter" }),
    );

    const newBtn = await within(saveDialog).findByRole("button", {
      name: "Live prod gates",
    });
    expect(newBtn).toBeInTheDocument();
    const postCall = filterRequests.find((r) => r.method === "POST");
    expect(postCall?.csrf).toBe("1");
    expect(postCall?.body).toEqual({
      name: "Live prod gates",
      query: "type:ask agent:live",
    });
    expect(
      document.querySelector('[data-inbox-pinned-saved="flt_3"]'),
    ).toHaveTextContent("Live prod gates");

    // Click saved filter "Design reviews" -> updates URL ?q=... and closes popover.
    const designBtn = within(saveDialog).getByRole("button", {
      name: "Design reviews",
    });
    fireEvent.click(designBtn);
    await waitFor(() => {
      expect(router.state.location.searchStr).toContain("from%3ADesign");
    });

    // Reopen popover -> "Design reviews" is active; rename it.
    fireEvent.click(savedTrigger);
    const savedDialog2 = screen.getByRole("dialog", { name: "Saved filters" });
    expect(
      within(savedDialog2).getByRole("button", { name: "Design reviews" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(
      within(savedDialog2).getByRole("button", {
        name: "Rename Design reviews",
      }),
    );
    const editName = within(savedDialog2).getByLabelText("Saved filter name");
    expect(editName).toHaveValue("Design reviews");
    fireEvent.change(editName, { target: { value: "Design syncs" } });
    fireEvent.click(
      within(savedDialog2).getByRole("button", { name: "Save changes" }),
    );

    expect(
      await within(savedDialog2).findByRole("button", { name: "Design syncs" }),
    ).toBeInTheDocument();
    const patchCall = filterRequests.find((r) => r.method === "PATCH");
    expect(patchCall?.csrf).toBe("1");
    expect(patchCall?.body).toEqual({
      name: "Design syncs",
      query: "from:Design after:3d",
    });

    // Delete with 2-step confirmation (cancel does not delete; confirm deletes).
    fireEvent.click(
      within(savedDialog2).getByRole("button", { name: "Delete Design syncs" }),
    );
    const confirmBox = document.querySelector(
      '[data-inbox-saved-confirm="flt_design"]',
    ) as HTMLElement;
    expect(confirmBox).not.toBeNull();
    fireEvent.click(within(confirmBox).getByRole("button", { name: "Cancel" }));
    expect(filterRequests.filter((r) => r.method === "DELETE")).toHaveLength(0);

    fireEvent.click(
      within(savedDialog2).getByRole("button", { name: "Delete Design syncs" }),
    );
    const confirmBox2 = document.querySelector(
      '[data-inbox-saved-confirm="flt_design"]',
    ) as HTMLElement;
    fireEvent.click(
      within(confirmBox2).getByRole("button", { name: "Delete" }),
    );

    await waitFor(() => {
      expect(
        within(savedDialog2).queryByRole("button", { name: "Design syncs" }),
      ).not.toBeInTheDocument();
    });
    const deleteCall = filterRequests.find((r) => r.method === "DELETE");
    expect(deleteCall?.csrf).toBe("1");
  });

  it("shows clear 409 limit error on create and supports error + Retry + empty states inside Saved filters popover", async () => {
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

    const savedTrigger = await screen.findByRole("button", {
      name: /Saved filters/,
    });
    fireEvent.click(savedTrigger);
    const savedDialog = screen.getByRole("dialog", { name: "Saved filters" });
    const savedSection = within(savedDialog);

    // Error state shown on initial load failure.
    const errAlert = await savedSection.findByRole("alert");
    expect(errAlert).toHaveTextContent("Couldn't load saved filters.");

    // Retry recovers cleanly into empty state.
    mock.setFailFiltersGet(false);
    fireEvent.click(savedSection.getByRole("button", { name: "Retry" }));
    expect(
      await savedSection.findByText("No saved filters yet."),
    ).toBeInTheDocument();

    // Creating when capped at 50 via inline "+ Save current filter" shows clear 409 error and keeps form open.
    fireEvent.click(
      savedSection.getByRole("button", { name: "+ Save current filter" }),
    );
    fireEvent.change(savedSection.getByLabelText("Saved filter name"), {
      target: { value: "Filter #51" },
    });
    fireEvent.click(savedSection.getByRole("button", { name: "Save filter" }));

    const limitErr = await savedSection.findByRole("alert");
    expect(limitErr).toHaveTextContent("maximum of 50 saved filters");
    expect(savedSection.getByLabelText("Saved filter name")).toHaveValue(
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

    // Switch to Group: Page (resets to page 1 with 25 items, collapsed by default) and test group checkbox selection + indeterminate state.
    fireEvent.click(screen.getByRole("button", { name: "Group: Page" }));
    const groupCb = await waitFor(() => {
      const el = document.querySelector(
        '[data-inbox-group-checkbox="live:a_rel"]',
      ) as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el as HTMLInputElement;
    });

    // Multi-item group is collapsed by default; wait for group=page refetch to settle, then select all 25 items via group checkbox.
    expect(screen.queryByText("Gate #1: approve rollout?")).toBeNull();
    await waitFor(() => expect(groupCb).toBeEnabled());
    fireEvent.click(groupCb);
    expect(document.querySelector("[data-inbox-bulk-count]")).toHaveTextContent(
      "25 selected",
    );
    expect(groupCb.checked).toBe(true);

    // Expand group, then uncheck one row in group -> group checkbox becomes indeterminate.
    const groupSection = screen.getByRole("region", {
      name: "Release Checklist v0.42",
    });
    fireEvent.click(
      within(groupSection).getByRole("button", {
        name: "Release Checklist v0.42",
      }),
    );
    await screen.findByText("Gate #1: approve rollout?");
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
    const presetStrip = screen.getByRole("group", { name: "Quick presets" });
    fireEvent.click(
      within(presetStrip).getByRole("button", { name: /Blocking now/i }),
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
    const { bulkRequests, searchCalls } = setupMock({
      items: [LIVE_1, LIVE_2, MENTION_1, AWAY_1, AWAY_2],
    });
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

    // Ask-only selection offers no Done (#4433); adding a mention brings it back.
    const liveAskCb = document.querySelector(
      '[data-inbox-row-checkbox="ask:c_live_1"]',
    ) as HTMLElement;
    fireEvent.click(liveAskCb);
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="m_live_1"]',
      ) as HTMLElement,
    );
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
    fireEvent.click(liveAskCb);

    // Done removes the mention and refetches.
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(bulkRequests).toHaveLength(4);
    });
    expect(bulkRequests[3]?.body).toEqual({
      action: "done",
      itemIds: ["m_live_1"],
    });
    await waitFor(() => {
      expect(
        screen.queryByText("Sam Rivera mentioned you: Ship notes for v0.42.1?"),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByText("Approve production deploy for v0.42.1?"),
    ).toBeInTheDocument();
  });

  it("preserves selection and displays inline error banner when bulk triage fails", async () => {
    setupMock({ failBulk: true, items: [LIVE_1, MENTION_1] });
    mount("/inbox");

    await screen.findByText(
      "Sam Rivera mentioned you: Ship notes for v0.42.1?",
    );
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="m_live_1"]',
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
          '[data-inbox-row-checkbox="m_live_1"]',
        ) as HTMLInputElement
      ).checked,
    ).toBe(true);
  });

  it("disabling shortcuts in another tab stops triage on a focused Inbox row", async () => {
    localStorage.setItem("oa:shortcuts", "on");
    const { bulkRequests } = setupMock({
      palette: true,
      items: [MENTION_1, LIVE_2],
    });
    mount("/inbox");
    await screen.findByText(
      "Sam Rivera mentioned you: Ship notes for v0.42.1?",
    );
    const row = document.querySelector('[data-inbox-search-row="m_live_1"]');
    fireEvent.keyDown(window, { key: "j" });
    expect(row).toHaveAttribute("data-focused", "true");
    localStorage.setItem("oa:shortcuts", "off");
    try {
      fireEvent(
        window,
        new StorageEvent("storage", { key: "oa:shortcuts", newValue: "off" }),
      );
      expect(
        document.querySelector("[data-inbox-shortcuts-trigger]"),
      ).toBeNull();
      for (const key of ["j", "k", "x", "e", "h", "/", "?"]) {
        expect(fireEvent.keyDown(window, { key })).toBe(true);
        expect(row).toHaveAttribute("data-focused", "true");
      }
      expect(row).not.toHaveAttribute("data-selected");
      expect(bulkRequests).toHaveLength(0);
      expect(document.querySelector("[data-inbox-snooze-menu]")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(row).not.toHaveAttribute("data-focused");
    } finally {
      localStorage.removeItem("oa:shortcuts");
    }
  });

  it("supports keyboard shortcuts (j -> x -> e, j -> h) and strictly ignores them while typing in inputs", async () => {
    const { bulkRequests } = setupMock({
      items: [MENTION_1, LIVE_2, AWAY_1, AWAY_2],
    });
    mount("/inbox");

    await screen.findByText(
      "Sam Rivera mentioned you: Ship notes for v0.42.1?",
    );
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
    const row0 = document.querySelector('[data-inbox-search-row="m_live_1"]');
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
      itemIds: ["m_live_1"],
    });
    await waitFor(() => {
      expect(
        screen.queryByText("Sam Rivera mentioned you: Ship notes for v0.42.1?"),
      ).not.toBeInTheDocument();
    });

    // Highlight the remaining ask row with j: e is a no-op on an ask (#4433).
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "e" });
    expect(bulkRequests).toHaveLength(1);

    // h selects the row and opens the Snooze menu.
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

  it("blocks selection and x/e/h shortcuts while searchQuery.isPlaceholderData is true", async () => {
    const manyItems = Array.from({ length: 30 }, (_, idx) => ({
      ...LIVE_1,
      id: `ask:ph_${idx}`,
      decision: LIVE_1.decision
        ? {
            ...LIVE_1.decision,
            commentId: `ph_${idx}`,
            question: `Placeholder test item #${idx + 1}`,
          }
        : undefined,
    }));
    let releasePage2 = () => {};
    const page2Gate = new Promise<void>((resolve) => {
      releasePage2 = resolve;
    });

    const { bulkRequests } = setupMock({
      items: manyItems,
      paginate: true,
      delaySearch: (url) => {
        if (url.searchParams.get("page") === "2") return page2Gate;
        return undefined;
      },
    });
    mount("/inbox");

    await screen.findByText("Placeholder test item #1");
    const selectAll = screen.getByLabelText(
      "Select all visible items",
    ) as HTMLInputElement;
    expect(selectAll.disabled).toBe(false);

    // Navigate to page 2: page 1 stays rendered as placeholderData while page 2 loads.
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));

    await waitFor(() => {
      expect(selectAll.disabled).toBe(true);
    });
    const row0Cb = document.querySelector(
      '[data-inbox-row-checkbox="ask:ph_0"]',
    ) as HTMLInputElement;
    expect(row0Cb.disabled).toBe(true);

    // Attempt clicking checkboxes and using j -> x / e / h while placeholder data is shown.
    fireEvent.click(selectAll);
    fireEvent.click(row0Cb);
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "x" });
    fireEvent.keyDown(window, { key: "e" });
    fireEvent.keyDown(window, { key: "h" });

    expect(document.querySelector("[data-inbox-bulk-bar]")).toBeNull();
    expect(screen.queryByRole("menu", { name: "Snooze duration" })).toBeNull();
    expect(bulkRequests).toHaveLength(0);

    // Resolve page 2 -> real page 2 rows load and controls re-enable.
    releasePage2();
    await screen.findByText("Placeholder test item #26");
    await waitFor(() => {
      expect(selectAll.disabled).toBe(false);
    });
    const page2Cb = document.querySelector(
      '[data-inbox-row-checkbox="ask:ph_25"]',
    ) as HTMLInputElement;
    expect(page2Cb.disabled).toBe(false);
  });

  it("ignores repeated e/x/h keydowns and does not complete shifted rows after Done", async () => {
    const { bulkRequests } = setupMock({
      items: [MENTION_1, MENTION_2, AWAY_1, AWAY_2],
    });
    mount("/inbox");

    await screen.findByText(
      "Sam Rivera mentioned you: Ship notes for v0.42.1?",
    );

    // Focus first row (MENTION_1) via j.
    fireEvent.keyDown(window, { key: "j" });
    const row1 = document.querySelector('[data-inbox-search-row="m_live_1"]');
    expect(row1).toHaveAttribute("data-focused", "true");

    // Repeated x, h, and e keydowns must be ignored.
    fireEvent.keyDown(window, { key: "x", repeat: true });
    expect(row1).not.toHaveAttribute("data-selected", "true");
    fireEvent.keyDown(window, { key: "h", repeat: true });
    expect(screen.queryByRole("menu", { name: "Snooze duration" })).toBeNull();
    fireEvent.keyDown(window, { key: "e", repeat: true });
    expect(bulkRequests).toHaveLength(0);

    // Non-repeat e marks MENTION_1 done.
    fireEvent.keyDown(window, { key: "e" });
    // Holding e while mutation is in flight must not queue another Done.
    fireEvent.keyDown(window, { key: "e", repeat: true });

    await waitFor(() => {
      expect(bulkRequests).toHaveLength(1);
    });
    expect(bulkRequests[0]?.body).toEqual({
      action: "done",
      itemIds: ["m_live_1"],
    });
    await waitFor(() => {
      expect(
        screen.queryByText("Sam Rivera mentioned you: Ship notes for v0.42.1?"),
      ).not.toBeInTheDocument();
    });

    // MENTION_2 has shifted into index 0, but focus tracked stable ID and cleared on removal.
    // Neither repeated nor fresh e without pressing j may accidentally complete MENTION_2.
    const row2 = document.querySelector('[data-inbox-search-row="m_live_2"]');
    expect(row2).not.toHaveAttribute("data-focused", "true");
    fireEvent.keyDown(window, { key: "e", repeat: true });
    fireEvent.keyDown(window, { key: "e" });
    expect(bulkRequests).toHaveLength(1);
    expect(
      screen.getByText("Sam Rivera mentioned you: Review header spacing?"),
    ).toBeInTheDocument();
  });

  it("highlights and renames/deletes the explicitly selected filter when two saved filters share equivalent queries", async () => {
    const equivalentFilters: InboxSavedFilter[] = [
      {
        id: "flt_first",
        name: "First asks",
        query: "type:ask",
        position: 0,
        createdAt: "2026-12-08T10:00:00.000Z",
        updatedAt: "2026-12-08T10:00:00.000Z",
      },
      {
        id: "flt_second",
        name: "Second asks",
        query: "type:ask ",
        position: 1,
        createdAt: "2026-12-08T11:00:00.000Z",
        updatedAt: "2026-12-08T11:00:00.000Z",
      },
    ];
    const { filterRequests } = setupMock({
      initialFilters: equivalentFilters,
    });
    mount("/inbox");

    const savedTrigger = await screen.findByRole("button", {
      name: /Saved filters/,
    });
    fireEvent.click(savedTrigger);
    const savedDialog = screen.getByRole("dialog", { name: "Saved filters" });
    const secondBtn = await within(savedDialog).findByRole("button", {
      name: "Second asks",
    });

    // Click the second saved filter in the Saved filters popover.
    fireEvent.click(secondBtn);

    // Reopen popover -> flt_second is highlighted active, flt_first is not.
    fireEvent.click(savedTrigger);
    const savedDialog2 = screen.getByRole("dialog", { name: "Saved filters" });
    await waitFor(() => {
      expect(
        within(savedDialog2).getByRole("button", { name: "Second asks" }),
      ).toHaveAttribute("aria-pressed", "true");
    });
    expect(
      within(savedDialog2).getByRole("button", { name: "First asks" }),
    ).toHaveAttribute("aria-pressed", "false");

    // Rename flt_second -> must PATCH flt_second, not flt_first.
    fireEvent.click(
      within(savedDialog2).getByRole("button", { name: "Rename Second asks" }),
    );
    const nameInput = within(savedDialog2).getByLabelText("Saved filter name");
    expect(nameInput).toHaveValue("Second asks");
    fireEvent.change(nameInput, { target: { value: "Second asks renamed" } });
    fireEvent.click(
      within(savedDialog2).getByRole("button", { name: "Save changes" }),
    );

    expect(
      await within(savedDialog2).findByRole("button", {
        name: "Second asks renamed",
      }),
    ).toBeInTheDocument();
    const patchCall = filterRequests.find((r) => r.method === "PATCH");
    expect(patchCall?.path).toBe("/api/v1/me/inbox/filters/flt_second");
    expect(
      within(savedDialog2).getByRole("button", { name: "First asks" }),
    ).toBeInTheDocument();

    // Delete flt_second -> must DELETE flt_second, leaving flt_first intact.
    fireEvent.click(
      within(savedDialog2).getByRole("button", {
        name: "Delete Second asks renamed",
      }),
    );
    const confirmBox = document.querySelector(
      '[data-inbox-saved-confirm="flt_second"]',
    ) as HTMLElement;
    fireEvent.click(within(confirmBox).getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(
        within(savedDialog2).queryByRole("button", {
          name: "Second asks renamed",
        }),
      ).not.toBeInTheDocument();
    });
    const deleteCall = filterRequests.find((r) => r.method === "DELETE");
    expect(deleteCall?.path).toBe("/api/v1/me/inbox/filters/flt_second");
    expect(
      within(savedDialog2).getByRole("button", { name: "First asks" }),
    ).toBeInTheDocument();
  });

  it("renders saved-filters loading and error + Retry states in Saved filters popover and refetches on Retry", async () => {
    let releaseInitialGet = () => {};
    let gateUsed = false;
    const initialGetGate = new Promise<void>((resolve) => {
      releaseInitialGet = resolve;
    });

    const mock = setupMock({
      failFiltersGet: true,
      delayFiltersGet: () => {
        if (!gateUsed) {
          gateUsed = true;
          return initialGetGate;
        }
        return undefined;
      },
    });
    mount("/inbox");

    const savedTrigger = await screen.findByRole("button", {
      name: /Saved filters/,
    });
    fireEvent.click(savedTrigger);

    // While initial saved-filters fetch is pending, popover shows loading indicator.
    await waitFor(() => {
      expect(
        document.querySelector("[data-inbox-saved-loading]"),
      ).toHaveTextContent("Loading filters…");
    });

    // Release initial GET so it fails with 500 -> error + Retry appears.
    releaseInitialGet();
    const errEl = await waitFor(() => {
      const el = document.querySelector(
        "[data-inbox-saved-error]",
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(errEl).toHaveAttribute("role", "alert");
    expect(errEl).toHaveTextContent("Couldn't load saved filters.");

    // Click Retry after recovery -> refetches and renders saved filter rows.
    mock.setFailFiltersGet(false);
    fireEvent.click(within(errEl).getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(
        document.querySelector('[data-inbox-saved-filter="flt_oa"]'),
      ).not.toBeNull();
    });
    expect(document.querySelector("[data-inbox-saved-error]")).toBeNull();
  });

  it("surfaces inline notice when bulk triage skips items ({ updated: 0, skipped: 2 } and partial skip)", async () => {
    let nextBulkResult = { updated: 0, skipped: 2 };
    setupMock({
      items: [MENTION_1, MENTION_2, AWAY_1, AWAY_2],
      bulkResult: () => nextBulkResult,
    });
    mount("/inbox");

    await screen.findByText(
      "Sam Rivera mentioned you: Ship notes for v0.42.1?",
    );

    // Select both live rows and click Done -> server responds { updated: 0, skipped: 2 }.
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="m_live_1"]',
      ) as HTMLElement,
    );
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="m_live_2"]',
      ) as HTMLElement,
    );
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    const allSkippedNotice = await screen.findByRole("status");
    expect(allSkippedNotice).toHaveAttribute("data-inbox-bulk-notice", "info");
    expect(allSkippedNotice).toHaveTextContent(
      "No items updated (2 already handled or skipped).",
    );

    // Partial skip { updated: 1, skipped: 1 } surfaces both counts.
    nextBulkResult = { updated: 1, skipped: 1 };
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="m_live_1"]',
      ) as HTMLElement,
    );
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="m_live_2"]',
      ) as HTMLElement,
    );
    fireEvent.click(screen.getByRole("button", { name: "Mark read" }));

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(
        "Updated 1 item; 1 skipped.",
      );
    });
  });

  it("keeps focusedRowId intact on partial bulk success ({ updated: 1, skipped: 1 }) when the focused row remains visible", async () => {
    setupMock({
      items: [MENTION_1, MENTION_2, AWAY_1, AWAY_2],
      bulkResult: () => ({
        updated: 1,
        skipped: 1,
        removeIds: ["m_live_1"],
      }),
    });
    mount("/inbox");

    await screen.findByText(
      "Sam Rivera mentioned you: Ship notes for v0.42.1?",
    );

    // Move keyboard focus to the second row (m_live_2).
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "j" });
    const row2 = document.querySelector('[data-inbox-search-row="m_live_2"]');
    expect(row2).toHaveAttribute("data-focused", "true");

    // Select both live rows and mark Done; m_live_1 is removed while focused m_live_2 is skipped.
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="m_live_1"]',
      ) as HTMLElement,
    );
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="m_live_2"]',
      ) as HTMLElement,
    );
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(
        "Updated 1 item; 1 skipped.",
      );
      expect(
        screen.queryByText("Sam Rivera mentioned you: Ship notes for v0.42.1?"),
      ).not.toBeInTheDocument();
    });

    // Focused row m_live_2 remained visible after partial bulk success, so keyboard focus stays intact.
    const row2After = document.querySelector(
      '[data-inbox-search-row="m_live_2"]',
    );
    expect(row2After).not.toBeNull();
    expect(row2After).toHaveAttribute("data-focused", "true");
  });

  it("preserves activeFilterId when submitting an unchanged search query so Rename/Delete still targets the selected filter", async () => {
    const equivalentFilters: InboxSavedFilter[] = [
      {
        id: "flt_first",
        name: "First asks",
        query: "type:ask",
        position: 0,
        createdAt: "2026-12-08T10:00:00.000Z",
        updatedAt: "2026-12-08T10:00:00.000Z",
      },
      {
        id: "flt_second",
        name: "Second asks",
        query: "type:ask ",
        position: 1,
        createdAt: "2026-12-08T11:00:00.000Z",
        updatedAt: "2026-12-08T11:00:00.000Z",
      },
    ];
    const { filterRequests } = setupMock({
      initialFilters: equivalentFilters,
    });
    mount("/inbox");

    const savedTrigger = await screen.findByRole("button", {
      name: /Saved filters/,
    });
    fireEvent.click(savedTrigger);
    const savedDialog = screen.getByRole("dialog", { name: "Saved filters" });
    fireEvent.click(
      await within(savedDialog).findByRole("button", { name: "Second asks" }),
    );
    const searchInput = screen.getByRole("combobox", {
      name: "Search inbox query",
    });
    const filterBar = searchInput.closest(".oa-ib-filter-bar") as HTMLElement;
    await waitFor(() => {
      expect(
        filterBar.querySelector('[data-inbox-token="type:ask"]'),
      ).not.toBeNull();
    });
    expect(searchInput).toHaveValue("");

    // Focus the search input, dismiss autocomplete, and press Enter without changing the query.
    searchInput.focus();
    fireEvent.keyDown(searchInput, { key: "Escape" });
    fireEvent.keyDown(searchInput, { key: "Enter" });

    // Reopen Saved filters popover -> Second filter must remain active and Rename/Delete targets flt_second.
    fireEvent.click(savedTrigger);
    const savedDialog2 = screen.getByRole("dialog", { name: "Saved filters" });
    await waitFor(() => {
      expect(
        within(savedDialog2).getByRole("button", { name: "Second asks" }),
      ).toHaveAttribute("aria-pressed", "true");
    });
    expect(
      within(savedDialog2).getByRole("button", { name: "First asks" }),
    ).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(
      within(savedDialog2).getByRole("button", { name: "Rename Second asks" }),
    );
    const nameInput = within(savedDialog2).getByLabelText("Saved filter name");
    expect(nameInput).toHaveValue("Second asks");
    fireEvent.change(nameInput, { target: { value: "Second asks kept" } });
    fireEvent.click(
      within(savedDialog2).getByRole("button", { name: "Save changes" }),
    );

    expect(
      await within(savedDialog2).findByRole("button", {
        name: "Second asks kept",
      }),
    ).toBeInTheDocument();
    const patchCall = filterRequests.find((r) => r.method === "PATCH");
    expect(patchCall?.path).toBe("/api/v1/me/inbox/filters/flt_second");

    fireEvent.click(
      within(savedDialog2).getByRole("button", {
        name: "Delete Second asks kept",
      }),
    );
    const confirmBox = document.querySelector(
      '[data-inbox-saved-confirm="flt_second"]',
    ) as HTMLElement;
    fireEvent.click(within(confirmBox).getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(
        within(savedDialog2).queryByRole("button", {
          name: "Second asks kept",
        }),
      ).not.toBeInTheDocument();
    });
    const deleteCall = filterRequests.find((r) => r.method === "DELETE");
    expect(deleteCall?.path).toBe("/api/v1/me/inbox/filters/flt_second");
    expect(
      within(savedDialog2).getByRole("button", { name: "First asks" }),
    ).toBeInTheDocument();
  });

  it("supports row quick actions (Done, Snooze) and multi-item page group header actions (Done all, Snooze all)", async () => {
    const live1b: InboxSearchItem = {
      ...LIVE_1,
      id: "ask:c_live_1b",
      decision: LIVE_1.decision
        ? {
            ...LIVE_1.decision,
            commentId: "c_live_1b",
            question: "Second release gate on v0.42.1?",
          }
        : undefined,
    };
    // Same page as the release asks, so the a_rel group mixes asks with a mention.
    const relMention: InboxSearchItem = {
      ...MENTION_1,
      id: "m_rel",
      artifact: LIVE_1.artifact,
      text: "Sam Rivera mentioned you: Release notes ready?",
      href: "/a/a_rel?thread=t_rel_notes",
    };
    const { bulkRequests } = setupMock({
      items: [LIVE_1, live1b, relMention, LIVE_2, MENTION_2, AWAY_1, AWAY_2],
    });
    mount("/inbox");

    await screen.findByText("Approve production deploy for v0.42.1?");

    // Row quick action: Snooze opens menu and snoozes single row.
    const row2Snooze = document.querySelector(
      '[data-inbox-row-snooze="ask:c_live_2"]',
    ) as HTMLButtonElement;
    expect(row2Snooze).not.toBeNull();
    fireEvent.click(row2Snooze);
    const rowSnoozeMenu = screen.getByRole("menu", { name: "Snooze duration" });
    fireEvent.click(
      within(rowSnoozeMenu).getByRole("menuitem", { name: /Tomorrow/i }),
    );
    await waitFor(() => expect(bulkRequests).toHaveLength(1));
    expect(bulkRequests[0]?.body).toMatchObject({
      action: "snooze",
      until: "tomorrow",
      itemIds: ["ask:c_live_2"],
    });

    // Ask rows offer no row Done (#4433); notification rows do.
    expect(
      document.querySelector('[data-inbox-row-done="ask:c_live_2"]'),
    ).toBeNull();
    const mentionDone = document.querySelector(
      '[data-inbox-row-done="m_live_2"]',
    ) as HTMLButtonElement;
    expect(mentionDone).not.toBeNull();
    fireEvent.click(mentionDone);
    await waitFor(() => expect(bulkRequests).toHaveLength(2));
    expect(bulkRequests[1]?.body).toEqual({
      action: "done",
      itemIds: ["m_live_2"],
    });
    await waitFor(() => {
      expect(
        screen.queryByText("Sam Rivera mentioned you: Review header spacing?"),
      ).not.toBeInTheDocument();
    });

    // Switch to Group: Page -> mixed multi-item page group header has Snooze all and Done all.
    fireEvent.click(screen.getByRole("button", { name: "Group: Page" }));
    const relGroup = await screen.findByRole("region", {
      name: "Release Checklist v0.42",
    });

    const snoozeAllBtn = within(relGroup).getByRole("button", {
      name: /Snooze all/i,
    });
    await waitFor(() => expect(snoozeAllBtn).toBeEnabled());
    fireEvent.click(snoozeAllBtn);
    const grpSnoozeMenu = screen.getByRole("menu", { name: "Snooze duration" });
    fireEvent.click(
      within(grpSnoozeMenu).getByRole("menuitem", { name: /In 4 hours/i }),
    );
    await waitFor(() => expect(bulkRequests).toHaveLength(3));
    expect(bulkRequests[2]?.body).toMatchObject({
      action: "snooze",
      until: "4h",
      itemIds: ["ask:c_live_1", "ask:c_live_1b", "m_rel"],
    });

    // The optimistic removal unmounts the group. Re-query the refreshed fixture.
    const refreshed = await screen.findByRole("region", {
      name: "Release Checklist v0.42",
    });
    fireEvent.click(
      within(refreshed).getByRole("button", { name: /Done all/i }),
    );
    await waitFor(() => expect(bulkRequests).toHaveLength(4));
    expect(bulkRequests[3]?.body).toEqual({
      action: "done",
      itemIds: ["ask:c_live_1", "ask:c_live_1b", "m_rel"],
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Release Checklist v0.42" }),
      ).toBeNull();
    });
  });

  it("guards save and delete completion handlers against async races (never dismisses a newer draft or another filter delete confirmation)", async () => {
    let releaseCreate = () => {};
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let releaseDelete = () => {};
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });

    setupMock({
      delayFilterCreate: () => createGate,
      delayFilterDelete: (id) => (id === "flt_oa" ? deleteGate : undefined),
    });
    mount("/inbox?q=agent%3Alive");

    const savedTrigger = await screen.findByRole("button", {
      name: /Saved filters/,
    });
    fireEvent.click(savedTrigger);
    const savedDialog = screen.getByRole("dialog", { name: "Saved filters" });
    await within(savedDialog).findByRole("button", {
      name: "Open Artifacts asks",
    });

    // 1. Start saving a new filter while create request stays in flight.
    fireEvent.click(
      within(savedDialog).getByRole("button", {
        name: "+ Save current filter",
      }),
    );
    fireEvent.change(within(savedDialog).getByLabelText("Saved filter name"), {
      target: { value: "First slow filter" },
    });
    fireEvent.click(
      within(savedDialog).getByRole("button", { name: "Save filter" }),
    );

    // While POST is in flight, close and open a DIFFERENT edit draft for "Design reviews".
    fireEvent.click(
      within(savedDialog).getByRole("button", {
        name: "Rename Design reviews",
      }),
    );
    const editName = within(savedDialog).getByLabelText("Saved filter name");
    expect(editName).toHaveValue("Design reviews");
    fireEvent.change(editName, {
      target: { value: "Edited draft in progress" },
    });

    // Resolve the delayed POST from the earlier draft -> MUST NOT dismiss or clear the newer edit draft.
    releaseCreate();
    expect(
      await within(savedDialog).findByRole("button", {
        name: "First slow filter",
      }),
    ).toBeInTheDocument();
    expect(within(savedDialog).getByLabelText("Saved filter name")).toHaveValue(
      "Edited draft in progress",
    );

    // Dismiss edit form before testing delete race.
    fireEvent.keyDown(within(savedDialog).getByLabelText("Saved filter name"), {
      key: "Escape",
    });

    // 2. Start deleting flt_oa while DELETE stays in flight, then open delete confirm for flt_design.
    fireEvent.click(
      within(savedDialog).getByRole("button", {
        name: "Delete Open Artifacts asks",
      }),
    );
    const confirmOa = document.querySelector(
      '[data-inbox-saved-confirm="flt_oa"]',
    ) as HTMLElement;
    fireEvent.click(within(confirmOa).getByRole("button", { name: "Delete" }));

    // Switch delete confirmation to flt_design before flt_oa DELETE resolves.
    fireEvent.click(
      within(savedDialog).getByRole("button", {
        name: "Delete Design reviews",
      }),
    );
    expect(
      document.querySelector('[data-inbox-saved-confirm="flt_design"]'),
    ).not.toBeNull();

    // Resolve flt_oa DELETE -> flt_oa disappears, yet flt_design confirmation stays intact!
    releaseDelete();
    await waitFor(() => {
      expect(
        within(savedDialog).queryByRole("button", {
          name: "Open Artifacts asks",
        }),
      ).toBeNull();
    });
    expect(
      document.querySelector('[data-inbox-saved-confirm="flt_design"]'),
    ).not.toBeNull();
  });

  it("does not overwrite a newer star pin toggle when an in-flight saved filter edit resolves", async () => {
    window.localStorage.clear();
    let releasePatch = () => {};
    const patchGate = new Promise<void>((resolve) => {
      releasePatch = resolve;
    });

    setupMock({
      delayFilterPatch: () => patchGate,
    });
    mount("/inbox");

    const savedTrigger = await screen.findByRole("button", {
      name: /Saved filters/,
    });
    fireEvent.click(savedTrigger);
    const savedDialog = screen.getByRole("dialog", { name: "Saved filters" });
    await within(savedDialog).findByRole("button", { name: "Design reviews" });

    // Open Edit for unpinned "Design reviews", rename only (leave pin checkbox unchecked), and submit.
    fireEvent.click(
      within(savedDialog).getByRole("button", {
        name: "Rename Design reviews",
      }),
    );
    const nameInput = within(savedDialog).getByLabelText("Saved filter name");
    fireEvent.change(nameInput, { target: { value: "Design reviews v2" } });
    fireEvent.click(
      within(savedDialog).getByRole("button", { name: "Save changes" }),
    );

    // While PATCH is in flight, pin "Design reviews" via the star button.
    fireEvent.click(
      within(savedDialog).getByRole("button", {
        name: "Pin Design reviews to preset bar",
      }),
    );
    expect(
      document.querySelector('[data-inbox-pinned-saved="flt_design"]'),
    ).not.toBeNull();

    // Resolve PATCH -> renamed filter MUST remain pinned!
    releasePatch();
    expect(
      await within(savedDialog).findByRole("button", {
        name: "Design reviews v2",
      }),
    ).toBeInTheDocument();
    expect(
      document.querySelector('[data-inbox-pinned-saved="flt_design"]'),
    ).toHaveTextContent("Design reviews v2");
    expect(
      within(savedDialog).getByRole("button", {
        name: "Unpin Design reviews v2 from preset bar",
      }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("suppresses Inbox row shortcuts (e, h, j, k, x, Enter) whenever Saved filters popover, inline save form, or ? shortcuts popover is open", async () => {
    const { bulkRequests } = setupMock();
    const router = mount("/inbox?q=agent%3Alive");

    await screen.findByText("Approve production deploy for v0.42.1?");

    // Focus row 0 first so e/h/x/Enter would normally act on it.
    fireEvent.keyDown(window, { key: "j" });
    const row1 = document.querySelector(
      '[data-inbox-search-row="ask:c_live_1"]',
    );
    expect(row1).toHaveAttribute("data-focused", "true");

    // 1. Saved filters popover open -> e/h/j/k/x/Enter must all be suppressed.
    const savedTrigger = screen.getByRole("button", { name: /Saved filters/ });
    fireEvent.click(savedTrigger);
    expect(
      screen.getByRole("dialog", { name: "Saved filters" }),
    ).toBeInTheDocument();
    for (const key of ["j", "k", "x", "e", "h", "Enter"]) {
      fireEvent.keyDown(window, { key });
    }
    expect(bulkRequests).toHaveLength(0);
    expect(document.querySelector("[data-inbox-bulk-bar]")).toBeNull();
    expect(screen.queryByRole("menu", { name: "Snooze duration" })).toBeNull();
    expect(row1).toHaveAttribute("data-focused", "true");
    expect(router.state.location.pathname).toBe("/inbox");

    // 2. Inline Save filter form open (even when focus is on non-input button like Cancel) -> suppressed.
    fireEvent.click(
      screen.getByRole("button", { name: "+ Save current filter" }),
    );
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    cancelBtn.focus();
    for (const key of ["j", "k", "x", "e", "h"]) {
      fireEvent.keyDown(cancelBtn, { key });
    }
    expect(bulkRequests).toHaveLength(0);
    expect(document.querySelector("[data-inbox-bulk-bar]")).toBeNull();
    expect(screen.queryByRole("menu", { name: "Snooze duration" })).toBeNull();

    // Close form + popover.
    fireEvent.keyDown(cancelBtn, { key: "Escape" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Saved filters" })).toBeNull();

    // 3. ? Keyboard shortcuts popover open -> e/h/j/k/x/Enter must all be suppressed.
    fireEvent.keyDown(window, { key: "?" });
    expect(
      screen.getByRole("dialog", { name: "Keyboard shortcuts" }),
    ).toBeInTheDocument();
    for (const key of ["j", "k", "x", "e", "h", "Enter"]) {
      fireEvent.keyDown(window, { key });
    }
    expect(bulkRequests).toHaveLength(0);
    expect(document.querySelector("[data-inbox-bulk-bar]")).toBeNull();
    expect(screen.queryByRole("menu", { name: "Snooze duration" })).toBeNull();
    expect(row1).toHaveAttribute("data-focused", "true");
    expect(router.state.location.pathname).toBe("/inbox");
  });

  it("restores focus to the opening button when pressing Escape inside the inline Save filter form", async () => {
    setupMock();
    mount("/inbox?q=agent%3Alive");

    await screen.findByText("Approve production deploy for v0.42.1?");

    // 1. Opened from contextual "Save filter" button in funnel bar -> Escape restores focus to it.
    const saveFilterBtn = screen.getByRole("button", { name: "Save filter" });
    fireEvent.click(saveFilterBtn);
    const nameInput1 = screen.getByLabelText("Saved filter name");
    expect(document.activeElement).toBe(nameInput1);
    fireEvent.keyDown(nameInput1, { key: "Escape" });
    expect(screen.queryByLabelText("Saved filter name")).toBeNull();
    expect(document.activeElement).toBe(saveFilterBtn);

    // 2. Opened from "+ Save current filter" inside Saved popover -> Escape restores focus to it.
    const openSaveFormBtn = screen.getByRole("button", {
      name: "+ Save current filter",
    });
    fireEvent.click(openSaveFormBtn);
    const nameInput2 = screen.getByLabelText("Saved filter name");
    expect(document.activeElement).toBe(nameInput2);
    fireEvent.keyDown(nameInput2, { key: "Escape" });
    expect(screen.queryByLabelText("Saved filter name")).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "+ Save current filter" }),
    );

    // 3. Opened from a filter row's Rename button -> Escape restores focus to that Rename button.
    const renameBtn = await screen.findByRole("button", {
      name: "Rename Design reviews",
    });
    fireEvent.click(renameBtn);
    const nameInput3 = screen.getByLabelText("Saved filter name");
    expect(document.activeElement).toBe(nameInput3);
    fireEvent.keyDown(nameInput3, { key: "Escape" });
    expect(screen.queryByLabelText("Saved filter name")).toBeNull();
    expect(document.activeElement).toBe(renameBtn);
  });

  it("namespaces page-group keys by section (live: vs away:) so expanding or Snooze all on Live never collides with Away for the same page", async () => {
    const liveRel2: InboxSearchItem = {
      ...LIVE_1,
      id: "ask:c_live_rel_2",
      decision: LIVE_1.decision
        ? {
            ...LIVE_1.decision,
            commentId: "c_live_rel_2",
            question: "Second live release ask?",
          }
        : undefined,
    };
    const awayRel1: InboxSearchItem = {
      ...AWAY_1,
      id: "ask:c_away_rel_1",
      artifact: LIVE_1.artifact,
      folder: LIVE_1.folder,
      liveBucket: "away",
      decision: AWAY_1.decision
        ? {
            ...AWAY_1.decision,
            commentId: "c_away_rel_1",
            question: "First away release ask?",
          }
        : undefined,
    };
    // A mention makes the away group mixed, so Done all is offered there (#4433).
    const awayRel2: InboxSearchItem = {
      ...MENTION_1,
      id: "m_away_rel_2",
      artifact: LIVE_1.artifact,
      folder: LIVE_1.folder,
      text: "Sam Rivera mentioned you: Second away release note?",
      createdAt: AWAY_2.createdAt,
      liveBucket: "away",
    };

    const { bulkRequests } = setupMock({
      items: [LIVE_1, liveRel2, awayRel1, awayRel2],
    });
    mount("/inbox?group=page");

    const liveGroup = await waitFor(() => {
      const el = document.querySelector(
        '[data-inbox-page-group="live:a_rel"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    // Open Away drawer so both live:a_rel and away:a_rel are mounted at the same time.
    fireEvent.click(
      screen.getByRole("button", { name: /Away or stale agents/ }),
    );
    const awayGroup = document.querySelector(
      '[data-inbox-page-group="away:a_rel"]',
    ) as HTMLElement;
    expect(awayGroup).not.toBeNull();
    expect(liveGroup).toHaveAttribute("data-collapsed", "true");
    expect(awayGroup).toHaveAttribute("data-collapsed", "true");

    // Expanding live:a_rel expands ONLY the Live group, leaving away:a_rel collapsed.
    fireEvent.click(
      within(liveGroup).getByRole("button", {
        name: "Release Checklist v0.42",
      }),
    );
    expect(liveGroup).not.toHaveAttribute("data-collapsed");
    expect(awayGroup).toHaveAttribute("data-collapsed", "true");
    expect(
      within(liveGroup).getByText("Second live release ask?"),
    ).toBeInTheDocument();
    expect(within(awayGroup).queryByText("First away release ask?")).toBeNull();

    // Clicking Snooze all on live:a_rel opens ONLY ONE menu (inside live:a_rel), never a duplicate in away:a_rel.
    const liveSnoozeBtn = within(liveGroup).getByRole("button", {
      name: /Snooze all/i,
    });
    const awaySnoozeBtn = within(awayGroup).getByRole("button", {
      name: /Snooze all/i,
    });
    fireEvent.click(liveSnoozeBtn);
    expect(document.querySelectorAll("[data-inbox-snooze-menu]")).toHaveLength(
      1,
    );
    expect(liveSnoozeBtn).toHaveAttribute("aria-expanded", "true");
    expect(awaySnoozeBtn).toHaveAttribute("aria-expanded", "false");

    // Picking a duration snoozes ONLY the 2 live items.
    fireEvent.click(
      within(liveGroup).getByRole("menuitem", { name: /1 hour/i }),
    );
    await waitFor(() => expect(bulkRequests).toHaveLength(1));
    expect(bulkRequests[0]?.body).toMatchObject({
      action: "snooze",
      until: "1h",
      itemIds: ["ask:c_live_1", "ask:c_live_rel_2"],
    });

    // The ask-only live group offers no Done all; the mixed away group does,
    // and clicking it targets ONLY the 2 away items.
    expect(
      within(liveGroup).queryByRole("button", { name: /Done all/i }),
    ).toBeNull();
    fireEvent.click(
      within(awayGroup).getByRole("button", { name: /Done all/i }),
    );
    await waitFor(() => expect(bulkRequests).toHaveLength(2));
    expect(bulkRequests[1]?.body).toEqual({
      action: "done",
      itemIds: ["ask:c_away_rel_1", "m_away_rel_2"],
    });
  });

  it("handles paginated page groups clearly: shows loaded vs total counts, labels actions for loaded items, and keeps 1-item spillover as a group", async () => {
    // Updates offer Done, but no snooze.
    const allItems: InboxSearchItem[] = Array.from(
      { length: 26 },
      (_, idx) => ({
        ...MENTION_1,
        id: `m_pg_${idx + 1}`,
        artifact: LIVE_1.artifact,
        text: `Sam Rivera mentioned you: Release gate #${idx + 1}?`,
      }),
    );
    const bulkRequests: InboxBulkBody[] = [];

    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.inbox = { needsYou: allItems.length, unreadUpdates: 0 };
        return HttpResponse.json(me);
      }),
      http.get(`*${R.inboxFilters}`, () => HttpResponse.json({ filters: [] })),
      http.get(`*${R.inboxFacets}`, () =>
        HttpResponse.json({ kind: "from", q: "", facets: [] }),
      ),
      http.get(`*${R.inboxSearch}`, ({ request }) => {
        const url = new URL(request.url);
        const page = Number(url.searchParams.get("page") ?? "1") || 1;
        const slice = allItems.slice((page - 1) * 25, page * 25);
        const head = slice[0] as InboxSearchItem;
        return HttpResponse.json({
          items: slice,
          groups: [
            {
              key: "live:a_rel",
              artifact: head.artifact,
              folder: head.folder,
              count: slice.length,
              totalInGroup: allItems.length,
              latestAt: head.createdAt,
              items: slice,
            },
          ],
          total: allItems.length,
          page,
          pageSize: 25,
          hasMore: page * 25 < allItems.length,
          scope: "needs_you",
          group: "page",
          parsed: parseInboxQuery(""),
          splitLiveAway: {
            enabled: true,
            staleDays: 7,
            liveCount: allItems.length,
            awayCount: 0,
          },
        });
      }),
      http.post(`*${R.inboxBulk}`, async ({ request }) => {
        const body = (await request.json()) as InboxBulkBody;
        bulkRequests.push(body);
        return HttpResponse.json({
          action: body.action,
          updated: body.itemIds?.length ?? 0,
          skipped: 0,
        });
      }),
    );

    mount("/inbox?group=page");

    // Page 1: 25 of 26 items loaded -> accurate count pill + "Snooze 25 shown" / "Done 25 shown" (never misleading "Done all").
    const page1Group = await waitFor(() => {
      const el = document.querySelector(
        '[data-inbox-page-group="live:a_rel"]',
      ) as HTMLElement | null;
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(within(page1Group).getByText("25 of 26 items")).toBeInTheDocument();
    expect(
      within(page1Group).queryByRole("button", { name: /Snooze/ }),
    ).toBeNull();
    const done25Btn = within(page1Group).getByRole("button", {
      name: "Mark 25 loaded items done in Release Checklist v0.42",
    });
    expect(done25Btn).toHaveTextContent("Done 25 shown");
    expect(within(page1Group).queryByText("Done all")).toBeNull();
    expect(within(page1Group).queryByText("Snooze all")).toBeNull();

    fireEvent.click(done25Btn);
    await waitFor(() => expect(bulkRequests).toHaveLength(1));
    expect(bulkRequests[0]?.itemIds).toHaveLength(25);

    // Page 2: 1 spillover item of the 26-item group -> still renders as a group header showing "1 of 26 items".
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => {
      const grp = document.querySelector(
        '[data-inbox-page-group="live:a_rel"]',
      ) as HTMLElement | null;
      expect(grp).not.toBeNull();
      expect(
        within(grp as HTMLElement).getByText("1 of 26 items"),
      ).toBeInTheDocument();
    });
    const page2Group = document.querySelector(
      '[data-inbox-page-group="live:a_rel"]',
    ) as HTMLElement;
    const done1Btn = within(page2Group).getByRole("button", {
      name: "Mark 1 loaded item done in Release Checklist v0.42",
    });
    expect(done1Btn).toHaveTextContent("Done 1 shown");
    fireEvent.click(done1Btn);
    await waitFor(() => expect(bulkRequests).toHaveLength(2));
    expect(bulkRequests[1]).toEqual({
      action: "done",
      itemIds: ["m_pg_26"],
    });
  });

  it("disables save form inputs while a save is in flight and bumps draftSeq on edit so a stale save completion never closes or discards newer edits", async () => {
    let releaseCreate = () => {};
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    setupMock({
      delayFilterCreate: () => createGate,
    });
    mount("/inbox?q=agent%3Alive");

    const saveBtn = await screen.findByRole("button", { name: "Save filter" });
    fireEvent.click(saveBtn);

    const saveForm = screen.getByRole("form", { name: "Save inbox filter" });
    const nameInput = within(saveForm).getByLabelText("Saved filter name");
    const queryInput = within(saveForm).getByLabelText("Saved filter query");
    const pinCheck = within(saveForm).getByLabelText(
      "Pin to quick presets bar",
    );
    const cancelBtn = within(saveForm).getByRole("button", { name: "Cancel" });
    const submitBtn = within(saveForm).getByRole("button", {
      name: "Save filter",
    });

    fireEvent.change(nameInput, { target: { value: "In-flight draft" } });
    fireEvent.click(submitBtn);

    // All save form controls are disabled while the request is in flight.
    await waitFor(() => {
      expect(nameInput).toBeDisabled();
      expect(queryInput).toBeDisabled();
      expect(pinCheck).toBeDisabled();
      expect(cancelBtn).toBeDisabled();
      expect(
        within(saveForm).getByRole("button", { name: "Saving…" }),
      ).toBeDisabled();
    });

    // Even if a synthetic edit fires while in flight, draftSeq bumps so the stale completion NEVER closes or discards the newer edit.
    fireEvent.change(nameInput, { target: { value: "Newer edited name" } });
    releaseCreate();

    await waitFor(() => {
      expect(
        within(saveForm).getByRole("button", { name: "Save filter" }),
      ).toBeEnabled();
    });
    expect(document.querySelector("[data-inbox-save-popover]")).not.toBeNull();
    expect(within(saveForm).getByLabelText("Saved filter name")).toHaveValue(
      "Newer edited name",
    );
  });

  it("suppresses / and ? global shortcuts while an inline save form or popover is open (e.g. focused on Cancel)", async () => {
    setupMock();
    mount("/inbox?q=agent%3Alive");

    const searchInput = await screen.findByRole("combobox", {
      name: "Search inbox query",
    });
    const saveQueryBtn = screen.getByRole("button", { name: "Save filter" });
    fireEvent.click(saveQueryBtn);

    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    cancelBtn.focus();
    expect(document.activeElement).toBe(cancelBtn);

    // Pressing / while focused on Cancel inside the open save form must NEVER dismiss the form or steal focus.
    fireEvent.keyDown(cancelBtn, { key: "/" });
    expect(document.querySelector("[data-inbox-save-popover]")).not.toBeNull();
    expect(document.activeElement).not.toBe(searchInput);
    expect(
      screen.queryByRole("listbox", { name: "Search qualifier suggestions" }),
    ).toBeNull();

    // Pressing ? while focused on Cancel inside the open save form must NEVER dismiss the form or open shortcuts.
    fireEvent.keyDown(cancelBtn, { key: "?" });
    expect(document.querySelector("[data-inbox-save-popover]")).not.toBeNull();
    expect(
      screen.queryByRole("dialog", { name: "Keyboard shortcuts" }),
    ).toBeNull();
  });
});

describe("Inbox snooze + withdraw (#4433)", () => {
  it("open Ask row hides Done and shows Snooze plus a 2-step Withdraw when canWithdraw", async () => {
    const mine: InboxSearchItem = {
      ...LIVE_1,
      canWithdraw: true,
      withdrawTarget: { threadId: "t_rel", commentId: "c_live_1" },
    };
    const withdrawPosts: string[] = [];
    server.use(
      http.post(
        `*${R.commentWithdraw("a_rel", "t_rel", "c_live_1")}`,
        ({ request }) => {
          withdrawPosts.push(new URL(request.url).pathname);
          return HttpResponse.json({
            id: "c_live_1",
            body: "Approve production deploy for v0.42.1?",
            author: { kind: "agent", name: "Manager", for: "Leo" },
            createdAt: mine.createdAt,
            editedAt: null,
            typed: false,
            can: { edit: false, delete: false },
          });
        },
      ),
    );
    setupMock({ items: [mine, LIVE_2] });
    mount("/inbox");

    await screen.findByText("Approve production deploy for v0.42.1?");
    const row = document.querySelector(
      '[data-inbox-search-row="ask:c_live_1"]',
    ) as HTMLElement;
    expect(row.querySelector("[data-inbox-row-done]")).toBeNull();
    expect(
      row.querySelector('[data-inbox-row-snooze="ask:c_live_1"]'),
    ).not.toBeNull();

    // An ask the viewer cannot withdraw shows neither Done nor Withdraw.
    const other = document.querySelector(
      '[data-inbox-search-row="ask:c_live_2"]',
    ) as HTMLElement;
    expect(other.querySelector("[data-inbox-row-done]")).toBeNull();
    expect(other.querySelector("[data-inbox-row-withdraw]")).toBeNull();

    // Step 1 asks to confirm; No backs out without a request.
    fireEvent.click(
      within(row).getByRole("button", { name: "Withdraw" }) as HTMLElement,
    );
    expect(within(row).getByText("Withdraw?")).toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: "No" }));
    expect(within(row).queryByText("Withdraw?")).toBeNull();
    expect(withdrawPosts).toHaveLength(0);

    // Step 2 (Yes) posts the withdraw for the ask's thread and comment.
    fireEvent.click(within(row).getByRole("button", { name: "Withdraw" }));
    fireEvent.click(within(row).getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(withdrawPosts).toHaveLength(1));
    expect(withdrawPosts[0]).toMatch(
      /\/a_rel\/comments\/t_rel\/comments\/c_live_1\/withdraw$/,
    );
  });

  it("Ask-only bulk selection hides bulk Done and ignores e; mixed Ask + Mention shows Done", async () => {
    const { bulkRequests } = setupMock({
      items: [LIVE_1, LIVE_2, MENTION_1],
    });
    mount("/inbox");

    await screen.findByText("Approve production deploy for v0.42.1?");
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
    const toolbar = screen.getByRole("toolbar", {
      name: "Bulk triage actions",
    });
    expect(toolbar).toHaveTextContent("2 selected");
    expect(toolbar.querySelector("[data-inbox-bulk-done]")).toBeNull();
    expect(
      within(toolbar).getByRole("button", { name: "Snooze" }),
    ).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "e" });
    expect(bulkRequests).toHaveLength(0);

    // Adding a mention makes the selection mixed: Done comes back, and e runs it.
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-checkbox="m_live_1"]',
      ) as HTMLElement,
    );
    expect(toolbar.querySelector("[data-inbox-bulk-done]")).not.toBeNull();
    fireEvent.keyDown(window, { key: "e" });
    await waitFor(() => expect(bulkRequests).toHaveLength(1));
    expect(bulkRequests[0]?.body).toEqual({
      action: "done",
      itemIds: ["ask:c_live_1", "ask:c_live_2", "m_live_1"],
    });
  });

  it("snoozed row shows an Until chip and a 1-click Unsnooze that sends unsnooze", async () => {
    const until = "2026-12-14T08:00:00.000Z";
    const snoozed: InboxSearchItem = {
      ...MENTION_1,
      kind: "request",
      snoozed: true,
      snoozedUntil: until,
    };
    const { bulkRequests } = setupMock({ items: [snoozed, LIVE_2] });
    mount("/inbox?q=is%3Asnoozed");

    await screen.findByText(
      "Sam Rivera mentioned you: Ship notes for v0.42.1?",
    );
    const row = document.querySelector(
      '[data-inbox-search-row="m_live_1"]',
    ) as HTMLElement;
    const d = new Date(until);
    const chip = `Until ${d.toLocaleDateString(undefined, { weekday: "short" })} ${d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
    expect(within(row).getByText(chip)).toBeInTheDocument();
    expect(row.querySelector("[data-inbox-row-snooze]")).toBeNull();

    fireEvent.click(
      within(row).getByRole("button", {
        name: "Unsnooze: Sam Rivera mentioned you: Ship notes for v0.42.1?",
      }),
    );
    await waitFor(() => expect(bulkRequests).toHaveLength(1));
    expect(bulkRequests[0]?.body).toEqual({
      action: "unsnooze",
      itemIds: ["m_live_1"],
    });
  });

  it("Snooze shows a banner whose Undo sends unsnooze for the same items", async () => {
    const { bulkRequests } = setupMock({ items: [LIVE_1, LIVE_2] });
    mount("/inbox");

    await screen.findByText("Approve production deploy for v0.42.1?");
    fireEvent.click(
      document.querySelector(
        '[data-inbox-row-snooze="ask:c_live_1"]',
      ) as HTMLElement,
    );
    fireEvent.click(
      within(screen.getByRole("menu", { name: "Snooze duration" })).getByRole(
        "menuitem",
        { name: /Tomorrow/i },
      ),
    );
    await waitFor(() => expect(bulkRequests).toHaveLength(1));
    expect(bulkRequests[0]?.body).toMatchObject({
      action: "snooze",
      until: "tomorrow",
      itemIds: ["ask:c_live_1"],
    });

    const banner = await screen.findByRole("status");
    expect(banner).toHaveTextContent("Snoozed until Tomorrow · 1 item");
    fireEvent.click(within(banner).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(bulkRequests).toHaveLength(2));
    expect(bulkRequests[1]?.body).toEqual({
      action: "unsnooze",
      itemIds: ["ask:c_live_1"],
    });
  });
});

it("does not restore a cached All row after snoozing it under Live agents", async () => {
  let snoozed = false;
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { searchCalls } = setupMock({
    items: [LIVE_1, LIVE_2],
    bulkResult: () => {
      snoozed = true;
      return { updated: 1, skipped: 0, removeIds: [LIVE_1.id] };
    },
    delaySearch: (url) =>
      snoozed && !url.searchParams.get("q") ? pending : undefined,
  });
  mount("/inbox");
  const title = "Approve production deploy for v0.42.1?";
  await screen.findByText(title);
  fireEvent.click(screen.getByRole("button", { name: /^Live agents/ }));
  const snooze = () =>
    document.querySelector(
      '[data-inbox-row-snooze="ask:c_live_1"]',
    ) as HTMLButtonElement;
  await waitFor(() => {
    expect(
      screen.getByRole("button", { name: /^Live agents/ }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(snooze()).toBeEnabled();
  });
  fireEvent.click(snooze());
  fireEvent.click(screen.getByRole("menuitem", { name: /Tomorrow/i }));
  await waitFor(() => expect(screen.queryByText(title)).toBeNull());
  try {
    searchCalls.length = 0;
    fireEvent.click(screen.getByRole("button", { name: /^All\d*$/ }));
    await waitFor(() =>
      expect(searchCalls.some((url) => !url.searchParams.get("q"))).toBe(true),
    );
    expect(screen.queryByText(title)).toBeNull();
  } finally {
    release();
  }
});

describe("Safe multi-select and background triage", () => {
  const rows = () =>
    Array.from(
      document.querySelectorAll<HTMLInputElement>("[data-inbox-row-checkbox]"),
    );
  const button = (name: string) =>
    document.querySelector(`[data-inbox-bulk-${name}]`) as HTMLButtonElement;
  function gate() {
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { release, pending };
  }
  async function ready() {
    await waitFor(() => expect(rows().length).toBeGreaterThan(0));
  }
  function snooze() {
    fireEvent.click(button("snooze"));
    fireEvent.click(screen.getByRole("menuitem", { name: /In 4 hours/ }));
  }
  const mine = [LIVE_1, LIVE_2].map((ask) => ({
    ...ask,
    artifact: LIVE_1.artifact,
    canWithdraw: true,
    withdrawTarget: {
      threadId: ask.decision?.threadId ?? "",
      commentId: ask.id.slice(4),
    },
  }));
  const other = { ...LIVE_1, id: "ask:foreign" };
  const selectAll = () =>
    fireEvent.click(screen.getByLabelText("Select all visible items"));

  it("offers Withdraw only for eligible asks and disarms on Escape, Cancel or selection change", async () => {
    const { bulkRequests } = setupMock({ items: [other, ...mine] });
    mount("/inbox");
    await ready();
    fireEvent.click(rows()[0] as HTMLInputElement);
    expect(button("withdraw")).toBeNull();
    fireEvent.click(rows()[1] as HTMLInputElement);
    fireEvent.click(button("withdraw"));
    expect(screen.getByText("Withdraw 1 ask?")).toBeVisible();
    expect(
      screen.getByText("1 item stays selected. This can’t be undone."),
    ).toBeVisible();
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: "Escape" });
    expect(button("withdraw")).toHaveFocus();
    fireEvent.click(button("withdraw"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(button("withdraw")).toHaveFocus();
    fireEvent.click(button("withdraw"));
    fireEvent.click(rows()[2] as HTMLInputElement);
    expect(button("confirm")).toBeNull();
    expect(button("count")).toHaveTextContent("3 selected");
    expect(bulkRequests).toHaveLength(0);
  });

  it("withdraws only eligible asks in a mixed selection and restores exactly the skipped row", async () => {
    const hold = gate();
    const { bulkRequests } = setupMock({
      items: [...mine, other],
      delayBulk: () => hold.pending,
      bulkResult: () => ({ updated: 1, skipped: 1, removeIds: [LIVE_2.id] }),
    });
    mount("/inbox");
    await ready();
    try {
      selectAll();
      fireEvent.click(button("withdraw"));
      expect(button("confirm")).toHaveAccessibleDescription(
        "Withdraw 2 asks? 1 item stays selected. This can’t be undone.",
      );
      fireEvent.click(button("confirm"));
      await screen.findByText("Withdrawing 2 asks");
      await waitFor(() => expect(rows()).toHaveLength(1));
      expect(rows()[0]).toBeChecked();
      expect(button("count")).toHaveTextContent("1 selected");
      expect(lastClient.getQueryData(qk.me)).toMatchObject({
        inbox: { needsYou: 1 },
      });
      await waitFor(() =>
        expect(bulkRequests.map((r) => r.body)).toEqual([
          { action: "withdraw", itemIds: [LIVE_1.id, LIVE_2.id] },
        ]),
      );
    } finally {
      hold.release();
    }
    await screen.findByText(
      "1 ask withdrawn. One ask couldn’t be withdrawn. It’s still selected.",
    );
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows().every((r) => r.checked)).toBe(true);
    expect(lastClient.getQueryData(qk.me)).toMatchObject({
      inbox: { needsYou: 2 },
    });
    expect(screen.queryByText("Undo")).toBeNull();
  });

  it("withdraws the loaded asks from a collapsed page group, without targeting the whole page", async () => {
    const { bulkRequests } = setupMock({ items: mine });
    mount("/inbox?group=page");
    const box = await waitFor(() => {
      const group = document.querySelector(
        '[data-inbox-group-checkbox="live:a_rel"]',
      ) as HTMLInputElement;
      expect(group).toBeEnabled();
      return group;
    });
    expect(rows()).toHaveLength(0);
    fireEvent.click(box);
    fireEvent.click(button("withdraw"));
    expect(screen.getByText("This can’t be undone.")).toBeVisible();
    fireEvent.click(button("confirm"));
    await screen.findByText("2 asks withdrawn.");
    expect(button("bar")).toBeNull();
    expect(bulkRequests.map((r) => r.body)).toEqual([
      { action: "withdraw", itemIds: [LIVE_1.id, LIVE_2.id] },
    ]);
    expect(document.querySelector("[data-inbox-group-checkbox]")).toBeNull();
  });

  it("rolls back a refused withdrawal and checks live eligibility again on Retry", async () => {
    const hold = gate();
    const { bulkRequests } = setupMock({
      items: mine,
      failBulk: true,
      delayBulk: () => hold.pending,
    });
    mount("/inbox");
    await ready();
    try {
      selectAll();
      fireEvent.click(button("withdraw"));
      fireEvent.click(button("confirm"));
      await waitFor(() => expect(rows()).toHaveLength(0));
      expect(button("bar")).toBeNull();
      expect(lastClient.getQueryData(qk.me)).toMatchObject({
        inbox: { needsYou: 0 },
      });
    } finally {
      hold.release();
    }
    await screen.findByText(
      "Couldn’t withdraw 2 asks. All 2 are back in your Inbox.",
    );
    await waitFor(() => expect(lastClient.isFetching()).toBe(0));
    expect(rows().map((r) => r.checked)).toEqual([true, true]);
    expect(lastClient.getQueryData(qk.me)).toMatchObject({
      inbox: { needsYou: 2 },
    });
    const revoke = (id: string) =>
      lastClient.setQueriesData<InboxSearchResponse>(
        { queryKey: inboxSearchKeys.lists() },
        (page) =>
          page && {
            ...page,
            items: page.items.map((i) =>
              i.id === id ? { ...i, canWithdraw: false } : i,
            ),
          },
      );
    revoke(LIVE_1.id);
    await waitFor(() =>
      expect(
        document.querySelectorAll("[data-inbox-row-withdraw]"),
      ).toHaveLength(1),
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByText("Withdraw 1 ask?")).toBeVisible();
    revoke(LIVE_2.id);
    await waitFor(() => expect(button("confirm")).toBeNull());
    expect(button("withdraw")).toBeNull();
    expect(bulkRequests).toHaveLength(1);
  });

  it("only the title navigates, and Shift on padding or checkbox toggles the visible range", async () => {
    setupMock({ items: [LIVE_1, LIVE_2, MENTION_1, MENTION_2] });
    const router = mount("/inbox");
    await ready();
    const [one, , , four] = rows();
    if (!one || !four) throw new Error("Missing range endpoints");
    const row = one.closest("li") as HTMLElement;
    fireEvent.click(one.closest("label") as HTMLElement);
    fireEvent.click(row);
    fireEvent.click(row.querySelector(".oa-ib-row-meta") as HTMLElement);
    expect(one).toBeChecked();
    fireEvent.click(four.closest("label") as HTMLElement, { shiftKey: true });
    expect(rows().map((i) => i.checked)).toEqual([true, true, true, true]);
    fireEvent.click(one, { shiftKey: true });
    expect(rows().map((i) => i.checked)).toEqual([false, false, false, false]);
    expect(router.state.location.pathname).toBe("/inbox");
    fireEvent.click(within(row).getByRole("link"));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/a/a_rel"),
    );
  });
  it("starts a fresh range on a different query, including keyboard selection", async () => {
    setupMock({ items: [LIVE_1, LIVE_2, MENTION_1] });
    mount("/inbox");
    await ready();
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "x" });
    expect(rows()[0]).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: /Live agents/ }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(rows()[1] as HTMLInputElement, { shiftKey: true });
    expect(rows().map((i) => i.checked)).toEqual([false, true]);
  });
  it("snoozes returned items and updates badges, legacy and paged lists before POST resolves, then queues Undo", async () => {
    const hold = gate();
    const returned = {
      ...LIVE_1,
      backFromLater: true as const,
      later: { used: true as const, until: new Date(0).toISOString() },
    };
    const items = [returned, LIVE_2];
    const { bulkRequests } = setupMock({
      items,
      delayBulk: () => hold.pending,
    });
    mount("/inbox");
    await ready();
    const key = inboxSearchKeys.pages({
      q: "",
      scope: "needs_you",
      group: "page",
    });
    const page = makeSearchResponse(new URL("http://test/?group=page"), items);
    const laterKey = inboxSearchKeys.search({
      q: "is:snoozed",
      scope: "needs_you",
      page: 1,
      group: "date",
    });
    lastClient.setQueryData(
      laterKey,
      makeSearchResponse(new URL("http://test/?q=is:snoozed"), []),
    );
    lastClient.setQueryData(key, { pageParams: [1], pages: [page] });
    lastClient.setQueryData(inboxKey, {
      pageParams: [null],
      pages: [
        {
          ...LEGACY_INBOX,
          needsYou: items,
          counts: { needsYou: 2, unreadUpdates: 0 },
        },
      ],
    });
    try {
      fireEvent.click(rows()[0] as HTMLInputElement);
      fireEvent.click(rows()[1] as HTMLInputElement);
      snooze();
      expect(button("count")).toBeNull();
      const undo = screen.getByRole("button", { name: "Undo" });
      await waitFor(() => expect(bulkRequests).toHaveLength(1));
      await waitFor(() => expect(rows()).toHaveLength(0));
      expect(lastClient.getQueryData(qk.me)).toMatchObject({
        inbox: { needsYou: 0 },
      });
      expect(lastClient.getQueryData(key)).toMatchObject({
        pages: [{ items: [], groups: [], total: 0 }],
      });
      expect(lastClient.getQueryData(inboxKey)).toMatchObject({
        pages: [
          {
            needsYou: [],
            later: [{ id: LIVE_1.id }, { id: LIVE_2.id }],
            counts: { needsYou: 0 },
          },
        ],
      });
      expect(lastClient.getQueryData(laterKey)).toMatchObject({
        total: 2,
        items: items.map((i) => ({
          id: i.id,
          snoozed: true,
          snoozedUntil: expect.any(String),
        })),
      });
      fireEvent.click(undo);
      expect(bulkRequests).toHaveLength(1);
    } finally {
      hold.release();
    }
    await waitFor(() =>
      expect(bulkRequests[1]?.body).toEqual({
        action: "unsnooze",
        itemIds: items.map((i) => i.id),
      }),
    );
  });
  it("reconciles partial snooze immediately and only wakes the IDs the server changed", async () => {
    const hold = gate();
    const wake = gate();
    let changed = false;
    const calls: InboxBulkBody[] = [];
    setupMock({
      items: [LIVE_1, LIVE_2],
      delaySearch: () => (changed ? hold.pending : undefined),
    });
    server.use(
      http.post(`*${R.inboxBulk}`, async ({ request }) => {
        const body = (await request.json()) as InboxBulkBody;
        calls.push(body);
        if (body.action === "snooze") {
          changed = true;
          return HttpResponse.json({
            ok: true,
            action: body.action,
            updated: 1,
            skipped: 1,
            updatedIds: [LIVE_1.id],
          });
        }
        await wake.pending;
        return HttpResponse.json({
          ok: true,
          action: body.action,
          updated: 1,
          skipped: 0,
        });
      }),
    );
    mount("/inbox");
    await ready();
    try {
      fireEvent.click(
        document.querySelector("[data-inbox-select-all]") as HTMLElement,
      );
      snooze();
      await screen.findByText("Updated 1 item; 1 skipped.");
      await waitFor(() =>
        expect(rows().map((r) => r.dataset.inboxRowCheckbox)).toEqual([
          LIVE_2.id,
        ]),
      );
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      await waitFor(() =>
        expect(calls[1]).toEqual({ action: "unsnooze", itemIds: [LIVE_1.id] }),
      );
      await waitFor(() => expect(rows()).toHaveLength(2));
    } finally {
      hold.release();
      wake.release();
    }
    await waitFor(() => expect(lastClient.isMutating()).toBe(0));
  });
  it("rolls back only the failed batch without refetching over the other pending write", async () => {
    const first = gate(),
      second = gate();
    const { searchCalls } = setupMock({
      items: [LIVE_1, MENTION_1, MENTION_2],
    });
    const posts: string[] = [];
    server.use(
      http.post(`*${R.inboxBulk}`, async ({ request }) => {
        const body = (await request.json()) as InboxBulkBody;
        posts.push(body.action);
        if (body.action === "snooze") {
          await first.pending;
          return HttpResponse.json(
            { error: { code: "internal", message: "Batch refused" } },
            { status: 500 },
          );
        }
        await second.pending;
        return HttpResponse.json({
          ok: true,
          action: "done",
          updated: 1,
          skipped: 0,
        });
      }),
    );
    mount("/inbox");
    await ready();
    try {
      fireEvent.click(rows()[0] as HTMLInputElement);
      snooze();
      await waitFor(() => expect(rows()).toHaveLength(2));
      fireEvent.click(rows()[0] as HTMLInputElement);
      fireEvent.click(button("done"));
      await waitFor(() => expect(posts).toEqual(["snooze", "done"]));
      await waitFor(() => expect(rows()).toHaveLength(1));
      const n = searchCalls.length;
      first.release();
      await waitFor(() =>
        expect(rows().map((i) => i.dataset.inboxRowCheckbox)).toEqual([
          LIVE_1.id,
          MENTION_2.id,
        ]),
      );
      expect(lastClient.getQueryData(qk.me)).toMatchObject({
        inbox: { needsYou: 2 },
      });
      expect(searchCalls).toHaveLength(n);
      expect(await screen.findByText("Batch refused")).toBeVisible();
    } finally {
      first.release();
      second.release();
    }
    await waitFor(() => expect(lastClient.isMutating()).toBe(0));
  });
  const updates: InboxSearchItem[] = [MENTION_1, MENTION_2].map((item) => ({
    ...item,
    kind: "reply",
    scope: "updates",
    level: "update",
  }));

  it.each(["read", "done", "unread"] as const)(
    "rolls back %s without undoing a concurrent Ask answer",
    (action) => {
      const qc = new QueryClient();
      const archived = action === "unread";
      const unreadUpdates = archived ? 7 : 8;
      qc.setQueryData(qk.me, { inbox: { needsYou: 2, unreadUpdates } });
      const item = {
        ...updates[0],
        doneAt: archived ? "2026-12-01T00:00:00Z" : null,
      };
      qc.setQueryData(inboxKey, {
        pages: [{ ...LEGACY_INBOX, updates: [item] }],
        pageParams: [null],
      });
      const edit = beginTriage(qc, inboxSearchKeys.lists(), {
        action,
        itemIds: [MENTION_1.id],
      });
      const pending = archived ? 8 : 7;
      expect(qc.getQueryData(qk.me)).toMatchObject({
        inbox: { needsYou: 2, unreadUpdates: pending },
      });
      qc.setQueryData(qk.me, {
        inbox: { needsYou: 1, unreadUpdates: pending },
      });
      edit.reconcile();
      expect(qc.getQueryData(qk.me)).toMatchObject({
        inbox: { needsYou: 1, unreadUpdates },
      });
      edit.finish();
      qc.clear();
    },
  );

  it("restores a Done mention to Needs you and rolls back a refusal", () => {
    const qc = new QueryClient();
    qc.setQueryData(qk.me, { inbox: { needsYou: 2, unreadUpdates: 8 } });
    qc.setQueryData(inboxKey, {
      pages: [
        {
          ...LEGACY_INBOX,
          needsYou: [{ ...MENTION_1, doneAt: "2026-12-01T00:00:00Z" }],
        },
      ],
      pageParams: [null],
    });
    const edit = beginTriage(qc, inboxSearchKeys.lists(), {
      action: "unread",
      itemIds: [MENTION_1.id],
    });
    expect(qc.getQueryData(qk.me)).toMatchObject({
      inbox: { needsYou: 3, unreadUpdates: 8 },
    });
    edit.reconcile();
    expect(qc.getQueryData(qk.me)).toMatchObject({
      inbox: { needsYou: 2, unreadUpdates: 8 },
    });
    edit.finish();
    qc.clear();
  });

  it("reorders Unread first and page groups while Mark read is pending", async () => {
    const hold = gate();
    const older = {
      ...(updates[0] as InboxSearchItem),
      id: "older",
      href: "/a/a_notes?thread=t_older",
      createdAt: "2020-01-01T00:00:00.000Z",
    };
    const items = [...updates, older];
    setupMock({ items, delayBulk: () => hold.pending });
    server.use(
      http.get(`*${R.inboxSearch}`, ({ request }) =>
        HttpResponse.json(
          makeSearchResponse(new URL(request.url), items, { sort: "unread" }),
        ),
      ),
    );
    mount("/inbox?scope=updates&sort=unread");
    await ready();
    const key = inboxSearchKeys.search({
      scope: "updates",
      q: "",
      group: "page",
      sort: "unread",
      page: 1,
    });
    lastClient.setQueryData(
      key,
      makeSearchResponse(
        new URL("https://example.test/?scope=updates&group=page"),
        items,
        { sort: "unread" },
      ),
    );
    const expected = [MENTION_2.id, older.id, MENTION_1.id];
    const visible = () => rows().map((row) => row.dataset.inboxRowCheckbox);
    try {
      fireEvent.click(rows()[0] as HTMLInputElement);
      fireEvent.click(button("read"));
      await waitFor(() => expect(visible()).toEqual(expected));
      const sorted = lastClient.getQueryData<InboxSearchResponse>(key);
      expect(sorted?.items.map((i) => i.id)).toEqual(expected);
      expect(sorted?.groups?.map((g) => g.items.map((i) => i.id))).toEqual([
        [MENTION_2.id],
        [older.id, MENTION_1.id],
      ]);
    } finally {
      hold.release();
    }
    await waitFor(() => expect(lastClient.isMutating()).toBe(0));
    expect(visible()).toEqual(expected);
  });

  it("keeps the newer Done when an earlier Mark read fails and counts the row only once", async () => {
    const read = gate();
    const { searchCalls } = setupMock({ items: updates });
    server.use(
      http.post(`*${R.inboxBulk}`, async ({ request }) => {
        const { action } = (await request.json()) as InboxBulkBody;
        if (action === "read") {
          await read.pending;
          return HttpResponse.json(
            { error: { code: "internal", message: "Read failed" } },
            { status: 500 },
          );
        }
        return HttpResponse.json({ ok: true, action, updated: 1, skipped: 0 });
      }),
    );
    mount("/inbox?scope=updates");
    await ready();
    const n = searchCalls.length;
    try {
      fireEvent.click(rows()[0] as HTMLInputElement);
      fireEvent.click(button("read"));
      await waitFor(() =>
        expect(document.querySelectorAll(".oa-ib-row.unread")).toHaveLength(1),
      );
      expect(rows()).toHaveLength(2);
      fireEvent.click(rows()[0] as HTMLInputElement);
      fireEvent.click(button("done"));
      await waitFor(() => expect(rows()).toHaveLength(1));
      await waitFor(() => expect(lastClient.isMutating()).toBe(1));
    } finally {
      read.release();
    }
    expect(await screen.findByText("Read failed")).toBeVisible();
    await waitFor(() => expect(lastClient.isMutating()).toBe(0));
    expect(rows().map((i) => i.dataset.inboxRowCheckbox)).toEqual([
      MENTION_2.id,
    ]);
    expect(lastClient.getQueryData(qk.me)).toMatchObject({
      inbox: { unreadUpdates: 1 },
    });
    expect(searchCalls).toHaveLength(n);
  });

  it("reconciles partial Mark read with the returned IDs and time, and rolls back a refused Done", async () => {
    const done = gate();
    const updatedAt = "2026-12-15T12:34:56.000Z";
    setupMock({ items: updates });
    server.use(
      http.post(`*${R.inboxBulk}`, async ({ request }) => {
        const { action } = (await request.json()) as InboxBulkBody;
        if (action === "read")
          return HttpResponse.json({
            ok: true,
            action,
            updated: 1,
            skipped: 1,
            updatedAt,
            updatedIds: [MENTION_1.id],
          });
        await done.pending;
        return HttpResponse.json(
          { error: { code: "internal", message: "Done refused" } },
          { status: 500 },
        );
      }),
    );
    mount("/inbox?scope=updates");
    await ready();
    selectAll();
    fireEvent.click(button("read"));
    expect(await screen.findByText(/Updated 1 item; 1 skipped/)).toBeVisible();
    const current = () =>
      lastClient
        .getQueriesData<InboxSearchResponse>({
          queryKey: inboxSearchKeys.lists(),
        })
        .find(([, data]) => data?.scope === "updates" && !data.parsed.raw)?.[1];
    expect(current()?.items.map((item) => item.readAt)).toEqual([
      updatedAt,
      null,
    ]);
    expect(current()?.total).toBe(2);
    try {
      selectAll();
      fireEvent.click(button("done"));
      await waitFor(() => expect(rows()).toHaveLength(0));
      expect(lastClient.getQueryData(qk.me)).toMatchObject({
        inbox: { unreadUpdates: 0 },
      });
    } finally {
      done.release();
    }
    expect(await screen.findByText("Done refused")).toBeVisible();
    expect(rows().map((i) => i.checked)).toEqual([true, true]);
    expect(current()?.items.map((item) => item.readAt)).toEqual([
      updatedAt,
      null,
    ]);
    expect(lastClient.getQueryData(qk.me)).toMatchObject({
      inbox: { unreadUpdates: 1 },
    });
  });

  it("decrements unread badges and marks cached updates read before the server replies", async () => {
    const hold = gate();
    const stale = gate();
    let refetching = false;
    const { searchCalls } = setupMock({
      items: updates,
      delayBulk: () => hold.pending,
      delaySearch: () => (refetching ? stale.pending : undefined),
    });
    mount("/inbox?scope=updates");
    await ready();
    lastClient.setQueryData(inboxKey, {
      pageParams: [null],
      pages: [
        {
          ...LEGACY_INBOX,
          needsYou: [],
          updates,
          counts: { needsYou: 0, unreadUpdates: 2 },
        },
      ],
    });
    try {
      fireEvent.click(
        document.querySelector("[data-inbox-select-all]") as HTMLElement,
      );
      fireEvent.click(button("read"));
      await waitFor(() =>
        expect(document.querySelectorAll(".oa-ib-row.read")).toHaveLength(2),
      );
      expect(rows()).toHaveLength(2);
      expect(lastClient.getQueryData(qk.me)).toMatchObject({
        inbox: { unreadUpdates: 0 },
      });
      expect(lastClient.getQueryData(inboxKey)).toMatchObject({
        pages: [
          {
            counts: { unreadUpdates: 0 },
            updates: updates.map((i) => ({
              id: i.id,
              readAt: expect.any(String),
            })),
          },
        ],
      });
      // Simulate a focus refresh started during the POST. Its pre-write
      // response must never replace a confirmed receipt.
      const n = searchCalls.length;
      refetching = true;
      const inFlight = lastClient.refetchQueries({
        queryKey: inboxSearchKeys.lists(),
        type: "active",
      });
      await waitFor(() => expect(searchCalls.length).toBeGreaterThan(n));
      hold.release();
      await waitFor(() => expect(lastClient.isMutating()).toBe(0));
      expect(lastClient.isFetching({ queryKey: inboxSearchKeys.lists() })).toBe(
        0,
      );
      stale.release();
      await inFlight;
      expect(document.querySelectorAll(".oa-ib-row.read")).toHaveLength(2);
      expect(rows()).toHaveLength(2);
    } finally {
      hold.release();
      stale.release();
    }
    await waitFor(() => expect(lastClient.isMutating()).toBe(0));
  });
  it.each(["read", "done", "unsnooze"] as const)(
    "optimistically applies multi-item %s",
    async (action) => {
      const hold = gate();
      const wake = action === "unsnooze";
      const items = [MENTION_1, MENTION_2].map((item) => ({
        ...item,
        kind: wake ? ("request" as const) : item.kind,
        snoozed: wake,
      }));
      const { bulkRequests } = setupMock({
        items,
        delayBulk: () => hold.pending,
      });
      mount(wake ? "/inbox?q=is%3Asnoozed" : "/inbox");
      await ready();
      try {
        if (wake) {
          // The toolbar has no Wake action. Exercise two concurrent row buttons.
          for (const b of screen.getAllByRole("button", { name: /^Unsnooze:/ }))
            fireEvent.click(b);
        } else {
          fireEvent.click(rows()[0] as HTMLInputElement);
          fireEvent.click(rows()[1] as HTMLInputElement);
          fireEvent.click(button(action));
        }
        await waitFor(() => expect(rows()).toHaveLength(0));
        await waitFor(() =>
          expect(bulkRequests.flatMap((r) => r.body.itemIds)).toHaveLength(2),
        );
        expect(lastClient.getQueryData(qk.me)).toMatchObject({
          inbox: { needsYou: wake ? 2 : 0 },
        });
      } finally {
        hold.release();
      }
      await waitFor(() => expect(lastClient.isMutating()).toBe(0));
    },
  );

  it("#5581 renders mobile Snooze menu outside the scrollable strip with accessible names and Escape focus return", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 640px)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      setupMock({
        items: [
          {
            ...LIVE_1,
            canWithdraw: true,
            withdrawTarget: { threadId: "t_rel", commentId: "c_live_1" },
          },
          MENTION_1,
        ],
      });
      mount("/inbox");
      await ready();

      fireEvent.click(rows()[0] as HTMLInputElement);
      const toolbar = screen.getByRole("toolbar", {
        name: "Bulk triage actions",
      });
      const strip = toolbar.querySelector(
        "[data-inbox-bulk-strip]",
      ) as HTMLElement;
      expect(strip).not.toBeNull();

      const snoozeBtn = within(toolbar).getByRole("button", { name: "Snooze" });
      const muteBtn = within(toolbar).getByRole("button", {
        name: "Mute source",
      });
      const clearBtn = within(toolbar).getByRole("button", {
        name: "Clear selection",
      });
      expect(snoozeBtn).toHaveAttribute("title", "Snooze");
      expect(muteBtn).toHaveAttribute("title", "Mute source");
      expect(clearBtn).toHaveAttribute("title", "Clear selection");
      expect(strip.contains(snoozeBtn)).toBe(true);
      expect(strip.contains(muteBtn)).toBe(true);
      expect(strip.contains(clearBtn)).toBe(false);

      // Opening Snooze renders the menu inside the bulk bar but outside the scrollable strip.
      fireEvent.click(snoozeBtn);
      const menu = screen.getByRole("menu", { name: "Snooze duration" });
      expect(toolbar.contains(menu)).toBe(true);
      expect(strip.contains(menu)).toBe(false);

      // ArrowDown moves between menuitems; Escape closes and returns focus to Snooze.
      const items = within(menu).getAllByRole("menuitem");
      items[0]?.focus();
      fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(document.activeElement).toBe(items[1]);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(
        screen.queryByRole("menu", { name: "Snooze duration" }),
      ).toBeNull();
      expect(document.activeElement).toBe(snoozeBtn);
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});
