// #4145 Slice 3A: Searchable Inbox UI behind inbox.search_v2.
// Covers desktop 1280x800 and phone 390x844 in light & dark modes:
// flag-off parity, search bar + autocomplete popover, built-in presets,
// Group by Date vs Page, live-vs-away fold + 1-click agent:live,
// 25/page pagination, empty/error states, zero horizontal overflow,
// 40px+ mobile touch targets, and axe a11y checks.
// Set OA_4145_SHOTS_DIR to save PNG screenshots for visual comparison.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import {
  INBOX_SEARCH_V2_FLAG,
  type Inbox,
  type InboxFacetsResponse,
  type InboxSearchItem,
  type InboxSearchResponse,
  parseInboxQuery,
  R,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { expect, type Page, test } from "@playwright/test";
import { getResponse } from "msw";

const OUT = process.env.OA_4145_SHOTS_DIR;
const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js", {
  paths: [new URL("../../../packages/ui", import.meta.url).pathname],
});

const FIXED_NOW = new Date("2026-12-09T12:00:00.000Z");

const LIVE_1: InboxSearchItem = {
  id: "ask:c_live_1",
  level: "needs_you",
  kind: "ask",
  urgency: "approval",
  waitingSince: "2026-12-09T11:56:00.000Z",
  artifact: { id: "a_rel", title: "Release Checklist v0.42" },
  actor: {
    kind: "agent",
    name: "Manager",
    for: "Leo",
    me: false,
    linked: true,
    animal: { id: "jelly", color: 1 },
  },
  text: "Manager asks: Approve production deploy for v0.42.1 (Quonfig flags verified)?",
  href: "/a/a_rel?thread=t_rel",
  createdAt: "2026-12-09T11:56:00.000Z",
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
    question: "Approve production deploy for v0.42.1 (Quonfig flags verified)?",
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
  waitingSince: "2026-12-09T11:48:00.000Z",
  artifact: { id: "a_lib", title: "Library Header & Filters Simplification" },
  actor: {
    kind: "agent",
    name: "Design",
    for: "Leo",
    me: false,
    linked: true,
    animal: { id: "rabbit", color: 3 },
  },
  text: "Design asks: Pick Q1-A single Filter popover vs Q1-B inline dropdowns?",
  href: "/a/a_lib?thread=t_lib",
  createdAt: "2026-12-09T11:48:00.000Z",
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
    question: "Pick Q1-A single Filter popover vs Q1-B inline dropdowns?",
    answer: null,
    decidedByMe: false,
    changed: false,
  },
};

const LIVE_3: InboxSearchItem = {
  id: "m_live_3",
  level: "needs_you",
  kind: "request",
  artifact: { id: "a_edit", title: "Edit Any Artifact (Pen Icon)" },
  actor: {
    kind: "agent",
    name: "Product",
    me: false,
    linked: true,
    animal: { id: "fox", color: 4 },
  },
  text: "@leo Ready to queue Stage 1 behind artifacts.inline_edit?",
  href: "/a/a_edit?thread=t_edit",
  createdAt: "2026-12-09T11:36:00.000Z",
  readAt: null,
  scope: "needs_you",
  folder: { id: "fld_oa", name: "Open Artifacts" },
  snoozed: false,
  agentState: "live",
  agentHarness: "claude-code",
  liveBucket: "live",
  project: null,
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
  text: "OA Prop5 Opus W asks: Should legacy OAuth token rows migrate lazily on next refresh?",
  href: "/a/a_oauth?thread=t_oauth_1",
  createdAt: "2026-12-01T10:00:00.000Z",
  readAt: null,
  scope: "needs_you",
  folder: { id: "fld_infra", name: "Infra" },
  snoozed: false,
  agentState: "away",
  awaySince: "2026-12-01T11:00:00.000Z",
  agentHarness: "claude-code",
  liveBucket: "away",
  project: null,
  decision: {
    status: "open",
    threadId: "t_oauth_1",
    commentId: "c_away_1",
    question: "Should legacy OAuth token rows migrate lazily on next refresh?",
    answer: null,
    decidedByMe: false,
    changed: false,
  },
};

const AWAY_2: InboxSearchItem = {
  ...AWAY_1,
  id: "ask:c_away_2",
  text: "OA Prop5 Opus W asks: Keep fallback read on KV table for 1 release after D1 cutover?",
  href: "/a/a_oauth?thread=t_oauth_2",
  decision: {
    status: "open",
    threadId: "t_oauth_2",
    commentId: "c_away_2",
    question: "Keep fallback read on KV table for 1 release after D1 cutover?",
    answer: null,
    decidedByMe: false,
    changed: false,
  },
};

const LONG_AUTHOR =
  "International editorial planning assistant for the North American region";
const UPDATE_1: InboxSearchItem = {
  id: "u_1",
  level: "update",
  kind: "comment",
  artifact: {
    id: "a_docs",
    title: "International rollout and distribution schedule for next quarter",
  },
  actor: {
    kind: "agent",
    name: LONG_AUTHOR,
    me: false,
    linked: true,
    animal: { id: "rabbit", color: 3 },
  },
  text: "Published v2 Design of Record reflecting all 4 locked picks.",
  href: "/a/a_docs?thread=t_docs",
  createdAt: "2026-12-09T11:29:00.000Z",
  readAt: null,
  scope: "updates",
  folder: { id: "fld_oa", name: "Open Artifacts" },
  snoozed: false,
  agentState: "live",
  agentHarness: null,
  project: null,
};

function pastDecision(
  id: string,
  title: string,
  question: string,
  answer: string,
  previous?: string,
): InboxSearchItem {
  return {
    ...LIVE_1,
    id: `dec:${id}`,
    level: "update",
    kind: "ask",
    urgency: "plain",
    artifact: { id, title },
    text: question,
    href: `/a/${id}?thread=t_${id}`,
    scope: "decisions",
    readAt: LIVE_1.createdAt,
    waitingSince: undefined,
    liveBucket: undefined,
    folder: null,
    agentHarness: null,
    decision: {
      status: "decided",
      threadId: `t_${id}`,
      commentId: `c_${id}`,
      question,
      answer,
      decidedByMe: true,
      changed: !!previous,
      ...(previous && {
        was: {
          optionId: "before",
          label: previous,
          at: "2026-12-09T10:00:00.000Z",
        },
      }),
    },
  };
}

