import {
  INBOX_SEARCH_V2_FLAG,
  type Inbox,
  type InboxFacetsResponse,
  type InboxSearchItem,
  InboxSearchItemSchema,
  type InboxSearchResponse,
  parseInboxQuery,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useMarkArtifactUpdatesRead } from "../src/api/inbox-read";
import { inboxSearchKeys } from "../src/api/inbox-search";
import { qk } from "../src/api/queries";
import { inboxKey } from "../src/foryou/api";
import { applyOnlyLiveQuery, scopeForQuery } from "../src/inbox/searchModel";
import { installHarness, lastClient, mount, server, wrapper } from "./harness";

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
  awaySince: new Date(Date.now() - 8 * 86_400_000).toISOString(),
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
  level: "update",
  kind: "mention",
  artifact: { id: "a_edit", title: "Edit Any Artifact" },
  actor: { kind: "user", id: "u_sam", name: "Sam Rivera", me: false },
  text: "Sam Rivera mentioned you: Ready for Stage 1?",
  href: "/a/a_edit?thread=t_edit&comment=c_mention",
  createdAt: new Date(Date.now() - 25 * 60_000).toISOString(),
  readAt: null,
  scope: "updates",
  folder: { id: "fld_oa", name: "Open Artifacts" },
  snoozed: false,
  agentState: null,
  agentHarness: null,
  liveBucket: "live",
  project: null,
};

const STALE_HUMAN: InboxSearchItem = {
  ...AWAY_ASK_2,
  actor: MENTION_ITEM.actor,
  agentState: null,
  awaySince: undefined,
  agentHarness: null,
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
  hosted?: boolean;
  onSearch?: (url: URL) => Response | Promise<Response>;
  onFacets?: (url: URL) => Response;
}) {
  const searchV2 = opts?.searchV2 ?? true;
  const foldersEnabled = opts?.foldersEnabled ?? false;
  const searchCalls: URL[] = [];
  const facetCalls: URL[] = [];
  const filterCalls: URL[] = [];

  server.use(
    http.get(`*${R.me}`, () => {
      const me = structuredClone(fixtures.me);
      if (opts?.hosted) me.instance.hosted = true;
      me.flags[INBOX_SEARCH_V2_FLAG] = searchV2;
      me.flags["folders.enabled"] = foldersEnabled;
      me.inbox = { needsYou: 4, unreadUpdates: 2 };
      return HttpResponse.json(me);
    }),
    http.get(`*${R.meInbox}`, () => HttpResponse.json(LEGACY_INBOX)),
    http.get(`*${R.inboxFilters}`, ({ request }) => {
      filterCalls.push(new URL(request.url));
      return HttpResponse.json({ filters: [] });
    }),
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
        items = scope === "needs_you" ? [] : [MENTION_ITEM];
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
        project: [
          {
            value: "open-artifacts",
            label: "open-artifacts",
            id: "github.com/open-artifacts-ai/open-artifacts",
            count: 4,
          },
          {
            value: "billing",
            label: "billing",
            id: "github.com/acme/billing",
            count: 1,
          },
        ],
      };
      const filtered = catalog[kind].filter(
        (f) => !q || f.label.toLowerCase().includes(q),
      );
      return HttpResponse.json({ kind, q, facets: filtered });
    }),
  );

  return { searchCalls, facetCalls, filterCalls };
}

describe("standalone system Ask compatibility (#4730)", () => {
  // Exercise the real router up to the browser's document navigation.
  // An href alone can look correct while the SPA opens its 404 page.
  function watchNavigation(router: ReturnType<typeof mount>) {
    const navigate = router.navigate;
    return vi
      .spyOn(router, "navigate")
      .mockImplementation((opts) =>
        opts.reloadDocument ? Promise.resolve() : navigate(opts),
      );
  }
  const question = "Link product and design?";
  const href = "/bus/links/confirm#system:link_proposal";
  const decider = { kind: "user", name: "Sam", id: "sam", me: true };
  const item = InboxSearchItemSchema.parse({
    id: "system:link_proposal",
    kind: "ask",
    level: "needs_you",
    scope: "needs_you",
    urgency: "approval",
    artifact: null,
    actor: null,
    text: question,
    href,
    createdAt: LIVE_ASK_1.createdAt,
    readAt: null,
    snoozed: false,
    agentState: null,
    agentHarness: null,
    folder: null,
    project: null,
    systemAsk: {
      id: "link_proposal",
      artifactId: null,
      kind: "bus_reach_link",
      createdAt: LIVE_ASK_1.createdAt,
      ask: {
        question,
        decider,
        to: [decider],
        role: "decide",
        irreversible: true,
        closed: false,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        options: [
          { id: "confirm", label: "Confirm", action: "share" },
          { id: "reject", label: "Reject" },
        ],
      },
    },
  });
  it("shows time alone in For you and legacy Inbox for link and stream Asks", async () => {
    const streamQuestion = "Create a write-only key for stream “metrics”?";
    const stream = InboxSearchItemSchema.parse({
      ...item,
      id: "system:stream_key",
      href: "/bus/stream-keys/approve/key",
      text: streamQuestion,
      // A blank title must render the same way as the link's missing page.
      artifact: { id: "page", title: "" },
      systemAsk: {
        ...item.systemAsk,
        id: "stream_key",
        kind: "stream_key_mint",
        ask: {
          ...item.systemAsk?.ask,
          question: streamQuestion,
          options: [
            { id: "approve", label: "Create key" },
            { id: "deny", label: "Deny" },
          ],
        },
      },
    });
    const needsYou = [item, stream].map((row) => ({
      ...row,
      createdAt: new Date().toISOString(),
    }));
    setupMock({ searchV2: false });
    server.use(
      http.get(`*${R.meInbox}`, () =>
        HttpResponse.json({ ...LEGACY_INBOX, needsYou }),
      ),
    );
    mount("/inbox");
    function expectTimeAlone(link: HTMLElement) {
      const row = link.closest("li");
      if (!row) throw new Error("Missing Ask row");
      expect(within(row).getByText("just now")).toBeVisible();
      expect(row).not.toHaveTextContent('on ""');
    }
    for (const { text } of needsYou) {
      expectTimeAlone(await screen.findByRole("link", { name: text }));
    }
    fireEvent.click(screen.getByRole("button", { name: /^For you/ }));
    const bell = await screen.findByRole("dialog", { name: "For you" });
    for (const { text } of needsYou) {
      expectTimeAlone(await within(bell).findByText(text));
    }
  });
  it.each([
    { hosted: false, searchV2: false },
    { hosted: true, searchV2: false },
    { hosted: false, searchV2: true },
    { hosted: true, searchV2: true },
  ])(
    "keeps the existing review link without a page or inline approval (hosted=$hosted, search=$searchV2)",
    async ({ hosted, searchV2 }) => {
      setupMock({
        hosted,
        searchV2,
        onSearch: (url) => HttpResponse.json(makeSearchResponse(url, [item])),
      });
      server.use(
        http.get(`*${R.meInbox}`, () =>
          HttpResponse.json({
            ...LEGACY_INBOX,
            needsYou: [item],
          }),
        ),
      );
      const router = mount("/inbox");
      const link = await screen.findByRole("link", { name: question });
      expect(link).toHaveAttribute("href", href);
      expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
      if (searchV2)
        expect(
          screen.getByRole("button", { name: `Snooze: ${question}` }),
        ).toBeEnabled();
      const navigation = watchNavigation(router);
      fireEvent.click(link);
      await waitFor(() =>
        expect(navigation).toHaveBeenCalledWith(
          expect.objectContaining({ href, reloadDocument: true }),
        ),
      );
    },
  );
  it.each([
    href,
    "/bus/reach/confirm#system:reach_proposal",
    "/bus/stream-keys/approve/request",
  ])(
    "hands an existing window's notification navigation back to the server for %s",
    async (path) => {
      setupMock();
      const worker = Object.assign(new EventTarget(), {
        getRegistration: vi.fn().mockResolvedValue(undefined),
      });
      vi.stubGlobal("Notification", { permission: "denied" });
      vi.stubGlobal("PushManager", function PushManager() {});
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: worker,
      });
      try {
        const router = mount("/inbox");
        await screen.findByRole("combobox", { name: "Search inbox query" });
        const navigation = watchNavigation(router);
        act(() => {
          worker.dispatchEvent(
            new MessageEvent("message", {
              data: { oa: "notification-open", href: path },
            }),
          );
        });
        await waitFor(() =>
          expect(navigation).toHaveBeenCalledWith(
            expect.objectContaining({ href: path, reloadDocument: true }),
          ),
        );
      } finally {
        Reflect.deleteProperty(navigator, "serviceWorker");
        vi.unstubAllGlobals();
      }
    },
  );
});

