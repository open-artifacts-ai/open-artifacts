// #5702 on a real Worker, self-hosted and hosted. Run both installs with
// defaults, then with OA_E2E_FLAG_OVERRIDES=billing.grandfathered_pricing=true
// (the hosted entry then stands in for a legacy Solo's billing).
import { GRANDFATHERED_PRICING_FLAG, type Me, R } from "@oa/shared";
import type { Page } from "@playwright/test";
import { freshSignInUrl } from "./bus-confirm";
import { expect, freshEmail, loginAs, test } from "./fixtures";

const enabled =
  process.env.OA_E2E_FLAG_OVERRIDES?.split(",").includes(
    `${GRANDFATHERED_PRICING_FLAG}=true`,
  ) ?? false;
const hosted = process.env.OA_E2E_HOSTED === "1";
const QUOTED = { tier: "solo", interval: "year", quote: "made-up" };

const meOf = async (page: Page): Promise<Me> =>
  (await page.request.get(R.me)).json();
const checkout = (page: Page, data: unknown) =>
  page.request.post(R.billingCheckout, {
    headers: { "X-OA-Request": "1" },
    data,
  });
/** The state as it is, desktop and phone, light and dark. */
async function shot(page: Page, name: string) {
  const size = page.viewportSize();
  for (const [width, height] of [
    [1280, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.screenshot({
        path: test.info().outputPath(`${name}-${width}-${colorScheme}.png`),
      });
    }
  }
  if (size) await page.setViewportSize(size);
}

test("plan pricing follows the install and the flag", async ({ page }) => {
  const email = freshEmail("pricing");
  await loginAs(page, email, "owner");
  // Checkout refuses a plain dev session.
  await page.goto(freshSignInUrl(email, "/", "owner"));
  const me = await meOf(page);
  expect(me.instance.hosted).toBe(hosted);
  expect(me.flags[GRANDFATHERED_PRICING_FLAG]).toBe(enabled);
  await page.goto("/settings/plan");

  if (!hosted) {
    expect(me.instance.billing).toBeUndefined();
    await expect(
      page.getByRole("heading", { name: "Self-hosted workspace" }),
    ).toBeVisible();
    await expect(
      page.getByText(
        "This install has no hosted subscription, no credit packs, and no payment method to manage.",
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Current plan" }),
    ).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Plans" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Review / })).toHaveCount(0);
    await expect(page.getByText("Verified rate")).toHaveCount(0);
    await expect(page.getByText("Legacy rate")).toHaveCount(0);
    expect((await checkout(page, QUOTED)).status()).toBe(404);
    await shot(page, "self-hosted");
    return;
  }
  if (!enabled) {
    expect(me.instance.billing).not.toHaveProperty("offers");
    await expect(page.getByTestId("plan-card-team")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Review / })).toHaveCount(0);
    await expect(page.getByText("Review your plan change")).toHaveCount(0);
    await expect(page.getByText("Verified rate")).toHaveCount(0);
    await expect(page.getByText("Legacy rate")).toHaveCount(0);
    expect((await checkout(page, QUOTED)).status()).toBe(400);
    await shot(page, "hosted-off");
    return;
  }

  // Prices move at the first checkout: this page still holds the old quote.
  const stripe: string[] = [];
  await page.route("https://checkout.stripe.com/**", (route) => {
    stripe.push(route.request().url());
    return route.fulfill({ contentType: "text/html", body: "Stripe" });
  });
  const planCard = page.locator("section[aria-labelledby='plan-card']");
  await expect(
    planCard.locator("dd").filter({ hasText: /^\$1\/month/ }),
  ).toBeVisible();
  await expect(planCard.getByText("Legacy rate")).toBeVisible();
  await shot(page, "hosted-on");
  const dialog = page.getByRole("dialog");
  const review = page.getByRole("button", { name: "Review Solo $50/year" });
  await review.click();
  await expect(dialog.getByText("Solo · Yearly")).toBeVisible();
  await expect(dialog.getByText("$50 billed yearly")).toBeVisible();
  await dialog.getByRole("button", { name: "Continue to checkout" }).click();
  await expect(dialog.getByText("Offer expired")).toBeVisible();
  await shot(page, "hosted-expired");
  expect(stripe).toEqual([]);

  await dialog.getByRole("button", { name: "Refresh offer" }).click();
  await expect(dialog).toHaveCount(0);
  await review.click();
  await dialog.getByRole("button", { name: "Continue to checkout" }).click();
  await page.waitForURL("https://checkout.stripe.com/**");
  expect(stripe).toHaveLength(1);
  expect(stripe[0]).toMatch(/flat-year-r2$/);

  // A quote billing never issued buys nothing, and neither does none at all.
  for (const body of [QUOTED, { tier: "solo", interval: "year" }]) {
    const refused = await checkout(page, body);
    expect(refused.status()).toBe(409);
    expect((await refused.json()).error.code).toBe("quote_mismatch");
  }

  // The verified rate is still there after a reload.
  await page.goto("/settings/plan");
  await expect(
    page
      .locator("section[aria-labelledby='plan-card'] dd")
      .filter({ hasText: /^\$1\/month/ }),
  ).toBeVisible();
});
