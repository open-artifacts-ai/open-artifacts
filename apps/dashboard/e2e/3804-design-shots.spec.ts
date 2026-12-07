// #3804: pictured ask options match the "2 Ask options" tab of the Pictures in
// Comments mock (https://artifacts.leourbina.com/a/BCJa4QHB18JQVxCo v8).
// Shots only when DESIGN_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const OUT = process.env.DESIGN_SHOTS_DIR;
const HERO = "Which hero goes on the landing page?";

async function open(page: Page, width: number, theme: "light" | "dark") {
  await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
  await page.setViewportSize({ width, height: 1000 });
  await page.emulateMedia({ colorScheme: theme });
  await page.goto(`/a/${ID}?mock=asks&pictured=1`);
  await page.getByRole("button", { name: /asks? for you$/ }).click();
  // #4019: on desktop wide the toolbar keeps "N asks for you" alongside the open column's chip.
  await expect(page.locator("[data-asks-for-you]:visible")).toHaveCount(
    width >= 960 ? 2 : 1,
  );
}

const cards = (page: Page) =>
  page.locator("[data-comment]").filter({ hasText: HERO });

async function shot(card: ReturnType<Page["locator"]>, name: string) {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await card.screenshot({ path: `${OUT}/${name}.png` });
}

for (const width of [1280, 720, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`pictured options at ${width}px in ${theme}`, async ({ page }) => {
      await open(page, width, theme);
      const asked = cards(page)
        .filter({ hasNot: page.locator("[data-ask-not-picked]") })
        .first();
      const boxes = asked.locator("[data-option-box]");
      // Four options of the mock, plus the shipped "Something else…" row the mock does not draw.
      await expect(boxes).toHaveCount(5);
      // The picture sits inside the option's box, left of the letter and label, with a corner mark.
      for (const i of [0, 1, 2]) {
        const box = boxes.nth(i);
        const pic = box.locator("button[data-picture]");
        await expect(pic).toHaveCount(1);
        await expect(pic.locator("[data-picture-enlarge]")).toHaveText("⤢");
        const b = await box.boundingBox();
        const p = await pic.boundingBox();
        const t = await box.locator("[data-option]").boundingBox();
        expect(p && b && p.x >= b.x && p.x + p.width <= b.x + b.width).toBe(
          true,
        );
        expect(p && t && p.x + p.width <= t.x + 1).toBe(true);
      }
      // Boxes sit 7px apart, as in the mock.
      for (const i of [0, 1, 2]) {
        const a = await boxes.nth(i).boundingBox();
        const n = await boxes.nth(i + 1).boundingBox();
        expect(a && n && Math.round(n.y - (a.y + a.height))).toBe(7);
      }
      await expect(boxes.nth(0)).toContainText("A");
      await expect(boxes.nth(0)).toContainText("Split");
      await expect(boxes.nth(0)).toContainText("Recommended");
      await expect(boxes.nth(0)).toContainText(
        "Headline on the left, the artifact on the right.",
      );
      await expect(boxes.nth(3)).toContainText("D");
      await expect(boxes.nth(3)).toContainText("None of these, changes first");
      await expect(boxes.nth(3).locator("button[data-picture]")).toHaveCount(0);
      // The corner opens it full size and never picks.
      await boxes.nth(1).locator("button[data-picture]").click();
      await expect(page.locator("[data-lightbox]")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(asked.locator("[data-option=centred]")).toHaveAttribute(
        "aria-pressed",
        "false",
      );
      await expect(asked.locator("[data-ask-answer]")).toHaveCount(0);
      await shot(asked, `product-asked-${width}-${theme}`);

      // Answered: the pick keeps its picture and a tag; the rest fold to one line.
      const done = cards(page).filter({
        has: page.locator("[data-ask-not-picked]"),
      });
      await expect(done).toHaveCount(1);
      const kept = done.locator("[data-option-box]");
      await expect(kept).toHaveCount(1);
      await expect(kept.locator("button[data-picture]")).toHaveCount(1);
      await expect(kept).toContainText("✓ Your pick");
      await expect(done).not.toContainText("You weighed in");
      await expect(done).not.toContainText("You decided");
      await expect(done.locator("[data-ask-not-picked]")).toHaveText(
        "Not picked: B Centred · C Picture first · D None of these, changes first Show",
      );
      await expect(
        done.getByRole("button", { name: "Change my answer" }),
      ).toBeVisible();
      await expect(done).not.toContainText("You picked");
      await shot(done, `product-answered-${width}-${theme}`);

      // Show brings them back.
      // #3796: once decided there is no Something else row, so four boxes.
      await done.getByRole("button", { name: "Show other options" }).click();
      await expect(done.locator("[data-option-box]")).toHaveCount(4);
      await done
        .getByRole("button", { name: "Show other options" })
        .waitFor({ state: "detached" });

      // Change my answer reopens the options.
      await done.getByRole("button", { name: "Change my answer" }).click();
      await expect(cards(page).last().locator("[data-option-box]")).toHaveCount(
        5,
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
    });
  }
}

for (const width of [1280, 720, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`a picture that is gone at ${width}px in ${theme}`, async ({
      page,
    }) => {
      await open(page, width, theme);
      const asked = cards(page)
        .filter({ hasNot: page.locator("[data-ask-not-picked]") })
        .first();
      const first = asked.locator("[data-option-box]").first();
      await first.locator("button[data-picture] img").dispatchEvent("error");
      const gone = first.locator("[data-picture=gone]");
      await expect(gone).toHaveText("Picture not available");
      // A 92px 4:3 dashed tile with the text centred, as in the mock.
      const g = await gone.boundingBox();
      expect(g && Math.round(g.width)).toBe(92);
      expect(g && Math.round(g.height)).toBe(69);
      await expect(gone).toHaveCSS("border-top-style", "dashed");
      await expect(gone).toHaveCSS("text-align", "center");
      await expect(first).toContainText("Split");
      await shot(asked, `product-gone-${width}-${theme}`);
    });
  }
}
