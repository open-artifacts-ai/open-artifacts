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
  await page
    .getByRole("button", {
      name: width <= 600 ? /asks? for you$|comments/i : /^Comments/,
    })
    .click();
  return width <= 600
    ? page.getByRole("dialog")
    : page.locator("aside").filter({ has: page.getByRole("tab") });
};

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`${width}px ${theme}: Decisions has no Split or Sign-off chip`, async ({
      page,
    }) => {
      const pane = await open(page, width, theme);
      const tab = page.getByRole("tab", { name: /Decisions/ }).first();
      await tab.click();
      const filters = page.getByRole("group", { name: "Filter decisions" });
      await expect(filters).toBeVisible();
      await expect(filters.getByRole("button")).toHaveCount(2);
      await expect(filters).not.toContainText(/Split|Sign-?off/i);
      await expect(
        page.locator("[data-decision]").filter({ hasText: QUESTION }),
      ).toHaveCount(0);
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
