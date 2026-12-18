// #4142 Slice 3: Grouped In-Doc @-Mentions & Smart Chips behind
// Quonfig `docs.suggesting_and_ask_bar`. Zero sleeps. Supports
// OA_4142_S3_SHOTS_DIR for reviewer visual capture across desktop 1280x800 and
// mobile 390x844 in light and dark modes.

import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { startRoom, stopRoom } from "./room";

const LANDING = "Cd5fGhJkLm6nPqRs";
const FLAG = "flags=docs.suggesting_and_ask_bar";
const SHOTS_DIR = process.env.OA_4142_S3_SHOTS_DIR;

async function snap(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: path.join(SHOTS_DIR, `${name}.png`),
    animations: "disabled",
  });
}

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

/** Place the caret at the end of the first paragraph in ProseMirror. */
async function focusEndOfFirstParagraph(page: Page) {
  const firstPara = page.locator(".ProseMirror p").first();
  await expect(firstPara).toBeVisible();
  await firstPara.click();
  await page.evaluate(() => {
    const p = document.querySelector(".ProseMirror p");
    if (!p) throw new Error("No paragraph found");
    const range = document.createRange();
    range.selectNodeContents(p);
    range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  });
}

test.describe("flag OFF parity (fail closed)", () => {
  let room: ChildProcess | undefined;
  test.beforeEach(async ({ page }, info) => {
    room = await startRoom(info, page, []);
  });
  test.afterEach(async () => {
    await stopRoom(room);
  });

  test("typing @ does not open the grouped mention popover when flag is OFF", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(
      `/a/${LANDING}?mock=doc&flags=docs.suggesting_and_ask_bar=false`,
    );
    await expect(page.locator(".ProseMirror")).toContainText("Thursday");

    await focusEndOfFirstParagraph(page);
    await page.keyboard.type(" @");
    await expect(page.locator(".ProseMirror p").first()).toContainText("@");
    await expect(page.locator("[data-doc-mention-menu]")).toHaveCount(0);
    await snap(page, "s3-desktop-light-flag-off");
  });
});