describe("Inbox row details (#4986)", () => {
  const project = {
    namespace: "github.com/open-artifacts-ai/open-artifacts",
    label: "open-artifacts",
  };

  it("shows a matching location once and filters on the original project, preserving the rest of the query", async () => {
    const folder = { id: "fld_oa", name: "OPEN_ -  Artifacts" };
    const item = { ...LIVE_ASK_1, folder, project };
    setupMock({
      foldersEnabled: true,
      onSearch: (url) =>
        HttpResponse.json(makeSearchResponse(url, [item], { total: 26 })),
    });
    const router = mount("/inbox?q=type%3Aask+release&page=2");
    const button = await screen.findByRole("button", {
      name: "Filter by project open-artifacts",
    });
    const description = `Project · ${project.namespace}\nFolder · ${folder.name}`;
    expect(button).toHaveAttribute("title", description);
    expect(button).toHaveAttribute("aria-description", description);
    expect(button).toHaveTextContent(project.label);
    expect(document.querySelector(".oa-ib-row-meta")).not.toHaveTextContent(
      /OPEN_/,
    );
    expect(router.state.location.searchStr).toContain("page=2");
    fireEvent.click(button);
    await waitFor(() =>
      expect(router.state.location.searchStr).toBe(
        "?q=type%3Aask+project%3Aopen-artifacts+release",
      ),
    );
    expect(
      screen.getByRole("combobox", { name: "Search inbox query" }),
    ).toHaveValue("release");
  });

  it("keeps a different folder static and avoids a second equivalent project filter on Updates", async () => {
    const item = {
      ...MENTION_ITEM,
      folder: { id: "launch", name: "Launch" },
      project,
    };
    setupMock({
      hosted: true,
      foldersEnabled: true,
      onSearch: (url) =>
        HttpResponse.json(makeSearchResponse(url, [item], { total: 26 })),
    });
    const router = mount(
      "/inbox?scope=updates&q=repo%3A%22Open+Artifacts%22&page=2",
    );
    const folder = await screen.findByTitle("Folder · Launch");
    expect(folder.tagName).toBe("SPAN");
    expect(folder.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
    expect(folder).toHaveTextContent("Folder Launch");
    expect(screen.getByText("Mention")).toHaveClass("oa-ib-badge");
    const button = screen.getByRole("button", {
      name: "Filter by project open-artifacts",
    });
    expect(button).toHaveAttribute(
      "aria-description",
      `Project · ${project.namespace}`,
    );
    fireEvent.click(button);
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("page=2"),
    );
    const search = new URLSearchParams(router.state.location.searchStr);
    expect(search.get("scope")).toBe("updates");
    expect(parseInboxQuery(search.get("q") ?? "").filters.project).toEqual([
      "Open Artifacts",
    ]);
  });

  it("keeps all statuses, respects folders.enabled and omits absent metadata", async () => {
    const item: InboxSearchItem = {
      ...LIVE_ASK_1,
      agentState: "away",
      snoozed: true,
      project,
    };
    const bare: InboxSearchItem = {
      ...LIVE_ASK_2,
      artifact: { id: "a_lib", title: "" },
      actor: null,
      agentHarness: null,
      agentState: null,
      urgency: "plain",
      folder: null,
    };
    setupMock({
      foldersEnabled: false,
      onSearch: (url) =>
        HttpResponse.json(makeSearchResponse(url, [item, bare])),
    });
    mount("/inbox");
    const button = await screen.findByRole("button", {
      name: "Filter by project open-artifacts",
    });
    expect(button).toHaveAttribute("title", `Project · ${project.namespace}`);
    expect(button).toHaveAttribute(
      "aria-description",
      `Project · ${project.namespace}`,
    );
    const badges = document.querySelectorAll(".oa-ib-row-meta .oa-ib-badge");
    expect(Array.from(badges, (badge) => badge.textContent)).toEqual([
      "Approval",
      "Snoozed",
      "Away",
    ]);
    expect(badges[1]?.querySelector("svg")).toBeInTheDocument();
    const meta = document.querySelector(
      `[data-inbox-search-row="${bare.id}"] .oa-ib-row-meta`,
    );
    expect(meta?.querySelector("time")).toHaveAttribute(
      "datetime",
      bare.createdAt,
    );
    expect(meta?.textContent).toBe(meta?.querySelector("time")?.textContent);
    expect(
      meta?.querySelector(".oa-ib-byline, .oa-ib-statuses, .oa-ib-context"),
    ).toBeNull();
  });

  it.each([false, true])(
    "omits the redundant Reply pill and empty statuses wrapper on Updates while keeping distinct update badges (#5229, hosted=%s)",
    async (hosted) => {
      const replyItem: InboxSearchItem = {
        ...MENTION_ITEM,
        id: "r_1",
        kind: "reply",
        text: "Sam Rivera replied: Looks ready to ship.",
        href: "/a/a_edit?thread=t_edit&comment=c_reply",
        project,
      };
      const awayReplyItem: InboxSearchItem = {
        ...MENTION_ITEM,
        id: "r_away",
        kind: "reply",
        actor: LIVE_ASK_1.actor,
        agentState: "away",
        text: "Manager replied while away.",
        href: "/a/a_edit?thread=t_edit&comment=c_reply_away",
      };
      const shareItem: InboxSearchItem = {
        ...MENTION_ITEM,
        id: "s_1",
        kind: "share",
        text: "Sam Rivera shared Edit Any Artifact",
        href: "/a/a_edit",
      };
      const machineItem: InboxSearchItem = {
        ...MENTION_ITEM,
        id: "mu_1",
        kind: "machine_update",
        artifact: null,
        actor: null,
        machineLabel: "MacBook Pro",
        text: "Update failed its self-check",
        href: "/agents",
      };
      const commentItem: InboxSearchItem = {
        ...MENTION_ITEM,
        id: "c_1",
        kind: "comment",
        text: "Sam Rivera commented on Edit Any Artifact",
        href: "/a/a_edit?thread=t_edit&comment=c_1",
      };
      setupMock({
        hosted,
        foldersEnabled: true,
        onSearch: (url) =>
          HttpResponse.json(
            makeSearchResponse(url, [
              replyItem,
              awayReplyItem,
              MENTION_ITEM,
              shareItem,
              machineItem,
              commentItem,
            ]),
          ),
      });
      mount("/inbox?scope=updates");
      await screen.findByText("Sam Rivera replied: Looks ready to ship.");

      const badgesIn = (id: string) => {
        const row = document.querySelector<HTMLElement>(
          `[data-inbox-search-row="${id}"]`,
        );
        expect(row).not.toBeNull();
        return {
          statuses: row?.querySelector(".oa-ib-statuses"),
          badges: Array.from(
            row?.querySelectorAll(".oa-ib-badge") ?? [],
            (el) => el.textContent,
          ),
          meta: row?.querySelector(".oa-ib-row-meta"),
        };
      };

      const reply = badgesIn(replyItem.id);
      expect(reply.statuses).toBeNull();
      expect(reply.badges).toEqual([]);
      expect(reply.meta?.textContent).not.toContain("Reply");
      expect(reply.meta?.querySelector("button.oa-ib-datum")).toHaveTextContent(
        project.label,
      );

      const awayReply = badgesIn(awayReplyItem.id);
      expect(awayReply.statuses).not.toBeNull();
      expect(awayReply.badges).toEqual(["Away"]);

      expect(badgesIn(MENTION_ITEM.id).badges).toEqual(["Mention"]);
      expect(badgesIn(shareItem.id).badges).toEqual(["Share"]);
      expect(badgesIn(machineItem.id).badges).toEqual(["Machine"]);
      expect(badgesIn(commentItem.id).badges).toEqual(["Comment"]);
    },
  );
});