const decisionHistory = [
  pastDecision(
    "board",
    "Q4 board memo",
    "Which day should we send the board memo?",
    "Friday",
    "Thursday",
  ),
  pastDecision(
    "launch",
    "Launch brief",
    "Which headline should lead the launch?",
    "Meet the new Library",
  ),
  pastDecision(
    "team",
    "Team offsite",
    "How many seats do we need for the offsite?",
    "60 seats",
    "40 seats",
  ),
  pastDecision(
    "trial",
    "Pricing review",
    "What should the trial include?",
    "All features for 14 days",
  ),
  pastDecision(
    "regional",
    "International rollout and distribution schedule",
    "Which regional teams should see the launch plan before the board meeting?",
    "Share with all regional leads after the Friday review, then publish the final copy on Monday morning.",
    "Wait for the next board meeting before sharing with any regional leads.",
  ),
];

const LEGACY_INBOX: Inbox = {
  needsYou: [
    {
      id: "ask:c_live_1",
      level: "needs_you",
      kind: "ask",
      urgency: "approval",
      waitingSince: "2026-12-09T11:56:00.000Z",
      artifact: { id: "a_rel", title: "Release Checklist v0.42" },
      actor: LIVE_1.actor,
      text: LIVE_1.text,
      href: LIVE_1.href,
      createdAt: LIVE_1.createdAt,
      readAt: null,
    },
  ],
  later: [],
  updates: [UPDATE_1],
  cursor: null,
  counts: { needsYou: 5, unreadUpdates: 2 },
};

const settled = (page: Page) =>
  page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running"),
  );

async function saveShot(page: Page, name: string) {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await settled(page);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
}

async function checkNoOverflow(page: Page, width: number) {
  const sw = await page.evaluate(
    () => (document.scrollingElement as Element).scrollWidth,
  );
  expect(sw).toBeLessThanOrEqual(width);
}

async function checkAxe(page: Page) {
  await page.mouse.move(0, 0);
  await settled(page);
  await page.addScriptTag({ path: AXE });
  const violations = await page.evaluate(async () => {
    // @ts-expect-error injected
    const res = await axe.run(document, { resultTypes: ["violations"] });
    return res.violations
      .filter(
        (v: { impact: string }) =>
          v.impact === "serious" || v.impact === "critical",
      )
      .map(
        (v: { id: string; impact: string; nodes: { target: string[] }[] }) =>
          `${v.impact} ${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`,
      );
  });
  expect(violations, violations.join("\n")).toEqual([]);
}

function buildSearchPayload(
  url: URL,
  opts?: {
    paginate?: boolean;
    forceError?: boolean;
    empty?: boolean;
    updates?: InboxSearchItem[];
  },
): InboxSearchResponse {
  const q = url.searchParams.get("q") ?? "";
  const scope = (url.searchParams.get("scope") ??
    "needs_you") as InboxSearchResponse["scope"];
  const group = (url.searchParams.get("group") ??
    "date") as InboxSearchResponse["group"];
  const page = Number(url.searchParams.get("page") ?? "1") || 1;
  const pageSize = Number(url.searchParams.get("limit") ?? "25") || 25;
  const parsed = parseInboxQuery(q);

  if (opts?.paginate) {
    const pageItems = Array.from(
      { length: page === 1 ? 25 : 10 },
      (_, idx) => ({
        ...LIVE_1,
        id: `ask:pg_${page}_${idx}`,
        decision: LIVE_1.decision
          ? {
              ...LIVE_1.decision,
              commentId: `pg_${page}_${idx}`,
              question: `Release gate #${(page - 1) * 25 + idx + 1}: verify staging flag?`,
            }
          : undefined,
      }),
    );
    return {
      items: pageItems,
      total: 35,
      page,
      pageSize,
      hasMore: page === 1,
      scope,
      group,
      parsed,
      splitLiveAway: {
        enabled: true,
        staleDays: 7,
        liveCount: 35,
        awayCount: 0,
      },
    };
  }

  let items: InboxSearchItem[] = [];
  if (opts?.empty || q.includes("empty-query-xyz")) {
    items = [];
  } else if (scope === "updates") {
    items = q.includes("type:mention")
      ? [{ ...UPDATE_1, kind: "mention" }]
      : (opts?.updates ?? [UPDATE_1]);
  } else if (scope === "decisions" || scope === "all") {
    const changed = parsed.filters.is.includes("changed");
    items = decisionHistory.filter(
      (item) =>
        (!changed || item.decision?.changed) &&
        (!q.includes("board") || item.artifact?.id === "board") &&
        (q.includes("regional")
          ? item.artifact?.id === "regional"
          : item.artifact?.id !== "regional"),
    );
  } else if (q.includes("is:approval")) {
    items = [LIVE_1];
  } else if (q.includes("is:snoozed")) {
    items = [];
  } else if (q.includes("type:mention")) {
    items = [];
  } else if (q.includes("type:ask") && q.includes("agent:live")) {
    items = [LIVE_1, LIVE_2];
  } else if (q.includes("agent:live")) {
    items = [LIVE_1, LIVE_2, LIVE_3];
  } else {
    items = [LIVE_1, LIVE_2, LIVE_3, AWAY_1, AWAY_2];
  }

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
    total: items.length,
    page,
    pageSize,
    hasMore: false,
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
  };
}

