// #3798 review: a split with a signer who has not answered. Real clicks, mock API.
import { expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";

test("Ready, Waiting, Not yet: the card names everyone still needed", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/a/${ID}?mock=deciders&signoff=viewers`);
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
  await card.getByLabel("What needs to change?").fill("Review the approval email.");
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
  await page.goto(`/a/${ID}?mock=deciders&signoff=viewers`);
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
  await card.getByRole("button", { name: "Close and ask one person" }).click();
  await expect(card.getByRole("button", { name: "Close and ask one person" })).toHaveCount(0);
});
