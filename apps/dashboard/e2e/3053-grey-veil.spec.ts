import { expect, type Page, test } from "@playwright/test";

// #3053: a full-viewport dimmed layer must never stay over the header, the page
// and the panel once nothing is open on top of the page.
const hosted = process.env.HOSTED === "1" ? "&hosted=1" : "";
const url = (search = "") =>
  `/a/Cd5fGhJkLm6nPqRs?mock=agents&asks=1&pageagent=own${hosted}${search}`;

/** Every visible element that covers the viewport with a see-through fill. */
const veils = (page: Page) =>
  page.evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>("body *")) {
      const cs = getComputedStyle(el);
      if (cs.position !== "fixed" && cs.position !== "absolute") continue;
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      const r = el.getBoundingClientRect();
      if (r.width < innerWidth * 0.9 || r.height < innerHeight * 0.9) continue;
      const m = cs.backgroundColor.match(/[\d.]+/g) ?? [];
      const alpha = m.length > 3 ? Number(m[3]) : 1;
      if (cs.backgroundColor !== "rgba(0, 0, 0, 0)" && alpha > 0 && alpha < 1)
        out.push(`${el.tagName} ${cs.backgroundColor}`);
    }
    return out;
  });
const scrims = (page: Page) => page.locator("[data-sheet-backdrop]");
const opener = (page: Page) =>
  page.getByRole("button", { name: /^Comments/ }).first();
const sheet = (page: Page) => page.locator("[data-flat-shelf]");

for (const scheme of ["light", "dark"] as const) {
  test.describe(`phone 390px, ${scheme}`, () => {
    test.use({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      colorScheme: scheme,
    });

    const closers: Record<string, (page: Page) => Promise<unknown>> = {
      "the Close button": (page) =>
        sheet(page).getByRole("button", { name: "Close panel" }).tap(),
      "a press on the backdrop": (page) =>
        scrims(page).tap({ position: { x: 70, y: 30 } }),
      Escape: (page) => page.keyboard.press("Escape"),
    };
    for (const [how, close] of Object.entries(closers)) {
      test(`closing the sheet with ${how} leaves no veil`, async ({ page }) => {
        await page.goto(url());
        await opener(page).tap();
        await expect(scrims(page)).toHaveCount(1);
        await expect.poll(() => veils(page)).toHaveLength(1);
        await close(page);
        await expect(sheet(page)).toHaveCount(0);
        await expect(scrims(page)).toHaveCount(0);
        await expect.poll(() => veils(page)).toEqual([]);
        await expect(page).toHaveURL(/panel=closed&tab=comments/);
      });
    }

    test("going Back out of the open sheet leaves no veil", async ({
      page,
    }) => {
      await page.goto(url("&panel=closed&tab=comments"));
      await page.goto(url("&panel=open&tab=comments"));
      await expect(scrims(page)).toHaveCount(1);
      await page.goBack();
      await expect(page).toHaveURL(/panel=closed&tab=comments/);
      await expect(sheet(page)).toHaveCount(0);
      await expect(scrims(page)).toHaveCount(0);
      await expect.poll(() => veils(page)).toEqual([]);
    });

    test("opening the closed address directly draws no veil, and neither does a reload", async ({
      page,
    }) => {
      await page.goto(url("&panel=closed&tab=comments"));
      await expect(opener(page)).toBeVisible();
      await expect(scrims(page)).toHaveCount(0);
      await expect.poll(() => veils(page)).toEqual([]);
      await page.reload();
      await expect(opener(page)).toBeVisible();
      await expect(scrims(page)).toHaveCount(0);
      await expect.poll(() => veils(page)).toEqual([]);
    });

    test("growing past the phone width takes the backdrop with the sheet, never to return alone", async ({
      page,
    }) => {
      await page.goto(url());
      await opener(page).tap();
      await expect(scrims(page)).toHaveCount(1);
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(scrims(page)).toHaveCount(0);
      await expect.poll(() => veils(page)).toEqual([]);
      await page.setViewportSize({ width: 390, height: 844 });
      // The panel is still open in the address, so the sheet and its backdrop
      // come back together; closing it removes both.
      await expect(sheet(page)).toHaveCount(1);
      await expect(scrims(page)).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(sheet(page)).toHaveCount(0);
      await expect(scrims(page)).toHaveCount(0);
      await expect.poll(() => veils(page)).toEqual([]);
    });
  });

  test.describe(`desktop 1280px, ${scheme}`, () => {
    test.use({ viewport: { width: 1280, height: 800 }, colorScheme: scheme });

    test("the Comments panel opens and closes with no backdrop at any step", async ({
      page,
    }) => {
      await page.goto(url());
      await expect(scrims(page)).toHaveCount(0);
      await opener(page).click();
      await expect(sheet(page)).toBeVisible();
      await expect(scrims(page)).toHaveCount(0);
      await expect.poll(() => veils(page)).toEqual([]);
      await sheet(page).getByRole("button", { name: "Close panel" }).click();
      await expect(sheet(page)).toHaveCount(0);
      await expect(page).toHaveURL(/panel=closed&tab=comments/);
      await expect(scrims(page)).toHaveCount(0);
      await expect.poll(() => veils(page)).toEqual([]);
    });

    test("shrinking to a phone with the panel closed draws no veil", async ({
      page,
    }) => {
      await page.goto(url("&panel=closed&tab=comments"));
      await expect(opener(page)).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(scrims(page)).toHaveCount(0);
      await expect.poll(() => veils(page)).toEqual([]);
    });
  });
}