async function mockInboxEnv(
  page: Page,
  opts: {
    searchV2: boolean;
    hosted?: boolean;
    foldersEnabled?: boolean;
    paginate?: boolean;
    updates?: InboxSearchItem[];
    failSearch?: boolean;
    palette?: boolean;
  },
) {
  const searchCalls: string[] = [];
  const facetCalls: string[] = [];
  const handlers = createHandlers({
    flags: {
      [INBOX_SEARCH_V2_FLAG]: opts.searchV2,
      "folders.enabled": opts.foldersEnabled ?? true,
    },
  });

  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === R.me) {
      const me = structuredClone(fixtures.me);
      if (opts.hosted !== undefined) {
        me.instance.hosted = opts.hosted;
      }
      me.flags[INBOX_SEARCH_V2_FLAG] = opts.searchV2;
      if (opts.palette) {
        me.flags["app.command_palette"] = true;
        me.flags["asks.phase2"] = true;
      }
      me.flags["folders.enabled"] = opts.foldersEnabled ?? true;
      me.inbox = { needsYou: 5, unreadUpdates: 2 };
      return route.fulfill({ json: me });
    }
    if (url.pathname === R.meInbox) {
      return route.fulfill({ json: LEGACY_INBOX });
    }
    if (url.pathname === R.inboxSearch) {
      searchCalls.push(url.toString());
      if (opts.failSearch) {
        return route.fulfill({
          status: 500,
          json: { error: { code: "internal", message: "Search unavailable" } },
        });
      }
      return route.fulfill({
        json: buildSearchPayload(url, opts),
      });
    }
    if (url.pathname === R.inboxFacets) {
      facetCalls.push(url.toString());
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
          { value: "Product", label: "Product", count: 1, actorKind: "agent" },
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
            count: 4,
          },
          { value: "Infra", label: "Infra", id: "fld_infra", count: 2 },
        ],
        project: [],
      };
      return route.fulfill({
        json: {
          kind,
          q,
          facets: catalog[kind].filter(
            (f) => !q || f.label.toLowerCase().includes(q),
          ),
        },
      });
    }
    const response = await getResponse(
      handlers,
      new Request(url, { headers: { Authorization: "Bearer mock" } }),
    );
    return route.fulfill({
      status: response?.status ?? 404,
      contentType: "application/json",
      body: (await response?.text()) ?? "",
    });
  });

  return { searchCalls, facetCalls };
}