describe("Inbox presence and the >7d drawer (#4904)", () => {
  const idle: InboxSearchItem = {
    ...LIVE_ASK_1,
    urgency: "plain",
    waitingSince: undefined,
    createdAt: AWAY_ASK_1.createdAt,
  };
  const recentAway: InboxSearchItem = {
    ...AWAY_ASK_2,
    awaySince: new Date(Date.now() - 15 * 60_000).toISOString(),
    liveBucket: "live",
  };
  const row = (id: string) =>
    document.querySelector<HTMLElement>(`[data-inbox-search-row="${id}"]`);

  it.each([false, true])(
    "shows the 45-minute Ask and live or unknown agents without an Away pill (hosted=%s)",
    async (hosted) => {
      const machine: InboxSearchItem = {
        ...idle,
        id: "ask:workstation",
        actor: {
          kind: "agent",
          name: "Leo-Workstation",
          me: true,
          linked: false,
        },
        text: "Leo-Workstation asks: Which cleanup work should start first?",
        decision: undefined,
        createdAt: new Date(Date.now() - 45 * 60_000).toISOString(),
        agentState: null,
        agentHarness: null,
      };
      const timeout: InboxSearchItem = {
        ...idle,
        id: "ask:timeout",
        agentState: null,
        decision: undefined,
        text: "Manager asks: Keep the old build?",
      };
      const items = [
        machine,
        LIVE_ASK_2,
        idle,
        timeout,
        recentAway,
        AWAY_ASK_1,
      ];
      setupMock({
        hosted,
        onSearch: (url) => {
          const q = url.searchParams.get("q") ?? "";
          return HttpResponse.json(
            makeSearchResponse(
              url,
              q.includes("agent:live") ? [idle, LIVE_ASK_2] : items,
            ),
          );
        },
      });
      mount("/inbox");
      const toggle = await screen.findByRole("button", {
        name: /Away or stale agents \(>7d\) · 1 item$/,
      });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(document.querySelector("[data-inbox-summary]")).toHaveTextContent(
        "5 in main list, 1 in drawer",
      );
      expect(row(machine.id)).toHaveTextContent("45 min ago");
      for (const item of [idle, LIVE_ASK_2, machine, timeout]) {
        const el = row(item.id);
        expect(el).toBeVisible();
        expect(el).not.toHaveTextContent("Away");
        expect(
          el?.querySelector("[data-presence]")?.getAttribute("data-presence"),
        ).toBe(item.agentState === "live" ? "on" : undefined);
      }
      // A verified, recent disconnect gets an honest badge, but stays above the drawer.
      expect(row(recentAway.id)).toHaveTextContent("Away");
      expect(row(AWAY_ASK_1.id)).toBeNull();
      fireEvent.click(toggle);
      expect(row(AWAY_ASK_1.id)).toHaveTextContent("Away");
      expect(
        row(AWAY_ASK_1.id)?.closest("[data-inbox-away-body]"),
      ).not.toBeNull();
      expect(row(recentAway.id)?.closest("[data-inbox-away-body]")).toBeNull();
    },
  );

  it("auto-opens agent:away for actual disconnects and switches to connected agents only", async () => {
    setupMock({
      onSearch: (url) => {
        const q = url.searchParams.get("q");
        const items =
          q === "agent:away"
            ? [recentAway, AWAY_ASK_1]
            : q === "agent:live"
              ? [idle, LIVE_ASK_2]
              : [];
        return HttpResponse.json(makeSearchResponse(url, items));
      },
    });
    mount("/inbox?q=agent%3Aaway");
    const toggle = await screen.findByRole("button", {
      name: /Away or stale agents \(>7d\) · 1 item$/,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      document.querySelector('[data-inbox-token="agent:away"]'),
    ).toBeVisible();
    expect(screen.getAllByText("Away")).toHaveLength(2);
    expect(row(idle.id)).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Only live (agent:live)" }),
    );
    await waitFor(() => expect(row(idle.id)).toBeVisible());
    expect(
      document.querySelector('[data-inbox-token="agent:live"]'),
    ).toBeVisible();
    expect(row(LIVE_ASK_2.id)).toBeVisible();
    expect(screen.queryByText("Away")).toBeNull();
    expect(document.querySelector("[data-inbox-away-drawer]")).toBeNull();
  });

  it("does not show a stale waiting status alongside a confirmed disconnect", async () => {
    const disconnected: InboxSearchItem = {
      ...LIVE_ASK_2,
      agentState: "away",
      awaySince: new Date().toISOString(),
    };
    setupMock({
      onSearch: (url) =>
        HttpResponse.json(makeSearchResponse(url, [disconnected])),
    });
    mount("/inbox");
    expect(await screen.findByText("Away")).toBeVisible();
    expect(row(disconnected.id)).not.toHaveTextContent(/waiting \d+/);
  });

  it("does not badge a whole stale page group Away when a human Ask is in it", async () => {
    setupMock({
      onSearch: (url) =>
        HttpResponse.json(makeSearchResponse(url, [AWAY_ASK_1, STALE_HUMAN])),
    });
    mount("/inbox?group=page");
    fireEvent.click(
      await screen.findByRole("button", {
        name: /Away or stale agents \(>7d\) · 2 items/,
      }),
    );
    const group = await screen.findByRole("region", {
      name: "OAuth store move (#1008)",
    });
    expect(within(group).queryByText("Away (>7d)")).toBeNull();
    fireEvent.click(
      within(group).getByRole("button", { name: "OAuth store move (#1008)" }),
    );
    expect(row(STALE_HUMAN.id)).not.toHaveTextContent("Away");
    expect(row(AWAY_ASK_1.id)).toHaveTextContent("Away");
  });
});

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
    // Preset counts use limit=1.
    const listCalls = () =>
      searchCalls.filter((u) => u.searchParams.get("limit") !== "1");
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(0));
    expect(listCalls()[0]?.searchParams.get("scope")).toBe("needs_you");
    expect(listCalls()[0]?.searchParams.get("group")).toBe("date");
    expect(listCalls()[0]?.searchParams.get("page")).toBe("1");

    // Click a built-in preset -> updates URL & highlights active preset.
    const presetStrip = screen.getByRole("group", { name: "Quick presets" });
    const blockingBtn = within(presetStrip).getByRole("button", {
      name: /Blocking now/,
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

    // Switching view tab resets query and sets scope.
    const tablist = screen.getByRole("tablist", { name: "Inbox views" });
    fireEvent.click(within(tablist).getByRole("tab", { name: /Updates/ }));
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

  it("project: autocomplete (and its aliases and negation) shows server facets and inserts the token (#4593)", async () => {
    const { facetCalls } = setupMock({ searchV2: true });
    const router = mount("/inbox");
    const input = await screen.findByRole("combobox", {
      name: "Search inbox query",
    });
    fireEvent.focus(input);
    const listbox = await screen.findByRole("listbox", {
      name: "Search qualifier suggestions",
    });

    // Facets and URL navigation debounce independently. A visible suggestion
    // can still precede the previous input's navigation on a busy runner.
    async function typePrefix(value: string, suggestion: string) {
      fireEvent.change(input, { target: { value } });
      await waitFor(() => {
        expect(router.state.status).toBe("idle");
        expect(
          new URLSearchParams(router.state.location.searchStr).get("q"),
        ).toBe(value);
        expect(
          within(listbox).getByRole("option", { selected: true }),
        ).toHaveTextContent(suggestion);
      });
    }

    await typePrefix("project:open", "project:open-artifacts");
    expect(within(listbox).getByText("4 items")).toBeInTheDocument();
    expect(within(listbox).queryByText("project:billing")).toBeNull();
    expect(
      facetCalls.some(
        (u) =>
          u.searchParams.get("kind") === "project" &&
          u.searchParams.get("q") === "open",
      ),
    ).toBe(true);

    await typePrefix("-repo:bill", "-project:billing");
    await typePrefix("ns:open", "project:open-artifacts");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain(
        "project%3Aopen-artifacts",
      ),
    );
  });

  it("toggles Group by Page: singletons render flat, multi-item groups collapse by default, and Q4 away drawer stays active", async () => {
    const liveAsk1b: InboxSearchItem = {
      ...LIVE_ASK_1,
      id: "ask:c_live_1b",
      text: "Manager asks: Confirm staging smoke checks for v0.42.1?",
      href: "/a/a_rel?thread=t_rel_2",
      decision: LIVE_ASK_1.decision
        ? {
            ...LIVE_ASK_1.decision,
            threadId: "t_rel_2",
            commentId: "c_live_1b",
            question: "Confirm staging smoke checks for v0.42.1?",
          }
        : undefined,
    };
    const { searchCalls } = setupMock({
      searchV2: true,
      onSearch: (url) => {
        const q = url.searchParams.get("q") ?? "";
        const items = q.includes("agent:live")
          ? [LIVE_ASK_1, liveAsk1b, LIVE_ASK_2]
          : [LIVE_ASK_1, liveAsk1b, LIVE_ASK_2, AWAY_ASK_1, AWAY_ASK_2];
        return HttpResponse.json(makeSearchResponse(url, items));
      },
    });
    const router = mount("/inbox");
    await screen.findByRole("combobox", { name: "Search inbox query" });

    const pageGroupBtn = screen.getByRole("button", { name: "Group: Page" });
    fireEvent.click(pageGroupBtn);
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("group=page"),
    );
    expect(pageGroupBtn).toHaveAttribute("aria-pressed", "true");

    // Multi-item live page group is collapsed by default with count badge, Open page and Snooze all.
    // Ask-only group: Done all is hidden (#4433 hide_done_show_withdraw).
    const relSection = await screen.findByRole("region", {
      name: "Release Checklist v0.42",
    });
    expect(within(relSection).getByText("2 items")).toBeInTheDocument();
    expect(
      within(relSection).getByRole("link", { name: "Open page" }),
    ).toHaveAttribute("href", "/a/a_rel");
    expect(
      within(relSection).queryByRole("button", { name: /Done all/i }),
    ).toBeNull();
    expect(
      within(relSection).getByRole("button", { name: /Snooze all/i }),
    ).toBeInTheDocument();

    const relToggle = within(relSection).getByRole("button", {
      name: "Release Checklist v0.42",
    });
    expect(relToggle).toHaveAttribute("aria-expanded", "false");
    expect(
      within(relSection).queryByRole("link", {
        name: "Approve production deploy for v0.42.1?",
      }),
    ).toBeNull();

    // Expanding reveals its child items.
    fireEvent.click(relToggle);
    expect(relToggle).toHaveAttribute("aria-expanded", "true");
    expect(relSection.querySelector(".oa-ib-row-page")).toBeNull();
    expect(
      within(relSection).getByRole("link", {
        name: "Approve production deploy for v0.42.1?",
      }),
    ).toBeInTheDocument();

    // Singleton live page renders as an ordinary flat row with NO group header.
    expect(
      screen.getByRole("link", {
        name: "Pick single Filter popover vs inline dropdowns?",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("region", { name: "Library Header Simplification" }),
    ).toBeNull();

    // Q4 away/stale drawer remains active in Group: Page, folded by default.
    const awayToggle = screen.getByRole("button", {
      name: /Away or stale agents \(>7d\) · 2 items/,
    });
    expect(awayToggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("region", { name: "OAuth store move (#1008)" }),
    ).toBeNull();

    // Expanding away drawer reveals the grouped away page (also collapsed by default).
    fireEvent.click(awayToggle);
    expect(awayToggle).toHaveAttribute("aria-expanded", "true");
    const oauthSection = await screen.findByRole("region", {
      name: "OAuth store move (#1008)",
    });
    const oauthToggle = within(oauthSection).getByRole("button", {
      name: "OAuth store move (#1008)",
    });
    expect(oauthToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(oauthToggle);
    expect(oauthToggle).toHaveAttribute("aria-expanded", "true");
    expect(
      within(oauthSection).getByRole("link", {
        name: "Migrate legacy OAuth rows lazily?",
      }),
    ).toBeInTheDocument();

    // Clicking "Only live (agent:live)" inside Group: Page filters to live while preserving group=page.
    fireEvent.click(
      screen.getByRole("button", { name: "Only live (agent:live)" }),
    );
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("agent%3Alive"),
    );
    expect(router.state.location.searchStr).toContain("group=page");
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Away or stale agents/ }),
      ).toBeNull(),
    );
    expect(
      searchCalls.some(
        (u) =>
          u.searchParams.get("q") === "agent:live" &&
          u.searchParams.get("group") === "page",
      ),
    ).toBe(true);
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

  it("withdraws empty feedback immediately through the debounce and pending request", async () => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { searchCalls } = setupMock({
      onSearch: async (url) => {
        if (url.searchParams.get("q") === "other") await pending;
        return HttpResponse.json(makeSearchResponse(url, []));
      },
    });
    mount("/inbox?q=nonexistent");
    await screen.findByRole("heading", {
      name: 'No inbox items match "nonexistent"',
    });
    const requested = () =>
      searchCalls.some(
        (url) =>
          url.searchParams.get("q") === "other" &&
          url.searchParams.get("limit") !== "1",
      );
    const expectPending = () => {
      expect(document.querySelector("[data-inbox-empty]")).toBeNull();
      expect(document.querySelector("[data-inbox-stream]")).toHaveAttribute(
        "aria-busy",
        "true",
      );
      expect(
        document.querySelector("[data-inbox-search-spinner]"),
      ).toBeInTheDocument();
      expect(screen.getByText("Searching inbox...")).toBeVisible();
    };
    try {
      fireEvent.change(
        screen.getByRole("combobox", { name: "Search inbox query" }),
        { target: { value: "other" } },
      );
      expect(requested()).toBe(false);
      expectPending();
      await waitFor(() => expect(requested()).toBe(true));
      expectPending();
    } finally {
      release();
    }
    await screen.findByRole("heading", {
      name: 'No inbox items match "other"',
    });
    expect(document.querySelector("[data-inbox-loading]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await screen.findByRole("heading", { name: "Nothing is waiting on you." });
    expect(document.querySelector("[data-inbox-empty]")).toHaveTextContent(
      /^Nothing is waiting on you\.$/,
    );
    expect(screen.getByRole("tab", { name: /Updates/ })).toHaveTextContent("2");
    expect(document.querySelector("[data-inbox-stream]")).not.toHaveAttribute(
      "aria-busy",
    );
  });

  it("hides settled empty feedback while the same query refetches", async () => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refreshing = false;
    setupMock({
      onSearch: async (url) => {
        if (refreshing) await pending;
        return HttpResponse.json(
          makeSearchResponse(url, refreshing ? [LIVE_ASK_1] : []),
        );
      },
    });
    mount("/inbox");
    await screen.findByText("Nothing is waiting on you.");
    refreshing = true;
    try {
      void lastClient.invalidateQueries({ queryKey: inboxSearchKeys.lists() });
      await screen.findByText("Searching inbox...");
      expect(document.querySelector("[data-inbox-empty]")).toBeNull();
    } finally {
      release();
    }
    await screen.findByRole("link", { name: /Approve production deploy/ });
  });

  it("switches tabs through skeleton rows without borrowing results or empty feedback", async () => {
    let pending = Promise.resolve();
    setupMock({
      onSearch: async (url) => {
        const scope = url.searchParams.get("scope") ?? "needs_you";
        if (url.searchParams.get("limit") !== "1") await pending;
        return HttpResponse.json(
          makeSearchResponse(url, scope === "needs_you" ? [LIVE_ASK_1] : []),
        );
      },
    });
    mount("/inbox");
    await screen.findByRole("link", { name: /Approve production deploy/ });
    let release = () => {};
    pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      fireEvent.click(screen.getByRole("tab", { name: /Updates/ }));
      await screen.findByText("Loading inbox...");
      expect(document.querySelectorAll(".oa-ib-skel-row")).toHaveLength(5);
      expect(
        document.querySelector("[data-inbox-search-row], [data-inbox-empty]"),
      ).toBeNull();
    } finally {
      release();
    }
    await screen.findByRole("heading", { name: "You’re all caught up." });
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
    mount("/inbox?scope=updates");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't load Inbox.");
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await screen.findByRole("link", {
      name: "Approve production deploy for v0.42.1?",
    });
  });

  it("rejects protocol-relative // hrefs and safely encodes artifact IDs in fallback and Group by Page links", async () => {
    const maliciousItem: InboxSearchItem = {
      ...LIVE_ASK_1,
      id: "ask:evil_1",
      artifact: { id: "a/evil?x=1", title: "Malicious ID Artifact" },
      // Normalizes to `//evil.com/x` via URL resolution; safePath must reject it
      // and fall back to `/a/${encodeURIComponent(id)}`.
      href: "/a/..//evil.com/x",
      decision: LIVE_ASK_1.decision
        ? {
            ...LIVE_ASK_1.decision,
            question: "Should //evil.com/x be blocked?",
          }
        : undefined,
    };
    const maliciousItem2: InboxSearchItem = {
      ...maliciousItem,
      id: "ask:evil_2",
      decision: maliciousItem.decision
        ? {
            ...maliciousItem.decision,
            commentId: "c_evil_2",
            question: "Second ask on encoded artifact?",
          }
        : undefined,
    };
    setupMock({
      searchV2: true,
      onSearch: (url) =>
        HttpResponse.json(
          makeSearchResponse(url, [maliciousItem, maliciousItem2]),
        ),
    });
    mount("/inbox");

    const rowLink = await screen.findByRole("link", {
      name: "Should //evil.com/x be blocked?",
    });
    expect(rowLink).toHaveAttribute("href", "/a/a%2Fevil%3Fx%3D1");

    // Group by Page "Open page" link on multi-item group also encodes artifact IDs.
    fireEvent.click(screen.getByRole("button", { name: "Group: Page" }));
    const grp = await screen.findByRole("region", {
      name: "Malicious ID Artifact",
    });
    expect(
      within(grp).getByRole("link", { name: "Open page" }),
    ).toHaveAttribute("href", "/a/a%2Fevil%3Fx%3D1");
  });

  it("does not expose or insert stale facet suggestions during the 140ms debounce window", async () => {
    setupMock({ searchV2: true });
    const router = mount("/inbox");
    const input = await screen.findByRole("combobox", {
      name: "Search inbox query",
    });

    fireEvent.focus(input);
    const listbox = await screen.findByRole("listbox", {
      name: "Search qualifier suggestions",
    });

    // Wait for `page:OAuth` facet to resolve first.
    fireEvent.change(input, { target: { value: "page:OAuth" } });
    await within(listbox).findByText('page:"OAuth store move (#1008)"');

    // Immediately change prefix to `page:Release` and press Enter before debounce resolves.
    fireEvent.change(input, { target: { value: "page:Release" } });
    expect(
      within(listbox).queryByText('page:"OAuth store move (#1008)"'),
    ).toBeNull();
    expect(within(listbox).getByText("Loading pages…")).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("q=page%3ARelease"),
    );
    expect((input as HTMLInputElement).value).not.toContain("OAuth");
    expect(router.state.location.searchStr).not.toContain("OAuth");
  });

  it("renders selected qualifiers as inline chips inside the funnel bar without duplicating them in input, and supports typing + Backspace-to-remove", async () => {
    setupMock({ searchV2: true });
    const router = mount("/inbox");
    const input = (await screen.findByRole("combobox", {
      name: "Search inbox query",
    })) as HTMLInputElement;
    const filterBar = input.closest(".oa-ib-filter-bar") as HTMLElement;
    expect(filterBar).not.toBeNull();

    fireEvent.focus(input);
    const listbox = await screen.findByRole("listbox", {
      name: "Search qualifier suggestions",
    });

    fireEvent.change(input, { target: { value: "page:OAuth" } });
    await within(listbox).findByText('page:"OAuth store move (#1008)"');
    fireEvent.keyDown(input, { key: "Enter" });

    // Wait for URL sync to commit the qualifier.
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("OAuth"),
    );

    // Chip lives INSIDE .oa-ib-filter-bar (not duplicated in input.value or a second row below).
    expect(
      filterBar.querySelector(
        "[data-inbox-token='page:\"OAuth store move (#1008)\"']",
      ),
    ).not.toBeNull();
    expect(document.querySelector(".oa-ib-tok-strip")).toBeNull();
    expect(input.value).toBe("");

    // Typing a second qualifier + space promotes it cleanly into a second inline chip.
    fireEvent.change(input, { target: { value: "type:ask " } });
    expect(
      filterBar.querySelector('[data-inbox-token="type:ask"]'),
    ).not.toBeNull();
    expect(input.value).toBe("");
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("type%3Aask"),
    );

    // Pressing Backspace with empty input removes the last chip (type:ask) and keeps the first chip.
    fireEvent.keyDown(input, { key: "Backspace" });
    expect(filterBar.querySelector('[data-inbox-token="type:ask"]')).toBeNull();
    expect(
      filterBar.querySelector(
        "[data-inbox-token='page:\"OAuth store move (#1008)\"']",
      ),
    ).not.toBeNull();
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("type%3Aask"),
    );
    expect(router.state.location.searchStr).toContain("OAuth");
  });

  it("accepts highlighted root qualifier suggestion on ArrowDown + Enter instead of submitting raw query", async () => {
    setupMock({ searchV2: true });
    const router = mount("/inbox");
    const input = (await screen.findByRole("combobox", {
      name: "Search inbox query",
    })) as HTMLInputElement;

    fireEvent.focus(input);
    const listbox = await screen.findByRole("listbox", {
      name: "Search qualifier suggestions",
    });

    // Quick filters occupy indices 0..4; 5 ArrowDown presses highlight `is:`.
    for (let i = 0; i < 5; i += 1) {
      fireEvent.keyDown(input, { key: "ArrowDown" });
    }
    const isOpt = listbox.querySelector('[data-ac-option="is:"]');
    expect(isOpt).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("is:");
    // Popover remains open to choose a value for `is:` and does not submit `is:` yet.
    expect(
      screen.getByRole("listbox", { name: "Search qualifier suggestions" }),
    ).toBeInTheDocument();
    expect(router.state.location.searchStr).toBe("");
    expect(within(listbox).getByText("is:approval")).toBeInTheDocument();
  });

  it("moves keyboard focus to the highlighted row on j/k so Enter opens the row after clicking a preset", async () => {
    setupMock({ searchV2: true });
    const router = mount("/inbox");
    await screen.findByRole("link", {
      name: "Approve production deploy for v0.42.1?",
    });

    const presetStrip = screen.getByRole("group", { name: "Quick presets" });
    const blockingBtn = within(presetStrip).getByRole("button", {
      name: /Blocking now/,
    });
    blockingBtn.focus();
    fireEvent.click(blockingBtn);
    await waitFor(() =>
      expect(blockingBtn).toHaveAttribute("aria-pressed", "true"),
    );
    expect(document.activeElement).toBe(blockingBtn);

    // Press `j` while preset button is focused -> focus moves onto the highlighted row.
    fireEvent.keyDown(blockingBtn, { key: "j" });
    const firstRow = document.querySelector(
      '[data-inbox-search-row="ask:c_live_1"]',
    );
    expect(firstRow).toHaveAttribute("data-focused", "true");
    expect(document.activeElement).toBe(firstRow);

    // Press `Enter` on the now-focused element -> navigates to row instead of re-clicking preset.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/a/a_rel"),
    );
  });

  it("rewrites -agent:away cleanly to agent:live (never -agent:live) when clicking Only live", async () => {
    setupMock({
      searchV2: true,
      onSearch: (url) => {
        const q = url.searchParams.get("q") ?? "";
        const items =
          q.includes("agent:live") && !q.includes("-agent:live")
            ? [LIVE_ASK_1, LIVE_ASK_2]
            : [LIVE_ASK_1, STALE_HUMAN];
        return HttpResponse.json(makeSearchResponse(url, items));
      },
    });
    const router = mount("/inbox?q=type%3Aask+-agent%3Aaway");
    const onlyLiveBtn = await screen.findByRole("button", {
      name: "Only live (agent:live)",
    });

    fireEvent.click(onlyLiveBtn);
    const input = screen.getByRole("combobox", {
      name: "Search inbox query",
    }) as HTMLInputElement;
    const filterBar = input.closest(".oa-ib-filter-bar") as HTMLElement;

    await waitFor(() =>
      expect(
        filterBar.querySelector('[data-inbox-token="agent:live"]'),
      ).not.toBeNull(),
    );
    expect(
      filterBar.querySelector('[data-inbox-token="type:ask"]'),
    ).not.toBeNull();
    expect(
      filterBar.querySelector('[data-inbox-token="-agent:live"]'),
    ).toBeNull();
    expect(
      filterBar.querySelector('[data-inbox-token="-agent:away"]'),
    ).toBeNull();
    expect(input.value).toBe("");
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain(
        "q=type%3Aask+agent%3Alive",
      ),
    );
    expect(router.state.location.searchStr).not.toContain("-agent");
  });

  it("clamps out-of-range ?page=2 back to page 1 without showing inverted 26-5 range", async () => {
    const fiveItems: InboxSearchItem[] = Array.from({ length: 5 }, (_, i) => ({
      ...LIVE_ASK_1,
      id: `ask:item_${i}`,
      decision: LIVE_ASK_1.decision
        ? {
            ...LIVE_ASK_1.decision,
            commentId: `c_item_${i}`,
            question: `Item #${i + 1}`,
          }
        : undefined,
    }));
    setupMock({
      searchV2: true,
      onSearch: (url) => {
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page > 1) {
          return HttpResponse.json(
            makeSearchResponse(url, [], {
              total: 5,
              page,
              pageSize: 25,
              hasMore: false,
            }),
          );
        }
        return HttpResponse.json(
          makeSearchResponse(url, fiveItems, {
            total: 5,
            page: 1,
            pageSize: 25,
            hasMore: false,
          }),
        );
      },
    });

    const router = mount("/inbox?page=2");
    expect(document.body.textContent).not.toContain("Showing 26-5");

    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("page=2"),
    );
    await screen.findByRole("link", { name: "Item #1" });
    expect(document.querySelector("[data-inbox-summary]")).toHaveTextContent(
      "Showing 1-5 of 5",
    );
    expect(document.body.textContent).not.toContain("Showing 26-5");
  });

  it("renders live count badges on quick preset pills and hides them gracefully on error", async () => {
    setupMock({ searchV2: true });
    mount("/inbox");
    const presetStrip = await screen.findByRole("group", {
      name: "Quick presets",
    });

    await waitFor(() =>
      expect(
        presetStrip.querySelector('[data-inbox-preset-count="blocking-now"]'),
      ).toHaveTextContent("2"),
    );
    expect(
      presetStrip.querySelector('[data-inbox-preset-count="approvals"]'),
    ).toHaveTextContent("1");
    expect(
      presetStrip.querySelector('[data-inbox-preset="mentions"]'),
    ).toBeNull();
    expect(
      presetStrip.querySelector('[data-inbox-preset-count="snoozed"]'),
    ).toHaveTextContent("1");
    expect(
      presetStrip.querySelector('[data-inbox-preset-count="live-agents"]'),
    ).toHaveTextContent("2");
  });

  it.each(["mention", "reply"])(
    "routes typed type:%s from Needs you to Updates with the other search terms intact",
    async (kind) => {
      const { searchCalls } = setupMock();
      const router = mount("/inbox");
      const input = await screen.findByRole("combobox", {
        name: "Search inbox query",
      });
      const q = `from:Sam stage type:${kind}`;
      fireEvent.change(input, { target: { value: q } });
      if (kind === "reply") fireEvent.keyDown(input, { key: "Enter" });
      const result =
        kind === "mention" ? MENTION_ITEM.text : "Design published v2 mockups";
      expect(await screen.findByText(result)).toBeVisible();
      expect(screen.getByRole("tab", { name: /Updates/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(router.state.location.searchStr).toContain("scope=updates");
      const queries = searchCalls.filter((u) =>
        u.searchParams.get("q")?.includes("stage"),
      );
      expect(queries.length).toBeGreaterThan(0);
      for (const url of queries) {
        expect(url.searchParams.get("scope")).toBe("updates");
        expect(
          parseInboxQuery(url.searchParams.get("q") ?? "").filters,
        ).toEqual(parseInboxQuery(q).filters);
      }
    },
  );

  it("routes Read and Done to Updates only for positive qualifiers", () => {
    expect(scopeForQuery("needs_you", "is:done from:Sam")).toBe("updates");
    expect(scopeForQuery("needs_you", "is:read")).toBe("updates");
    expect(scopeForQuery("needs_you", '-is:done "is:read"')).toBe("needs_you");
    expect(scopeForQuery("all", "is:done")).toBe("all");
  });

  it("keeps the active scope for excluded or quoted qualifiers and cross-inbox searches", () => {
    expect(scopeForQuery("needs_you", "-type:mention -type:reply")).toBe(
      "needs_you",
    );
    expect(scopeForQuery("needs_you", '"type:mention"')).toBe("needs_you");
    expect(scopeForQuery("all", "type:reply")).toBe("all");
  });

  it("offers Mentions only in Updates and filters without changing the gold count", async () => {
    const { searchCalls } = setupMock();
    mount("/inbox");
    const strip = await screen.findByRole("group", { name: "Quick presets" });
    expect(within(strip).queryByText("Mentions")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /Updates/ }));
    const mention = await within(strip).findByRole("button", {
      name: "Mentions",
    });
    expect(
      within(strip)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Unread", "Mentions", "Replies"]);
    fireEvent.click(mention);
    expect(await screen.findByText(MENTION_ITEM.text)).toBeVisible();
    expect(
      document.querySelector('[data-inbox-search-row="m_1"] .oa-ib-row-link'),
    ).toHaveAttribute("href", MENTION_ITEM.href);
    expect(
      searchCalls.some(
        (u) =>
          u.searchParams.get("scope") === "updates" &&
          u.searchParams.get("q") === "type:mention",
      ),
    ).toBe(true);
    expect(mention).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("tab", { name: /Needs you/ })).toHaveTextContent(
      "4",
    );
    expect(document.querySelector("[data-inbox-row-snooze]")).toBeNull();
    fireEvent.click(mention);
    await screen.findByText("Design published v2 mockups");
    expect(mention).toHaveAttribute("aria-pressed", "false");
  });

  it("applyOnlyLiveQuery strips only agent state tokens while preserving harness qualifiers", () => {
    expect(applyOnlyLiveQuery("agent:codex -agent:away")).toBe(
      "agent:codex agent:live",
    );
    expect(
      applyOnlyLiveQuery("-agent:claude-code agent:STALE -agent:LIVE type:ask"),
    ).toBe("-agent:claude-code type:ask agent:live");
  });

  it("uses exact agent:live total for the Live agents preset badge rather than the live-or-recent bucket count", async () => {
    setupMock({
      searchV2: true,
      onSearch: (url) => {
        const q = url.searchParams.get("q") ?? "";
        if (q === "agent:live") {
          return HttpResponse.json(
            makeSearchResponse(url, [LIVE_ASK_1, LIVE_ASK_2], { total: 2 }),
          );
        }
        // Unfiltered needs_you includes a non-agent recent mention (agentState: null, liveBucket: "live"),
        // so splitLiveAway.liveCount is 3 while agent:live total is 2.
        const items = [LIVE_ASK_1, LIVE_ASK_2, MENTION_ITEM, AWAY_ASK_1];
        return HttpResponse.json(makeSearchResponse(url, items));
      },
    });

    mount("/inbox");
    const presetStrip = await screen.findByRole("group", {
      name: "Quick presets",
    });
    await waitFor(() =>
      expect(document.querySelector("[data-inbox-summary]")).toHaveTextContent(
        "3 in main list, 1 in drawer",
      ),
    );
    await waitFor(() =>
      expect(
        presetStrip.querySelector('[data-inbox-preset-count="live-agents"]'),
      ).toHaveTextContent("2"),
    );
  });

  it("keeps Previous enabled while page 2 is loading over page 1 placeholder data", async () => {
    const pendingPage2: { resolve: ((res: Response) => void) | null } = {
      resolve: null,
    };
    const page2Requested = new Promise<void>((resolve) => {
      setupMock({
        searchV2: true,
        onSearch: (url) => {
          const page = Number(url.searchParams.get("page") ?? "1");
          if (page === 2) {
            resolve();
            return new Promise<Response>((res) => {
              pendingPage2.resolve = res;
            });
          }
          const page1Items = Array.from({ length: 25 }, (_, i) => ({
            ...LIVE_ASK_1,
            id: `ask:p1_${i}`,
            decision: LIVE_ASK_1.decision
              ? {
                  ...LIVE_ASK_1.decision,
                  commentId: `c_p1_${i}`,
                  question: `Page 1 item ${i + 1}`,
                }
              : undefined,
          }));
          return HttpResponse.json(
            makeSearchResponse(url, page1Items, {
              total: 35,
              page: 1,
              pageSize: 25,
              hasMore: true,
            }),
          );
        },
      });
    });

    const router = mount("/inbox");
    await screen.findByRole("link", { name: "Page 1 item 1" });
    expect(
      screen.getByRole("button", { name: "Previous page" }),
    ).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await page2Requested;
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("page=2"),
    );

    // Placeholder page 1 data is still rendered, yet Previous must be enabled for state.page === 2.
    expect(
      screen.getByRole("link", { name: "Page 1 item 1" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous page" })).toBeEnabled();

    // Resolve the in-flight page 2 response cleanly.
    const page2Items = Array.from({ length: 10 }, (_, i) => ({
      ...LIVE_ASK_1,
      id: `ask:p2_${i}`,
      decision: LIVE_ASK_1.decision
        ? {
            ...LIVE_ASK_1.decision,
            commentId: `c_p2_${i}`,
            question: `Page 2 item ${i + 1}`,
          }
        : undefined,
    }));
    pendingPage2.resolve?.(
      HttpResponse.json(
        makeSearchResponse(
          new URL("http://localhost/inbox?page=2"),
          page2Items,
          {
            total: 35,
            page: 2,
            pageSize: 25,
            hasMore: false,
          },
        ),
      ),
    );
    await screen.findByRole("link", { name: "Page 2 item 1" });
    expect(screen.getByRole("button", { name: "Previous page" })).toBeEnabled();
  });

  it("keeps ?page=2 intact and Previous enabled when page 2 fails without cached data", async () => {
    setupMock({
      searchV2: true,
      onSearch: (url) => {
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page === 2) {
          return HttpResponse.json(
            { error: { code: "internal", message: "boom" } },
            { status: 500 },
          );
        }
        return HttpResponse.json(
          makeSearchResponse(url, [LIVE_ASK_1], {
            total: 26,
            page: 1,
            pageSize: 25,
            hasMore: true,
          }),
        );
      },
    });

    const router = mount("/inbox?page=2");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't load Inbox.");
    expect(router.state.location.searchStr).toContain("page=2");

    const prevBtn = screen.getByRole("button", { name: "Previous page" });
    expect(prevBtn).toBeEnabled();

    fireEvent.click(prevBtn);
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("page=2"),
    );
    await screen.findByRole("link", {
      name: "Approve production deploy for v0.42.1?",
    });
  });

  it("clamps ?page=2 back to page 1 when total is 0 and replaces pagination with the settled summary", async () => {
    setupMock({
      searchV2: true,
      onSearch: (url) => {
        const page = Number(url.searchParams.get("page") ?? "1");
        return HttpResponse.json(
          makeSearchResponse(url, [], {
            total: 0,
            page,
            pageSize: 25,
            hasMore: false,
          }),
        );
      },
    });

    const router = mount("/inbox?q=nonexistent&page=2");
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("page=2"),
    );
    await screen.findByText(/No inbox items match/);
    expect(screen.getByText("0 results")).toBeVisible();
    expect(screen.getByText("Settled")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Previous page" })).toBeNull();
  });

  it("uses flat single-column v3 layout: no nested rail, two tabs, contextual Save filter, and ? shortcuts popover", async () => {
    setupMock({ searchV2: true });
    mount("/inbox");

    const input = await screen.findByRole("combobox", {
      name: "Search inbox query",
    });

    // No nested second sidebar / rail or always-on shortcut legend bar.
    expect(
      screen.queryByRole("complementary", {
        name: "Inbox views and saved filters",
      }),
    ).toBeNull();
    expect(document.querySelector(".oa-ib-rail")).toBeNull();
    expect(document.querySelector(".oa-ib-frame")).toBeNull();
    expect(document.querySelector(".oa-ib-shortcuts-hint")).toBeNull();

    const tablist = screen.getByRole("tablist", { name: "Inbox views" });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs.map((t) => t.getAttribute("data-inbox-view"))).toEqual([
      "needs_you",
      "updates",
    ]);
    // Contextual Save filter button is hidden on empty query, visible when query is active.
    expect(document.querySelector("[data-inbox-save-query]")).toBeNull();
    fireEvent.change(input, { target: { value: "agent:live" } });
    expect(
      screen.getByRole("button", { name: "Save filter" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(document.querySelector("[data-inbox-save-query]")).toBeNull();

    // Quiet ? button and ? key toggle Keyboard Shortcuts popover (and ? is ignored inside inputs).
    const helpBtn = screen.getByRole("button", { name: "Keyboard shortcuts" });
    expect(helpBtn).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("dialog", { name: "Keyboard shortcuts" }),
    ).toBeNull();

    // Typing ? inside search input must NOT open shortcuts popover.
    input.focus();
    fireEvent.keyDown(input, { key: "?" });
    expect(
      screen.queryByRole("dialog", { name: "Keyboard shortcuts" }),
    ).toBeNull();
    input.blur();

    // Pressing ? outside inputs opens the shortcuts popover, Escape closes it.
    fireEvent.keyDown(window, { key: "?" });
    const pop = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    expect(pop).toBeInTheDocument();
    expect(helpBtn).toHaveAttribute("aria-expanded", "true");
    expect(within(pop).getByText("Focus filter")).toBeInTheDocument();
    expect(within(pop).getByText("Mark Done")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "Keyboard shortcuts" }),
    ).toBeNull();
    expect(helpBtn).toHaveAttribute("aria-expanded", "false");

    // Clicking ? button toggles it open and closed.
    fireEvent.click(helpBtn);
    expect(
      screen.getByRole("dialog", { name: "Keyboard shortcuts" }),
    ).toBeInTheDocument();
    fireEvent.click(helpBtn);
    expect(
      screen.queryByRole("dialog", { name: "Keyboard shortcuts" }),
    ).toBeNull();
  });

  it("supports ARIA tablist roving tabIndex and ArrowLeft/ArrowRight/Home/End keyboard switching on Needs you / Updates", async () => {
    setupMock({ searchV2: true });
    const router = mount("/inbox");
    await screen.findByRole("combobox", { name: "Search inbox query" });
    const tab = (name: RegExp) =>
      within(screen.getByRole("tablist", { name: "Inbox views" })).getByRole(
        "tab",
        { name },
      );

    // Initial roving tabIndex: active tab is 0, inactive tabs are -1.
    expect(tab(/Needs you/)).toHaveAttribute("aria-selected", "true");
    expect(tab(/Needs you/)).toHaveAttribute("tabindex", "0");
    expect(tab(/Updates/)).toHaveAttribute("tabindex", "-1");

    // ArrowRight moves to Updates, focuses it, and updates roving tabIndex + URL.
    tab(/Needs you/).focus();
    fireEvent.keyDown(tab(/Needs you/), { key: "ArrowRight" });
    expect(document.activeElement).toBe(tab(/Updates/));
    await waitFor(() =>
      expect(router.state.location.searchStr).toBe("?scope=updates"),
    );
    expect(tab(/Updates/)).toHaveAttribute("aria-selected", "true");
    expect(tab(/Updates/)).toHaveAttribute("tabindex", "0");
    expect(tab(/Needs you/)).toHaveAttribute("tabindex", "-1");

    for (const [key, from, to, search] of [
      ["ArrowRight", /Updates/, /Needs you/, ""],
      ["ArrowLeft", /Needs you/, /Updates/, "?scope=updates"],
      ["Home", /Updates/, /Needs you/, ""],
      ["End", /Needs you/, /Updates/, "?scope=updates"],
    ] as const) {
      fireEvent.keyDown(tab(from), { key });
      await waitFor(() => expect(router.state.location.searchStr).toBe(search));
      expect(tab(to)).toHaveFocus();
      expect(tab(to)).toHaveAttribute("aria-selected", "true");
    }
  });

  it("does not clear the active query when pressing Home on already-selected Needs you or End on already-selected Updates", async () => {
    setupMock({ searchV2: true });
    const router = mount("/inbox?q=agent%3Alive");
    await screen.findByRole("combobox", { name: "Search inbox query" });
    const tablist = screen.getByRole("tablist", { name: "Inbox views" });
    const needsYouTab = within(tablist).getByRole("tab", {
      name: /Needs you/,
    });
    const updatesTab = within(tablist).getByRole("tab", { name: /Updates/ });

    // Home on already-selected Needs you preserves the current query & chip.
    expect(
      document.querySelector(
        '.oa-ib-filter-bar [data-inbox-token="agent:live"]',
      ),
    ).not.toBeNull();
    needsYouTab.focus();
    fireEvent.keyDown(needsYouTab, { key: "Home" });
    expect(document.activeElement).toBe(needsYouTab);
    expect(router.state.location.searchStr).toBe("?q=agent%3Alive");
    expect(
      document.querySelector(
        '.oa-ib-filter-bar [data-inbox-token="agent:live"]',
      ),
    ).not.toBeNull();

    // Switching to Updates via ArrowRight DOES switch tab and clear query.
    fireEvent.keyDown(needsYouTab, { key: "ArrowRight" });
    expect(document.activeElement).toBe(updatesTab);
    await waitFor(() =>
      expect(router.state.location.searchStr).toBe("?scope=updates"),
    );

    await router.navigate({
      to: "/inbox",
      search: { scope: "updates", q: "is:unread" } as never,
    });
    fireEvent.keyDown(updatesTab, { key: "End" });
    expect(updatesTab).toHaveFocus();
    expect(router.state.location.searchStr).toContain("is%3Aunread");
  });

  it("commits valid typed qualifier tokens into inside-bar chips on blur while keeping invalid qualifiers as raw text", async () => {
    setupMock({ searchV2: true });
    const router = mount("/inbox");
    const input = await screen.findByRole("combobox", {
      name: "Search inbox query",
    });

    // Type a valid qualifier without trailing space or Enter, then blur (click away).
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "agent:live" } });
    expect(
      document.querySelector('[data-inbox-token="agent:live"]'),
    ).toBeNull();

    fireEvent.blur(input);
    expect(
      document.querySelector(
        '.oa-ib-filter-bar [data-inbox-token="agent:live"]',
      ),
    ).not.toBeNull();
    expect(input).toHaveValue("");
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("q=agent%3Alive"),
    );

    // Mixed valid qualifier + free text promotes only the qualifier chip and preserves free text.
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "type:ask deploy" } });
    fireEvent.blur(input);
    expect(
      document.querySelector('.oa-ib-filter-bar [data-inbox-token="type:ask"]'),
    ).not.toBeNull();
    expect(input).toHaveValue("deploy");

    // Unknown/invalid qualifier stays editable raw text with no false chip.
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "bogus:foo" } });
    fireEvent.blur(input);
    expect(document.querySelector('[data-inbox-token="bogus:foo"]')).toBeNull();
    expect(input).toHaveValue("bogus:foo");
  });

  it("commits completed qualifiers on blur even when focus moves to controls inside the filter bar, and Clear still clears everything", async () => {
    setupMock({ searchV2: true });
    const router = mount("/inbox");
    const input = await screen.findByRole("combobox", {
      name: "Search inbox query",
    });

    // Type agent:live, press Escape to close autocomplete, then tab to Clear and Save filter.
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "agent:live" } });
    fireEvent.keyDown(input, { key: "Escape" });

    const clearBtn = document.querySelector(
      "[data-inbox-search-clear]",
    ) as HTMLButtonElement | null;
    const saveBtn = document.querySelector(
      "[data-inbox-save-query]",
    ) as HTMLButtonElement | null;
    expect(clearBtn).not.toBeNull();
    expect(saveBtn).not.toBeNull();

    fireEvent.blur(input, { relatedTarget: clearBtn });
    expect(
      document.querySelector(
        '.oa-ib-filter-bar [data-inbox-token="agent:live"]',
      ),
    ).not.toBeNull();
    expect(input).toHaveValue("");

    // Tabbing onward to Save filter keeps the committed chip intact.
    saveBtn?.focus();
    expect(
      document.querySelector(
        '.oa-ib-filter-bar [data-inbox-token="agent:live"]',
      ),
    ).not.toBeNull();

    // Clicking Clear clears all chips and input cleanly (even when a new qualifier was typed right before clicking Clear).
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "type:ask" } });
    const clearBtnNow = document.querySelector(
      "[data-inbox-search-clear]",
    ) as HTMLButtonElement;
    fireEvent.blur(input, { relatedTarget: clearBtnNow });
    expect(
      document.querySelector('.oa-ib-filter-bar [data-inbox-token="type:ask"]'),
    ).not.toBeNull();
    fireEvent.click(clearBtnNow);
    expect(document.querySelectorAll("[data-inbox-token]")).toHaveLength(0);
    expect(input).toHaveValue("");
    await waitFor(() => expect(router.state.location.searchStr).toBe(""));
  });

  it("commits a completed qualifier when blurring directly to Save filter without focusing Clear first", async () => {
    setupMock({ searchV2: true });
    const router = mount("/inbox");
    const input = await screen.findByRole("combobox", {
      name: "Search inbox query",
    });

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "type:ask" } });

    const saveBtn = document.querySelector(
      "[data-inbox-save-query]",
    ) as HTMLButtonElement | null;
    expect(saveBtn).not.toBeNull();

    fireEvent.blur(input, { relatedTarget: saveBtn });
    expect(
      document.querySelector('.oa-ib-filter-bar [data-inbox-token="type:ask"]'),
    ).not.toBeNull();
    expect(input).toHaveValue("");
    await waitFor(() =>
      expect(router.state.location.searchStr).toContain("q=type%3Aask"),
    );
  });

  it("renders v3 page-group header subtitle 1:1 with mock: first item agent + harness, first item age, and collapsed/expanded state", async () => {
    const liveAsk1a: InboxSearchItem = {
      ...LIVE_ASK_1,
      createdAt: new Date(Date.now() - 8 * 3_600_000).toISOString(),
    };
    const liveAsk1b: InboxSearchItem = {
      ...LIVE_ASK_1,
      id: "ask:c_live_1b",
      actor: LIVE_ASK_2.actor,
      agentHarness: "claude-code",
      createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      text: "Design asks: Confirm staging visual diff?",
      href: "/a/a_rel?thread=t_rel_2",
      decision: LIVE_ASK_1.decision
        ? {
            ...LIVE_ASK_1.decision,
            threadId: "t_rel_2",
            commentId: "c_live_1b",
            question: "Confirm staging visual diff?",
          }
        : undefined,
    };
    setupMock({
      searchV2: true,
      onSearch: (url) =>
        HttpResponse.json(
          makeSearchResponse(url, [
            liveAsk1a,
            liveAsk1b,
            AWAY_ASK_1,
            AWAY_ASK_2,
          ]),
        ),
    });
    mount("/inbox?group=page");

    const relSection = await screen.findByRole("region", {
      name: "Release Checklist v0.42",
    });
    const subtitle = relSection.querySelector(
      '[data-inbox-group-subtitle="live:a_rel"]',
    );
    expect(subtitle).not.toBeNull();
    // Matches mock 1:1: first item full agent label with harness (no +N suffix) · first item age · collapsed/expanded.
    expect(subtitle?.textContent).toBe(
      "Manager for Leo (Antigravity) · 8 h ago · collapsed",
    );

    // Expanding updates subtitle hint to expanded; collapsing switches back to collapsed.
    const toggleBtn = within(relSection).getByRole("button", {
      name: "Release Checklist v0.42",
    });
    fireEvent.click(toggleBtn);
    expect(subtitle?.textContent).toBe(
      "Manager for Leo (Antigravity) · 8 h ago · expanded",
    );

    fireEvent.click(toggleBtn);
    expect(subtitle?.textContent).toBe(
      "Manager for Leo (Antigravity) · 8 h ago · collapsed",
    );
  });
});

