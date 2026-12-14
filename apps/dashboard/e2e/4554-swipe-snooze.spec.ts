// #4554 swipe left to snooze in For you (inbox.swipe_snooze), on the mocks,
// in a real browser: real widths, the trackpad's sideways wheel, reduced
// motion. Design of record: https://artifacts.leourbina.com/a/cjAfvXMs7iv8Rccz
// v3 (Mockup 1, "Tray + full swipe"). SWIPE_SHOTS_DIR picks where the PNGs go
// (none when unset).
import { mkdirSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";

const OUT = process.env.SWIPE_SHOTS_DIR;
const ASK = '[data-for-you-item="ask:fyAskComment1"]';

const settled = (page: Page) =>
  page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running"),
  );

const panel = (page: Page) =>
  page
    .getByRole("dialog", { name: "For you" })
    .or(page.locator("[data-for-you]"))
    .first();

async function start(
  page: Page,
  width: number,
  theme: "light" | "dark",
  opts: { flag?: boolean; reducedMotion?: boolean } = {},
) {
  await page.emulateMedia({
    colorScheme: theme,
    reducedMotion: opts.reducedMotion ? "reduce" : "no-preference",
  });
  await page.setViewportSize({ width, height: 900 });
  const flag = opts.flag === false ? "" : "&flags=inbox.swipe_snooze";
  await page.goto(`/?mock=foryou${flag}`);
  await page.locator("[data-for-you-bell]").click();
  await expect(panel(page).locator(ASK)).toBeVisible();
  await settled(page);
  if (OUT) mkdirSync(OUT, { recursive: true });
  return async (name: string) => {
    if (!OUT) return;
    await settled(page);
    await page.screenshot({ path: `${OUT}/${name}-${width}-${theme}.png` });
  };
}

/** A touch drag on the row, from near its right edge, by `dx` (negative: left). */
async function touchDrag(row: Locator, dx: number, hold = false) {
  const box = await row.boundingBox();
  if (!box) throw new Error("no row box");
  const x0 = box.x + box.width - 40;
  const y = box.y + box.height / 2;
  const at = (clientX: number) => ({
    pointerId: 11,
    pointerType: "touch",
    isPrimary: true,
    clientX,
    clientY: y,
    bubbles: true,
  });
  await row.dispatchEvent("pointerdown", { ...at(x0), button: 0 });
  await row.dispatchEvent("pointermove", at(x0 + Math.sign(dx) * 10));
  await row.dispatchEvent("pointermove", at(x0 + dx / 2));
  await row.dispatchEvent("pointermove", at(x0 + dx));
  if (!hold) await row.dispatchEvent("pointerup", at(x0 + dx));
}

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`tray, full swipe and Wake now at ${width} ${theme}`, async ({
      page,
    }) => {
      const shot = await start(page, width, theme);
      const p = panel(page);
      const row = p.locator(ASK);
      await shot("swipe-0-rest");

      // A short swipe: the tray holds open with 1 h and Pick time.
      await touchDrag(row, -100);
      await expect(row).toHaveAttribute("data-swipe", "open");
      const tray = row.locator('[data-swipe-tray="snooze"]');
      await expect(tray.getByRole("button", { name: /1 h/ })).toBeVisible();
      await expect(
        tray.getByRole("button", { name: "Pick time" }),
      ).toBeVisible();
      await expect
        .poll(async () => (await tray.boundingBox())?.width)
        .toBe(152);
      await shot("swipe-1-tray");

      // A tap on the open row closes it.
      const box = await row.boundingBox();
      if (!box) throw new Error("no row box");
      const tap = {
        pointerId: 12,
        pointerType: "touch",
        clientX: box.x + box.width / 2,
        clientY: box.y + 10,
        bubbles: true,
      };
      await row.dispatchEvent("pointerdown", { ...tap, button: 0 });
      await row.dispatchEvent("pointerup", tap);
      await expect(row).toHaveAttribute("data-swipe", "closed");

      // Past halfway, held: the row says what it will do; released, it does.
      const far = -Math.round(box.width * 0.6);
      await touchDrag(row, far, true);
      await expect(row.locator("[data-swipe-full]")).toHaveText(/Snooze 1 h/);
      await shot("swipe-2-full");
      await row.dispatchEvent("pointerup", {
        pointerId: 11,
        pointerType: "touch",
        clientX: box.x + box.width - 40 + far,
        clientY: box.y + box.height / 2,
        bubbles: true,
      });

      // Committed: gone from Needs you, a toast with Tomorrow and Undo.
      const needs = p.getByRole("region", { name: "Needs you" });
      await expect(needs.locator(ASK)).toHaveCount(0);
      const toast = page
        .locator("[data-sonner-toast]")
        .filter({ hasText: /^Snoozed until/ });
      await expect(
        toast.getByRole("button", { name: "Tomorrow" }),
      ).toBeVisible();
      await expect(toast.getByRole("button", { name: "Undo" })).toBeVisible();
      await shot("swipe-3-toast");

      // The Later row reveals Wake now; waking brings it back.
      await p.locator("[data-for-you-later-line]").click();
      const later = p.locator(ASK);
      await expect(
        later.getByRole("button", { name: "Wake now" }),
      ).toBeVisible();
      await touchDrag(later, -70);
      await expect(later).toHaveAttribute("data-swipe", "open");
      await shot("swipe-4-wake");
      await later
        .locator('[data-swipe-tray="wake"]')
        .getByRole("button", { name: "Wake now" })
        .click();
      await expect(needs.locator(ASK)).toHaveCount(1);
      await expect(
        page.locator("[data-sonner-toast]").filter({
          hasText: "Moved back to Needs you.",
        }),
      ).toBeVisible();
    });
  }
}