for (const vp of [
  { width: 1280, height: 800, label: "desktop-1280" },
  { width: 390, height: 844, label: "mobile-390" },
]) {
  for (const theme of ["light", "dark"] as const) {
    const capture = async (page: Page, scene: string) => {
      await checkNoOverflow(page, vp.width);
      expect(
        await page
          .locator(".oa-ib-list-box")
          .evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBe(0);
      await saveShot(page, `two-${scene}${vp.width}${theme}`);
    };

    test(`#5044 unread edge stays distinct from selection, focus and Needs you at ${vp.label} ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize(vp);
      await page.emulateMedia({ colorScheme: theme });
      await page.addInitScript(() =>
        localStorage.setItem("oa:shortcuts", "on"),
      );
      await mockInboxEnv(page, {
        searchV2: true,
        updates: [
          UPDATE_1,
          {
            ...UPDATE_1,
            id: "u_2",
            text: "Read note",
            readAt: UPDATE_1.createdAt,
          },
        ],
      });
      await page.goto("/inbox?mock=off");
      const edge = { pseudo: "before" } as const;
      const needs = page.locator(".oa-ib-row.needs").first();
      const amber =
        theme === "light" ? "rgb(232, 178, 44)" : "rgb(201, 154, 30)";
      await expect(needs).toHaveCSS(
        "box-shadow",
        `${amber} 3px 0px 0px 0px inset`,
      );
      await expect(needs).toHaveCSS("content", "none", edge);

      await page.getByRole("tab", { name: /Updates/ }).click();
      const row = page.locator('[data-inbox-search-row="u_1"]');
      const read = page.locator('[data-inbox-search-row="u_2"]');
      const accent =
        theme === "light" ? "rgb(35, 80, 208)" : "rgb(127, 156, 255)";
      await expect(row).toHaveCSS("background-color", accent, edge);
      await expect(row).toHaveCSS("left", "0px", edge);
      await expect(row.locator("[data-unread-dot]")).toHaveCount(0);
      const tint = await row.evaluate(
        (el) => getComputedStyle(el).backgroundColor,
      );
      await expect(read).not.toHaveCSS("background-color", tint);
      await page.locator('[data-inbox-group="page"]').click();
      await expect(page.locator(".oa-ib-list-box")).toHaveCSS(
        "overflow",
        "clip",
      );
      await page.locator(".oa-ib-grp-toggle").click();
      await expect(row).toHaveCSS("left", "0px", edge);
      await expect(row).toHaveCSS("width", "4px", edge);
      await expect(read).toHaveCSS("content", "none", edge);
      await page.keyboard.press("j");
      await expect(row).toHaveCSS("outline-width", "2px");
      await expect(row).toHaveCSS("left", "4px", edge);
      await expect(row).toHaveCSS("background-color", tint);
      await page.keyboard.press("x");
      await expect(row.getByRole("checkbox")).toBeChecked();
      await expect(row).not.toHaveCSS("background-color", tint);
      await expect(row).toHaveCSS("background-color", accent, edge);
      await page.keyboard.press("j");
      await expect(read).toHaveCSS("outline-width", "2px");
      await expect(read).toHaveCSS("box-shadow", "none");
      await expect(read).toHaveCSS("content", "none", edge);
      await expect(row).toHaveCSS("left", "0px", edge);
    });

    test(`#4986 row metadata wraps without separators and filters by project at ${vp.label} ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await mockInboxEnv(page, { searchV2: true });
      const project = {
        label: "open-artifacts",
        namespace: "github.com/open-artifacts-ai/open-artifacts",
      };
      const long = "internationaleditorialplanning".repeat(3);
      const needs: InboxSearchItem[] = [
        { ...LIVE_1, project, snoozed: true, agentState: "away" },
        {
          ...LIVE_2,
          actor: null,
          agentHarness: null,
          agentState: null,
          folder: null,
        },
      ];
      const updates: InboxSearchItem[] = [
        {
          ...UPDATE_1,
          folder: {
            id: "launch",
            name: "International product marketing and launch readiness",
          },
          project: { label: long, namespace: `github.com/oa/${long}` },
        },
      ];
      await page.route(`**${R.inboxSearch}?*`, (route) => {
        const payload = buildSearchPayload(new URL(route.request().url()));
        const items = (payload.scope === "updates" ? updates : needs).filter(
          (item) =>
            !payload.parsed.filters.project.length ||
            item.project?.label === payload.parsed.filters.project[0],
        );
        return route.fulfill({
          json: {
            ...payload,
            items,
            total: items.length,
            splitLiveAway: undefined,
          },
        });
      });

      await page.goto("/inbox?mock=off");
      const meta = page.locator(".oa-ib-row-meta");
      const projectButton = meta.getByRole("button", {
        name: "Filter by project open-artifacts",
      });
      await expect(projectButton).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await expect(meta.first().locator(".oa-ib-badge")).toHaveText([
        "Approval",
        "Snoozed",
        "Away",
      ]);
      await expect(meta.last().locator(".oa-ib-badge")).toHaveText(
        "waiting 12 min",
      );
      await expect(
        meta.last().locator(".oa-ib-actor, .oa-ib-context"),
      ).toHaveCount(0);
      await expect(meta.locator("span.oa-ib-datum")).toHaveCount(0);
      await expect(projectButton).toHaveAccessibleDescription(
        `Project · ${project.namespace} Folder · Open Artifacts`,
      );
      const accent =
        theme === "light" ? "rgb(29, 69, 184)" : "rgb(163, 184, 255)";
      await expect(projectButton).toHaveCSS("color", accent);
      await expect(meta.first()).not.toContainText("·");
      await expect(meta.last()).not.toContainText("·");
      const badges = await meta.locator(".oa-ib-badge").evaluateAll((els) =>
        els.map((el) => {
          const style = getComputedStyle(el);
          return [
            style.height,
            style.borderRadius,
            style.fontSize,
            style.fontWeight,
          ];
        }),
      );
      expect(badges).toEqual(Array(4).fill(["20px", "5px", "11.5px", "550"]));
      await capture(page, "row-needs");
      await projectButton.click();
      await expect(meta).toHaveCount(1);
      await expect(page).toHaveURL(/q=project%3Aopen-artifacts/);
      await projectButton.click();
      await expect(page.locator("[data-inbox-token]")).toHaveCount(1);
      await page
        .getByRole("button", { name: "Remove project:open-artifacts" })
        .click();
      await expect(meta).toHaveCount(2);
      await page.getByRole("tab", { name: /Updates/ }).click();
      const author = meta.getByText(LONG_AUTHOR, { exact: true });
      await expect(author).toBeVisible();
      await expect(meta).not.toContainText("·");
      await expect(meta.locator(".oa-ib-badge")).toHaveText("Comment");
      await expect(meta.locator("span.oa-ib-datum svg")).toHaveCSS(
        "width",
        "14px",
      );
      const filter = meta.getByRole("button", {
        name: `Filter by project ${long}`,
      });
      await expect(filter).toHaveCSS("color", accent);
      const title = meta.getByTitle(UPDATE_1.artifact?.title ?? "");
      await expect(title).toHaveCSS("text-overflow", "ellipsis");
      if (vp.width === 390) {
        expect((await author.boundingBox())?.height).toBeGreaterThan(24);
        expect((await filter.boundingBox())?.height).toBeGreaterThan(32);
        expect(
          await title.evaluate((el) => el.scrollWidth > el.clientWidth),
        ).toBe(true);
      }
      const age = await meta.locator("time").boundingBox();
      const button = await filter.boundingBox();
      if (!age || !button) throw new Error("Missing age or project");
      expect(age.x - button.x - button.width).toBeCloseTo(10, 0);
      expect(age.y + age.height / 2).toBeCloseTo(
        button.y + button.height / 2,
        0,
      );
      await capture(page, "row-updates");
      await filter.press("Enter");
      await expect(page.locator("[data-inbox-token]")).toHaveText(
        `project:${long}×`,
      );
      await expect(page.getByRole("tab", { name: /Updates/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await checkNoOverflow(page, vp.width);
    });

    for (const hosted of [false, true]) {
      test(`#5229 Updates reply rows omit Reply pill and stray left gap at ${vp.label} ${theme} hosted=${hosted}`, async ({
        page,
      }) => {
        await page.clock.setFixedTime(FIXED_NOW);
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.emulateMedia({
          colorScheme: theme,
          reducedMotion: "reduce",
        });
        const project = {
          label: "open-artifacts",
          namespace: "github.com/open-artifacts-ai/open-artifacts",
        };
        const updates: InboxSearchItem[] = [
          {
            ...UPDATE_1,
            id: "u_reply",
            kind: "reply",
            actor: {
              kind: "user",
              id: "u_sam",
              name: "Sam Rivera",
              me: false,
            },
            artifact: { id: "a_docs", title: "Release Checklist v0.42" },
            text: "Looks good to ship once CI is green.",
            folder: { id: "fld_launch", name: "Launch" },
            project,
          },
          {
            ...UPDATE_1,
            id: "u_mention",
            kind: "mention",
            actor: {
              kind: "user",
              id: "u_sam",
              name: "Sam Rivera",
              me: false,
            },
            artifact: { id: "a_edit", title: "Edit Any Artifact" },
            text: "@leo Ready for final review?",
            project,
          },
          {
            ...UPDATE_1,
            id: "u_share",
            kind: "share",
            actor: {
              kind: "user",
              id: "u_sam",
              name: "Sam Rivera",
              me: false,
            },
            artifact: { id: "a_plan", title: "Q4 Launch Plan" },
            text: "Sam Rivera shared Q4 Launch Plan",
            folder: null,
            project: null,
          },
          {
            ...UPDATE_1,
            id: "u_machine",
            kind: "machine_update",
            artifact: null,
            actor: null,
            machineLabel: "MacBook Pro",
            text: "Update failed its self-check",
            href: "/agents",
            folder: null,
            project: null,
          },
        ];
        await mockInboxEnv(page, { searchV2: true, hosted, updates });
        await page.goto("/inbox?mock=off&scope=updates");
        await page.evaluate(() => document.fonts.ready);

        const replyRow = page.locator('[data-inbox-search-row="u_reply"]');
        await expect(replyRow).toBeVisible();
        await expect(replyRow.locator(".oa-ib-statuses")).toHaveCount(0);
        await expect(replyRow.locator(".oa-ib-badge")).toHaveCount(0);
        await expect(replyRow.locator(".oa-ib-row-meta")).not.toContainText(
          "Reply",
        );

        const titleBox = await replyRow
          .locator(".oa-ib-row-title")
          .boundingBox();
        const factsBox = await replyRow.locator(".oa-ib-facts").boundingBox();
        const firstFactBox = await replyRow
          .locator(".oa-ib-facts .oa-ib-datum")
          .first()
          .boundingBox();
        if (!titleBox || !factsBox || !firstFactBox) {
          throw new Error("Missing bounding boxes for reply row");
        }
        expect(Math.abs(factsBox.x - titleBox.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(firstFactBox.x - titleBox.x)).toBeLessThanOrEqual(1);

        await expect(
          page.locator('[data-inbox-search-row="u_mention"] .oa-ib-badge'),
        ).toHaveText(["Mention"]);
        await expect(
          page.locator('[data-inbox-search-row="u_share"] .oa-ib-badge'),
        ).toHaveText(["Share"]);
        await expect(
          page.locator('[data-inbox-search-row="u_machine"] .oa-ib-badge'),
        ).toHaveText(["Machine"]);

        await capture(page, `reply-pill-5229-${hosted ? "hosted" : "self"}-`);
      });
    }

    test(`#4666 two tabs, decision history and shortcuts at ${vp.label} ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.addInitScript(() =>
        localStorage.setItem("oa:shortcuts", "on"),
      );
      const { searchCalls } = await mockInboxEnv(page, {
        searchV2: true,
        palette: true,
      });
      await page.route(`**${R.inboxFilters}`, (route) =>
        route.fulfill({
          json: {
            filters: [
              {
                id: "board",
                name: "Board decisions",
                query: "is:decided board",
              },
              {
                id: "planner",
                name: "Changes by Planner",
                query: "is:changed from:Planner",
              },
            ].map((filter, position) => ({
              ...filter,
              position,
              createdAt: FIXED_NOW,
              updatedAt: FIXED_NOW,
            })),
          },
        }),
      );
      const tabs = page.getByRole("tablist", { name: "Inbox views" });
      const input = page.getByRole("combobox", { name: "Search inbox query" });
      const rows = page.locator("[data-inbox-search-row]");
      await page.goto("/inbox?mock=off");
      await expect(rows.first()).toBeVisible();
      await expect(tabs.getByRole("tab")).toHaveCount(2);
      await expect(tabs.getByRole("tab", { selected: true })).toContainText(
        "Needs you",
      );
      await capture(page, "needs");
      await page.locator("[data-inbox-saved-trigger]").click();
      const board = page.locator('[data-inbox-saved-filter="board"]');
      await expect(board).toBeVisible();
      await capture(page, "saved");
      await board.click();
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText("Decided: Friday");
      await page.locator("[data-inbox-search-clear]").click();
      await tabs.getByRole("tab", { name: /Updates/ }).click();
      await expect(rows).toHaveCount(1);
      await capture(page, "updates");
      await input.fill("is:");
      const options = page.getByRole("listbox", {
        name: "Search qualifier suggestions",
      });
      await expect(
        options.getByText("is:decided", { exact: true }),
      ).toBeVisible();
      await capture(page, "ac");
      await options.getByText("is:changed", { exact: true }).click();
      await input.blur();
      await expect(rows).toHaveCount(2);
      await expect(tabs.getByRole("tab", { selected: true })).toHaveCount(0);
      await expect(page.getByText("All Inbox", { exact: true })).toBeVisible();
      await expect(rows.first()).toContainText("Decided: Friday");
      await expect(rows.first()).toContainText("Was: Thursday");
      await expect(rows.first().getByRole("link").first()).toHaveAttribute(
        "href",
        "/a/board?thread=t_board",
      );
      await capture(page, "changed");
      await page.locator("[data-inbox-search-clear]").click();
      await expect(tabs.getByRole("tab", { selected: true })).toContainText(
        "Updates",
      );
      await page.getByRole("heading", { name: "Inbox", exact: true }).click();
      await page.keyboard.press("g");
      await page.keyboard.press("d");
      await expect(page).toHaveURL(/\/inbox\?q=is%3Adecided$/);
      await expect(rows).toHaveCount(4);
      expect(
        searchCalls.some((call) => {
          const params = new URL(call).searchParams;
          return (
            params.get("scope") === "all" && params.get("q") === "is:decided"
          );
        }),
      ).toBe(true);
      await capture(page, "decided");
      await page.keyboard.press("Control+k");
      const palette = page.getByRole("dialog", { name: "Command palette" });
      await palette.getByRole("combobox").fill("board");
      const hit = palette.getByRole("option", {
        name: /Which day should we send/,
      });
      await expect(hit).toBeVisible();
      await capture(page, "palette");
      await hit.click();
      await expect(page).toHaveURL(/\/a\/board\?thread=t_board/);
    });

    test(`#4666 legacy links, long answers and recovery at ${vp.label} ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await mockInboxEnv(page, { searchV2: true });
      await page.goto("/decisions?mock=off&q=is%3Achanged+regional");
      await expect(page).toHaveURL(
        /\/inbox\?q=is%3Adecided\+is%3Achanged\+regional$/,
      );
      await expect(
        page.getByText(/^Was: Wait for the next board/),
      ).toBeVisible();
      await capture(page, "long");
      await page.goto(
        "/inbox?mock=off&tab=decisions&q=is%3Adecided+empty-query-xyz",
      );
      await expect(page).toHaveURL(/\/inbox\?q=is%3Adecided\+empty-query-xyz$/);
      await expect(
        page.getByRole("heading", { name: "No matching results" }),
      ).toBeVisible();
      await capture(page, "none");
      await page.route(`**${R.inboxSearch}**`, async (route) => {
        if (
          new URL(route.request().url()).searchParams.get("q") !== "is:changed"
        )
          return route.fallback();
        await route.fulfill({
          status: 403,
          json: { error: { code: "forbidden", message: "Search unavailable" } },
        });
      });
      await page.goto("/inbox?mock=off&q=is%3Achanged");
      await expect(
        page.getByRole("heading", { name: "Couldn’t load results" }),
      ).toBeVisible();
      await capture(page, "error");
      await page.unroute(`**${R.inboxSearch}**`);
      await page.getByRole("button", { name: "Retry" }).click();
      await expect(page.getByText("Was: Thursday")).toBeVisible();
    });

    test(`#4617 inbox loading and refinement at ${vp.label} ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await mockInboxEnv(page, { searchV2: true });

      const hold = () => {
        let release = () => {};
        const promise = new Promise<void>((resolve) => {
          release = resolve;
        });
        return { promise, release };
      };
      const initial = hold();
      const refine = hold();
      const fromEmpty = hold();
      const filter = "type:ask folder:platform";
      const missing = "folder:billing type:ask";
      const next = "folder:acme";
      let caughtUp = false;
      await page.route(`**${R.inboxSearch}**`, async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("limit") === "1") return route.fallback();
        const q = url.searchParams.get("q") ?? "";
        if (!q && !caughtUp) await initial.promise;
        if (q === filter) await refine.promise;
        if (q === next) await fromEmpty.promise;
        await route.fulfill({
          json: buildSearchPayload(url, {
            empty: q === missing || (!q && caughtUp),
          }),
        });
      });
      const list = page.locator(".oa-ib-list-box");
      const rows = list.locator("[data-inbox-search-row]");
      const skeletons = list.locator(".oa-ib-skel-row");
      const spinner = page.locator("[data-inbox-search-spinner]");
      const bar = list.locator(".oa-ib-refine-bar");
      const input = page.getByRole("combobox", { name: "Search inbox query" });
      const capture = async (scene: string) => {
        await checkNoOverflow(page, vp.width);
        expect(
          await list.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBe(0);
        await saveShot(page, `${scene}${vp.width}${theme}`);
      };
      const search = async (q: string) => {
        const started = page.waitForRequest((req) => {
          const url = new URL(req.url());
          return (
            url.pathname === R.inboxSearch &&
            url.searchParams.get("q") === q &&
            url.searchParams.get("limit") !== "1"
          );
        });
        await input.fill(q);
        await input.blur();
        await started;
        await expect(list.locator("[data-inbox-empty]")).toHaveCount(0);
        await expect(spinner).toHaveCSS("width", "14px");
        await expect(spinner).toHaveCSS("animation-name", "none");
        await expect(bar).toHaveCSS("height", "2px");
        expect(
          await bar.evaluate(
            (el) => getComputedStyle(el, "::after").animationName,
          ),
        ).toBe("none");
      };

      await page.goto("/inbox?mock=off");
      const count = vp.width === 390 ? 4 : 5;
      await expect(skeletons).toHaveCount(count);
      await expect(skeletons.first().locator(".oa-ib-sk-title")).toHaveCSS(
        "animation-name",
        "none",
      );
      await capture("initial");
      initial.release();
      await expect(rows.first()).toBeVisible();
      const previous = await rows.allTextContents();
      await search(filter);
      await expect(rows).toHaveText(previous);
      await expect(list.locator("[data-inbox-stream]")).toHaveCSS(
        "opacity",
        "1",
      );
      await capture("refining");
      refine.release();
      await expect(spinner).toHaveCount(0);

      await page.goto(`/inbox?mock=off&q=${encodeURIComponent(missing)}`);
      await expect(
        list.getByRole("heading", {
          name: `No inbox items match "${missing}"`,
        }),
      ).toBeVisible();
      await capture("settled-empty");
      caughtUp = true;
      await list.getByRole("button", { name: "Clear filters" }).click();
      const empty = list.locator("[data-inbox-empty]");
      await expect(empty).toBeVisible();
      await expect(empty).toHaveText("Nothing is waiting on you.");
      await capture("settled-zero");

      // Catch even a transient remount between typing and the response.
      await list.evaluate((el) => {
        new MutationObserver((records) => {
          for (const record of records)
            for (const node of record.addedNodes) {
              if (
                node instanceof Element &&
                (node.matches("[data-inbox-empty]") ||
                  node.querySelector("[data-inbox-empty]"))
              )
                el.dataset.flashed = "true";
            }
        }).observe(el, { childList: true, subtree: true });
      });
      await search(next);
      await expect(skeletons).toHaveCount(count);
      await capture("empty-to-search");
      fromEmpty.release();
      await expect(rows.first()).toBeVisible();
      await expect(list).not.toHaveAttribute("data-flashed", "true");
    });

    test(`flag-off parity at ${vp.label} ${theme}`, async ({ page }) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      const { searchCalls, facetCalls } = await mockInboxEnv(page, {
        searchV2: false,
      });

      await page.goto("/inbox?mock=off");
      await expect(
        page.getByRole("tablist", { name: "Inbox views" }),
      ).toBeVisible();
      await expect(
        page.getByRole("link", {
          name: /Approve production deploy for v0\.42\.1/,
        }),
      ).toBeVisible();
      await expect(page.locator("[data-inbox-search-v2]")).toHaveCount(0);
      expect(searchCalls).toHaveLength(0);
      expect(facetCalls).toHaveLength(0);
      await checkNoOverflow(page, vp.width);
      await saveShot(page, `01-flag-off-${vp.label}-${theme}`);
    });

    test(`searchable inbox core flows at ${vp.label} ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await mockInboxEnv(page, { searchV2: true, foldersEnabled: true });

      await page.goto("/inbox?mock=off");
      const searchInput = page.getByRole("combobox", {
        name: "Search inbox query",
      });
      await expect(searchInput).toBeVisible();
      await expect(
        page.getByRole("link", {
          name: /Approve production deploy for v0\.42\.1/,
        }),
      ).toBeVisible();
      // Flat v3 layout checks: zero nested second rail, zero always-on shortcuts bar, two tabs (#4666), contextual Save filter hidden when query empty.
      await expect(page.locator(".oa-ib-rail")).toHaveCount(0);
      await expect(page.locator(".oa-ib-frame")).toHaveCount(0);
      await expect(page.locator(".oa-ib-shortcuts-hint")).toHaveCount(0);
      await expect(page.locator("[data-inbox-save-query]")).toHaveCount(0);
      const inboxTabs = page
        .getByRole("tablist", { name: "Inbox views" })
        .getByRole("tab");
      await expect(inboxTabs).toHaveCount(2);
      await expect(
        page
          .getByRole("tablist", { name: "Inbox views" })
          .getByRole("tab", { name: /Decisions/i }),
      ).toHaveCount(0);
      // Live-vs-away fold is collapsed by default.
      const awayToggle = page.locator("[data-inbox-away-toggle]");
      await expect(awayToggle).toHaveAttribute("aria-expanded", "false");
      await checkNoOverflow(page, vp.width);

      if (vp.width === 390) {
        // #4515: compact 28px phone controls (sizes covered in detail below).
        const groupBtnBox = await page
          .locator('[data-inbox-group="page"]')
          .boundingBox();
        expect(groupBtnBox?.height ?? 0).toBeGreaterThanOrEqual(22);
      } else {
        await expect(
          page.locator('[data-inbox-preset-count="blocking-now"]'),
        ).toHaveText("2");
        await expect(
          page.locator('[data-inbox-preset-count="approvals"]'),
        ).toHaveText("1");
        await expect(
          page.locator('[data-inbox-preset="mentions"]'),
        ).toHaveCount(0);
        await expect(
          page.locator('[data-inbox-preset-count="snoozed"]'),
        ).toHaveText("0");
        await expect(
          page.locator('[data-inbox-preset-count="live-agents"]'),
        ).toHaveText("3");
        await checkAxe(page);
      }
      await saveShot(page, `02-default-live-away-${vp.label}-${theme}`);

      // Quiet ? button toggles Keyboard Shortcuts popover cleanly (#4515:
      // hidden on phones, which have no keyboard).
      const helpBtn = page.locator("[data-inbox-shortcuts-trigger]");
      if (vp.width === 390) {
        await expect(helpBtn).toBeHidden();
      } else {
        await helpBtn.click();
        const shortcutsPop = page.locator("[data-inbox-shortcuts-popover]");
        await expect(shortcutsPop).toBeVisible();
        await checkNoOverflow(page, vp.width);
        await saveShot(page, `02b-shortcuts-popover-${vp.label}-${theme}`);
        await page.keyboard.press("Escape");
        await expect(shortcutsPop).toBeHidden();
      }

      // Open autocomplete popover.
      await searchInput.click();
      const listbox = page.getByRole("listbox", {
        name: "Search qualifier suggestions",
      });
      await expect(listbox).toBeVisible();
      await expect(
        listbox.getByText('page:"OAuth store move (#1008)"'),
      ).toBeVisible();
      await checkNoOverflow(page, vp.width);
      await saveShot(page, `03-autocomplete-${vp.label}-${theme}`);
      await page.keyboard.press("Escape");
      await expect(listbox).toBeHidden();

      // Expand away/stale drawer.
      await awayToggle.click();
      await expect(awayToggle).toHaveAttribute("aria-expanded", "true");
      await expect(
        page.getByRole("link", {
          name: /Should legacy OAuth token rows migrate lazily/,
        }),
      ).toBeVisible();
      await saveShot(page, `04-away-expanded-${vp.label}-${theme}`);

      // Toggle Group: Page -> multi-item groups collapse by default, singletons render flat, and Q4 away drawer stays active.
      await page.locator('[data-inbox-group="page"]').click();
      await expect(page).toHaveURL(/group=page/);
      await expect(page.locator("[data-inbox-away-toggle]")).toBeVisible();
      const oauthGroup = page.getByRole("region", {
        name: "OAuth store move (#1008)",
      });
      await expect(oauthGroup).toBeVisible();
      await expect(oauthGroup).toHaveAttribute("data-collapsed", "true");
      await expect(
        oauthGroup.getByRole("link", { name: "Open page" }),
      ).toBeVisible();
      // Ask-only group: Done all is hidden (#4433 hide_done_show_withdraw).
      await expect(
        oauthGroup.getByRole("button", { name: /Done all/i }),
      ).toHaveCount(0);
      await expect(
        oauthGroup.getByRole("button", { name: /Snooze all/i }),
      ).toBeVisible();
      // Singleton live pages render as ordinary flat rows with no group header.
      await expect(
        page.locator('[data-inbox-page-group="live:a_rel"]'),
      ).toHaveCount(0);
      await checkNoOverflow(page, vp.width);
      await saveShot(page, `05-group-by-page-${vp.label}-${theme}`);

      // Apply built-in preset ("Blocking now") -> inline chips render INSIDE the funnel bar & contextual Save filter button appears.
      const presetBtn = page.locator('[data-inbox-preset="blocking-now"]');
      await presetBtn.click();
      await expect(presetBtn).toHaveAttribute("aria-pressed", "true");
      await expect(page).toHaveURL(/type%3Aask/);
      await expect(
        page.locator('.oa-ib-filter-bar [data-inbox-token="type:ask"]'),
      ).toBeVisible();
      await expect(
        page.locator('.oa-ib-filter-bar [data-inbox-token="agent:live"]'),
      ).toBeVisible();
      await expect(searchInput).toHaveValue("");
      await expect(page.locator("[data-inbox-save-query]")).toBeVisible();
      await saveShot(page, `06-preset-blocking-${vp.label}-${theme}`);
    });
  }
}

// #4515: compact Inbox header. Phone: title + Date|Page + sort + saved on one
// 32px row with 28px controls, no ? button, 34px tabs and filter, 28px chips
// and pager, no live/away suffix. Desktop: prefixes, ? and tab-bar Saved filters.
for (const vp of [
  { width: 390, height: 844, label: "mobile-390" },
  { width: 1280, height: 800, label: "desktop-1280" },
]) {
  for (const theme of ["light", "dark"] as const) {
    test(`#4515 compact header at ${vp.label} ${theme}`, async ({ page }) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await mockInboxEnv(page, { searchV2: true, foldersEnabled: true });
      await page.goto("/inbox?mock=off");
      await expect(
        page.getByRole("combobox", { name: "Search inbox query" }),
      ).toBeVisible();

      const head = page.locator(".oa-ib-head");
      const title = head.locator(".oa-ib-title");
      const seg = head.locator(".oa-ib-seg");
      const sort = page.locator("[data-inbox-sort-trigger]");
      const saved = page.locator("[data-inbox-saved-trigger]");
      const help = page.locator("[data-inbox-shortcuts-trigger]");
      const pager = page.locator(".oa-ib-pager-btn").first();
      const box = async (l: ReturnType<Page["locator"]>) => {
        const b = await l.boundingBox();
        if (!b) throw new Error("no box");
        return b;
      };

      if (vp.width === 390) {
        await expect(help).toBeHidden();
        await expect(head.locator("[data-inbox-saved-trigger]")).toBeVisible();
        await expect(sort).toHaveText(/^\s*Newest\s*$/, { useInnerText: true });
        await expect(sort).toHaveAccessibleName("Sort: Newest first");
        await expect(saved).toHaveAccessibleName(/^Saved filters/);
        await expect(page.locator('[data-inbox-group="date"]')).toHaveText(
          "Date",
          { useInnerText: true },
        );
        await expect(
          page.getByText(/in main list, \d+ in drawer/),
        ).toBeHidden();

        const t = await box(title);
        const centre = t.y + t.height / 2;
        for (const c of [seg, sort, saved]) {
          const b = await box(c);
          expect(Math.round(b.height)).toBe(28);
          expect(Math.abs(b.y + b.height / 2 - centre)).toBeLessThanOrEqual(2);
        }
        expect((await box(head)).height).toBeLessThanOrEqual(32);
        expect(
          Math.round(
            (await box(page.locator(".oa-ib-tab-btn").first())).height,
          ),
        ).toBe(34);
        expect(
          Math.round((await box(page.locator(".oa-ib-filter-bar"))).height),
        ).toBe(34);
        expect(
          Math.round(
            (await box(page.locator(".oa-ib-preset-pill").first())).height,
          ),
        ).toBe(28);
        const p = await box(pager);
        expect([Math.round(p.width), Math.round(p.height)]).toEqual([28, 28]);
        const bar = await box(page.locator(".oa-ib-list-toolbar").first());
        expect(bar.height).toBeLessThanOrEqual(36);
      } else {
        await expect(help).toBeVisible();
        await expect(
          page.locator(".oa-ib-tabbar [data-inbox-saved-trigger]"),
        ).toBeVisible();
        await expect(sort).toHaveText(/^\s*Sort: Newest first\s*$/, {
          useInnerText: true,
        });
        await expect(page.locator('[data-inbox-group="date"]')).toHaveText(
          "Group: Date",
          { useInnerText: true },
        );
        await expect(
          page.getByText(/3 in main list, 2 in drawer/),
        ).toBeVisible();
      }
      await checkNoOverflow(page, vp.width);
      await saveShot(page, `4515-header-${vp.label}-${theme}`);

      // Saved filters still opens its popover from its new home, in view.
      await saved.click();
      const pop = page.locator("[data-inbox-saved-popover]");
      await expect(pop).toBeVisible();
      const pb = await box(pop);
      expect(pb.x).toBeGreaterThanOrEqual(0);
      expect(pb.x + pb.width).toBeLessThanOrEqual(vp.width);
      await checkNoOverflow(page, vp.width);
      await saveShot(page, `4515-saved-popover-${vp.label}-${theme}`);
    });
  }
}

for (const theme of ["light", "dark"] as const) {
  test(`pagination, empty zero-match, and error states at desktop 1280 ${theme}`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(FIXED_NOW);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: theme });
    await mockInboxEnv(page, { searchV2: true, paginate: true });

    await page.goto("/inbox?mock=off");
    await expect(
      page.getByRole("link", {
        name: "Release gate #1: verify staging flag?",
      }),
    ).toBeVisible();
    await expect(page.locator("[data-inbox-summary]")).toContainText(
      "Showing 1-25 of 35",
    );
    await saveShot(page, `07-pagination-p1-desktop-1280-${theme}`);
    await page.locator("[data-inbox-next]").click();
    await expect(page).toHaveURL(/page=2/);
    await expect(
      page.getByRole("link", {
        name: "Release gate #26: verify staging flag?",
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", {
        name: "Release gate #1: verify staging flag?",
      }),
    ).toBeHidden();
    await expect(page.locator("[data-inbox-summary]")).toContainText(
      "Showing 26-35 of 35",
    );

    // Zero search matches + Clear filters.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await mockInboxEnv(page, { searchV2: true });
    await page.goto("/inbox?mock=off&q=empty-query-xyz");
    await expect(page.locator("[data-inbox-empty]")).toContainText(
      "No inbox items match",
    );
    await saveShot(page, `08-empty-zero-match-desktop-1280-${theme}`);

    // Error state.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await mockInboxEnv(page, { searchV2: true, failSearch: true });
    await page.goto("/inbox?mock=off");
    await expect(page.locator("[data-inbox-error]")).toContainText(
      "Couldn't load Inbox.",
    );
    await saveShot(page, `09-error-state-desktop-1280-${theme}`);
  });
}

