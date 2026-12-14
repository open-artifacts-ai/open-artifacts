// #4589: under viewer.top_nav_v2 the 390px phone bar's title renames on tap.
// Idle and editing, the bar never overflows, the tap target is 32px tall, and
// the input stays >= 16px so iOS does not zoom. No sleeps: locators only.
import { devices, expect, type Page, test } from "@playwright/test";

const { defaultBrowserType: _bt, ...IPHONE } = devices["iPhone 14"];
const ID = "Cd5fGhJkLm6nPqRs"; // Landing page, owned by the mock user
const URL = `/a/${ID}?mock=foryou&foryou=calm&flags=viewer.top_nav_v2`;
const SHOTS = process.env.RENAME_SHOTS_DIR;

async function measure(page: Page) {
  return page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>("[data-topnav-mobile]");
    if (!bar) throw new Error("no mobile bar");
    const clipped = Array.from(
      bar.querySelectorAll<HTMLElement>("button, h1, input"),
    ).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && (r.right > innerWidth + 0.5 || r.left < -0.5);
    }).length;
    return {
      doc: document.documentElement.scrollWidth,
      barScroll: bar.scrollWidth,
      barClient: bar.clientWidth,
      right: bar.getBoundingClientRect().right,
      clipped,
    };
  });
}

async function expectNoOverflow(page: Page) {
  const m = await measure(page);
  expect(m.doc).toBeLessThanOrEqual(390);
  expect(m.barScroll).toBeLessThanOrEqual(m.barClient);
  expect(m.right).toBeLessThanOrEqual(390);
  expect(m.clipped).toBe(0);
}

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`390px ${colorScheme}`, () => {
    test.use({ ...IPHONE, colorScheme });

    test("tapping the title renames it in the phone bar", async ({ page }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.goto(URL);
      const bar = page.locator("[data-topnav-mobile]");
      const title = bar.locator("h1").first();
      await expect(title).toHaveText("Landing page");
      if (SHOTS)
        await bar.screenshot({ path: `${SHOTS}/idle-${colorScheme}.png` });

      const button = bar.getByRole("button", { name: "Landing page" });
      await expect(button).toBeVisible();
      const box = await button.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(32);
      await expectNoOverflow(page);

      await button.tap();
      const input = bar.getByRole("textbox", { name: "Title" });
      await expect(input).toBeFocused();
      const font = await input.evaluate((el) =>
        Number.parseFloat(getComputedStyle(el).fontSize),
      );
      expect(font).toBeGreaterThanOrEqual(16);
      await expectNoOverflow(page);
      await input.fill(
        "A very long launch page title that runs past the phone bar",
      );
      await expectNoOverflow(page);
      if (SHOTS)
        await bar.screenshot({ path: `${SHOTS}/editing-${colorScheme}.png` });

      await input.press("Enter");
      await expect(
        bar.getByRole("button", {
          name: "A very long launch page title that runs past the phone bar",
        }),
      ).toBeFocused();
      await expectNoOverflow(page);
      if (SHOTS)
        await bar.screenshot({ path: `${SHOTS}/renamed-${colorScheme}.png` });
    });
  });
}
