// #2381 S2: the Decisions tab. Shots only when DECISIONS_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const OUT = process.env.DECISIONS_SHOTS_DIR;
const shot = async (
  loc: { screenshot: (o: { path: string }) => Promise<unknown> },
  name: string,
) => {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await loc.screenshot({ path: `${OUT}/${name}.png` });
};

for (const w of [1280]) {
  for (const theme of ["light"] as const) {
    test(`${w} ${theme}: the Decisions tab`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
      await page.goto(`/a/${ID}?mock=decisions`);
      await page.getByRole("button", { name: /^Comments/ }).click();
      const pane =
        w <= 600
          ? page.getByRole("dialog")
          : page.locator("aside").filter({ has: page.getByRole("tab") });
      const tab = page.getByRole("tab", { name: /Decisions/ }).first();
      await expect(tab).toBeVisible();
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      const rows = page.locator("[data-decision]");
      await expect(rows).toHaveCount(11);
      // Newest decision first; the composer and "Show resolved" are gone.
      await expect(rows.first()).toContainText("Waiting on you");
      await expect(rows.nth(1)).toContainText("Split");
      await expect(page.getByText(/^Show resolved/)).toHaveCount(0);
      await expect(page.locator("[data-send-hint]")).toBeHidden();
      await expect(
        page.locator('[data-decision] [data-chip="resolved"]'),
      ).toHaveCount(1);
      await expect(
        page.locator('[data-decision] [data-chip="verified"]'),
      ).toHaveCount(1);
      await expect(
        page.locator('[data-decision] [data-chip="changed"]'),
      ).toHaveCount(1);
      await expect(
        page.locator('[data-decision] a[data-chip="replaced"]'),
      ).toHaveCount(1);
      await shot(pane.first(), `${w}-${theme}-decisions`);
      // A row opens its thread in place, with a back row.
      await rows.nth(1).getByRole("button").first().click();
      await expect(
        page.locator("[data-decision-thread]").first(),
      ).toBeVisible();
      await shot(pane.first(), `${w}-${theme}-decision-open`);
      await page
        .locator("[data-decision-thread]")
        .getByRole("button", { name: "Decisions" })
        .click();
      await expect(rows).toHaveCount(11);
    });
  }
}

test("S7 person ask, sign-off and recording controls", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/a/De6gHjKmNp7qRsTu?mock=decisions`);
  await page.getByRole("button", { name: /^Comments/ }).click();
  const field = page.getByRole("textbox", {
    name: "Comment on the whole page",
  });
  await field.fill("We will cap the beta waitlist at 20 a day.");
  const record = page.getByRole("checkbox", { name: "Record as a decision" });
  await record.check();
  const composer = page
    .getByRole("group", { name: "Post type" })
    .locator("..")
    .filter({
      has: page.locator('textarea[aria-label="Comment on the whole page"]'),
    });
  await shot(composer, "s7-record");
  await composer.getByRole("button", { name: "Ask", exact: true }).click();
  await composer
    .getByRole("textbox", { name: "Question", exact: true })
    .fill("Which layout do we ship?");
  await composer.getByRole("textbox", { name: "Option 1" }).fill("Compact");
  await composer.getByRole("textbox", { name: "Option 2" }).fill("Wide");
  await expect(
    composer.getByRole("button", { name: "Post ask" }),
  ).toBeEnabled();
  await shot(composer, "s7-ask");
  await composer
    .getByRole("button", { name: "Everyone must sign off" })
    .click();
  await expect(
    composer.getByRole("textbox", { name: "Search Signers" }),
  ).toBeVisible();
  await expect(
    composer.getByRole("textbox", { name: "Option 1" }),
  ).toBeHidden();
  await shot(composer, "s7-signoff");
});

test("the Select/Pin surface keeps the Ask switch off the composer", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/a/Fg8jKmNpQr9sTuVw?mock=decisions");
  await page.getByRole("button", { name: /^Comments/ }).click();
  await expect(
    page.getByRole("button", { name: "Pin", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("group", { name: "Post type" })).toHaveCount(0);
  await expect(
    page.getByRole("textbox", { name: "Comment on the whole page" }),
  ).toBeVisible();
});
