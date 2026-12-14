// open-artifacts-cloud#862 Slice 3: Settings > Plan & Invites and the Library
// invite strip at 1280px and 390px, light and dark (Design of Record
// zM5vcdAGCiDCTQP8 v1): every state draws with zero sideways overflow, and
// the email field is 16px on a phone. OA_SHOTS=<dir> saves a shot of each.
// No sleeps: locators only.
import { expect, type Page, test } from "@playwright/test";

const FLAG = "flags=billing.referral_invites";
const SHOTS = process.env.OA_SHOTS;

async function noOverflow(page: Page, width: number) {
  const m = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    clipped: Array.from(
      document.querySelectorAll<HTMLElement>(
        ".oa-ref-hero *, .oa-ref-list *, .oa-ref-strip *, .oa-ref-head *",
      ),
    ).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && (r.right > innerWidth + 0.5 || r.left < -0.5);
    }).length,
  }));
  expect(m.doc).toBeLessThanOrEqual(width);
  expect(m.clipped).toBe(0);
}

/** The app scrolls inside its shell, so a tall viewport shows the whole page. */
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  const width = page.viewportSize()?.width ?? 1280;
  await page.setViewportSize({ width, height: 2600 });
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

for (const width of [1280, 390] as const) {
  for (const theme of ["light", "dark"] as const) {
    test.describe(`${width}px ${theme}`, () => {
      test.beforeEach(async ({ page }) => {
        await page.clock.setFixedTime(new Date("2026-12-12T12:00:00Z"));
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 900,
        });
        await page.emulateMedia({ colorScheme: theme });
      });

      for (const state of [
        "referrals",
        "referrals-empty",
        "referrals-max",
        "referrals-down",
      ] as const) {
        test(`Plan & Invites: ${state}`, async ({ page }) => {
          await page.goto(`/settings/plan?hosted=1,${state}&${FLAG}`);
          const hero = page.locator(".oa-ref-hero");
          await expect(hero).toBeVisible();
          await expect(page.locator("[aria-busy=true]")).toHaveCount(0);
          if (state === "referrals-down")
            await expect(
              hero.getByRole("button", { name: "Try again" }),
            ).toBeVisible();
          else await expect(hero.locator(".oa-ref-dot")).toHaveCount(6);
          if (state === "referrals" || state === "referrals-empty") {
            const box = hero.getByRole("textbox", {
              name: "Friend email address",
            });
            await expect(box).toBeVisible();
            if (width === 390) {
              const size = await box.evaluate((el) =>
                Number.parseFloat(getComputedStyle(el).fontSize),
              );
              expect(size).toBeGreaterThanOrEqual(16);
            }
          }
          await noOverflow(page, width);
          await page.locator("#invites").scrollIntoViewIfNeeded();
          await shot(page, `plan-${state}-${width}-${theme}`);
        });
      }

      test("Library strip", async ({ page }) => {
        await page.goto(`/?hosted=1,referrals&${FLAG}`);
        const strip = page.locator(".oa-ref-strip");
        await expect(strip).toBeVisible();
        await expect(strip.locator(".oa-ref-dot")).toHaveCount(6);
        await expect(
          strip.getByRole("link", { name: "Manage" }),
        ).toHaveAttribute("href", "/settings/plan#invites");
        await noOverflow(page, width);
        await shot(page, `library-strip-${width}-${theme}`);
      });
    });
  }
}

test("flag off: no strip, and the tab keeps its name", async ({ page }) => {
  await page.goto("/settings/plan?hosted=1,referrals");
  await expect(
    page
      .getByRole("navigation", { name: "Settings sections" })
      .getByRole("link", { name: "Plan and billing" }),
  ).toBeVisible();
  await expect(page.locator(".oa-ref-hero")).toHaveCount(0);
});
