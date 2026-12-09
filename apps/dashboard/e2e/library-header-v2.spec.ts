// #4163: Library Header & Filters Simplification (Quonfig `library.header_v2`).
// Covers flag OFF vs flag ON, Solo vs Multi-member Team tab, 1-row toolbar,
// single Filter popover + bottom sheet, unified searchable Agent picker (#3984),
// active removable filter chips + URL persistence, compact ↑ Upload dropzone
// (files & folders), and Empty/Error states at 1280px & 390px in light & dark.
// Zero sleeps (`pnpm check-no-sleeps` clean).

import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";

const FLAG = "flags=library.header_v2";
const FLAG_WITH_FOLDERS = "flags=library.header_v2,folders.enabled";
const SHOTS_DIR = process.env.OA_4163_SHOTS_DIR;
const MOCK_HTML = "/tmp/mock-4163-library.html";

async function snap(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({
    path: path.join(SHOTS_DIR, `${name}.png`),
    animations: "disabled",
  });
}

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => (document.scrollingElement?.scrollWidth ?? 0) - window.innerWidth,
  );
  expect(overflow, "horizontal overflow px").toBeLessThanOrEqual(0);
}

test.describe("Design of Record mock reference shots (#4163)", () => {
  test.skip(
    !SHOTS_DIR || !existsSync(MOCK_HTML),
    "Only runs when OA_4163_SHOTS_DIR is set and /tmp/mock-4163-library.html exists",
  );

  for (const scheme of ["light", "dark"] as const) {
    test(`captures mock reference shots (${scheme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`file://${MOCK_HTML}`);
      await page.locator(`[data-theme-pick="${scheme}"]`).click();
      await expect(page.locator("#lib-root")).toBeVisible();
      await snap(page, `mock-desktop-1280-${scheme}`);

      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator("#s-mobile")).toBeVisible();
      await page.locator("#s-mobile").scrollIntoViewIfNeeded();
      await snap(page, `mock-mobile-390-${scheme}`);
    });
  }
});

test.describe("library.header_v2 OFF (legacy preserved)", () => {
  for (const scheme of ["light", "dark"] as const) {
    test(`desktop 1280px ${scheme}: preserves legacy Library header and filters unchanged`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto("/?hosted=1");
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();

      await expect(
        page.getByRole("radiogroup", { name: "Who can see" }),
      ).toBeVisible();
      await expect(
        page.getByRole("group", { name: "Waiting on" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Upload files" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Upload folder" }),
      ).toBeVisible();
      await expect(page.locator("[data-library-toolbar-v2]")).toHaveCount(0);

      await assertNoHorizontalOverflow(page);
      await snap(page, `flag-off-desktop-1280-${scheme}`);
    });
  }
});

