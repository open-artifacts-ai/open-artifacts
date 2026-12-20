import { R } from "@oa/shared";
import type { Page } from "@playwright/test";
import { APP, expect, test } from "./fixtures";
import { publishSlides } from "./publishSlides";

for (const width of [1280, 390])
  for (const colorScheme of ["light", "dark"] as const) {
    test(`Live slides ${width} ${colorScheme}`, async ({
      page,
      browser,
      member,
    }, info) => {
      const me = await (await page.request.get(APP + R.me)).json();
      expect(!!me.instance.hosted).toBe(process.env.OA_E2E_HOSTED === "1");
      const deck = await publishSlides(member, true);
      const path = `/a/${deck.id}`;
      const viewport = { width, height: 844 };
      async function shot(tab: Page, name: string) {
        expect(
          await tab.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
        await tab.screenshot({
          path: info.outputPath(`${width}-${colorScheme}-${name}.png`),
          animations: "disabled",
        });
      }
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme });
      await page.goto(path);
      await page.getByRole("button", { name: "Present", exact: true }).click();
      if (!me.flags["slides.live_present"]) {
        await expect(page.getByText(/Go live/)).toHaveCount(0);
        await page.goto(`${path}?live=1`);
        await expect(page.locator(".oa-slide-controls")).toBeVisible();
        await expect(page.locator(".live-stage")).toHaveCount(0);
        return;
      }
      await page.getByText(/Go live/).click();
      await expect(page.getByLabel("End live")).toBeEnabled();
      await shot(page, "present");
      const audience = await browser.newPage({
        baseURL: APP,
        viewport,
        colorScheme,
      });
      await audience.goto(path);
      await expect(audience.getByText(/is presenting live/)).toBeVisible();
      await expect(
        audience
          .frameLocator(".oa-vframe")
          .locator('.os-page:not([hidden]) [data-slide-id="cover"]'),
      ).toBeVisible();
      await shot(audience, "banner");
      await audience.getByText("Join live").click();
      await expect(audience).toHaveURL(`${APP + path}?live=1`);
      await expect(audience.getByText(/Following/)).toBeVisible();
      const slide = (id: string) =>
        audience
          .frameLocator('iframe[title="Live slides"]')
          .locator(`.os-page:not([hidden]) [data-slide-id="${id}"]`);
      await expect(slide("cover")).toBeVisible();
      await page.getByRole("button", { name: /Next/ }).click();
      await expect(slide("opportunity")).toBeVisible();
      await audience.mouse.move(100, 100);
      await shot(audience, "following");
      await audience.getByLabel("Previous slide").click();
      await expect(slide("cover")).toBeVisible();
      await expect(audience.getByText(/Following paused/)).toBeVisible();
      await shot(audience, "paused");
      await audience.getByText("Re-sync to presenter").click();
      await expect(slide("opportunity")).toBeVisible();
      const popup = page.waitForEvent("popup");
      await page.getByText("Presenter view").click();
      const remote = await popup;
      await remote.setViewportSize(viewport);
      await remote.emulateMedia({ colorScheme });
      await expect(remote.getByText("Take control here")).toBeEnabled();
      await shot(remote, "handoff");
      await remote.getByText("Take control here").click();
      await expect(remote.getByLabel("End live")).toBeEnabled();
      await expect(
        remote.getByText("Pause on the alignment metric."),
      ).toBeVisible();
      await shot(remote, "console");
      await remote.getByText("Speaker notes (editor only)").click();
      await expect(remote.locator("details")).not.toHaveAttribute("open", "");
      await remote.getByText("Blank", { exact: true }).click();
      await expect(audience.getByText("Screen blanked")).toBeVisible();
      await remote.getByText("Unblank").click();
      await remote.getByText("← Prev").click();
      await expect(slide("cover")).toBeVisible();
      await remote.getByText("Next →").click();
      await expect(slide("opportunity")).toBeVisible();
      await remote.getByLabel("End live").click();
      await expect(audience.getByText("Presentation ended")).toBeVisible();
      await audience.getByText("Browse slides").click();
      await expect(audience).toHaveURL(APP + path);
      await audience.close();
    });
  }
