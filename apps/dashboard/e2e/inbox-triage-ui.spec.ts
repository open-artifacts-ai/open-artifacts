// #4145 Slice 3B: Saved Filters Sidebar Management & Bulk Triage UI + Keyboard Shortcuts.
// Covers desktop 1280x800 and phone 390x844 in light & dark modes:
// - Saved Filters rail/mobile strip, inline Save Filter popover, create/apply/rename/delete
// - Per-row checkboxes, Select-All (indeterminate + checked), Group-by-Page group select
// - Sticky/floating Bulk Action Bar (Done, Mark read, Snooze presets menu, Mute source, Clear)
// - Bulk error preservation + Keyboard shortcuts (j -> x -> e, j -> h, ignored in inputs)
// - Zero horizontal overflow, 40px+ mobile touch targets, and axe-core a11y checks
// Set OA_4145_S3B_SHOTS_DIR to save PNG screenshots for visual verification.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import {
  type InboxBulkBody,
  type InboxSavedFilter,
  type InboxSearchItem,
  type InboxSearchResponse,
  parseInboxQuery,
  R,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { expect, type Page, test } from "@playwright/test";
import { getResponse } from "msw";

const OUT = process.env.OA_4145_S3B_SHOTS_DIR;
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
  kind: "mention",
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