test.describe("library.header_v2 ON: Desktop 1280px", () => {
  for (const scheme of ["light", "dark"] as const) {
    test(`solo vs team, Filter popover, unified Agent picker, active chips, Upload dropzone, Empty & Error (${scheme})`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 900 });

      // 1. Solo workspace: 3 scope tabs (All, Mine, Shared with me — NO Team),
      // even when visiting `/team` directly or on a Team plan with 0 teammates.
      await page.addInitScript(() => {
        const origFetch = window.fetch.bind(window);
        const w = window as unknown as {
          __mockTeammates?: Array<{
            id: string;
            name: string;
            initials: string;
          }>;
        };
        window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof Request
                ? input.url
                : input.toString();
          if (
            w.__mockTeammates !== undefined &&
            url.includes("/api/v1/me/teammates")
          ) {
            return Promise.resolve(
              new Response(JSON.stringify({ members: w.__mockTeammates }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          return origFetch(input, init);
        };
      });

      await page.goto(`/?hosted=solo&${FLAG_WITH_FOLDERS}`);
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
      await expect(page.locator("[data-library-toolbar-v2]")).toBeVisible();
      const soloTabs = page.getByRole("tablist", { name: "Library scope" });
      await expect(soloTabs.getByRole("tab")).toHaveText([
        "All",
        "Mine",
        "Shared with me",
      ]);
      await expect(
        page.getByRole("radiogroup", { name: "Who can see" }),
      ).toHaveCount(0);
      await expect(page.locator("[data-active-filter-chips]")).toHaveCount(0);
      await assertNoHorizontalOverflow(page);
      await snap(page, `solo-default-desktop-1280-${scheme}`);

      // Team plan with 0 teammates + direct `/team` visit must NOT force Team tab.
      await page.addInitScript(() => {
        (
          window as unknown as {
            __mockTeammates?: Array<{
              id: string;
              name: string;
              initials: string;
            }>;
          }
        ).__mockTeammates = [];
      });
      await page.goto(`/team?hosted=plan-team&${FLAG_WITH_FOLDERS}`);
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
      await expect(
        page.getByRole("tablist", { name: "Library scope" }).getByRole("tab"),
      ).toHaveText(["All", "Mine", "Shared with me"]);

      // 2. Multi-member Team workspace (>= 1 teammate seeded) + bus agents:
      // 4 tabs (+Team) + unified Agent picker.
      await page.addInitScript(() => {
        (
          window as unknown as {
            __mockTeammates?: Array<{
              id: string;
              name: string;
              initials: string;
            }>;
          }
        ).__mockTeammates = [
          { id: "u-2", name: "Bob Builder", initials: "BB" },
        ];
      });
      await page.goto(`/?hosted=plan-team&mock=bus&${FLAG_WITH_FOLDERS}`);
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
      const teamTabs = page.getByRole("tablist", { name: "Library scope" });
      await expect(teamTabs.getByRole("tab")).toHaveText([
        "All",
        "Mine",
        "Shared with me",
        "Team",
      ]);
      await assertNoHorizontalOverflow(page);
      await snap(page, `team-default-desktop-1280-${scheme}`);

      // 3. Open single Filter popover: Format, Visibility (+Team), Unified Agent picker, Needs your answer.
      await page.locator("[data-library-filter-trigger]").click();
      const pop = page.locator("[data-library-filter-popover]");
      await expect(pop).toBeVisible();
      await expect(
        pop.locator("[data-filter-visibility='team']"),
      ).toBeVisible();
      await expect(pop.locator("[data-needs-answer-toggle]")).toBeVisible();
      await expect(
        pop.locator("[data-agent-catalog] [data-app-mark]").first(),
      ).toBeVisible();
      await snap(page, `filter-open-desktop-1280-${scheme}`);

      // Live search in Agent picker.
      const agentSearch = pop.getByRole("textbox", { name: "Search agents" });
      await agentSearch.fill("Claude");
      await expect(pop.locator("[data-agent-option]").first()).toBeVisible();
      await agentSearch.fill("");

      // Apply Format: HTML + Needs your answer -> verify URL params + active chips + count badge.
      await pop.locator("[data-filter-format='html']").click();
      await pop.locator("[data-needs-answer-toggle]").click();
      await expect(page).toHaveURL(/format=html/);
      await expect(page).toHaveURL(/filter=needs_answer/);
      await page.keyboard.press("Escape");
      await expect(pop).toBeHidden();

      const chips = page.locator("[data-active-filter-chips]");
      await expect(chips).toBeVisible();
      await expect(chips).toContainText("Format: HTML");
      await expect(chips).toContainText("Needs your answer");
      await expect(page.locator("[data-filter-count]")).toHaveText("2");
      await snap(page, `active-chips-desktop-1280-${scheme}`);

      // Reload restores URL filters and active chips cleanly.
      await page.reload();
      await expect(page.locator("[data-active-filter-chips]")).toContainText(
        "Format: HTML",
      );
      await expect(page.locator("[data-filter-count]")).toHaveText("2");

      // Clear all removes chips & URL params.
      await page.getByRole("button", { name: "Clear all" }).click();
      await expect(page.locator("[data-active-filter-chips]")).toHaveCount(0);
      await expect(page).not.toHaveURL(/format=/);
      await expect(page).not.toHaveURL(/filter=/);

      // 4. Single ↑ Upload dropzone popover.
      await page.locator("[data-upload-trigger-v2]").click();
      const uploadPop = page.locator("[data-upload-popover]");
      await expect(uploadPop).toBeVisible();
      await expect(uploadPop).toContainText("Drop files or a folder here");
      await expect(
        uploadPop.getByRole("button", { name: "Choose files" }),
      ).toBeVisible();
      await expect(
        uploadPop.getByRole("button", { name: "Choose folder" }),
      ).toBeVisible();
      await snap(page, `upload-popover-desktop-1280-${scheme}`);
      await page.keyboard.press("Escape");
      await expect(uploadPop).toBeHidden();

      // 5. Empty filter match state.
      await page.goto(`/?hosted=solo&${FLAG}&format=image`);
      await expect(page.locator("[data-library-empty-v2]")).toBeVisible();
      await expect(page.locator("[data-library-empty-v2]")).toContainText(
        "No artifacts match these filters",
      );
      await snap(page, `empty-match-desktop-1280-${scheme}`);
      await page.getByRole("button", { name: "Clear filters" }).click();
      await expect(page).not.toHaveURL(/format=image/);

      // 6. Error state with preserved URL filter params and Try again recovery.
      await page.addInitScript(() => {
        const origFetch = window.fetch.bind(window);
        (window as unknown as { __failArtifacts?: boolean }).__failArtifacts =
          true;
        window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof Request
                ? input.url
                : input.toString();
          if (
            (window as unknown as { __failArtifacts?: boolean })
              .__failArtifacts &&
            url.includes("/api/v1/artifacts")
          ) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  error: { code: "bad_request", message: "Simulated error" },
                }),
                {
                  status: 400,
                  headers: { "content-type": "application/json" },
                },
              ),
            );
          }
          return origFetch(input, init);
        };
      });
      await page.goto(`/?hosted=solo&${FLAG}&format=html`);
      await expect(page.locator("[data-library-error-v2]")).toBeVisible();
      await expect(page).toHaveURL(/format=html/);
      await snap(page, `error-state-desktop-1280-${scheme}`);
      await page.evaluate(() => {
        (window as unknown as { __failArtifacts?: boolean }).__failArtifacts =
          false;
      });
      await page.getByRole("button", { name: "Try again" }).click();
      await expect(page.locator("[data-library-error-v2]")).toHaveCount(0);
    });
  }
});