describe("#4515 compact Inbox header on phones", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const stubPhone = (phone: boolean) =>
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: phone && query === "(max-width: 640px)",
          media: query,
          onchange: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );

  it("puts Saved filters in the title row on phones, with short sort text and a full accessible name", async () => {
    stubPhone(true);
    setupMock({ searchV2: true });
    mount("/inbox");
    await screen.findByRole("combobox", { name: "Search inbox query" });

    const saved = screen.getByRole("button", { name: /Saved filters/ });
    expect(saved.closest(".oa-ib-head")).not.toBeNull();
    expect(saved.closest(".oa-ib-tabbar")).toBeNull();
    expect(
      document.querySelectorAll("[data-inbox-saved-trigger]"),
    ).toHaveLength(1);

    const sort = screen.getByRole("button", { name: "Sort: Newest first" });
    expect(sort.querySelector(".oa-ib-mob-only")?.textContent).toBe("Newest");
    expect(sort.querySelector(".oa-ib-mob-hide")?.textContent?.trim()).toBe(
      "Sort: Newest first",
    );
    const date = document.querySelector('[data-inbox-group="date"]');
    expect(date?.querySelector(".oa-ib-mob-hide")?.textContent).toBe("Group: ");
  });

  it("keeps Saved filters at the right of the tab bar on desktop", async () => {
    stubPhone(false);
    setupMock({ searchV2: true });
    mount("/inbox");
    await screen.findByRole("combobox", { name: "Search inbox query" });

    const saved = screen.getByRole("button", { name: /Saved filters/ });
    expect(saved.closest(".oa-ib-tabbar")).not.toBeNull();
    expect(saved.closest(".oa-ib-head")).toBeNull();
    expect(
      document.querySelector("[data-inbox-shortcuts-trigger]"),
    ).not.toBeNull();
  });
});