test("a trackpad's sideways scroll snoozes, and updates never move", async ({
  page,
}) => {
  await start(page, 1280, "light");
  const p = panel(page);
  const row = p.locator(ASK);
  const box = await row.boundingBox();
  if (!box) throw new Error("no row box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // Two fingers left: positive deltaX, past halfway in steps.
  for (let i = 0; i < 6; i++) await page.mouse.wheel(60, 0);
  await expect(
    p.getByRole("region", { name: "Needs you" }).locator(ASK),
  ).toHaveCount(0);
  await expect(
    page.locator("[data-sonner-toast]").filter({ hasText: /^Snoozed until/ }),
  ).toBeVisible();

  const update = p.locator('[data-for-you-item][data-level="update"]').first();
  await expect(update).toBeVisible();
  await touchDrag(update, -300);
  await expect(update).not.toHaveAttribute("data-swipe");
  await expect(update.locator("[data-swipe-tray]")).toHaveCount(0);
});

test("a mouse drag moves nothing; the Later button stays", async ({ page }) => {
  await start(page, 1280, "light");
  const row = panel(page).locator('[data-for-you-item^="request:"]');
  const box = await row.boundingBox();
  if (!box) throw new Error("no row box");
  // End over a separate control so releasing cannot also activate the
  // stretched request button.
  const later = await row.getByRole("button", { name: /Later/ }).boundingBox();
  if (!later) throw new Error("no Later button");
  await page.mouse.move(box.x + box.width - 40, later.y + later.height / 2);
  await page.mouse.down();
  await page.mouse.move(later.x + later.width / 2, later.y + later.height / 2, {
    steps: 6,
  });
  await page.mouse.up();
  await expect(row).toHaveAttribute("data-swipe", "closed");
  await expect(row.getByRole("button", { name: /Later/ })).toBeVisible();
});

test("reduced motion: the row moves without a transition", async ({ page }) => {
  await start(page, 390, "light", { reducedMotion: true });
  const row = panel(page).locator(ASK);
  const duration = await row.evaluate(
    (el) => getComputedStyle(el).transitionDuration,
  );
  expect(duration).toBe("0s");
  await touchDrag(row, -100);
  await expect(row).toHaveAttribute("data-swipe", "open");
});

test("flag off: the row does not move", async ({ page }) => {
  await start(page, 390, "light", { flag: false });
  const row = panel(page).locator(ASK);
  await touchDrag(row, -300);
  await expect(row).not.toHaveAttribute("data-swipe");
  await expect(row.locator("[data-swipe-tray]")).toHaveCount(0);
});
