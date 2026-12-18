// #4194: Library & Folders Drag-and-Drop Move + Custom Right-Click Context Menu
// (Quonfig `library.dnd_context_menu`, Design of Record: Z4Z5MDxWdZvv5kLc v1).
// Zero sleeps (`pnpm check-no-sleeps` clean).

import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";

const FLAGS_ON = "flags=folders.enabled,library.dnd_context_menu";
const FLAGS_OFF = "flags=folders.enabled,library.dnd_context_menu=false";
const SHOTS_DIR = process.env.OA_4194_SHOTS_DIR;
const MOCK_HTML = "/tmp/mock-4194-dnd-menu.html";

async function snap(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({
    path: path.join(SHOTS_DIR, `${name}.png`),
    animations: "disabled",
  });
}

async function assertNoOverflow(page: Page) {
  const over = await page.evaluate(
    () => (document.scrollingElement?.scrollWidth ?? 0) - window.innerWidth,
  );
  expect(over, "horizontal overflow px").toBeLessThanOrEqual(0);
}

function trackErrors(page: Page) {
  const errs: string[] = [];
  page.on("pageerror", (e) => errs.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errs.push(`console.error: ${m.text()}`);
  });
  return errs;
}

/** Dispatches synthetic HTML5 drag events cleanly with a shared DataTransfer. */
async function dispatchDragPhase(
  page: Page,
  sourceSelector: string,
  targetSelector: string,
  phase: "over" | "drop" | "end",
) {
  await page.evaluate(
    ({ srcSel, tgtSel, ph }) => {
      const src = document.querySelector(srcSel);
      const tgt = document.querySelector(tgtSel);
      if (!src || !tgt)
        throw new Error(`Missing DnD node: ${srcSel} -> ${tgtSel}`);
      const dt = new DataTransfer();
      const sr = src.getBoundingClientRect();
      const tr = tgt.getBoundingClientRect();
      if (ph === "over" || ph === "drop") {
        src.dispatchEvent(
          new DragEvent("dragstart", {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
            clientX: sr.left + 20,
            clientY: sr.top + 20,
          }),
        );
        tgt.dispatchEvent(
          new DragEvent("dragover", {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
            clientX: tr.left + tr.width / 2,
            clientY: tr.top + tr.height / 2,
          }),
        );
      }
      if (ph === "drop") {
        tgt.dispatchEvent(
          new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
            clientX: tr.left + tr.width / 2,
            clientY: tr.top + tr.height / 2,
          }),
        );
        src.dispatchEvent(
          new DragEvent("dragend", {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
          }),
        );
      } else if (ph === "end") {
        src.dispatchEvent(
          new DragEvent("dragend", {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
          }),
        );
      }
    },
    { srcSel: sourceSelector, tgtSel: targetSelector, ph: phase },
  );
}

for (const [platform, shortcut] of [
  ["macOS", "⌘Click"],
  ["Windows", "Ctrl+Click"],
] as const) {
  test(`Open in new tab shows the ${platform} modifier`, async ({ page }) => {
    await page.addInitScript((platform) => {
      Object.defineProperty(navigator, "userAgentData", {
        value: { platform },
      });
    }, platform);
    await page.goto(`/?${FLAGS_ON}&view=grid`);
    const card = page.locator("article.lib-card").first();
    await card.getByRole("button", { name: /Actions for/ }).click();
    await expect(
      page.getByRole("menuitem", { name: "Open in new tab" }),
    ).toContainText(shortcut);
  });
}

test.describe("Design of Record mock reference shots (#4194)", () => {
  test.skip(
    !SHOTS_DIR || !existsSync(MOCK_HTML),
    "Only runs when OA_4194_SHOTS_DIR is set and /tmp/mock-4194-dnd-menu.html exists",
  );

  for (const scheme of ["light", "dark"] as const) {
    test(`captures mock reference shots (${scheme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`file://${MOCK_HTML}`);
      await page.locator(`[data-theme-pick="${scheme}"]`).click();

      await page.locator('[data-dnd="over-subfolder"]').click();
      await page.locator("#dnd-frame").scrollIntoViewIfNeeded();
      await snap(page, `mock-dnd-over-1280-${scheme}`);

      await page.locator('[data-dnd="access-modal"]').click();
      await snap(page, `mock-dnd-access-modal-1280-${scheme}`);

      await page.locator("#s-context-menu").scrollIntoViewIfNeeded();
      await snap(page, `mock-ctx-menu-1280-${scheme}`);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator("#s-mobile").scrollIntoViewIfNeeded();
      await snap(page, `mock-mobile-390-${scheme}`);
    });
  }
});

