// #3800: the faces under each bar of a 4+ person ask (mock 72J9 "2 Shapes",
// "One decides, with four or more weighing in"). Shots only when
// DESIGN_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const OUT = process.env.DESIGN_SHOTS_DIR;

for (const w of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`bars show who picked each option at ${w}px in ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.setViewportSize({ width: w, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(
        "/a/Cd5fGhJkLm6nPqRs?mock=deciders&flags=comments.ask_cards_v2",
      );
      await page.getByRole("button", { name: /asks? for you$/ }).click();
      const card = page
        .locator("[data-comment]")
        .filter({ hasText: "What do we call the weekly email?" });
      const faces = (id: string) =>
        card
          .locator("li")
          .filter({ has: page.locator(`[data-option="${id}"]`) })
          .locator("[data-option-faces] [data-avatar]");
      // The Changelog: three faces; Shipped: one; What's new: none, no row.
      await expect(faces("a")).toHaveCount(3);
      await expect(faces("b")).toHaveCount(1);
      await expect(
        card
          .locator("li")
          .filter({ has: page.locator('[data-option="c"]') })
          .locator("[data-option-faces]"),
      ).toHaveCount(0);
      // The mock's faces: 18px, 4px apart, 6px under the bar row, no overlap.
      const first = faces("a");
      const box = async (i: number) => (await first.nth(i).boundingBox())!;
      const [b0, b1] = [await box(0), await box(1)];
      expect(Math.round(b0.width)).toBe(18);
      expect(Math.round(b0.height)).toBe(18);
      expect(Math.round(b1.x - (b0.x + b0.width))).toBe(4);
      // The painted bar (not the bar-plus-count box): the reviewer measured 12.42 here before.
      const bar = card.locator("[data-option-meter]").first();
      const barBox = (await bar.boundingBox())!;
      expect(Math.round(b0.y - (barBox.y + barBox.height))).toBe(6);
      // Screen readers hear who picked each option (Codex's second finding on 2fcfe5c).
      await expect(
        card
          .locator("li")
          .filter({ has: page.locator('[data-option="b"]') })
          .locator("[data-option-faces] .sr-only"),
      ).toHaveText(/^Picked by \S+/);
      expect(
        (await card
          .locator("[data-option-faces] .sr-only")
          .first()
          .textContent()) ?? "",
      ).toMatch(/^Picked by .+, .+, .+$/);
      // Bar rows replace full option buttons; tally count sits in who-box and footer note sits below.
      await expect(card.locator("[data-option-barrow]")).toHaveCount(3);
      await expect(card.locator("[data-ask-bars-count]")).toHaveText(
        "4 of 5 weighed in",
      );
      await expect(card.locator("[data-ask-tally]")).toHaveText(
        /^The tally decides nothing\. .+ picks?\.$/,
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(w);
      if (OUT) {
        mkdirSync(OUT, { recursive: true });
        await card.screenshot({
          path: `${OUT}/product-bars-${w}-${theme}.png`,
        });
      }
    });
  }
}