it("keeps snoozed rows out of All while its search is pending", async () => {
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  setupMock({
    onSearch: async (url) => {
      const q = url.searchParams.get("q");
      if (!q) await pending;
      const items =
        q === "is:snoozed"
          ? [{ ...LIVE_ASK_1, snoozed: true }]
          : [MENTION_ITEM];
      return HttpResponse.json(makeSearchResponse(url, items));
    },
  });
  mount("/inbox?q=is%3Asnoozed");
  const row = await screen.findByRole("link", {
    name: /Approve production deploy/,
  });
  const all = screen.getByRole("button", { name: /^All\d*$/ });
  try {
    fireEvent.click(all);
    await waitFor(() => expect(all).toHaveAttribute("aria-pressed", "true"));
    expect(row).not.toBeInTheDocument();
  } finally {
    release();
  }
});

it("keeps a viewed thread in Updates, clears Unread and the bell, and rolls back only the failed view", async () => {
  const items: InboxSearchItem[] = [
    MENTION_ITEM,
    { ...MENTION_ITEM, id: "reply", kind: "reply" },
    {
      ...MENTION_ITEM,
      id: "other",
      kind: "comment",
      href: "/a/a_edit?thread=other",
    },
    { ...MENTION_ITEM, id: "share", kind: "share", href: "/a/a_edit" },
  ];
  const counts = { needsYou: 3, unreadUpdates: 4, openDecisions: 2 };
  lastClient.setQueryData(qk.me, { ...fixtures.me, inbox: counts });
  const key = (q: string) => [...inboxSearchKeys.lists(), q];
  const bell = [...inboxKey, "unread"];
  lastClient.setQueryData(bell, {
    pages: [{ ...LEGACY_INBOX, counts, updates: items }],
    pageParams: [null],
  });
  for (const q of ["", "is:unread", "type:mention", "type:reply"]) {
    const rows = q.startsWith("type:")
      ? items.filter((i) => q.endsWith(i.kind))
      : items;
    lastClient.setQueryData(
      key(q),
      makeSearchResponse(
        new URL(`https://test.invalid/?scope=updates&group=page&q=${q}`),
        rows,
      ),
    );
  }
  const resultFor = (q = "") =>
    lastClient.getQueryData<InboxSearchResponse>(key(q));
  const unread = () =>
    lastClient
      .getQueryData<{ pages: Inbox[] }>(bell)
      ?.pages[0]?.updates.map((i) => i.id);
  const me = () => lastClient.getQueryData<typeof fixtures.me>(qk.me)?.inbox;
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.post(`*${R.meInboxRead}`, async ({ request }) => {
      if ("threadId" in ((await request.json()) as object)) {
        await pending;
        return HttpResponse.json({ error: "failed" }, { status: 500 });
      }
      return HttpResponse.json({ read: 1 });
    }),
  );
  const { result } = renderHook(() => useMarkArtifactUpdatesRead(), {
    wrapper,
  });
  act(() =>
    result.current.mutate({ artifactId: "a_edit", threadId: "t_edit" }),
  );
  await waitFor(() => expect(unread()).toEqual(["other", "share"]));
  expect(me()).toEqual({ ...counts, unreadUpdates: 2 });
  expect(resultFor()?.items.map((i) => i.id)).toEqual(items.map((i) => i.id));
  expect(resultFor()?.items.map((i) => !!i.readAt)).toEqual([
    true,
    true,
    false,
    false,
  ]);
  expect(resultFor()?.groups?.[0]?.count).toBe(4);
  expect(resultFor("is:unread")?.groups?.[0]?.count).toBe(2);
  expect(resultFor("type:mention")?.total).toBe(1);
  expect(resultFor("type:reply")?.total).toBe(1);
  await act(async () => {
    await result.current.mutateAsync({ artifactId: "a_edit" });
  });
  expect(me()?.unreadUpdates).toBe(1);
  release();
  await waitFor(() => expect(unread()).toEqual(["m_1", "reply", "other"]));
  expect(me()).toEqual({ ...counts, unreadUpdates: 3 });
  expect(resultFor("is:unread")?.total).toBe(3);
  expect(resultFor()?.items.map((i) => !!i.readAt)).toEqual([
    false,
    false,
    false,
    true,
  ]);
  expect(resultFor("type:mention")?.items).toEqual([MENTION_ITEM]);
  expect(resultFor("type:reply")?.total).toBe(1);
});