async function mockTriageEnv(
  page: Page,
  gate?: Promise<void>,
  seed: InboxSearchItem[] = [LIVE_1, LIVE_2, LIVE_3, AWAY_1, AWAY_2],
  withdrawOutcome: "success" | "partial" | "error" = "success",
) {
  let items = structuredClone(seed);
  let savedFilters: InboxSavedFilter[] = structuredClone(SEED_FILTERS);
  const bulkCalls: InboxBulkBody[] = [];

  const handlers = createHandlers({
    seedFolders: true,
  });

  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();

    if (url.pathname === R.me) {
      const me = structuredClone(fixtures.me);
      me.inbox = {
        needsYou: items.filter((i) => !i.snoozed).length,
        unreadUpdates: 2,
      };
      return route.fulfill({ json: me });
    }

    if (url.pathname === R.inboxSearch) {
      const q = url.searchParams.get("q") ?? "";
      const scope = (url.searchParams.get("scope") ??
        "needs_you") as InboxSearchResponse["scope"];
      const group = (url.searchParams.get("group") ??
        "date") as InboxSearchResponse["group"];
      const pageNum = Number(url.searchParams.get("page") ?? "1") || 1;
      const pageSize = Number(url.searchParams.get("limit") ?? "25") || 25;
      const parsed = parseInboxQuery(q);

      // #4433: Needs you hides snoozed items unless is:snoozed asks for them.
      let filtered = q.includes("is:snoozed")
        ? [...items]
        : items.filter((i) => !i.snoozed);
      if (q.includes("from:Design")) {
        filtered = filtered.filter((i) => i.actor?.name === "Design");
      } else if (q.includes("is:approval")) {
        filtered = filtered.filter((i) => i.urgency === "approval");
      } else if (q.includes("type:ask") && q.includes("agent:live")) {
        filtered = filtered.filter(
          (i) => i.kind === "ask" && i.agentState === "live",
        );
      } else if (q.includes("type:mention")) {
        filtered = filtered.filter((i) => i.kind === "mention");
      } else if (q.includes("is:snoozed")) {
        filtered = filtered.filter((i) => i.snoozed);
      } else if (q.includes("agent:live")) {
        filtered = filtered.filter((i) => i.agentState === "live");
      }

      const liveCount = filtered.filter((i) => i.liveBucket !== "away").length;
      const awayCount = filtered.filter((i) => i.liveBucket === "away").length;
      const groups =
        group === "page"
          ? [...new Set(filtered.map((i) => i.artifact?.id ?? "general"))].map(
              (artId) => {
                const grpItems = filtered.filter(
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

      const payload: InboxSearchResponse = {
        items: filtered,
        ...(groups ? { groups } : {}),
        total: filtered.length,
        page: pageNum,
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
      return route.fulfill({ json: payload });
    }

    if (url.pathname === R.inboxFacets) {
      const kind = url.searchParams.get("kind") ?? "from";
      return route.fulfill({ json: { kind, q: "", facets: [] } });
    }

    if (url.pathname === R.inboxFilters) {
      if (method === "GET") {
        return route.fulfill({ json: { filters: savedFilters } });
      }
      if (method === "POST") {
        const body = req.postDataJSON() as { name: string; query: string };
        const created: InboxSavedFilter = {
          id: `flt_${savedFilters.length + 1}`,
          name: body.name.trim(),
          query: body.query.trim(),
          position: savedFilters.length,
          createdAt: FIXED_NOW.toISOString(),
          updatedAt: FIXED_NOW.toISOString(),
        };
        savedFilters = [...savedFilters, created];
        return route.fulfill({ status: 201, json: created });
      }
    }

    if (url.pathname.startsWith(`${R.inboxFilters}/`)) {
      const id = decodeURIComponent(
        url.pathname.slice(`${R.inboxFilters}/`.length),
      );
      if (method === "PATCH") {
        const body = req.postDataJSON() as { name?: string; query?: string };
        const existing = savedFilters.find((f) => f.id === id);
        if (!existing) {
          return route.fulfill({
            status: 404,
            json: { error: { code: "not_found", message: "Not found" } },
          });
        }
        const updated: InboxSavedFilter = {
          ...existing,
          ...(body.name !== undefined ? { name: body.name.trim() } : {}),
          ...(body.query !== undefined ? { query: body.query.trim() } : {}),
          updatedAt: FIXED_NOW.toISOString(),
        };
        savedFilters = savedFilters.map((f) => (f.id === id ? updated : f));
        return route.fulfill({ json: updated });
      }
      if (method === "DELETE") {
        savedFilters = savedFilters.filter((f) => f.id !== id);
        return route.fulfill({ status: 204, body: "" });
      }
    }

    if (url.pathname === R.inboxBulk && method === "POST") {
      const body = req.postDataJSON() as InboxBulkBody;
      bulkCalls.push(body);
      await gate;
      if (body.action === "withdraw" && body.itemIds) {
        if (withdrawOutcome === "error")
          return route.fulfill({
            status: 500,
            json: { error: { code: "internal", message: "Withdrawal failed" } },
          });
        const updatedIds =
          withdrawOutcome === "partial"
            ? body.itemIds.slice(0, 1)
            : body.itemIds;
        items = items.filter((i) => !updatedIds.includes(i.id));
        return route.fulfill({
          json: {
            ok: true,
            action: body.action,
            updated: updatedIds.length,
            skipped: body.itemIds.length - updatedIds.length,
            updatedIds,
          },
        });
      }
      if (body.action === "done" && body.itemIds) {
        const drop = new Set(body.itemIds);
        items = items.filter((i) => !drop.has(i.id));
      } else if (body.action === "snooze" && body.itemIds) {
        const snoozed = new Set(body.itemIds);
        items = items.map((i) =>
          snoozed.has(i.id) ? { ...i, snoozed: true } : i,
        );
      }
      return route.fulfill({
        json: {
          ok: true,
          action: body.action,
          updated: body.itemIds?.length ?? 1,
          skipped: 0,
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

  return { bulkCalls };
}

function withdrawAsks(count: number) {
  const decision = LIVE_1.decision;
  if (!decision) throw new Error("Missing ask fixture");
  return Array.from({ length: count }, (_, i) => {
    const commentId = `c_${i + 1}`,
      threadId = `t_${i + 1}`;
    return {
      ...LIVE_1,
      id: `ask:${commentId}`,
      canWithdraw: true,
      withdrawTarget: { threadId, commentId },
      decision: {
        ...decision,
        threadId,
        commentId,
        question: `Publish draft ${i + 1}?`,
      },
    };
  });
}

for (const vp of [
  { width: 1280, height: 800, label: "desktop-1280" },
  { width: 390, height: 844, label: "mobile-390" },
]) {
  for (const theme of ["light", "dark"] as const) {
    for (const outcome of ["success", "partial", "error"] as const) {
      test(`scrolled bulk withdraw keeps pending and ${outcome} visible at ${vp.label} ${theme}`, async ({
        page,
      }) => {
        await page.clock.setFixedTime(FIXED_NOW);
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: vp.width, height: vp.height });
        const asks = withdrawAsks(20);
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const { bulkCalls } = await mockTriageEnv(page, gate, asks, outcome);
        await page.goto("/inbox?mock=off");
        const rows = page.locator("[data-inbox-row-checkbox]");
        await expect(rows).toHaveCount(20);
        const scrollToRow12 = () =>
          rows
            .nth(11)
            .evaluate((el) =>
              el.scrollIntoView({ block: "center", behavior: "instant" }),
            );
        await scrollToRow12();
        await expect(
          page.locator("[data-inbox-triage-bar]"),
        ).not.toBeInViewport();
        await rows.nth(11).check();
        if (outcome === "partial") await rows.nth(12).check();
        await page.locator("[data-inbox-bulk-withdraw]").click();
        const feedback = page.locator("[data-withdrawal]");
        const checkFeedback = async (state: string) => {
          await expect(feedback).toHaveAttribute("data-withdrawal", state);
          await expect(feedback).toBeInViewport({ ratio: 1 });
          // Intersection alone doesn't detect a sticky header covering the banner.
          await expect
            .poll(() =>
              feedback.evaluate((el) => {
                const { top, left, width } = el.getBoundingClientRect();
                return el.contains(
                  document.elementFromPoint(left + width / 2, top + 1),
                );
              }),
            )
            .toBe(true);
        };
        try {
          await page.locator("[data-inbox-bulk-confirm]").click();
          await expect(rows).toHaveCount(outcome === "partial" ? 18 : 19);
          await checkFeedback("pending");
          // The result must also reveal itself if the user kept browsing.
          await scrollToRow12();
          await expect(feedback).not.toBeInViewport();
        } finally {
          release();
        }
        await checkFeedback(outcome);
        await saveShot(page, `withdraw-${outcome}-${vp.label}-${theme}`);
        await expect(rows).toHaveCount(outcome === "error" ? 20 : 19);
        if (outcome === "error") {
          const retry = feedback.getByRole("button", { name: "Retry" });
          await expect(retry).toBeInViewport({ ratio: 1 });
          const dismiss = feedback.getByRole("button", { name: "Dismiss" });
          const right = await retry.evaluate(
            (el) => el.getBoundingClientRect().right,
          );
          const left = await dismiss.evaluate(
            (el) => el.getBoundingClientRect().left,
          );
          expect(left - right).toBe(3);
          await expect(feedback).toHaveCSS(
            "column-gap",
            vp.width === 390 ? "5px" : "8px",
          );
          await retry.click();
          await expect(page.locator("[data-inbox-bulk-bar]")).toContainText(
            "Withdraw 1 ask?",
          );
        }
        expect(bulkCalls).toHaveLength(1);
      });
    }

    test(`safe checkbox target and pending snooze at ${vp.label} ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { bulkCalls } = await mockTriageEnv(page, gate);
      await page.goto("/inbox?mock=off");
      const rows = page.locator("[data-inbox-search-row]");
      const first = rows.first();
      const link = first.locator(".oa-ib-row-link");
      const hit = first.locator(".oa-ib-chk-wrap");
      await link.hover();
      await expect(link).toHaveCSS("text-decoration-line", "underline");
      await checkNoOverflow(page, vp.width);
      await saveShot(page, `title-${vp.label}-${theme}`);
      const box = await hit.boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(40);
      expect(box?.height).toBeGreaterThanOrEqual(
        ((await first.boundingBox())?.height ?? 0) - 1,
      );
      await hit.click({ position: { x: 3, y: 3 } });
      await first
        .locator(".oa-ib-row-meta")
        .click({ position: { x: 2, y: 2 } });
      await first.click({ position: { x: 60, y: 2 } });
      await expect(first.locator("input")).toBeChecked();
      await rows
        .nth(1)
        .locator(".oa-ib-chk-wrap")
        .click({ position: { x: 3, y: 3 }, modifiers: ["Shift"] });
      await expect(page.locator("[data-inbox-bulk-count]")).toHaveText(
        "2 selected",
      );
      await saveShot(page, `range-${vp.label}-${theme}`);
      const refreshed = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          bulkCalls.length === 2 &&
          url.pathname === R.inboxSearch &&
          !url.searchParams.has("q") &&
          response.ok()
        );
      });
      try {
        await page.locator("[data-inbox-bulk-snooze]").click();
        await page
          .locator('[data-inbox-snooze-menu] [data-inbox-snooze-option="4h"]')
          .click();
        await expect.poll(() => bulkCalls.length).toBe(1);
        await expect(rows).toHaveCount(1);
        await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
        await saveShot(page, `pending-${vp.label}-${theme}`);
        await first.locator("input").check();
        await page.locator("[data-inbox-bulk-done]").click();
        await expect.poll(() => bulkCalls.length).toBe(2);
        await expect(rows).toHaveCount(0);
      } finally {
        release();
      }
      await refreshed;
      expect(bulkCalls.map((c) => c.action)).toEqual(["snooze", "done"]);
      await expect(rows).toHaveCount(0);
    });

    test(`saved filters, bulk triage bar, snooze menu, and group select at ${vp.label} ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(FIXED_NOW);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: vp.width, height: vp.height });
      const { bulkCalls } = await mockTriageEnv(page);

      await page.goto("/inbox?mock=off");
      await expect(
        page.getByRole("link", {
          name: /Approve production deploy for v0\.42\.1/,
        }),
      ).toBeVisible();

      // Flat v3 layout: zero nested rail; saved filters live in the Saved filters popover.
      await expect(page.locator("[data-inbox-saved-rail]")).toHaveCount(0);
      await expect(page.locator("[data-inbox-save-query]")).toHaveCount(0);

      const savedTrigger = page.locator("[data-inbox-saved-trigger]");
      await savedTrigger.click();
      const savedPopover = page.locator("[data-inbox-saved-popover]");
      await expect(savedPopover).toBeVisible();
      await expect(
        savedPopover.getByRole("button", {
          name: "Open Artifacts asks",
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        savedPopover.getByRole("button", {
          name: "Design reviews",
          exact: true,
        }),
      ).toBeVisible();

      // Star pin toggle pins a saved filter as a dashed chip in the presets strip.
      await savedPopover.locator('[data-inbox-saved-pin="flt_oa"]').click();
      await expect(
        page.locator('[data-inbox-pinned-saved="flt_oa"]'),
      ).toBeVisible();
      await checkNoOverflow(page, vp.width);
      await saveShot(page, `01-saved-filters-popover-${vp.label}-${theme}`);

      // Close Saved filters popover before typing a query.
      await savedTrigger.click();
      await expect(savedPopover).toBeHidden();

      // Contextual Save filter button appears once a query is active and opens inline form prefilled.
      const searchInput = page.getByRole("combobox", {
        name: "Search inbox query",
      });
      await searchInput.fill("is:approval agent:live");
      await searchInput.press("Enter");
      await expect(page).toHaveURL(/is%3Aapproval/);

      await page.locator("[data-inbox-save-query]").click();
      const savePop = page.locator("[data-inbox-save-popover]");
      await expect(savePop).toBeVisible();
      await expect(page.locator("[data-inbox-save-query-input]")).toHaveValue(
        "is:approval agent:live",
      );
      await page.locator("[data-inbox-save-name]").fill("Prod gates only");
      await checkNoOverflow(page, vp.width);
      await saveShot(page, `02-save-filter-dialog-${vp.label}-${theme}`);

      await page.locator("[data-inbox-save-submit]").click();
      await expect(savePop).toBeHidden();
      await expect(
        savedPopover.getByRole("button", {
          name: "Prod gates only",
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        page.locator('[data-inbox-pinned-saved="flt_3"]'),
      ).toBeVisible();

      // Delete "Design reviews" inside Saved filters popover via x button + confirm.
      await savedPopover
        .locator('[data-inbox-saved-delete="flt_design"]')
        .click();
      await savedPopover
        .locator('[data-inbox-saved-confirm="flt_design"]')
        .getByRole("button", { name: "Delete" })
        .click();
      await expect(
        savedPopover.getByRole("button", {
          name: "Design reviews",
          exact: true,
        }),
      ).toHaveCount(0);
      await savedTrigger.click();
      await expect(savedPopover).toBeHidden();

      // Clear filter back to default stream so all items are visible.
      await page.locator("[data-inbox-search-clear]").click();
      await expect(
        page.getByRole("link", {
          name: /Pick Q1-A single Filter popover/,
        }),
      ).toBeVisible();

      // Select two asks -> sticky/floating Bulk Action Bar appears without Done (#4433).
      await page.locator('[data-inbox-row-checkbox="ask:c_live_1"]').check();
      await page.locator('[data-inbox-row-checkbox="ask:c_live_2"]').check();
      const bulkBar = page.locator("[data-inbox-bulk-bar]");
      await expect(bulkBar).toBeVisible();
      await expect(page.locator("[data-inbox-bulk-count]")).toHaveText(
        "2 selected",
      );
      await expect(page.locator("[data-inbox-bulk-done]")).toHaveCount(0);

      // Swap one ask for a mention -> mixed selection brings Done back.
      await page.locator('[data-inbox-row-checkbox="ask:c_live_2"]').uncheck();
      await page.locator('[data-inbox-row-checkbox="m_live_3"]').check();
      await expect(page.locator("[data-inbox-bulk-count]")).toHaveText(
        "2 selected",
      );
      await expect(page.locator("[data-inbox-bulk-done]")).toBeVisible();
      await checkNoOverflow(page, vp.width);
      if (vp.width >= 1000) {
        await checkAxe(page);
      } else {
        const barBox = await bulkBar.boundingBox();
        expect(barBox?.height ?? 0).toBeLessThanOrEqual(46);
        const doneBox = await page
          .locator("[data-inbox-bulk-done]")
          .boundingBox();
        expect(Math.round(doneBox?.height ?? 0)).toBe(28);
        await checkAxe(page);
      }
      await saveShot(page, `03-bulk-selection-bar-${vp.label}-${theme}`);

      // Open Snooze preset menu.
      await page.locator("[data-inbox-bulk-snooze]").click();
      const snoozeMenu = page.locator("[data-inbox-snooze-menu]");
      await expect(snoozeMenu).toBeVisible();
      await expect(
        snoozeMenu.locator('[data-inbox-snooze-option="tomorrow"]'),
      ).toBeVisible();
      await checkNoOverflow(page, vp.width);
      await saveShot(page, `04-snooze-menu-open-${vp.label}-${theme}`);

      // Snooze selected items for 4h -> fires bulk API, clears selection, and
      // hides them from Needs you (#4433).
      await snoozeMenu.locator('[data-inbox-snooze-option="4h"]').click();
      await expect(bulkBar).toBeHidden();
      expect(bulkCalls[0]).toMatchObject({
        action: "snooze",
        until: "4h",
        itemIds: ["ask:c_live_1", "m_live_3"],
      });
      await expect(
        page.locator('[data-inbox-search-row="ask:c_live_1"]'),
      ).toHaveCount(0);
      await expect(
        page.locator('[data-inbox-search-row="m_live_3"]'),
      ).toHaveCount(0);

      // Switch to Group: Page: Q4 away drawer stays active; expand it to access OAuth store group (collapsed by default) and select via group checkbox.
      await page.locator('[data-inbox-group="page"]').click();
      const awayToggle = page.locator("[data-inbox-away-toggle]");
      await expect(awayToggle).toBeVisible();
      await awayToggle.click();
      const oauthGroupCb = page.locator(
        '[data-inbox-group-checkbox="away:a_oauth"]',
      );
      await expect(oauthGroupCb).toBeVisible();
      await expect(
        page.locator('[data-inbox-page-group="away:a_oauth"]'),
      ).toHaveAttribute("data-collapsed", "true");
      await oauthGroupCb.check();
      await expect(page.locator("[data-inbox-bulk-count]")).toHaveText(
        "2 selected",
      );
      await checkNoOverflow(page, vp.width);
      await saveShot(page, `05-group-by-page-selected-${vp.label}-${theme}`);

      // Ask-only group selection offers no Done (#4433); Snooze hides the group.
      await expect(page.locator("[data-inbox-bulk-done]")).toHaveCount(0);
      await page.locator("[data-inbox-bulk-snooze]").click();
      await page
        .locator('[data-inbox-snooze-menu] [data-inbox-snooze-option="1h"]')
        .click();
      await expect(bulkBar).toBeHidden();
      await expect(
        page.locator('[data-inbox-page-group="away:a_oauth"]'),
      ).toHaveCount(0);
      expect(bulkCalls[1]).toMatchObject({
        action: "snooze",
        until: "1h",
        itemIds: ["ask:c_away_1", "ask:c_away_2"],
      });
    });
  }
}

test("keyboard shortcuts (j -> x -> e, j -> h) work outside inputs and ignore typing in search", async ({
  page,
}) => {
  await page.clock.setFixedTime(FIXED_NOW);
  await page.setViewportSize({ width: 1280, height: 800 });
  const { bulkCalls } = await mockTriageEnv(page);

  await page.goto("/inbox?mock=off");
  await expect(
    page.getByRole("link", {
      name: /Approve production deploy for v0\.42\.1/,
    }),
  ).toBeVisible();

  // j focuses first row (an ask), x selects it, e is a no-op on asks (#4433).
  await page.keyboard.press("j");
  await expect(
    page.locator('[data-inbox-search-row="ask:c_live_1"]'),
  ).toHaveAttribute("data-focused", "true");
  await page.keyboard.press("x");
  await expect(page.locator("[data-inbox-bulk-count]")).toHaveText(
    "1 selected",
  );
  await page.keyboard.press("e");
  await expect(page.locator("[data-inbox-bulk-count]")).toHaveText(
    "1 selected",
  );
  await expect(
    page.locator('[data-inbox-search-row="ask:c_live_1"]'),
  ).toHaveCount(1);
  expect(bulkCalls).toHaveLength(0);

  // x deselects; j j focuses the mention, and e marks it Done.
  await page.keyboard.press("x");
  await expect(page.locator("[data-inbox-bulk-bar]")).toHaveCount(0);
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await expect(
    page.locator('[data-inbox-search-row="m_live_3"]'),
  ).toHaveAttribute("data-focused", "true");
  await page.keyboard.press("e");
  await expect(page.locator('[data-inbox-search-row="m_live_3"]')).toHaveCount(
    0,
  );
  expect(bulkCalls[0]).toEqual({
    action: "done",
    itemIds: ["m_live_3"],
  });

  // After the row is archived, focus clears instead of auto-targeting a shifted row; press j to focus ask:c_live_1, then h to snooze it.
  await expect(
    page.locator('[data-inbox-search-row="ask:c_live_1"]'),
  ).not.toHaveAttribute("data-focused", "true");
  await page.keyboard.press("j");
  await expect(
    page.locator('[data-inbox-search-row="ask:c_live_1"]'),
  ).toHaveAttribute("data-focused", "true");
  await page.keyboard.press("h");
  await expect(page.locator("[data-inbox-snooze-menu]")).toBeVisible();
  await page.locator('[data-inbox-snooze-option="tomorrow"]').click();
  await expect(page.locator("[data-inbox-bulk-bar]")).toBeHidden();
  expect(bulkCalls[1]).toMatchObject({
    action: "snooze",
    until: "tomorrow",
    itemIds: ["ask:c_live_1"],
  });

  // Typing ?, x, e, h inside the search input must never trigger triage or shortcuts popover.
  const searchInput = page.getByRole("combobox", {
    name: "Search inbox query",
  });
  await searchInput.click();
  await searchInput.type("?xeh");
  await expect(page.locator("[data-inbox-bulk-bar]")).toHaveCount(0);
  await expect(page.locator("[data-inbox-shortcuts-popover]")).toHaveCount(0);
  expect(bulkCalls).toHaveLength(2);

  // Outside inputs, ? toggles Keyboard Shortcuts popover and Escape closes it.
  await searchInput.blur();
  await page.keyboard.press("?");
  await expect(page.locator("[data-inbox-shortcuts-popover]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-inbox-shortcuts-popover]")).toBeHidden();
});

async function failedWithdrawalDuringMomentum(
  page: Page,
  rejectAt: "bottom" | "scrollend",
) {
  await page.setViewportSize({ width: 390, height: 844 });
  let rejectPost = () => {};
  const gate = new Promise<void>((resolve) => {
    rejectPost = resolve;
  });
  await mockTriageEnv(page, gate, withdrawAsks(24), "error");
  await page.goto("/inbox?mock=off");
  const rows = page.locator("[data-inbox-row-checkbox]");
  await expect(rows).toHaveCount(24);
  await rows.nth(11).check();
  await page.locator("[data-inbox-bulk-withdraw]").click();
  await page.locator("[data-inbox-bulk-confirm]").click();
  await expect(rows).toHaveCount(23);
  await page.mouse.move(180, 420);

  const gesture = await page.evaluateHandle(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => {
      document.addEventListener("scrollend", () => resolve(), { once: true });
      window.scrollTo({
        top: document.documentElement.scrollHeight - innerHeight - 240,
        behavior: "instant",
      });
    });
    const bottomEnd = new Promise<void>((resolve) => {
      const atBottom = () => {
        if (scrollY + innerHeight < document.documentElement.scrollHeight - 1)
          return;
        document.removeEventListener("scrollend", atBottom);
        resolve();
      };
      document.addEventListener("scrollend", atBottom);
    });
    const revealEnd = new Promise<number>((resolve) => {
      const onEnd = () => {
        const banner = document.querySelector('[data-withdrawal="error"]');
        if (!banner) return;
        document.removeEventListener("scrollend", onEnd);
        resolve(banner.getBoundingClientRect().top);
      };
      document.addEventListener("scrollend", onEnd);
    });
    return { bottomEnd, revealEnd };
  });
  try {
    if (rejectAt === "scrollend") {
      // Control both legs of the gesture independently of OS wheel timing.
      await page.evaluate(() =>
        window.scrollBy({ top: 1600, behavior: "instant" }),
      );
      await gesture.evaluate((g) => g.bottomEnd);
    } else {
      // Native wheel race: reject as soon as we hit bottom, without waiting
      // for an end event or suppressing any native momentum.
      await page.mouse.wheel(0, 1600);
      await page.waitForFunction(
        () =>
          window.scrollY + innerHeight >=
          document.documentElement.scrollHeight - 1,
      );
    }
  } finally {
    rejectPost();
  }
  const retry = page.getByRole("button", { name: "Retry" });
  const top = await gesture.evaluate((g) => g.revealEnd);
  if (rejectAt === "scrollend") expect(top).toBeCloseTo(56, 0);
  await expect(retry).toBeInViewport({ ratio: 1 });
  return retry;
}

// Reproduce the compositor continuing the same gesture without another input.
// Measure the second scrollend in capture, before the document can re-reveal.
async function resumeMomentum(page: Page) {
  const top = await page.locator('[data-withdrawal="error"]').evaluate(
    (banner) =>
      new Promise<number>((resolve) => {
        window.addEventListener(
          "scrollend",
          () => resolve(banner.getBoundingClientRect().top),
          { capture: true, once: true },
        );
        window.scrollBy({ top: 184, behavior: "instant" });
      }),
  );
  expect(top).toBeCloseTo(-128, 0);
}

for (const theme of ["light", "dark"] as const) {
  test(`withdraw Retry survives two scrollend events during wheel momentum at 390px ${theme}`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    const retry = await failedWithdrawalDuringMomentum(page, "scrollend");
    await resumeMomentum(page);
    await expect(retry).toBeInViewport({ ratio: 1 });
  });

  test(`withdraw Retry allows a fresh native wheel at 390px ${theme}`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    const retry = await failedWithdrawalDuringMomentum(page, "bottom");
    // Wait for the new wheel to finish, not just a transient offscreen frame.
    const manual = await retry.evaluateHandle((button) => {
      const end = new Promise<void>((resolve) => {
        const onEnd = () => {
          if (button.getBoundingClientRect().bottom >= 0) return;
          document.removeEventListener("scrollend", onEnd);
          resolve();
        };
        document.addEventListener("scrollend", onEnd);
      });
      return { end };
    });
    await page.mouse.wheel(0, 800);
    await manual.evaluate((g) => g.end);
    await expect(retry).not.toBeInViewport();
  });
}

for (const input of ["touchstart", "pointerdown", "keydown"]) {
  test(`new ${input} cancels the withdraw momentum reveal`, async ({
    page,
  }) => {
    const retry = await failedWithdrawalDuringMomentum(page, "scrollend");
    if (input === "keydown") await page.keyboard.press("Shift");
    else if (input === "pointerdown") {
      // Click the gutter so the pointer doesn't open or select a row.
      await page.mouse.click(8, 420);
    } else
      await page.evaluate(() =>
        document.dispatchEvent(new TouchEvent("touchstart", { bubbles: true })),
      );
    await resumeMomentum(page);
    await expect(retry).not.toBeInViewport();
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`#5581 mobile 390px single-row bulk bar, 28px faces with 44px hit targets, unclipped snooze menu, and compact adjacent controls (${theme})`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(FIXED_NOW);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 390, height: 844 });
    const seed = [...withdrawAsks(1), LIVE_2, LIVE_3, AWAY_1, AWAY_2];
    await mockTriageEnv(page, undefined, seed);
    await page.goto("/inbox?mock=off");

    const firstAskCb = page.locator('[data-inbox-row-checkbox="ask:c_1"]');
    await expect(firstAskCb).toBeVisible();
    await firstAskCb.check();

    const bulkBar = page.locator("[data-inbox-bulk-bar]");
    await expect(bulkBar).toBeVisible();
    await expect(page.locator("[data-inbox-bulk-count]")).toHaveText(
      "1 selected",
    );

    // Reported 5 actions: Mark read, Snooze (icon), Mute source (icon), Withdraw, Clear (icon).
    const readBtn = bulkBar.getByRole("button", { name: "Mark read" });
    const snoozeBtn = bulkBar.getByRole("button", { name: "Snooze" });
    const muteBtn = bulkBar.getByRole("button", { name: "Mute source" });
    const withdrawBtn = bulkBar.getByRole("button", {
      name: "Withdraw selected asks",
    });
    const clearBtn = bulkBar.getByRole("button", { name: "Clear selection" });
    for (const btn of [readBtn, snoozeBtn, muteBtn, withdrawBtn, clearBtn]) {
      await expect(btn).toBeVisible();
    }
    await expect(snoozeBtn).toHaveAttribute("title", "Snooze");
    await expect(muteBtn).toHaveAttribute("title", "Mute source");
    await expect(clearBtn).toHaveAttribute("title", "Clear selection");

    // All 5 actions fit on one single row at 390px with zero horizontal scrolling.
    const layout = await page.evaluate(() => {
      const bar = document.querySelector(
        "[data-inbox-bulk-bar]",
      ) as HTMLElement;
      const s = document.querySelector(
        "[data-inbox-bulk-strip]",
      ) as HTMLElement;
      const wrap = document.querySelector(".oa-ib-wrap") as HTMLElement;
      const buttons = [...bar.querySelectorAll("button")].map((b) => {
        const r = b.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const topHit = document.elementFromPoint(cx, r.top - 6);
        const bottomHit = document.elementFromPoint(cx, r.bottom + 6);
        const isIcon = b.classList.contains("oa-ib-bulk-icon");
        const leftHit = isIcon ? document.elementFromPoint(r.left - 6, cy) : b;
        const rightHit = isIcon
          ? document.elementFromPoint(r.right + 6, cy)
          : b;
        return {
          key:
            b.getAttribute("aria-label") ?? b.textContent?.trim() ?? "unknown",
          top: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
          isIcon,
          topHitsSelf: b === topHit || b.contains(topHit),
          bottomHitsSelf: b === bottomHit || b.contains(bottomHit),
          leftHitsSelf: b === leftHit || b.contains(leftHit),
          rightHitsSelf: b === rightHit || b.contains(rightHit),
        };
      });
      return {
        barHeight: Math.round(bar.getBoundingClientRect().height),
        stripScrollWidth: s.scrollWidth,
        stripClientWidth: s.clientWidth,
        wrapPaddingBottom: Math.round(
          parseFloat(getComputedStyle(wrap).paddingBottom),
        ),
        buttons,
      };
    });

    expect(layout.barHeight).toBe(45);
    expect(layout.stripScrollWidth).toBeLessThanOrEqual(
      layout.stripClientWidth + 1,
    );
    expect(layout.wrapPaddingBottom).toBe(layout.barHeight);
    expect(new Set(layout.buttons.map((b) => b.top)).size).toBe(1);
    for (const b of layout.buttons) {
      expect(b.height, `${b.key} height`).toBe(28);
      if (b.isIcon) expect(b.width, `${b.key} width`).toBe(28);
      expect(b.topHitsSelf, `${b.key} top 44px hit area`).toBe(true);
      expect(b.bottomHitsSelf, `${b.key} bottom 44px hit area`).toBe(true);
      expect(b.leftHitsSelf, `${b.key} left 44px hit area`).toBe(true);
      expect(b.rightHitsSelf, `${b.key} right 44px hit area`).toBe(true);
    }
    await checkNoOverflow(page, 390);
    await checkAxe(page);

    // Snooze menu renders outside the scrollable strip, above the bar, inside the viewport.
    await snoozeBtn.click();
    const snoozeMenu = page.locator("[data-inbox-snooze-menu]");
    await expect(snoozeMenu).toBeVisible();
    await expect(
      snoozeMenu.locator('[data-inbox-snooze-option="1h"]'),
    ).toBeFocused();
    const menuGeom = await page.evaluate(() => {
      const stripEl = document.querySelector("[data-inbox-bulk-strip]");
      const barEl = document.querySelector("[data-inbox-bulk-bar]");
      const menuEl = document.querySelector("[data-inbox-snooze-menu]");
      const itemEl = menuEl?.querySelector("[role=menuitem]");
      if (!stripEl || !barEl || !menuEl || !itemEl) {
        throw new Error("Missing bulk snooze menu elements");
      }
      const m = menuEl.getBoundingClientRect();
      const b = barEl.getBoundingClientRect();
      return {
        insideStrip: stripEl.contains(menuEl),
        aboveBar: m.bottom <= b.top,
        inViewport:
          m.left >= 0 && m.right <= 390 && m.top >= 0 && m.bottom <= 844,
        itemHeight: Math.round(itemEl.getBoundingClientRect().height),
      };
    });
    expect(menuGeom.insideStrip).toBe(false);
    expect(menuGeom.aboveBar).toBe(true);
    expect(menuGeom.inViewport).toBe(true);
    expect(menuGeom.itemHeight).toBeGreaterThanOrEqual(44);

    // ArrowDown cycles options; Escape closes and returns focus to Snooze button.
    await page.keyboard.press("ArrowDown");
    await expect(
      snoozeMenu.locator('[data-inbox-snooze-option="4h"]'),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(snoozeMenu).toBeHidden();
    await expect(snoozeBtn).toBeFocused();

    // Withdraw confirmation stays readable at 390px with Cancel focused first and Escape restoring focus.
    await withdrawBtn.click();
    await expect(bulkBar).toHaveClass(/oa-ib-confirm/);
    const cancelBtn = bulkBar.getByRole("button", { name: "Cancel" });
    await expect(cancelBtn).toBeFocused();
    const confirmGeom = await page.evaluate(() => {
      const bar = document.querySelector("[data-inbox-bulk-bar]");
      const confirmBtn = bar?.querySelector("[data-inbox-bulk-confirm]");
      const cancelEl = bar
        ? [...bar.querySelectorAll("button")].find(
            (b) => b.textContent?.trim() === "Cancel",
          )
        : null;
      if (!confirmBtn || !cancelEl) {
        throw new Error("Missing withdraw confirmation buttons");
      }
      const confirmW = confirmBtn.getBoundingClientRect();
      const cancel = cancelEl.getBoundingClientRect();
      return {
        sameRow: Math.abs(confirmW.top - cancel.top) <= 1,
        withdrawHeight: Math.round(confirmW.height),
        cancelHeight: Math.round(cancel.height),
        inViewport: confirmW.right <= 390 && cancel.right <= 390,
      };
    });
    expect(confirmGeom.sameRow).toBe(true);
    expect(confirmGeom.withdrawHeight).toBe(28);
    expect(confirmGeom.cancelHeight).toBe(28);
    expect(confirmGeom.inViewport).toBe(true);
    await checkNoOverflow(page, 390);
    await page.keyboard.press("Escape");
    await expect(withdrawBtn).toBeFocused();

    // Mixed selection (adding a mention brings in Done -> 6 actions): count and Clear stay pinned while only the middle strip scrolls if needed.
    await page.locator('[data-inbox-row-checkbox="m_live_3"]').check();
    await expect(page.locator("[data-inbox-bulk-count]")).toHaveText(
      "2 selected",
    );
    await expect(bulkBar.locator("[data-inbox-bulk-done]")).toBeVisible();
    const mixedGeom = await page.evaluate(() => {
      const bar = document.querySelector("[data-inbox-bulk-bar]");
      const cnt = document.querySelector("[data-inbox-bulk-count]");
      const stripEl = document.querySelector("[data-inbox-bulk-strip]");
      const clearEl = document.querySelector("[data-inbox-bulk-clear]");
      if (!bar || !cnt || !stripEl || !clearEl) {
        throw new Error("Missing mixed bulk bar elements");
      }
      const br = bar.getBoundingClientRect();
      const cr = cnt.getBoundingClientRect();
      const sr = stripEl.getBoundingClientRect();
      const xr = clearEl.getBoundingClientRect();
      return {
        barHeight: Math.round(br.height),
        countLeft: cr.left >= 0 && cr.right <= sr.left + 1,
        clearRight: xr.left >= sr.right - 1 && xr.right <= 390,
      };
    });
    expect(mixedGeom.barHeight).toBe(45);
    expect(mixedGeom.countLeft).toBe(true);
    expect(mixedGeom.clearRight).toBe(true);
    await checkNoOverflow(page, 390);

    // Clear selection and check adjacent controls compaction (no 40px inflation, no overlapping hit targets).
    await clearBtn.click();
    await expect(bulkBar).toHaveCount(0);

    const awayToggle = page.locator("[data-inbox-away-toggle]");
    const onlyLive = page.locator("[data-inbox-only-live]");
    await expect(awayToggle).toBeVisible();
    await expect(onlyLive).toBeVisible();
    const awayHeights = await page.evaluate(() => {
      const t = document.querySelector("[data-inbox-away-toggle]");
      const o = document.querySelector("[data-inbox-only-live]");
      if (!t || !o) throw new Error("Missing away drawer controls");
      const tr = t.getBoundingClientRect();
      const or = o.getBoundingClientRect();
      return {
        toggleHeight: Math.round(tr.height),
        onlyLiveHeight: Math.round(or.height),
        verticalGap: Math.round(or.top - tr.bottom),
      };
    });
    expect(awayHeights.toggleHeight).toBeLessThanOrEqual(34);
    expect(awayHeights.onlyLiveHeight).toBe(24);
    if (awayHeights.verticalGap > 0) {
      expect(awayHeights.verticalGap).toBeGreaterThanOrEqual(18);
    }

    // Saved filters "+ Save current filter" is 28px (not 40px) while text inputs remain untouched.
    await page.locator("[data-inbox-saved-trigger]").click();
    const newFilterBtn = page.locator("[data-inbox-open-save-form]");
    await expect(newFilterBtn).toBeVisible();
    expect(Math.round((await newFilterBtn.boundingBox())?.height ?? 0)).toBe(
      28,
    );
    await newFilterBtn.click();
    const nameField = page.locator("[data-inbox-save-name]");
    await expect(nameField).toBeVisible();
    expect(
      Math.round((await nameField.boundingBox())?.height ?? 0),
    ).toBeGreaterThanOrEqual(40);
    await page.locator("[data-inbox-save-cancel]").click();
    await page.locator("[data-inbox-saved-trigger]").click();

    // Group toggle is compact (not 40px).
    await page.locator('[data-inbox-group="page"]').click();
    await page.locator("[data-inbox-away-toggle]").click();
    const grpToggle = page.locator(".oa-ib-grp-toggle").first();
    await expect(grpToggle).toBeVisible();
    expect(
      Math.round((await grpToggle.boundingBox())?.height ?? 0),
    ).toBeLessThanOrEqual(32);
    await checkNoOverflow(page, 390);
  });
}
