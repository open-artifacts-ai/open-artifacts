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
const SHOTS_DIR =
  process.env.OA_4252_SHOTS_DIR || process.env.OA_4163_SHOTS_DIR;
const MOCK_HTML = existsSync("/tmp/dor-4252-v7.html")
  ? "/tmp/dor-4252-v7.html"
  : "/tmp/mock-4163-library.html";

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
      await page.goto("/?hosted=1&flags=library.header_v2=false");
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

      // #4252: Select sits inline inside toolbar row beside Filter with zero orphaned row below Folders.
      const toolbar = page.locator("[data-library-toolbar-v2]");
      await expect(page.getByRole("button", { name: "Select" })).toHaveCount(1);
      const selectBtn = toolbar.getByRole("button", { name: "Select" });
      const filterBtn = toolbar.locator("[data-library-filter-trigger]");
      await expect(selectBtn).toBeVisible();
      await expect(selectBtn).toHaveAttribute("aria-pressed", "false");
      await expect(
        page.getByRole("group", { name: "Selection actions" }),
      ).toHaveCount(0);
      const [selectBox, filterBox] = await Promise.all([
        selectBtn.boundingBox(),
        filterBtn.boundingBox(),
      ]);
      expect(selectBox).not.toBeNull();
      expect(filterBox).not.toBeNull();
      expect(
        Math.abs((selectBox?.y ?? 0) - (filterBox?.y ?? 0)),
        "desktop Select aligns on same toolbar row as Filter",
      ).toBeLessThanOrEqual(4);
      expect(
        (selectBox?.x ?? 0) + (selectBox?.width ?? 0),
        "desktop Select sits directly left of Filter",
      ).toBeLessThanOrEqual((filterBox?.x ?? 0) + 1);
      await snap(page, `solo-default-desktop-1280-${scheme}`);

      // #4252 Active Selection Mode on desktop: Done in toolbar, card checkboxes, Move/Archive/Delete/Cancel bar.
      await selectBtn.click();
      const doneBtn = toolbar.getByRole("button", { name: "Done" });
      await expect(doneBtn).toBeVisible();
      await expect(doneBtn).toHaveAttribute("aria-pressed", "true");
      // #4252 P3 (d): Desktop Done button uses font-weight 500 matching #s-hero.
      expect(
        await doneBtn.evaluate((el) => getComputedStyle(el).fontWeight),
        "desktop Done button font-weight is 500",
      ).toBe("500");
      const selBar = page.getByRole("group", { name: "Selection actions" });
      await expect(selBar).toBeVisible();
      await expect(selBar.getByText("0 selected")).toBeVisible();
      await expect(selBar.getByRole("button", { name: "Move" })).toBeDisabled();
      await expect(
        selBar.getByRole("button", { name: "Archive" }),
      ).toBeDisabled();
      await expect(
        selBar.getByRole("button", { name: "Delete" }),
      ).toBeDisabled();

      const firstCard = page.locator(".lib-card").first();
      const firstTitleRow = firstCard.locator("[data-card-title-row]");
      const firstCheckbox = firstTitleRow.getByRole("checkbox");
      const firstThumb = firstCard.locator(".lib-thumb");
      await expect(firstCheckbox).toBeVisible();
      await expect(firstCard.locator(".absolute.top-2.right-2")).toHaveCount(0);

      // #4252 P2: 16px checkbox sits inline BEFORE format icon & title below thumbnail (desktop Selected cue hidden).
      const [chkBox, thumbBox, iconBox, titleBox] = await Promise.all([
        firstCheckbox.boundingBox(),
        firstThumb.boundingBox(),
        firstTitleRow.locator("svg").first().boundingBox(),
        firstTitleRow.getByRole("heading", { level: 3 }).boundingBox(),
      ]);
      expect(chkBox?.width ?? 0).toBeCloseTo(16, 0);
      expect(chkBox?.height ?? 0).toBeCloseTo(16, 0);
      expect(
        chkBox?.y ?? 0,
        "checkbox renders in card body title row below thumbnail",
      ).toBeGreaterThanOrEqual(
        (thumbBox?.y ?? 0) + (thumbBox?.height ?? 0) - 2,
      );
      expect(
        (chkBox?.x ?? 0) + (chkBox?.width ?? 0),
        "checkbox renders inline before format icon",
      ).toBeLessThanOrEqual((iconBox?.x ?? 0) + 1);
      expect(
        (iconBox?.x ?? 0) + (iconBox?.width ?? 0),
        "format icon renders inline before title",
      ).toBeLessThanOrEqual((titleBox?.x ?? 0) + 1);

      await firstCheckbox.click();
      await expect(selBar.getByText("1 selected")).toBeVisible();
      await expect(firstCard).toHaveAttribute("data-selected", "true");
      await expect(firstCard.locator("[data-card-selected-cue]")).toBeHidden();
      await expect(selBar.getByRole("button", { name: "Move" })).toBeEnabled();
      await expect(
        selBar.getByRole("button", { name: "Archive" }),
      ).toBeEnabled();
      const desktopDeleteBtn = selBar.getByRole("button", { name: "Delete" });
      await expect(desktopDeleteBtn).toBeEnabled();

      // #4252 P3: Delete button uses full var(--oa-danger) border color in both Light and Dark modes.
      const desktopDeleteColors = await desktopDeleteBtn.evaluate((el) => {
        const probe = document.createElement("span");
        probe.style.borderColor = "var(--oa-danger)";
        probe.style.color = "var(--oa-danger)";
        document.body.appendChild(probe);
        const expected = getComputedStyle(probe).color;
        probe.remove();
        const style = getComputedStyle(el);
        return {
          expected,
          color: style.color,
          borderTopColor: style.borderTopColor,
        };
      });
      expect(desktopDeleteColors.color).toBe(desktopDeleteColors.expected);
      expect(desktopDeleteColors.borderTopColor).toBe(
        desktopDeleteColors.expected,
      );

      await assertNoHorizontalOverflow(page);
      await snap(page, `select-active-desktop-1280-${scheme}`);

      await doneBtn.click();
      await expect(selBar).toHaveCount(0);
      await expect(selectBtn).toBeVisible();
      await expect(selectBtn).toHaveAttribute("aria-pressed", "false");

      // #4252 P2 (b): Desktop List view places 16px selection checkbox BEFORE format icon & title (not at far right).
      await toolbar.getByRole("button", { name: "List view" }).click();
      await expect(page.locator(".lib-row").first()).toBeVisible();
      await toolbar.getByRole("button", { name: "Select" }).click();
      const listRow = page.locator(".lib-row").first();
      const listTitleCell = listRow.locator("[data-row-title-cell]");
      await expect(listRow.getByRole("checkbox")).toHaveCount(1);
      const listChk = listTitleCell.getByRole("checkbox");
      const [listRowBox, listChkBox, listIconBox, listLinkBox, listCellBox] =
        await Promise.all([
          listRow.boundingBox(),
          listChk.boundingBox(),
          listTitleCell.locator("svg").first().boundingBox(),
          listTitleCell.getByRole("link").boundingBox(),
          listTitleCell.boundingBox(),
        ]);
      expect(listChkBox?.width ?? 0).toBeCloseTo(16, 0);
      expect(listChkBox?.height ?? 0).toBeCloseTo(16, 0);
      expect(
        listChkBox?.x ?? 0,
        "List checkbox sits at leading edge of row, not far right",
      ).toBeLessThan((listRowBox?.x ?? 0) + 48);
      expect(
        (listChkBox?.x ?? 0) + (listChkBox?.width ?? 0),
        "List checkbox sits before format icon",
      ).toBeLessThanOrEqual((listIconBox?.x ?? 0) + 1);
      expect(
        (listIconBox?.x ?? 0) + (listIconBox?.width ?? 0),
        "List format icon sits before title link",
      ).toBeLessThanOrEqual((listLinkBox?.x ?? 0) + 1);
      expect(
        (listLinkBox?.x ?? 0) + (listLinkBox?.width ?? 0),
        "List title stays strictly inside title column",
      ).toBeLessThanOrEqual(
        (listCellBox?.x ?? 0) + (listCellBox?.width ?? 0) + 1,
      );
      await assertNoHorizontalOverflow(page);
      await toolbar.getByRole("button", { name: "Done" }).click();
      await toolbar.getByRole("button", { name: "Grid view" }).click();
      await expect(page.locator(".lib-card").first()).toBeVisible();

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

      // 3. Open single Filter popover: Needs my answer, Format, Visibility (+Team), Unified Agent picker.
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

      // Apply Format: HTML + Needs my answer -> verify URL params + active chips + count badge.
      await pop.locator("[data-filter-format='html']").click();
      await pop.locator("[data-needs-answer-toggle]").click();
      await expect(page).toHaveURL(/format=html/);
      await expect(page).toHaveURL(/asks=for_me/);
      await page.keyboard.press("Escape");
      await expect(pop).toBeHidden();

      // #4391: Zero extra filter pill row below the toolbar.
      await expect(page.locator("[data-active-filter-chips]")).toHaveCount(0);
      await expect(page.locator("[data-filter-count]")).toHaveText("2");
      await snap(page, `active-chips-desktop-1280-${scheme}`);

      // Reload restores URL filters and Filter count badge with zero extra row.
      await page.reload();
      await expect(page.locator("[data-active-filter-chips]")).toHaveCount(0);
      await expect(page.locator("[data-filter-count]")).toHaveText("2");

      // Re-open Filter popover to inspect active pills & click Clear all inside it.
      await page.locator("[data-library-filter-trigger]").click();
      const pop2 = page.locator("[data-library-filter-popover]");
      await expect(pop2).toBeVisible();
      await expect(pop2.locator("[data-popover-active-filters]")).toContainText(
        "Format: HTML",
      );
      await expect(pop2.locator("[data-popover-active-filters]")).toContainText(
        "Needs my answer",
      );
      await pop2.getByRole("button", { name: "Clear all" }).click();
      await expect(page.locator("[data-active-filter-chips]")).toHaveCount(0);
      await expect(page.locator("[data-filter-count]")).toHaveCount(0);
      await expect(page).not.toHaveURL(/format=/);
      await expect(page).not.toHaveURL(/asks=/);
      await page.keyboard.press("Escape");
      await expect(pop2).toBeHidden();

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

  for (const scheme of ["light", "dark"] as const) {
    test(`desktop grid & list selection long-title containment (0px overflow into adjacent card, ${scheme}) (#4252 P2)`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 900 });
      const longTitle =
        "SuperLongUnbrokenArtifactTitleWithoutSpacesToVerifyZeroOverflowIntoNeighboringCard_2026_Q4_Review";
      await page.addInitScript((injectedTitle: string) => {
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof Request
                ? input.url
                : input.toString();
          const res = await origFetch(input, init);
          if (
            url.includes("/api/v1/artifacts") &&
            !url.match(/\/api\/v1\/artifacts\/[^/?]+/)
          ) {
            const data = (await res.clone().json()) as {
              items?: Array<{
                title?: string;
                lastAgent?: { name: string; version?: string | null } | null;
              }>;
            };
            if (Array.isArray(data.items) && data.items.length >= 2) {
              if (data.items[0]) {
                data.items[0].title = injectedTitle;
                data.items[0].lastAgent = {
                  name: "Claude Code",
                  version: "2.0",
                };
              }
              if (data.items[1]) {
                data.items[1].title =
                  "Long multi word artifact title that also tests strict card padding containment without spilling into adjacent grid cards";
                data.items[1].lastAgent = { name: "Design", version: "1.0" };
              }
              return new Response(JSON.stringify(data), {
                status: res.status,
                headers: { "content-type": "application/json" },
              });
            }
          }
          return res;
        };
      }, longTitle);

      await page.goto(`/?hosted=solo&${FLAG_WITH_FOLDERS}&view=grid`);
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
      const firstCard = page.locator(".lib-card").nth(0);
      const secondCard = page.locator(".lib-card").nth(1);
      await expect(firstCard).toBeVisible();
      await expect(secondCard).toBeVisible();

      const assertCardTitleContained = async (phase: string) => {
        const metrics = await page.evaluate(() => {
          const cards = [...document.querySelectorAll(".lib-card")];
          const c0 = cards[0];
          const c1 = cards[1];
          if (!c0 || !c1) return null;
          const r0 = c0.getBoundingClientRect();
          const r1 = c1.getBoundingClientRect();
          const padRight0 = Number.parseFloat(
            getComputedStyle(c0).paddingRight,
          );
          const h3 = c0.querySelector("h3");
          const link = c0.querySelector("a.lib-title");
          if (!h3 || !link) return null;
          const rh = h3.getBoundingClientRect();
          const rl = link.getBoundingClientRect();
          return {
            sameRow: Math.abs(r0.top - r1.top) < 4,
            cardRight: r0.right,
            cardInnerRight: r0.right - padRight0,
            adjacentLeft: r1.left,
            h3Right: rh.right,
            linkRight: rl.right,
          };
        });
        expect(metrics, `${phase}: grid cards exist`).not.toBeNull();
        expect(metrics?.sameRow, `${phase}: cards sit side by side`).toBe(true);
        expect(
          metrics?.h3Right ?? 0,
          `${phase}: h3 stays inside card inner padding`,
        ).toBeLessThanOrEqual((metrics?.cardInnerRight ?? 0) + 0.5);
        expect(
          metrics?.linkRight ?? 0,
          `${phase}: title link stays inside card inner padding`,
        ).toBeLessThanOrEqual((metrics?.cardInnerRight ?? 0) + 0.5);
        expect(
          metrics?.linkRight ?? 0,
          `${phase}: 0px overflow into neighboring card`,
        ).toBeLessThan(metrics?.adjacentLeft ?? 0);
      };

      // Resting mode containment
      await assertCardTitleContained("resting");
      await assertNoHorizontalOverflow(page);

      // Active selection mode containment
      const toolbar = page.locator("[data-library-toolbar-v2]");
      await toolbar.getByRole("button", { name: "Select" }).click();
      await expect(
        firstCard.locator("[data-card-title-row]").getByRole("checkbox"),
      ).toBeVisible();
      await assertCardTitleContained("selecting");
      await assertNoHorizontalOverflow(page);

      // Clicking the card thumbnail coordinates toggles selection (verifies stretched ::after covers card and isn't clipped).
      await firstCard.scrollIntoViewIfNeeded();
      const thumbBox = await firstCard.locator(".lib-thumb").boundingBox();
      expect(thumbBox).not.toBeNull();
      await page.mouse.click(
        (thumbBox?.x ?? 0) + (thumbBox?.width ?? 0) / 2,
        (thumbBox?.y ?? 0) + (thumbBox?.height ?? 0) / 2,
      );
      await expect(firstCard).toHaveAttribute("data-selected", "true");

      // List view long-title containment + checkbox/icon 0px vertical center offset with title & 7px horizontal gaps above wrapped agent subtitle.
      await toolbar.getByRole("button", { name: "List view" }).click();
      const firstRow = page.locator(".lib-row").first();
      await expect(firstRow).toBeVisible();
      const listMetrics = await firstRow.evaluate((row) => {
        const cell = row.querySelector("[data-row-title-cell]");
        const titleLine = cell?.querySelector("[data-row-title-line]");
        const subtitleLine = cell?.querySelector("[data-row-subtitle-line]");
        const chk = titleLine?.querySelector('input[type="checkbox"]');
        const icon = titleLine?.querySelector("svg");
        const link = titleLine?.querySelector("a.lib-title");
        if (!cell || !titleLine || !subtitleLine || !chk || !icon || !link)
          return null;
        const rc = cell.getBoundingClientRect();
        const rLine = titleLine.getBoundingClientRect();
        const rSub = subtitleLine.getBoundingClientRect();
        const rChk = chk.getBoundingClientRect();
        const rIcon = icon.getBoundingClientRect();
        const rLink = link.getBoundingClientRect();
        return {
          cellRight: rc.right,
          chkRight: rChk.right,
          chkCenterY: rChk.top + rChk.height / 2,
          iconLeft: rIcon.left,
          iconRight: rIcon.right,
          iconCenterY: rIcon.top + rIcon.height / 2,
          linkLeft: rLink.left,
          linkRight: rLink.right,
          linkCenterY: rLink.top + rLink.height / 2,
          lineBottom: rLine.bottom,
          subTop: rSub.top,
          subText: subtitleLine.textContent?.trim() ?? "",
        };
      });
      expect(listMetrics).not.toBeNull();
      expect(listMetrics?.subText).toContain("Claude Code");
      expect(
        listMetrics?.subTop ?? 0,
        "agent subtitle renders strictly underneath the top title row",
      ).toBeGreaterThanOrEqual((listMetrics?.lineBottom ?? 0) - 0.5);
      expect(
        Math.abs(
          (listMetrics?.chkCenterY ?? 0) - (listMetrics?.linkCenterY ?? 0),
        ),
        "List checkbox aligns at 0px vertical center offset with title line",
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(
          (listMetrics?.iconCenterY ?? 0) - (listMetrics?.linkCenterY ?? 0),
        ),
        "List format icon aligns at 0px vertical center offset with title line",
      ).toBeLessThanOrEqual(1);
      expect(
        (listMetrics?.iconLeft ?? 0) - (listMetrics?.chkRight ?? 0),
        "List checkbox -> format icon horizontal gap is 7px",
      ).toBeCloseTo(7, 0);
      expect(
        (listMetrics?.linkLeft ?? 0) - (listMetrics?.iconRight ?? 0),
        "List format icon -> title horizontal gap is 7px",
      ).toBeCloseTo(7, 0);
      expect(listMetrics?.linkRight ?? 0).toBeLessThanOrEqual(
        (listMetrics?.cellRight ?? 0) + 0.5,
      );
      await assertNoHorizontalOverflow(page);
    });
  }

  test("context-menu archiving a selected card drops count to 0 and disables bulk Delete (#4252 P1)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.addInitScript(() => {
      const origFetch = window.fetch.bind(window);
      const archived = new Set<string>();
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof Request
              ? input.url
              : input.toString();
        const method = (
          init?.method ?? (input instanceof Request ? input.method : "GET")
        ).toUpperCase();
        const patchMatch = url.match(/\/api\/v1\/artifacts\/([^/?]+)$/);
        if (method === "PATCH" && patchMatch) {
          const id = decodeURIComponent(patchMatch[1] ?? "");
          archived.add(id);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const res = await origFetch(input, init);
        if (
          method === "GET" &&
          url.includes("/api/v1/artifacts") &&
          !url.match(/\/api\/v1\/artifacts\/[^/?]+/) &&
          archived.size > 0
        ) {
          const data = (await res.clone().json()) as {
            items?: Array<{ id: string }>;
          };
          if (Array.isArray(data.items)) {
            data.items = data.items.filter((a) => !archived.has(a.id));
            return new Response(JSON.stringify(data), {
              status: res.status,
              headers: { "content-type": "application/json" },
            });
          }
        }
        return res;
      };
    });

    await page.goto(
      `/?hosted=solo&flags=library.header_v2,library.dnd_context_menu`,
    );
    await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
    const toolbar = page.locator("[data-library-toolbar-v2]");
    await toolbar.getByRole("button", { name: "Select" }).click();

    const selBar = page.getByRole("group", { name: "Selection actions" });
    const firstCard = page.locator(".lib-card").first();
    const firstId = await firstCard.getAttribute("data-artifact-id");
    expect(firstId).toBeTruthy();

    await firstCard.getByRole("checkbox").click();
    await expect(selBar.getByText("1 selected")).toBeVisible();
    await expect(selBar.getByRole("button", { name: "Delete" })).toBeEnabled();

    await firstCard.click({ button: "right" });
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await menu.getByRole("menuitem", { name: "Archive" }).click();

    await expect(page.locator(`[data-artifact-id="${firstId}"]`)).toHaveCount(
      0,
    );
    await expect(selBar.getByText("0 selected")).toBeVisible();
    await expect(selBar.getByRole("button", { name: "Delete" })).toBeDisabled();
    await expect(
      selBar.getByRole("button", { name: "Archive" }),
    ).toBeDisabled();
  });
});