test.describe("library.header_v2 ON: Phone 390px", () => {
  for (const scheme of ["light", "dark"] as const) {
    test(`mobile 390px ${scheme}: 1-row toolbar, bottom sheet Filter, active chips, zero overflow`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 390, height: 844 });

      await page.goto(`/?hosted=solo&mock=bus&${FLAG_WITH_FOLDERS}`);
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
      await expect(page.locator("[data-library-toolbar-v2]")).toBeVisible();
      await assertNoHorizontalOverflow(page);
      await snap(page, `solo-default-mobile-390-${scheme}`);

      // Open Filter bottom sheet on phone.
      await page.locator("[data-library-filter-trigger]").click();
      const sheet = page.locator("[data-library-filter-popover]");
      await expect(sheet).toBeVisible();
      await expect(sheet).toContainText("Filter Library");
      await expect(sheet.locator("[data-needs-answer-toggle]")).toBeVisible();
      await assertNoHorizontalOverflow(page);
      await snap(page, `filter-sheet-mobile-390-${scheme}`);

      // Pick HTML + Needs your answer and close sheet.
      await sheet.locator("[data-filter-format='html']").click();
      await sheet.locator("[data-needs-answer-toggle]").click();
      await sheet
        .getByRole("button", { name: "Show matching artifacts" })
        .click();
      await expect(sheet).toBeHidden();

      await expect(page.locator("[data-active-filter-chips]")).toBeVisible();
      await expect(page.locator("[data-filter-count]")).toHaveText("2");
      await assertNoHorizontalOverflow(page);
      await snap(page, `active-chips-mobile-390-${scheme}`);
    });
  }
});
