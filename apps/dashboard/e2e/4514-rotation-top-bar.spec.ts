// #4514: portrait -> landscape -> portrait must not leave the document scrolled
// (iOS traps an outer offset), which carries the viewer's top bar out of reach.
// Chromium has no iOS quirk, so the test makes the document scrollable (a tall
// absolutely positioned spacer; html/body are overflow:hidden but still scroll
// programmatically), traps an offset at each step, and fires the rotation
// events. No sleeps: it waits on the scroll offset and the bar itself.
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const FLAGS = {
  "flag on (viewer.top_nav_v2)": "viewer.top_nav_v2",
  "flag off (TitleBar)": "artifacts.inline_edit=false",
} as const;

const trap = (page: Page, y: number) =>
  page.evaluate((to) => {
    window.scrollTo(0, to);
  }, y);

const outer = (page: Page) =>
  page.evaluate(() => ({
    top: document.scrollingElement?.scrollTop ?? 0,
    left: document.scrollingElement?.scrollLeft ?? 0,
  }));

const rotationEvents = (page: Page) =>
  page.evaluate(() => {
    window.dispatchEvent(new Event("orientationchange"));
    window.dispatchEvent(new Event("resize"));
    window.visualViewport?.dispatchEvent(new Event("resize"));
  });

for (const [label, flags] of Object.entries(FLAGS)) {
  for (const theme of ["light", "dark"] as const) {
    test(`rotation keeps the top bar pinned and tappable, ${label}, ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(`/a/${ID}?mock=foryou&foryou=calm&flags=${flags}`);
      const bar = page.locator(
        label.startsWith("flag on") ? "[data-topnav-mobile]" : ".oa-vt",
      );
      const comments = bar.getByRole("button", { name: /^Comments/ });
      await expect(comments).toBeVisible();
      // A scrollable document, as on iOS after the viewport changed size.
      await page.evaluate(() => {
        const spacer = document.createElement("div");
        spacer.setAttribute("data-test-spacer", "");
        spacer.style.cssText =
          "position:absolute;top:0;left:0;width:1px;height:3000px;pointer-events:none";
        document.body.append(spacer);
      });

      // Portrait -> landscape, with an offset trapped on the way.
      await page.setViewportSize({ width: 844, height: 390 });
      await trap(page, 300);
      await rotationEvents(page);
      await expect.poll(() => outer(page)).toEqual({ top: 0, left: 0 });

      // Landscape -> portrait: the offset iOS leaves behind.
      await page.setViewportSize({ width: 390, height: 844 });
      await trap(page, 400);
      await rotationEvents(page);
      await expect.poll(() => outer(page)).toEqual({ top: 0, left: 0 });

      const top = await bar.evaluate((el) => el.getBoundingClientRect().top);
      expect(top).toBeGreaterThanOrEqual(0);
      await expect(bar).toBeInViewport({ ratio: 1 });
      // Tappable: the click's hit-test fails if the bar is off-screen or covered.
      await comments.click();
      await expect(comments).toHaveAttribute("aria-expanded", "true");
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    });
  }
}