test.describe("library.dnd_context_menu OFF (zero regressions)", () => {
  for (const scheme of ["light", "dark"] as const) {
    test(`desktop 1280px & phone 390px (${scheme}): no drag hijacking, native right-click preserved`, async ({
      page,
    }) => {
      const errs = trackErrors(page);
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`/?${FLAGS_OFF}`);
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();

      const firstCard = page.locator("article.lib-card").first();
      await expect(firstCard).toBeVisible();
      await expect(firstCard).not.toHaveAttribute("draggable", "true");

      // Right-clicking does not open our custom context menu.
      await firstCard.click({ button: "right" });
      await expect(page.locator("[data-ctx-menu]")).toHaveCount(0);
      await assertNoOverflow(page);

      // Phone 390px check
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(firstCard).toBeVisible();
      await assertNoOverflow(page);
      expect(errs).toEqual([]);
    });
  }
});

test.describe("library.dnd_context_menu ON: Desktop 1280px", () => {
  for (const scheme of ["light", "dark"] as const) {
    test(`DnD over chip, optimistic move + Undo, shared AccessPreviewBox modal, right-click menus (${scheme})`, async ({
      page,
    }) => {
      const errs = trackErrors(page);
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`/?${FLAGS_ON}`);
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();

      const researchChip = page.locator(
        '[data-folder-chip="FldResearch00003"]',
      );
      const q4Chip = page.locator('[data-folder-chip="FldQ4Launch00001"]');
      await expect(researchChip).toBeVisible();
      await expect(q4Chip).toBeVisible();

      // Pick the 3rd card (unfiled personal artifact) so it can drop into both Research Notes and Q4 Launch.
      const cards = page.locator("article.lib-card[draggable='true']");
      await expect(cards.first()).toBeVisible();
      const targetCard = cards.nth(2);
      const targetCardId = await targetCard.getAttribute("data-artifact-id");
      expect(targetCardId).toBeTruthy();
      const cardSel = `article[data-artifact-id="${targetCardId}"]`;

      // 1. Drag over private folder chip (Research Notes) -> highlight + drag ghost.
      await dispatchDragPhase(
        page,
        cardSel,
        '[data-folder-chip="FldResearch00003"]',
        "over",
      );
      await expect(researchChip).toHaveAttribute("data-drop-state", "valid");
      await expect(researchChip.getByText("Drop to move")).toBeVisible();
      await expect(page.locator("[data-drag-ghost]")).toBeVisible();
      await snap(page, `dnd-over-chip-1280-${scheme}`);

      // Complete drop -> instant optimistic move + Undo toast.
      await dispatchDragPhase(
        page,
        cardSel,
        '[data-folder-chip="FldResearch00003"]',
        "drop",
      );
      const toast = page
        .locator("[data-sonner-toast]")
        .filter({ hasText: /Moved ".*" to Research Notes/i })
        .first();
      await expect(toast).toBeVisible();
      await toast.getByRole("button", { name: "Undo" }).click();
      await expect(
        page
          .locator("[data-sonner-toast]")
          .filter({ hasText: /Undid move/i })
          .first(),
      ).toBeVisible();
      // #4372: moving hid the card from unfiled Library root; wait for Undo to restore it.
      await expect(page.locator(cardSel)).toBeVisible();

      // 2. Drag onto shared folder (Q4 Launch, shared with bob@example.com) -> AccessPreviewBox modal!
      await dispatchDragPhase(
        page,
        cardSel,
        '[data-folder-chip="FldQ4Launch00001"]',
        "drop",
      );
      const accessDlg = page.getByRole("dialog").filter({
        hasText: /into Q4 Launch\?/i,
      });
      await expect(accessDlg).toBeVisible();
      await expect(accessDlg.locator("[data-access-preview]")).toBeVisible();
      await snap(page, `dnd-access-modal-1280-${scheme}`);
      await accessDlg.getByRole("button", { name: "Cancel" }).click();
      await expect(accessDlg).toHaveCount(0);

      // 3. Right-click artifact card -> Studio custom context menu.
      await targetCard.click({ button: "right" });
      const artMenu = page.locator("[data-ctx-menu]");
      await expect(artMenu).toBeVisible();
      await expect(targetCard).toHaveAttribute("data-ctx-open", "true");
      await expect(
        artMenu.getByRole("menuitem", { name: /Move to folder…/i }),
      ).toBeVisible();
      await snap(page, `ctx-artifact-1280-${scheme}`);

      // Right-click folder chip -> immediately replaces artifact menu.
      await researchChip.click({ button: "right" });
      await expect(artMenu).toBeVisible();
      await expect(researchChip).toHaveAttribute("data-ctx-open", "true");
      await expect(targetCard).not.toHaveAttribute("data-ctx-open");
      await expect(
        artMenu.getByRole("menuitem", { name: /New subfolder…/i }),
      ).toBeVisible();
      await snap(page, `ctx-folder-1280-${scheme}`);

      // Keyboard navigation + Escape dismissal.
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Escape");
      await expect(artMenu).toHaveCount(0);

      // Shift+Right-click passes through (does not open custom menu).
      await targetCard.click({ button: "right", modifiers: ["Shift"] });
      await expect(artMenu).toHaveCount(0);

      // 4. FolderView breadcrumb drop check.
      await page.goto(`/f/FldDesignSpecs02?${FLAGS_ON}`);
      await expect(
        page.getByRole("heading", { level: 1, name: "Design Specs" }),
      ).toBeVisible();
      const breadcrumbQ4 = page
        .getByRole("navigation", { name: "Breadcrumb" })
        .locator('[data-drop-target="FldQ4Launch00001"]');
      await expect(breadcrumbQ4).toBeVisible();

      await assertNoOverflow(page);
      expect(errs).toEqual([]);
    });
  }
});

