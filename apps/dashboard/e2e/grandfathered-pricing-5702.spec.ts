// #5702: Settings > Plan and billing with billing.grandfathered_pricing on, at
// 1280px and 390px, light and dark, in every cohort of the design of record
// (oX7wNozswPuaX4u8 v3), and self-hosted unchanged. OA_SHOTS=<dir> saves a shot
// of each. No sleeps: locators only.
import { expect, type Page, test } from "@playwright/test";

const FLAGS = "flags=billing.grandfathered_pricing,agents.hosted_ai";
const SHOTS = process.env.OA_SHOTS;

/** The app scrolls inside its shell, so a tall viewport shows the whole page. */
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  const size = page.viewportSize() ?? { width: 1280, height: 900 };
  await page.setViewportSize({ width: size.width, height: 2600 });
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
  await page.setViewportSize(size);
};
const open = async (page: Page, hosted: string) => {
  await page.goto(`/settings/plan?hosted=1,${hosted}&${FLAGS}`);
  await expect(
    page.getByRole("heading", { name: "Current plan" }),
  ).toBeVisible();
};
const fits = async (page: Page, width: number) =>
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(width);

/** Each cohort and one or more lines only it shows. */
const COHORTS: [string, string | string[]][] = [
  [
    "price-legacy",
    "Renews Jan 1, 2027 at $1/month. Your rate is protected through Dec 31, 2027. We’ll notify you before it changes.",
  ],
  [
    "price-legacy-year",
    "Renews Jan 1, 2027 at $10/year. Your rate is protected through Dec 31, 2027. We’ll notify you before it changes.",
  ],
  [
    "price-notice",
    "Your next renewal on Feb 1, 2027 will be $5/month. Your current rate applies through Jan 31, 2027.",
  ],
  ["price-current", "Renews Jan 1, 2027 at $5/month."],
  [
    "price-committed-trial",
    "First charge Jan 15, 2027. Your rate is protected through Dec 31, 2027. We’ll notify you before it changes.",
  ],
  [
    "price-trial",
    "Free through Jan 14, 2027. Choose $5/month or $50/year at checkout to continue. Your free days stay intact.",
  ],
  [
    "price-trial-last-day",
    "Free through Dec 23, 2026. Choose $5/month or $50/year at checkout to continue. Your first payment is due at checkout.",
  ],
  ["price-paused", "Choose a plan below to restart Solo."],
  [
    "price-unavailable",
    "We couldn’t verify your rate. Check billing or try again.",
  ],
  ["price-unavailable,plan-read-hangs", "Verifying your recurring rate…"],
  [
    "price-cancel",
    [
      "$5/month (final cycle)",
      "Your plan ends on Jan 31, 2027. After that you can still read everything, but nothing new can be published or edited. To keep it, resume in Manage billing.",
    ],
  ],
  ["price-past-due", "$5/month"],
  ["price-team", "$10/creator/month, renews Jan 1, 2027"],
  ["price-team-trial", "Trial ends Jan 15, 2027. Everything in Team is on."],
  ["price-team-lapsed", "Your Team plan ended. Restart it to edit again."],
];

for (const width of [1280, 390] as const) {
  for (const theme of ["light", "dark"] as const) {
    test.describe(`${width}px ${theme}`, () => {
      test.beforeEach(async ({ page }) => {
        await page.clock.setFixedTime(new Date("2026-12-23T12:00:00Z"));
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 900,
        });
        await page.emulateMedia({
          colorScheme: theme,
          reducedMotion: "reduce",
        });
      });

      for (const [state, lines] of COHORTS) {
        test(state, async ({ page }) => {
          await open(page, state);
          for (const line of Array.isArray(lines) ? lines : [lines]) {
            await expect(page.getByText(line, { exact: true })).toBeVisible();
          }
          await expect(page.locator("[aria-busy=true]")).toHaveCount(0);
          await fits(page, width);
          await shot(
            page,
            `${state.replace(/.*hangs/, "price-verifying")}-${width}-${theme}`,
          );
        });
      }

      test("review, expiry and the yearly Team count", async ({ page }) => {
        await open(page, "price-legacy,quotes-expired");
        const dialog = page.getByRole("dialog");
        await page
          .getByRole("button", { name: "Review Solo $50/year" })
          .click();
        await expect(dialog.getByText("Solo · Yearly")).toBeVisible();
        await expect(dialog.getByText("$50 billed yearly")).toBeVisible();
        await shot(page, `dialog-solo-${width}-${theme}`);
        await dialog
          .getByRole("button", { name: "Continue to checkout" })
          .click();
        await expect(dialog.getByText("Offer expired")).toBeVisible();
        await shot(page, `dialog-expired-${width}-${theme}`);
        await dialog.getByRole("button", { name: "Refresh offer" }).click();
        await expect(dialog).toHaveCount(0);

        await page
          .getByRole("button", { name: "Review Team $100/creator/year" })
          .click();
        await dialog.getByLabel("Creators").fill("3");
        await expect(
          dialog.getByText("3 creators × $100 = $300 a year"),
        ).toBeVisible();
        await expect(dialog.getByText("$300 billed yearly")).toBeVisible();
        await shot(page, `dialog-team-year-${width}-${theme}`);
        await fits(page, width);
      });

      test("self-hosted has no plan and no price", async ({ page }) => {
        await page.goto(`/settings/plan?${FLAGS}`);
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
        await expect(page.getByRole("heading", { name: "Plans" })).toHaveCount(
          0,
        );
        await expect(
          page.getByRole("button", { name: /^Review / }),
        ).toHaveCount(0);
        await expect(page.getByText("Verified rate")).toHaveCount(0);
        await expect(page.getByText("Legacy rate")).toHaveCount(0);
        await shot(page, `selfhosted-${width}-${theme}`);
      });

      test("flag off keeps today's page", async ({ page }) => {
        await page.goto(
          "/settings/plan?hosted=1,price-legacy&flags=agents.hosted_ai",
        );
        await expect(page.getByTestId("plan-card-solo")).toBeVisible();
        await expect(
          page.getByRole("button", { name: /^Review / }),
        ).toHaveCount(0);
        await expect(page.getByText("Review your plan change")).toHaveCount(0);
        await expect(page.getByText("Verified rate")).toHaveCount(0);
        await expect(page.getByText("Legacy rate")).toHaveCount(0);
        await shot(page, `flagoff-${width}-${theme}`);
      });
    });
  }
}
