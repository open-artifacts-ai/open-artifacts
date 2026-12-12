// #4525: before/after shots of the left rail's icons. Writes PNGs only when
// DESIGN_SHOTS_DIR is set; DESIGN_SHOTS_PREFIX names the set ("before"/"after").
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const OUT = process.env.DESIGN_SHOTS_DIR;
const PREFIX = process.env.DESIGN_SHOTS_PREFIX ?? "after";

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`rail icons at ${width}px in ${theme}`, async ({ browser }) => {
      const ctx = await browser.newContext({
        viewport: { width, height: 900 },
        deviceScaleFactor: width === 1280 ? 2 : 3,
        colorScheme: theme,
      });
      const page = await ctx.newPage();
      await page.goto(
        "/?mock=bus&flags=memory.enabled=true,folders.enabled=true",
      );
      if (width < 600) {
        await page
          .getByRole("button", { name: /Toggle navigation|Open menu/ })
          .click();
      }
      await expect(
        page.getByRole("link", { name: "Inbox" }).first(),
      ).toBeVisible();
      if (OUT) {
        mkdirSync(OUT, { recursive: true });
        const target = page.locator('[data-sidebar="sidebar"]').first();
        // The mobile drawer slides in: shoot once it has settled at the edge.
        if (width < 600) {
          await expect
            .poll(async () => Math.round((await target.boundingBox())?.x ?? -1))
            .toBe(0);
        }
        await target.screenshot({
          path: `${OUT}/${PREFIX}-${width}-${theme}.png`,
        });
      }
      await ctx.close();
    });
  }
}
