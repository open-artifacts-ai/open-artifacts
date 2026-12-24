// #4510: sign-off asks are retired. On ?mock=deciders a historical sign-off
// still reads (read-only, votes listed, no buttons), Decisions has no Split or
// Sign-off chip, and the comment composer offers no Sign-off. Writes PNGs to
// RETIRED_SIGNOFF_SHOTS_DIR when set (1280px and 390px, light and dark).
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const OUT = process.env.RETIRED_SIGNOFF_SHOTS_DIR;
const QUESTION = "Is the waitlist ready to open?";

const shot = async (
  loc: { screenshot: (o: { path: string }) => Promise<unknown> },
  name: string,
) => {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await loc.screenshot({ path: `${OUT}/${name}.png` });
};

const open = async (page: Page, width: number, theme: "light" | "dark") => {
  await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
  await page.emulateMedia({ colorScheme: theme });
  await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
  await page.goto(`/a/${ID}?mock=deciders&ownwords=1`);
  await page.getByRole("button", { name: /^Comments/ }).click();
  return page.getByRole("complementary", { name: "Side panel" });
};

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`${width}px ${theme}: flat shelf replaces Decisions and has no Split or Sign-off chip`, async ({
      page,
    }) => {
      const pane = await open(page, width, theme);
      await expect(page.getByRole("tab", { name: /Decisions/ })).toHaveCount(0);
      const filters = page.getByRole("group", { name: "Filter comments" });
      await expect(filters).toBeVisible();
      await expect(filters.getByRole("button")).toHaveCount(3);
      await expect(filters).not.toContainText(/Split|Sign-?off/i);
      await filters.getByRole("button", { name: /^Asks/ }).click();
      // #4510: historical sign-off remains readable in its thread (no Split/Sign-off filter chip).
      const signOff = page
        .locator("[data-thread]")
        .filter({ hasText: QUESTION });
      await expect(signOff).toHaveCount(1);
      await expect(signOff.locator("[data-option]")).toHaveCount(0);
      await shot(pane.first(), `decisions-${width}-${theme}`);
    });

    test(`${width}px ${theme}: the comment composer offers no Sign-off`, async ({
      page,
    }) => {
      await open(page, width, theme);
      await page
        .getByRole("tab", { name: /Comments/ })
        .first()
        .click();
      const field = page.getByRole("textbox", {
        name: "Comment on the whole page",
      });
      await expect(field).toBeVisible();
      await field.click();
      // The composer: the field's nearest ancestor that also holds its send button.
      const composer = field.locator(
        "xpath=ancestor::*[.//button[normalize-space()='Comment' or @type='submit']][1]",
      );
      await expect(composer).toBeVisible();
      await expect(composer).not.toContainText(/Sign-?off/i);
      await expect(
        page.getByRole("button", { name: /Sign-?off/i }),
      ).toHaveCount(0);
      await shot(composer, `composer-${width}-${theme}`);
    });

    test(`${width}px ${theme}: a historical sign-off reads, with its votes and no buttons`, async ({
      page,
    }) => {
      await open(page, width, theme);
      await page
        .getByRole("tab", { name: /Comments/ })
        .first()
        .click();
      const card = page
        .locator("[data-comment]")
        .filter({ has: page.getByText(QUESTION, { exact: true }) });
      await expect(card).toHaveCount(1);
      await card.scrollIntoViewIfNeeded();
      await expect(card.getByText("Sign-off (retired)")).toBeVisible();
      await expect(card.locator("[data-signoff-row]")).not.toHaveCount(0);
      await expect(card.locator("[data-signoff-reason]")).toContainText(
        "Check the approval email in Apple Mail.",
      );
      await expect(card.locator("[data-ask] button")).toHaveCount(0);
      await expect(card.locator("[data-ask] input")).toHaveCount(0);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
      await shot(card, `historical-signoff-${width}-${theme}`);
    });
  }
}
