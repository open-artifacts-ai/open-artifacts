// #3801: the chosen-decider card against 72J9 "Try it", case "The agent asks a
// teammate". Shots only when DESIGN_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { openAsks } from "./3801-open";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const OUT = process.env.DESIGN_SHOTS_DIR;

const STATES = [
  {
    name: "own-agent-chose",
    q: "Monthly or yearly shown first?",
    chose: "Your Claude asked Sam Rivera to decide",
    reason: "Sam owns pricing.",
    takeBack: true,
  },
  {
    name: "other-agent-chose",
    q: "Monthly or yearly on the annual plan page?",
    chose: "Maya's Claude asked Sam Rivera to decide",
    reason: "Maya said Sam owns pricing.",
    takeBack: false,
  },
  {
    name: "decider-chosen",
    q: "Monthly or yearly on the pricing table?",
    chose: "Maya's Claude asked you to decide",
    reason: "Maya said you own pricing.",
    takeBack: false,
    decider: true,
  },
];

for (const w of [1280, 720, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`${w} ${theme}: who chose the decider`, async ({ page }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
      await page.goto(`/a/${ID}?mock=deciders&flags=comments.ask_cards_v2`);
      await openAsks(page);
      for (const s of STATES) {
        const card = page
          .locator("[data-comment]")
          .filter({ has: page.getByText(s.q, { exact: true }) });
        await card.scrollIntoViewIfNeeded();
        // One who-decides line (the mock): the chosen line replaces "<name> decides".
        await expect(card.locator("[data-ask-decider]")).not.toContainText(
          /decides/,
        );
        await expect(
          card.locator("[data-ask-chosen] > span").last(),
        ).toHaveText(s.chose);
        // The decider's name is bold, as the mock draws it.
        await expect(card.locator("[data-ask-chosen] b")).toHaveText(
          s.decider ? "you" : "Sam Rivera",
        );
        // One row: the face and the text share a line.
        const [face, text] = await Promise.all([
          card
            .locator("[data-ask-chosen] > :first-child")
            .evaluate((e) => e.getBoundingClientRect().toJSON()),
          card
            .locator("[data-ask-chosen] > span")
            .last()
            .evaluate((e) => e.getBoundingClientRect().toJSON()),
        ]);
        expect(face.top).toBeGreaterThanOrEqual(text.top - 1);
        expect(face.bottom).toBeLessThanOrEqual(text.bottom + 1);
        expect(face.right).toBeLessThanOrEqual(text.left + 1);
        // Order in the box: the one who-decides line, then who weighs in.
        const rows = await card
          .locator("[data-ask-decider] > span")
          .evaluateAll((els) =>
            els.map((e) =>
              e.hasAttribute("data-ask-chosen")
                ? "chosen"
                : e.hasAttribute("data-ask-weighers")
                  ? "weighers"
                  : "decides",
            ),
          );
        expect(rows.filter((r) => r !== "weighers")).toEqual(["chosen"]);
        // #3801/#3869: chosenReason sits directly beneath the who-decides box.
        const reason = card.locator("[data-ask-chosen-reason]");
        await expect(reason).toHaveText(s.reason);
        const [boxBottom, reasonTop] = await Promise.all([
          card
            .locator("[data-ask-decider]")
            .evaluate((e) => e.getBoundingClientRect().bottom),
          reason.evaluate((e) => e.getBoundingClientRect().top),
        ]);
        expect(reasonTop).toBeGreaterThanOrEqual(boxBottom);
        // "I'll decide this" is a quiet link AFTER the options, never above.
        const link = card.getByRole("button", { name: "I'll decide this" });
        if (s.takeBack) {
          await expect(link).toBeVisible();
          // Mock .link: the accent text color, underlined.
          await expect(link).toHaveCSS("text-decoration-line", "underline");
          const [linkColor, bodyColor] = await Promise.all([
            link.evaluate((e) => getComputedStyle(e).color),
            card.evaluate((e) => getComputedStyle(e).color),
          ]);
          expect(linkColor).not.toBe(bodyColor);
          const [optBottom, linkTop] = await Promise.all([
            card
              .locator("[data-option]")
              .last()
              .evaluate((e) => e.getBoundingClientRect().bottom),
            link.evaluate((e) => e.getBoundingClientRect().top),
          ]);
          expect(linkTop).toBeGreaterThan(optBottom);
          // Two-step confirm (#3795): quiet "Weigh in" button sits beside "I'll decide this" in the footer.
          await expect(
            card.getByRole("button", { name: "Weigh in", exact: true }),
          ).toBeDisabled();
        } else {
          await expect(link).toHaveCount(0);
        }
        if (OUT) {
          mkdirSync(OUT, { recursive: true });
          await card.screenshot({
            path: `${OUT}/product-${s.name}-${w}-${theme}.png`,
          });
        }
      }
    });
  }
}