test("Snoozed to All hides the old results before the new page arrives", async ({
  page,
}) => {
  await mockInboxEnv(page, { searchV2: true });
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**${R.inboxSearch}**`, async (route) => {
    const url = new URL(route.request().url());
    const result = buildSearchPayload(url);
    if (url.searchParams.get("q") === "is:snoozed") {
      result.items = [{ ...LIVE_1, id: "ask:later", snoozed: true }];
      result.total = 1;
      if (result.splitLiveAway) result.splitLiveAway.liveCount = 1;
    } else if (!url.searchParams.get("q")) {
      await pending;
    }
    await route.fulfill({ json: result });
  });
  await page.goto("/inbox?mock=off&q=is%3Asnoozed");
  const wake = page.getByRole("button", { name: /Unsnooze:/ });
  await expect(wake).toHaveCount(1);
  const all = page.locator('[data-inbox-preset="all"]');
  try {
    await all.click();
    await expect(all).toHaveAttribute("aria-pressed", "true");
    await expect(wake).toHaveCount(0);
  } finally {
    release();
  }
  await expect(
    page.locator('[data-inbox-row-snooze="ask:c_live_2"]'),
  ).toHaveCount(1);
});

// #4676: opening a destination is not proof that its thread was visible.
for (const source of ["Open", "title", "keyboard", "legacy", "bell"] as const) {
  test(`opening an unread update via ${source} waits for the Viewer`, async ({
    page,
  }) => {
    const reads: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname === R.meInboxRead
      )
        reads.push(request.postData() ?? "");
    });
    // Keep the new tab outside the Viewer until the source page is checked.
    await page
      .context()
      .route("**/a/a_docs?*", (route) =>
        route.fulfill({ contentType: "text/html", body: "Loading" }),
      );
    await mockInboxEnv(page, { searchV2: source !== "legacy" });
    await page.goto(
      source === "legacy"
        ? "/inbox?mock=off&tab=updates"
        : "/inbox?mock=off&scope=updates",
    );
    if (source === "bell") await page.locator("[data-for-you-bell]").click();
    const row = page.locator(
      source === "bell"
        ? '[data-for-you-item="u_1"]'
        : source === "legacy"
          ? '[data-inbox-item="u_1"]'
          : '[data-inbox-search-row="u_1"]',
    );
    const unreadLink = row.getByRole("link", { name: /, unread$/ });
    await expect(unreadLink).toBeVisible();
    if (source === "keyboard") {
      await page.keyboard.press("j");
      await expect(row).toHaveAttribute("data-focused", "true");
      await page.keyboard.press("Enter");
    } else {
      const link = row.getByRole("link", {
        name: source === "Open" ? "Open" : /Published v2/,
      });
      const opened = page.context().waitForEvent("page");
      await link.click({ modifiers: ["ControlOrMeta"] });
      await (await opened).close();
      expect(reads).toEqual([]);
      await expect(unreadLink).toBeVisible();
      await link.click();
    }
    // a_docs has no Viewer fixture. The route changes, but the thread never loads.
    await expect(page).toHaveURL(/\/a\/a_docs\?thread=t_docs/);
    expect(reads).toEqual([]);
  });
}
