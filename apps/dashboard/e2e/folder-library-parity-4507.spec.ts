import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";

// #4507: FolderView matches Library at 390px (DoR 5qXBmHGMEiRrwBzY): Grid | List
// and Sort stay inline, the same card and icon sizes, and no horizontal scroll.
const FLAGS =
  "flags=folders.enabled,library.header_v2,library.dnd_context_menu";
const LIBRARY = `/?${FLAGS}`;
const FOLDER = `/f/FldQ4Launch00001?${FLAGS}`;
const SHOTS_DIR = process.env.OA_4507_SHOTS_DIR;

async function open(page: Page, url: string, scheme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: scheme });
  await page.goto(url);
  await page.evaluate(() => localStorage.removeItem("oa.library.view"));
  await page.reload();
  await expect(page.locator("[data-library-toolbar-v2]")).toBeVisible();
  await expect(page.locator(".lib-card").first()).toBeVisible();
}

async function snap(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({
    path: path.join(SHOTS_DIR, `${name}.png`),
    animations: "disabled",
  });
}

const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

const box = async (loc: ReturnType<Page["locator"]>) => {
  const b = await loc.boundingBox();
  expect(b).not.toBeNull();
  return b as { x: number; y: number; width: number; height: number };
};

const SURFACES = [
  ["library", LIBRARY],
  ["folder", FOLDER],
] as const;

for (const scheme of ["light", "dark"] as const) {
  for (const [name, url] of SURFACES) {
    test(`390px ${scheme} ${name}: Grid|List and Sort inline, switch works, no overflow`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, url, scheme);

      const toolbar = page.locator("[data-library-toolbar-v2]");
      const toggle = toolbar.getByRole("group", { name: "View layout" });
      const gridBtn = toggle.getByRole("button", { name: "Grid view" });
      const listBtn = toggle.getByRole("button", { name: "List view" });
      const sort = toolbar.locator("[data-library-sort-trigger]");

      await expect(toggle).toBeVisible();
      await expect(sort).toBeVisible();
      // "Sort: " prefix hidden below 640px; the control keeps its name.
      await expect(sort).toHaveAccessibleName(/^Sort: /);
      expect(await sort.innerText()).not.toContain("Sort:");
      await expect(
        toolbar.locator("[data-library-filter-trigger]"),
      ).toBeVisible();

      // 28px toggle, two 28px icon buttons.
      expect((await box(toggle)).height).toBeCloseTo(28, 0);
      expect((await box(gridBtn)).width).toBeCloseTo(28, 0);
      expect((await box(listBtn)).width).toBeCloseTo(28, 0);
      // Inline in the toolbar: inside its right edge, below no sheet.
      const tb = await box(toolbar);
      const tg = await box(toggle);
      expect(tg.x + tg.width).toBeLessThanOrEqual(tb.x + tb.width + 0.5);

      await expect(gridBtn).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".lib-card").first()).toBeVisible();
      expect(await overflow(page), "grid overflow").toBeLessThanOrEqual(0);
      await snap(page, `${name}-390-${scheme}-grid`);

      await listBtn.click();
      await expect(listBtn).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".lib-row").first()).toBeVisible();
      await expect(page.locator(".lib-card")).toHaveCount(0);
      expect(await overflow(page), "list overflow").toBeLessThanOrEqual(0);

      await gridBtn.click();
      await expect(page.locator(".lib-card").first()).toBeVisible();
      await expect(page.locator(".lib-row")).toHaveCount(0);

      await sort.click();
      await page.locator("[data-sort-option='title']").click();
      await expect(sort).toContainText("Title");
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });
  }
}

test("390px: a card, its icon and the subfolder chip match between Library and a folder", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const measured: Record<
    string,
    { card: number[]; icon: number[]; chip: number }
  > = {};
  for (const [name, url] of SURFACES) {
    await open(page, url, "light");
    const card = page.locator(".lib-card").first();
    const cardBox = await box(card);
    const icon = card.locator("svg").first();
    const iconBox = await box(icon);
    const chip = page.locator("[data-folder-chip]").first();
    await expect(chip).toBeVisible();
    measured[name] = {
      card: [Math.round(cardBox.width), Math.round(cardBox.height)],
      icon: [Math.round(iconBox.width), Math.round(iconBox.height)],
      chip: Math.round((await box(chip)).height),
    };
    if (name === "library") await snap(page, "library-390-light-grid");
  }
  // Width and icon are the shared sizing; height may differ by content (Library
  // shows a space line a folder does not).
  expect(measured.folder.card[0]).toBe(measured.library.card[0]);
  expect(measured.folder.icon).toEqual(measured.library.icon);
  expect(measured.folder.chip).toBe(measured.library.chip);
});

test("1280px light: Library and folder both show Grid|List and Sort inline", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  for (const [name, url] of SURFACES) {
    await open(page, url, "light");
    const toolbar = page.locator("[data-library-toolbar-v2]");
    await expect(
      toolbar.getByRole("group", { name: "View layout" }),
    ).toBeVisible();
    await expect(toolbar.locator("[data-library-sort-trigger]")).toContainText(
      "Sort: ",
    );
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await snap(page, `${name}-1280-light`);
  }
});