for (const scheme of ["light", "dark"] as const) {
  test.describe(`Desktop 1280x800 (${scheme})`, () => {
    test.use({
      colorScheme: scheme,
      viewport: { width: 1280, height: 800 },
    });
    let room: ChildProcess | undefined;
    test.afterEach(async () => {
      await stopRoom(room);
      room = undefined;
    });

    test("grouped @-mention popover, keyboard nav/Escape, all 4 smart chips inline, quiet insert, and click-chip Ping in comment", async ({
      page,
    }, info) => {
      room = await startRoom(info, page, []);

      // Track comment POSTs so we prove Q4 quiet insert (zero draft spam).
      let commentPostCount = 0;
      await page.route("**/api/v1/artifacts/*/comments", async (route) => {
        if (route.request().method() === "POST") {
          commentPostCount += 1;
        }
        await route.continue();
      });

      await page.goto(`/a/${LANDING}?mock=doc&${FLAG}`);
      const editor = page.locator(".ProseMirror");
      await expect(editor).toBeVisible();
      await expect(editor).toContainText("Thursday");

      // Open grouped @-mention popover (focusing the paragraph prefetches the
      // artifact agent roster so index 0 is the top agent immediately on `@`).
      await focusEndOfFirstParagraph(page);
      await expect(page.locator(".oa-doc[data-agents-ready]")).toBeVisible();
      await page.keyboard.type(" @");
      const menu = page.locator("[data-doc-mention-menu]");
      await expect(menu).toBeVisible();
      await expect(menu.locator('[data-mention-group="agents"]')).toBeVisible();
      await expect(menu.locator('[data-mention-group="people"]')).toBeVisible();
      await expect(
        menu.locator('[data-mention-group="artifacts"]'),
      ).toBeVisible();
      await expect(menu.locator('[data-mention-group="dates"]')).toBeVisible();
      await expect(
        menu.locator('[data-mention-item="artifact"]').first(),
      ).toBeVisible();
      await snap(page, `s3-desktop-${scheme}-popover-open`);

      // Keyboard navigation (ArrowDown / ArrowUp) and Escape dismiss without losing focus.
      const opt0 = menu.locator('[data-mention-idx="0"]');
      const opt1 = menu.locator('[data-mention-idx="1"]');
      await expect(opt0).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("ArrowDown");
      await expect(opt1).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("ArrowUp");
      await expect(opt0).toHaveAttribute("aria-selected", "true");

      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
      await expect(editor).toBeFocused();
      // Remove the dismissed `@` cleanly before inserting all 4 chips.
      await page.keyboard.press("Backspace");

      // 1. Insert an Agent chip via keyboard Enter.
      await page.keyboard.type("@");
      await expect(menu).toBeVisible();
      await expect(
        menu.locator('[data-mention-item="agent"]').first(),
      ).toBeVisible();
      await page.keyboard.press("Enter");
      await expect(menu).toBeHidden();
      const agentChip = editor.locator('[data-chip-kind="agent"]').first();
      await expect(agentChip).toBeVisible();

      // 2. Insert a Person chip.
      await page.keyboard.type("@Sam");
      await expect(menu).toBeVisible();
      const samRow = menu.getByRole("option", { name: /Sam Rivera/ });
      await expect(samRow).toBeVisible();
      await samRow.click();
      await expect(menu).toBeHidden();
      const personChip = editor.locator('[data-chip-kind="person"]').first();
      await expect(personChip).toContainText("@Sam Rivera");

      // 3. Insert a Doc / Artifact chip.
      await page.keyboard.type("@");
      await expect(menu).toBeVisible();
      const firstArtOpt = menu
        .locator('[data-mention-item="artifact"]')
        .first();
      await expect(firstArtOpt).toBeVisible();
      await firstArtOpt.click();
      await expect(menu).toBeHidden();
      const artChip = editor.locator('[data-chip-kind="artifact"]').first();
      await expect(artChip).toBeVisible();
      await expect(artChip).toHaveAttribute(
        "data-chip-href",
        /^\/a\/[A-Za-z0-9_-]+$/,
      );

      // 4. Insert a Date chip (`Today's date`).
      await page.keyboard.type("@Today");
      await expect(menu).toBeVisible();
      await expect(
        menu.getByRole("option", { name: /Today's date/ }),
      ).toBeVisible();
      await page.keyboard.press("Enter");
      await expect(menu).toBeHidden();
      const dateChip = editor.locator('[data-chip-kind="date"]').first();
      await expect(dateChip).toBeVisible();
      await expect(dateChip).toHaveAttribute(
        "data-chip-date",
        /^\d{4}-\d{2}-\d{2}$/,
      );

      // Settled Q4: ZERO automatic comment POSTs while drafting!
      expect(commentPostCount).toBe(0);
      await snap(page, `s3-desktop-${scheme}-chips-inline`);

      // Click Date chip -> edit date inline -> updates chip label.
      await dateChip.click();
      const datePop = page.locator('[data-chip-popover="date"]');
      await expect(datePop).toBeVisible();
      await datePop.getByLabel("Edit date").fill("2026-12-25");
      await expect(dateChip).toContainText("Dec 25, 2026");
      await expect(dateChip).toHaveAttribute("data-chip-date", "2026-12-25");
      await page.keyboard.press("Escape");
      await expect(datePop).toBeHidden();

      // Click @Agent chip -> compact popover with "Ping in comment" action.
      await agentChip.click();
      const agentPop = page.locator('[data-chip-popover="agent"]');
      await expect(agentPop).toBeVisible();
      const pingBtn = agentPop.locator("[data-chip-ping]");
      await expect(pingBtn).toBeVisible();
      await snap(page, `s3-desktop-${scheme}-chip-ping-popover`);

      // Click "Ping in comment" -> real anchored comment appears in Comments sidebar!
      await pingBtn.click();
      await expect(agentPop).toBeHidden();
      const activeThread = page.locator("[data-thread][data-active]");
      await expect(activeThread).toBeVisible();
      await expect(activeThread).toContainText("pinged from doc");
      await expectNoHorizontalOverflow(page);
    });
  });
}

test.describe("Suggesting mode (Commenter) smart chips", () => {
  let room: ChildProcess | undefined;
  test.afterEach(async () => {
    await stopRoom(room);
    room = undefined;
  });

  test("Commenter in Suggesting mode inserts a tracked smartChip suggestion", async ({
    page,
  }, info) => {
    room = await startRoom(info, page, ["--hello", "suggest"]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/a/${LANDING}?mock=doc-commenter&${FLAG}`);
    const editor = page.locator(".ProseMirror");
    await expect(editor).toContainText("Thursday");

    await focusEndOfFirstParagraph(page);
    await page.keyboard.type(" @Today");
    const menu = page.locator("[data-doc-mention-menu]");
    await expect(menu).toBeVisible();
    await expect(
      menu.getByRole("option", { name: /Today's date/ }),
    ).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(menu).toBeHidden();

    const sugChip = editor.locator(".oa-chip-wrap.oa-sug-ins");
    await expect(sugChip).toBeVisible();
    await expect(sugChip).toHaveAttribute("data-suggestion-id", /.+/);
    await snap(page, "s3-desktop-light-suggesting-chip");
    await expectNoHorizontalOverflow(page);
  });
});

for (const scheme of ["light", "dark"] as const) {
  test.describe(`Mobile 390x844 (${scheme})`, () => {
    test.use({
      colorScheme: scheme,
      viewport: { width: 390, height: 844 },
    });
    let room: ChildProcess | undefined;
    test.beforeEach(async ({ page }, info) => {
      room = await startRoom(info, page, []);
    });
    test.afterEach(async () => {
      await stopRoom(room);
    });

    test("390px bottom-sheet grouped @-mention menu, 40px+ touch targets, and chip popover with zero overflow", async ({
      page,
    }) => {
      await page.goto(`/a/${LANDING}?mock=doc&${FLAG}`);
      const editor = page.locator(".ProseMirror");
      await expect(editor).toContainText("Thursday");

      await focusEndOfFirstParagraph(page);
      await expect(page.locator(".oa-doc[data-agents-ready]")).toBeVisible();
      await page.keyboard.type(" @");
      const menu = page.locator("[data-doc-mention-menu][data-mobile]");
      await expect(menu).toBeVisible();
      await expect(menu.locator('[data-mention-group="agents"]')).toBeVisible();
      await expect(menu.locator('[data-mention-group="dates"]')).toBeVisible();
      await expect(menu.locator('[data-mention-idx="0"]')).toHaveAttribute(
        "aria-selected",
        "true",
      );

      // Verify 40px+ touch targets and zero viewport clipping on 390px.
      const firstItem = menu.locator('[data-mention-item="agent"]').first();
      await expect(firstItem).toBeVisible();
      const box = await firstItem.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(40);
      const menuBox = await menu.boundingBox();
      expect(menuBox?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((menuBox?.x ?? 0) + (menuBox?.width ?? 0)).toBeLessThanOrEqual(
        391,
      );
      await expectNoHorizontalOverflow(page);
      await snap(page, `s3-mobile-${scheme}-popover-open`);

      // Tap Agent row to insert chip, then tap chip to open Q4 ping popover.
      await firstItem.click();
      await expect(menu).toBeHidden();
      const agentChip = editor.locator('[data-chip-kind="agent"]').first();
      await expect(agentChip).toBeVisible();
      await agentChip.click();
      const pop = page.locator('[data-chip-popover="agent"]');
      await expect(pop).toBeVisible();
      const popBox = await pop.boundingBox();
      expect(popBox?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((popBox?.x ?? 0) + (popBox?.width ?? 0)).toBeLessThanOrEqual(391);
      await expectNoHorizontalOverflow(page);
      await snap(page, `s3-mobile-${scheme}-chip-popover`);
    });
  });
}