test.describe("library.header_v2 ON: Phone 390px", () => {
  for (const scheme of ["light", "dark"] as const) {
    test(`mobile 390px ${scheme}: 1-row toolbar with inline Select beside Filter, scrollable tabs, active selection bar, bottom sheet Filter, zero overflow`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 390, height: 844 });

      // Seed 1 teammate so all 4 scope tabs (All / Mine / Shared with me / Team) are present at 390px.
      await page.addInitScript(() => {
        const origFetch = window.fetch.bind(window);
        window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof Request
                ? input.url
                : input.toString();
          if (url.includes("/api/v1/me/teammates")) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  members: [{ id: "u-2", name: "Bob Builder", initials: "BB" }],
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              ),
            );
          }
          return origFetch(input, init);
        };
      });

      await page.goto(`/?hosted=plan-team&mock=bus&${FLAG_WITH_FOLDERS}`);
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
      const toolbar = page.locator("[data-library-toolbar-v2]");
      await expect(toolbar).toBeVisible();

      // #4252: All 4 scope tabs stay on a single horizontally scrollable line beside Select + Filter with 0px viewport overflow.
      const tablist = toolbar.getByRole("tablist", { name: "Library scope" });
      await expect(tablist.getByRole("tab")).toHaveText([
        "All",
        "Mine",
        "Shared with me",
        "Team",
      ]);
      await expect(page.getByRole("button", { name: "Select" })).toHaveCount(1);
      const mobSelectBtn = toolbar.getByRole("button", { name: "Select" });
      const mobFilterBtn = toolbar.locator("[data-library-filter-trigger]");
      await expect(mobSelectBtn).toBeVisible();
      await expect(mobFilterBtn).toBeVisible();
      await expect(
        page.getByRole("group", { name: "Selection actions" }),
      ).toHaveCount(0);

      const [tabBoxes, mobSelectBox, mobFilterBox] = await Promise.all([
        tablist
          .getByRole("tab")
          .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().y)),
        mobSelectBtn.boundingBox(),
        mobFilterBtn.boundingBox(),
      ]);
      for (const y of tabBoxes) {
        expect(
          Math.abs(y - (tabBoxes[0] ?? 0)),
          "all 4 scope tabs stay on one single line at 390px",
        ).toBeLessThanOrEqual(4);
      }
      expect(mobSelectBox).not.toBeNull();
      expect(mobFilterBox).not.toBeNull();
      expect(
        Math.abs((mobSelectBox?.y ?? 0) - (mobFilterBox?.y ?? 0)),
        "390px Select aligns on same toolbar row as Filter",
      ).toBeLessThanOrEqual(4);
      expect(
        (mobSelectBox?.x ?? 0) + (mobSelectBox?.width ?? 0),
        "390px Select sits directly left of Filter",
      ).toBeLessThanOrEqual((mobFilterBox?.x ?? 0) + 1);
      await assertNoHorizontalOverflow(page);
      await snap(page, `solo-default-mobile-390-${scheme}`);

      // #4252 Active Selection Mode at 390px: Done toggle + card checkboxes + fixed bottom Move/Archive/Delete bar.
      await mobSelectBtn.click();
      const mobDoneBtn = toolbar.getByRole("button", { name: "Done" });
      await expect(mobDoneBtn).toBeVisible();
      await expect(mobDoneBtn).toHaveAttribute("aria-pressed", "true");
      // #4252 P3 (d): 390px mobile Done button uses font-weight 600.
      expect(
        await mobDoneBtn.evaluate((el) => getComputedStyle(el).fontWeight),
        "390px Done button font-weight is 600",
      ).toBe("600");
      const mobSelBar = page.getByRole("group", { name: "Selection actions" });
      await expect(mobSelBar).toBeVisible();
      const mobBarMetrics = await mobSelBar.evaluate((el) => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return { position: s.position, bottom: r.bottom };
      });
      expect(mobBarMetrics.position).toBe("fixed");
      expect(mobBarMetrics.bottom).toBeGreaterThan(760);

      const firstMobCard = page.locator(".lib-card").nth(0);
      const secondMobCard = page.locator(".lib-card").nth(1);
      const firstMobTitleRow = firstMobCard.locator("[data-card-title-row]");
      const firstMobChk = firstMobTitleRow.getByRole("checkbox");
      const firstMobThumb = firstMobCard.locator(".lib-thumb");
      await expect(firstMobCard.locator(".absolute.top-2.right-2")).toHaveCount(
        0,
      );
      const [mobRowBox, mobChkBox, mobThumbBox, mobIconBox, mobHeadingBox] =
        await Promise.all([
          firstMobTitleRow.boundingBox(),
          firstMobChk.boundingBox(),
          firstMobThumb.boundingBox(),
          firstMobTitleRow.locator("svg").first().boundingBox(),
          firstMobTitleRow.getByRole("heading", { level: 3 }).boundingBox(),
        ]);
      expect(mobChkBox?.width ?? 0).toBeCloseTo(16, 0);
      expect(mobChkBox?.height ?? 0).toBeCloseTo(16, 0);
      expect(
        mobChkBox?.y ?? 0,
        "390px checkbox renders inline in title row below thumbnail",
      ).toBeGreaterThanOrEqual(
        (mobThumbBox?.y ?? 0) + (mobThumbBox?.height ?? 0) - 2,
      );
      expect(
        (mobIconBox?.x ?? 0) + (mobIconBox?.width ?? 0),
        "390px format icon sits before title",
      ).toBeLessThanOrEqual((mobHeadingBox?.x ?? 0) + 1);
      expect(
        (mobHeadingBox?.x ?? 0) + (mobHeadingBox?.width ?? 0),
        "390px checkbox sits at trailing edge AFTER title",
      ).toBeLessThanOrEqual((mobChkBox?.x ?? 0) + 1);
      expect(
        Math.abs(
          (mobChkBox?.x ?? 0) +
            (mobChkBox?.width ?? 0) -
            ((mobRowBox?.x ?? 0) + (mobRowBox?.width ?? 0)),
        ),
        "390px checkbox aligns flush with trailing right edge of title row",
      ).toBeLessThanOrEqual(1.5);

      await firstMobChk.click();
      await expect(mobSelBar.getByText("1 selected")).toBeVisible();
      const firstSelectedCue = firstMobCard.locator("[data-card-selected-cue]");
      await expect(firstSelectedCue).toBeVisible();
      await expect(firstSelectedCue).toHaveText("Selected");
      const [mobTitleRowBox, mobCueBox] = await Promise.all([
        firstMobTitleRow.boundingBox(),
        firstSelectedCue.boundingBox(),
      ]);
      expect(
        mobCueBox?.y ?? 0,
        "390px Selected label renders underneath the title row",
      ).toBeGreaterThanOrEqual((mobTitleRowBox?.y ?? 0) + 8);
      await expect(
        mobSelBar.getByRole("button", { name: "Move" }),
      ).toBeEnabled();
      await expect(
        mobSelBar.getByRole("button", { name: "Archive" }),
      ).toBeEnabled();
      const mobDeleteBtn = mobSelBar.getByRole("button", { name: "Delete" });
      await expect(mobDeleteBtn).toBeEnabled();

      // #4252 P3: 390px bottom selection bar Delete button uses full var(--oa-danger) border color.
      const mobDeleteColors = await mobDeleteBtn.evaluate((el) => {
        const probe = document.createElement("span");
        probe.style.borderColor = "var(--oa-danger)";
        probe.style.color = "var(--oa-danger)";
        document.body.appendChild(probe);
        const expected = getComputedStyle(probe).color;
        probe.remove();
        const style = getComputedStyle(el);
        return {
          expected,
          color: style.color,
          borderTopColor: style.borderTopColor,
        };
      });
      expect(mobDeleteColors.color).toBe(mobDeleteColors.expected);
      expect(mobDeleteColors.borderTopColor).toBe(mobDeleteColors.expected);

      await secondMobCard
        .locator("[data-card-title-row]")
        .getByRole("checkbox")
        .click();
      await expect(mobSelBar.getByText("2 selected")).toBeVisible();
      await expect(
        secondMobCard.locator("[data-card-selected-cue]"),
      ).toBeVisible();
      await expect(
        mobSelBar.getByRole("button", { name: "Archive" }),
      ).toBeEnabled();
      await expect(mobDeleteBtn).toBeEnabled();
      await assertNoHorizontalOverflow(page);
      await snap(page, `select-active-mobile-390-${scheme}`);

      await mobDoneBtn.click();
      await expect(mobSelBar).toHaveCount(0);
      await expect(mobSelectBtn).toBeVisible();

      // Open Filter bottom sheet on phone.
      await mobFilterBtn.click();
      const sheet = page.locator("[data-library-filter-popover]");
      await expect(sheet).toBeVisible();
      await expect(sheet).toContainText("Filters");
      await expect(sheet.locator("[data-needs-answer-toggle]")).toBeVisible();
      await assertNoHorizontalOverflow(page);
      await snap(page, `filter-sheet-mobile-390-${scheme}`);

      // Pick HTML + Needs my answer and verify active pills inside sheet before closing.
      await sheet.locator("[data-filter-format='html']").click();
      await sheet.locator("[data-needs-answer-toggle]").click();
      await expect(
        sheet.locator("[data-popover-active-filters]"),
      ).toContainText("Format: HTML");
      await sheet
        .getByRole("button", { name: "Show matching artifacts" })
        .click();
      await expect(sheet).toBeHidden();

      await expect(page.locator("[data-active-filter-chips]")).toHaveCount(0);
      await expect(page.locator("[data-filter-count]")).toHaveText("2");
      await assertNoHorizontalOverflow(page);
      await snap(page, `active-chips-mobile-390-${scheme}`);
    });

    test(`mobile 390px ${scheme}: selection mode preserves 2-line title clamp (Quarterly review East / West) and trailing right checkbox (#4252 P2/P3)`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript(() => {
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof Request
                ? input.url
                : input.toString();
          const res = await origFetch(input, init);
          if (
            url.includes("/api/v1/artifacts") &&
            !url.match(/\/api\/v1\/artifacts\/[^/?]+/)
          ) {
            const data = (await res.clone().json()) as {
              items?: Array<{ title?: string }>;
            };
            if (Array.isArray(data.items) && data.items.length >= 2) {
              if (data.items[0]) data.items[0].title = "Quarterly review East";
              if (data.items[1]) data.items[1].title = "Quarterly review West";
              return new Response(JSON.stringify(data), {
                status: res.status,
                headers: { "content-type": "application/json" },
              });
            }
          }
          return res;
        };
      });

      await page.goto(`/?hosted=solo&${FLAG_WITH_FOLDERS}&view=grid`);
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
      const toolbar = page.locator("[data-library-toolbar-v2]");
      await toolbar.getByRole("button", { name: "Select" }).click();

      const cards = page.locator(".lib-card");
      await expect(cards.nth(0)).toBeVisible();
      await expect(cards.nth(1)).toBeVisible();

      for (const [idx, expectedTitle] of [
        [0, "Quarterly review East"],
        [1, "Quarterly review West"],
      ] as const) {
        const card = cards.nth(idx);
        const metrics = await card.evaluate((el) => {
          const row = el.querySelector("[data-card-title-row]");
          const icon = row?.querySelector("svg");
          const h3 = row?.querySelector("h3");
          const link = row?.querySelector("a.lib-title");
          const chk = row?.querySelector('input[type="checkbox"]');
          if (!row || !icon || !h3 || !link || !chk) return null;
          const rCard = el.getBoundingClientRect();
          const padRight = Number.parseFloat(getComputedStyle(el).paddingRight);
          const rRow = row.getBoundingClientRect();
          const rIcon = icon.getBoundingClientRect();
          const rH3 = h3.getBoundingClientRect();
          const rLink = link.getBoundingClientRect();
          const rChk = chk.getBoundingClientRect();
          const linkStyle = getComputedStyle(link);
          const lineHeight = Number.parseFloat(linkStyle.lineHeight) || 18;
          return {
            text: link.textContent?.trim() ?? "",
            whiteSpace: linkStyle.whiteSpace,
            lineClamp: linkStyle.webkitLineClamp,
            linkHeight: rLink.height,
            lineHeight,
            linkRight: rLink.right,
            cardInnerRight: rCard.right - padRight,
            iconRight: rIcon.right,
            h3Left: rH3.left,
            h3Right: rH3.right,
            chkLeft: rChk.left,
            chkRight: rChk.right,
            chkWidth: rChk.width,
            chkHeight: rChk.height,
            rowRight: rRow.right,
            scrollHeight: link.scrollHeight,
            clientHeight: link.clientHeight,
          };
        });
        expect(metrics, `card ${idx} title metrics`).not.toBeNull();
        expect(metrics?.text).toBe(expectedTitle);
        expect(
          metrics?.whiteSpace,
          `card ${idx}: mobile selection allows wrapping (not single-line nowrap)`,
        ).toBe("normal");
        expect(
          metrics?.lineClamp,
          `card ${idx}: mobile selection uses 2-line clamp`,
        ).toBe("2");
        expect(
          metrics?.linkHeight ?? 0,
          `card ${idx}: "${expectedTitle}" wraps onto 2 visible lines on 390px card`,
        ).toBeGreaterThan((metrics?.lineHeight ?? 18) * 1.4);
        expect(
          metrics?.scrollHeight ?? 0,
          `card ${idx}: full 2-line "${expectedTitle}" fits without vertical clipping`,
        ).toBeLessThanOrEqual((metrics?.clientHeight ?? 0) + 1);
        expect(metrics?.chkWidth ?? 0).toBeCloseTo(16, 0);
        expect(metrics?.chkHeight ?? 0).toBeCloseTo(16, 0);
        expect(
          metrics?.iconRight ?? 0,
          `card ${idx}: format icon before title`,
        ).toBeLessThanOrEqual((metrics?.h3Left ?? 0) + 1);
        expect(
          metrics?.h3Right ?? 0,
          `card ${idx}: trailing checkbox after title`,
        ).toBeLessThanOrEqual((metrics?.chkLeft ?? 0) + 1);
        expect(
          Math.abs((metrics?.chkRight ?? 0) - (metrics?.rowRight ?? 0)),
          `card ${idx}: checkbox sits flush at trailing right edge of title row`,
        ).toBeLessThanOrEqual(1.5);
        expect(
          metrics?.linkRight ?? 0,
          `card ${idx}: title stays inside card padding`,
        ).toBeLessThanOrEqual((metrics?.cardInnerRight ?? 0) + 0.5);
      }

      await assertNoHorizontalOverflow(page);
    });
  }
});
