// #3798 review: a split with a signer who has not answered. Real clicks, mock API.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const FLAGS = "flags=comments.ask_cards_v2";

test("Ready, Waiting, Not yet: the card names everyone still needed", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/a/${ID}?mock=deciders&signoff=viewers&${FLAGS}`);
  await page.getByRole("button", { name: /asks? for you$/ }).click();
  // The card where Maya and I are Ready and the third signer has not answered.
  const card0 = page
    .locator("[data-comment]")
    .filter({ has: page.locator("[data-signoff-head]") })
    .filter({
      has: page.locator("[data-signoff-row]", { hasText: "(you)" }).filter({
        hasText: "✓ Ready",
      }),
    })
    .filter({ hasText: "2 of 3" });
  await expect(card0).toHaveCount(1);
  const id = await card0.getAttribute("data-comment");
  const card = page.locator(`[data-comment="${id}"]`);
  const rows = card.locator("[data-signoff-row]");
  await expect(rows).toHaveCount(3);
  await expect(card.locator("[data-signoff-undecided]")).toHaveCount(0);

  await card.getByRole("button", { name: "Not yet", exact: true }).click();
  await card
    .getByLabel("What needs to change?")
    .fill("Review the approval email.");
  await card.getByRole("button", { name: "Send reason" }).click();

  // Split, and the unanswered signer still reads Waiting.
  await expect(card.locator("[data-signoff-head]")).toContainText("Split");
  const tags = await rows.evaluateAll((els) =>
    els.map((e) => e.querySelector("[data-signoff-tag]")?.textContent),
  );
  expect(tags).toEqual(["✓ Ready", "Waiting", "Not yet"]);
  await expect(rows.nth(2)).toContainText('"Review the approval email."');
  const footer = card.locator("[data-signoff-undecided]");
  await expect(footer).toContainText("changes to Ready and");
  await expect(footer).toContainText("signs off");
  await expect(footer).not.toContainText("Maya");

  // Back to Ready: not everyone has signed, so 2 of 3 until the third does.
  await card.getByRole("button", { name: "Ready", exact: true }).click();
  await expect(card.locator("[data-signoff-head]")).toContainText("2 of 3");
  await expect(card.locator("[data-signoff-head]")).not.toContainText("Split");
  await expect(card.locator("[data-signoff-undecided]")).toHaveCount(0);
  const tags2 = await rows.evaluateAll((els) =>
    els.map((e) => e.querySelector("[data-signoff-tag]")?.textContent),
  );
  expect(tags2).toEqual(["✓ Ready", "Waiting", "✓ Ready"]);
});

test("the asker closes and asks one person on a split with an unanswered signer", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/a/${ID}?mock=deciders&signoff=viewers&${FLAGS}`);
  await page.getByRole("button", { name: /asks? for you$/ }).click();
  const card = page
    .locator("[data-comment]")
    .filter({ has: page.locator("[data-signoff-undecided]") })
    .filter({ hasText: "signs off" });
  await expect(card).toHaveCount(1);
  await expect(card.locator("[data-signoff-undecided]")).toContainText(
    "It's decided when Priya Nair changes to Ready and Sam Rivera signs off.",
  );
  const rows = card.locator("[data-signoff-row]");
  const tags = await rows.evaluateAll((els) =>
    els.map((e) => e.querySelector("[data-signoff-tag]")?.textContent),
  );
  expect(tags).toEqual(["✓ Ready", "Waiting", "Not yet"]);
  const origId = await card.getAttribute("data-comment");
  expect(origId).toBeTruthy();
  const orig = page.locator(`[data-comment="${origId}"]`);
  await orig.getByRole("button", { name: "Close and ask one person" }).click();
  const select = orig.getByLabel("New decider");
  await expect(
    select.locator("option", { hasText: "Sam Rivera" }),
  ).toBeAttached();
  await select.selectOption({ label: "Sam Rivera" });
  await orig.getByRole("button", { name: "Close and re-ask" }).click();

  await expect(orig.locator("[data-ask-withdrawn]")).toBeVisible();
  const newCardLink = orig.locator("[data-ask-new-card]");
  await expect(newCardLink).toBeVisible();
  const href = await newCardLink.getAttribute("href");
  expect(href).toMatch(/^#.+/);
  const replacement = page.locator(`[data-comment="${href?.slice(1)}"]`);
  await expect(replacement).toBeVisible();
  await expect(replacement).toContainText("Is the waitlist ready to open?");
  await expect(replacement).toContainText("Sam Rivera");
  await expect(replacement.locator("[data-signoff-head]")).toHaveCount(0);
});

// Shots of the reviewer's scenario at each width and theme; PNGs only when DESIGN_SHOTS_DIR is set.
const OUT = process.env.DESIGN_SHOTS_DIR;
for (const width of [1280, 720, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`scenario shots at ${width}px in ${theme}`, async ({ page }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(`/a/${ID}?mock=deciders&signoff=viewers&${FLAGS}`);
      await page
        .getByRole("button", { name: /asks? for you$|comments/i })
        .first()
        .click();
      const card0 = page
        .locator("[data-comment]")
        .filter({ has: page.locator("[data-signoff-head]") })
        .filter({
          has: page
            .locator("[data-signoff-row]", { hasText: "(you)" })
            .filter({ hasText: "✓ Ready" }),
        })
        .filter({ hasText: "2 of 3" });
      await expect(card0).toHaveCount(1);
      const id = await card0.getAttribute("data-comment");
      const card = page.locator(`[data-comment="${id}"]`);
      const shot = async (name: string) => {
        if (OUT) {
          mkdirSync(OUT, { recursive: true });
          await card.screenshot({
            path: `${OUT}/product-${name}-${width}-${theme}.png`,
          });
        }
      };
      await shot("scenario-1-start");
      await card.getByRole("button", { name: "Not yet", exact: true }).click();
      await card
        .getByLabel("What needs to change?")
        .fill("Review the approval email.");
      await card.getByRole("button", { name: "Send reason" }).click();
      await expect(card.locator("[data-signoff-undecided]")).toBeVisible();
      await shot("scenario-2-notyet");
      await card.getByRole("button", { name: "Ready", exact: true }).click();
      await expect(card.locator("[data-signoff-head]")).toContainText("2 of 3");
      await shot("scenario-3-back");
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
    });
  }
}