test.describe("library.dnd_context_menu ON: Phone 390px", () => {
  for (const scheme of ["light", "dark"] as const) {
    test(`mobile bottom action sheet, Move to folder, and zero overflow (${scheme})`, async ({
      page,
    }) => {
      const errs = trackErrors(page);
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`/?${FLAGS_ON}`);
      await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();

      const firstCard = page.locator("article.lib-card").first();
      await expect(firstCard).toBeVisible();
      // Mobile cards are NOT draggable so touch scrolling stays untouched.
      await expect(firstCard).toHaveAttribute("draggable", "false");
      await assertNoOverflow(page);

      // Tap ••• button -> opens Bottom Action Sheet with exact 7-row DoR parity.
      await firstCard.getByRole("button", { name: /Actions for/i }).click();
      const sheet = page.locator("[data-bottom-sheet]");
      await expect(sheet).toBeVisible();
      const sheetActions = await sheet
        .locator("[data-ctx-action]")
        .evaluateAll((els) =>
          els.map((el) => el.getAttribute("data-ctx-action")),
        );
      expect(sheetActions).toEqual([
        "open",
        "rename",
        "move",
        "share",
        "copy-link",
        "archive",
        "delete",
      ]);
      await expect(sheet.locator("hr.oa-ctx-sep")).toHaveCount(1);
      await expect(
        sheet.getByRole("button", { name: "Move to folder…" }),
      ).toBeVisible();
      // Move pointer away from the sheet rows so hover highlight doesn't land on an arbitrary row during screenshot.
      await page.mouse.move(10, 10);
      await snap(page, `mobile-sheet-390-${scheme}`);

      // Tapping Move to folder… opens FolderMoveDialog sheet.
      await sheet.getByRole("button", { name: "Move to folder…" }).click();
      await expect(sheet).toHaveCount(0);
      await expect(
        page.getByRole("dialog", { name: /^Move "/i }),
      ).toBeVisible();
      await assertNoOverflow(page);
      expect(errs).toEqual([]);
    });
  }
});
