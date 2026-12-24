// #3794 review of 8cfbd5b: picking a pictured option for real leaves the decision line alone
// ("✓ Your pick"), never also "You weighed in" or the viewer's own face; someone else's
// weigh-in on that option still shows.
import { expect, type Page, test } from "@playwright/test";
import { openAsks } from "./3804-open";

const ID = "Cd5fGhJkLm6nPqRs";
const HERO = "Which hero goes on the landing page?";

async function open(page: Page, w: number, q: string) {
  await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
  await page.setViewportSize({ width: w, height: 1000 });
  await page.goto(`/a/${ID}?mock=asks&${q}`);
  await openAsks(page);
  // The first card is the open one; it stays first after the pick settles.
  const card = page.locator("[data-comment]").filter({ hasText: HERO }).first();
  await expect(card).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  return card;
}

for (const w of [390, 1280]) {
  test(`a real click on A Split reads only the decision line at ${w}`, async ({
    page,
  }) => {
    const card = await open(page, w, "pictured=1");
    const box = card.locator("[data-option-box]").first();
    await box.locator("[data-option]").click();
    await card.getByRole("button", { name: "Send now" }).click();
    await expect(box.locator("[data-option-pick]")).toHaveText("✓ Your pick");
    await expect(box).not.toContainText("You weighed in");
    await expect(box.locator("[data-weigh-ins]")).toHaveCount(0);
    await expect(box.locator("[data-view-by]")).toHaveCount(0);
  });

  test(`another person's weigh-in on the picked option still shows at ${w}`, async ({
    page,
  }) => {
    const card = await open(page, w, "pv=decider-weighed");
    const box = card.locator("[data-option-box]").first();
    await expect(box.locator("[data-weigh-names]")).toHaveText("Maya Chen");
    await box.locator("[data-option]").click();
    await card.getByRole("button", { name: "Send now" }).click();
    await expect(box.locator("[data-option-pick]")).toHaveText("✓ Your pick");
    await expect(box.locator("[data-weigh-names]")).toHaveText(
      "Maya Chen weighed in",
    );
    await expect(box).not.toContainText("You weighed in");
    await expect(
      box.locator('[data-view-by="Me"], [data-view-by="me"]'),
    ).toHaveCount(0);
  });
}
