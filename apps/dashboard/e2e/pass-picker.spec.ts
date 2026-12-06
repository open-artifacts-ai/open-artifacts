import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, test } from "@playwright/test";

test.use({ timezoneId: "UTC" });
const out = process.env.PASS_PICKER_SHOTS_DIR;
async function shot(el: Locator, name: string) {
  if (out) {
    mkdirSync(out, { recursive: true });
    await el.screenshot({ path: join(out, `${name}.png`) });
  }
}
for (const width of [1280, 390])
  for (const theme of ["light", "dark"] as const) {
    test(`pass picker at ${width}px in ${theme}`, async ({ page }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T15:31:00Z"));
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=pass-on");
      await page.getByRole("button", { name: /asks? for you$/ }).click();
      const card = page
        .locator("[data-comment]:visible")
        .filter({
          hasText: "Monthly or yearly shown first on the pricing table?",
        })
        .first();
      await card.getByRole("button", { name: "Not mine to decide" }).click();
      const box = card.getByRole("form", { name: "Who should decide?" });
      const key = `${width}-${theme}`;
      await expect(box.getByRole("button", { name: "Pass on" })).toBeDisabled();
      await shot(box, `${key}-picker-disabled`);
      const sam = box.getByRole("button", { name: "Sam", exact: true });
      await sam.click();
      await expect(sam).toHaveAttribute("aria-pressed", "true");
      await expect(box.getByRole("button", { name: /Dana/ })).toBeDisabled();
      await box.getByLabel("Why (optional)").fill("Sam owns pricing.");
      await box.getByLabel("Why (optional)").blur();
      await shot(box, `${key}-picker`);
      await box.getByRole("button", { name: "Pass to Sam" }).click();
      await expect(card.locator(".pass-who")).toHaveText(
        /Sam decides.*Maya can weigh in/,
      );
      await expect(card.locator(".pass-history")).toContainText(
        "Maya passed this to Sam · 15:31",
      );
      await expect(card.locator(".pass-history p")).toHaveText(
        "Sam owns pricing.",
      );
      await shot(card.locator(".pass-who"), `${key}-who`);
      await shot(card.locator(".pass-history"), `${key}-history`);
    });
  }
test("a longer list scrolls after six people", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-03T15:31:00Z"));
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=pass-on&overflow");
  await page.getByRole("button", { name: /asks? for you$/ }).click();
  await page.getByRole("button", { name: "Not mine to decide" }).click();
  const box = page.getByRole("form", { name: "Who should decide?" });
  const expand = page.getByRole("button", { name: "Expand comments" });
  if (await expand.isVisible()) await expand.click();
  const rows = box.locator(".pass-rows");
  await expect(rows.getByRole("button")).toHaveCount(11);
  const six = await rows
    .locator(".pass-row")
    .nth(5)
    .evaluate((el) =>
      Math.round(
        el.getBoundingClientRect().bottom -
          (el.parentElement?.getBoundingClientRect().top ?? 0),
      ),
    );
  expect(await rows.evaluate((el) => el.clientHeight)).toBe(six);
  const longName = "Aisha Alexandra Fernández de la Cruz-Sutherland";
  const longRow = rows.getByRole("button", { name: longName });
  await expect(longRow).toHaveAttribute("title", longName);
  expect(
    await longRow
      .locator(".truncate")
      .evaluate((el) => el.scrollWidth > el.clientWidth),
  ).toBe(true);
  await shot(box, "overflow");
  await rows.getByRole("button", { name: "Zoe" }).click();
  await expect(box.getByRole("button", { name: "Pass to Zoe" })).toBeEnabled();
  await box.getByRole("button", { name: "Cancel" }).click();
  await expect(box).toBeHidden();
});
