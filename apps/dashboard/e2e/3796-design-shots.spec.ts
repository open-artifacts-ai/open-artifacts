// #3796: "Something else…" is the decider's row. Mock 72J9 "Try it" rules: "Only
// the decider gets them. People weighing in already have replies." and tab
// "1 Decider", card "Sam sees: weighing in" (no Something else row).
// PNGs only when DESIGN_SHOTS_DIR is set. The pre-v2 cards: comments.ask_cards_v2
// is GA, so the spec pins it off.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { openAsks } from "./3804-open";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const OUT = process.env.DESIGN_SHOTS_DIR;
const shot = async (
  loc: { screenshot: (o: { path: string }) => Promise<unknown> },
  name: string,
) => {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await loc.screenshot({ path: `${OUT}/${name}.png` });
};

const question = "Which pricing table goes on the landing page?";

for (const w of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`weighing in has no Something else row at ${w}px in ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
      await page.goto(
        `/a/${ID}?mock=deciders&ownwords=1&flags=comments.ask_cards_v2=false`,
      );
      await page.getByRole("button", { name: /asks? for you$/ }).click();
      const card = page
        .locator("[data-comment]")
        .filter({ has: page.getByText(question, { exact: true }) });
      await expect(card.getByText(/decides; you can weigh in/)).toBeVisible();
      // Before weighing in: the asker's two options, no own-words row.
      await expect(card.locator("[data-option]")).toHaveCount(2);
      await expect(card.locator("[data-own-words]")).toHaveCount(0);
      await expect(card.getByText("Something else")).toHaveCount(0);
      await shot(card, `product-weighing-before-${w}-${theme}`);
      // After weighing in: still none, not even greyed.
      await card
        .getByRole("button", { name: /B\s*two columns/ })
        .first()
        .click();
      await expect(card.getByText("Your view is in")).toBeVisible();
      await expect(card.locator("[data-own-words]")).toHaveCount(0);
      await expect(card.getByText("Something else")).toHaveCount(0);
      await shot(card, `product-weighing-${w}-${theme}`);
      // Your own ask (you decide) keeps the row.
      const mine = page
        .locator("[data-comment]")
        .filter({ hasText: "Which hero image goes on the launch post?" });
      await expect(mine.locator("[data-option]").last()).toHaveText(
        "Something else…",
      );
      await shot(mine, `product-deciding-${w}-${theme}`);
    });
  }
}

// An unaddressed reader (role absent): Ada can read the page, Sam is the one asked.
// Mock 72J9 "Try it": only the decider gets the row; a reader gets none, not even disabled.
for (const w of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`an unaddressed reader gets no Something else row at ${w}px in ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
      await page.goto(
        `/a/${ID}?mock=deciders&ownwords=1&asks=1&flags=comments.ask_cards_v2=false`,
      );
      await openAsks(page);
      const card = page
        .locator("[data-comment]")
        .filter({ has: page.getByText("Ship the banner?", { exact: true }) });
      await expect(
        card.getByText("Only the people asked can answer."),
      ).toBeVisible();
      await expect(card.locator("[data-own-words]")).toHaveCount(0);
      await expect(card.getByText("Something else")).toHaveCount(0);
      await expect(card.locator("[data-option]")).toHaveCount(2);
      await shot(card, `product-reader-${w}-${theme}`);
    });
  }
}
