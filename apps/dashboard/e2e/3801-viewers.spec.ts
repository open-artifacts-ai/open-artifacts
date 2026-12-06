// #3801 viewer matrix: every viewer x state of the chosen-decider card.
// Shots and facts only when DESIGN_SHOTS_DIR is set.
import { appendFileSync, mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { openAsks } from "./3801-open";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const OUT = process.env.DESIGN_SHOTS_DIR;

const D = "mock=deciders&flags=comments.ask_cards_v2";
const CASES = [
  // [viewer, state, question, query]
  ["asker-chosen", "open", "Monthly or yearly shown first?", D],
  ["asker-chosen", "decided", "Yearly or monthly on the checkout page?", D],
  ["decider-chosen", "open", "Monthly or yearly on the pricing table?", D],
  ["decider-chosen", "decided", "Monthly or yearly on the invoice?", D],
  ["weigher-chosen", "open", "Monthly or yearly on the annual plan page?", D],
  ["weigher-chosen", "decided", "Monthly or yearly in the footer?", D],
  ["reader-chosen", "open", "Monthly or yearly on the enterprise page?", D],
  ["reader-chosen", "decided", "Monthly or yearly on the blog?", D],
  ["asker-default", "open", "Which sidebar goes in the app?", D],
  ["asker-default", "decided", "Which sidebar goes in the mobile app?", D],
  ["reader-default", "open", "Which sidebar goes in the docs?", D],
  [
    "signedout-chosen",
    "open",
    "Monthly or yearly on the enterprise page?",
    "mock=signed-out&deciders=1",
  ],
  [
    "signedout-chosen",
    "decided",
    "Monthly or yearly on the blog?",
    "mock=signed-out&deciders=1",
  ],
  [
    "guest-chosen",
    "open",
    "Monthly or yearly on the enterprise page?",
    "mock=deciders&role=guest&flags=comments.ask_cards_v2",
  ],
  [
    "guest-chosen",
    "decided",
    "Monthly or yearly on the blog?",
    "mock=deciders&role=guest&flags=comments.ask_cards_v2",
  ],
] as const;

for (const w of [1280, 720, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`${w} ${theme}: viewer matrix`, async ({ page }) => {
      test.setTimeout(180000);
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
      let last = "";
      for (const [viewer, state, q, query] of CASES) {
        if (last !== query) {
          await page.goto(`/a/${ID}?${query}`);
          await openAsks(page);
          last = query;
        }
        const card = page.locator("[data-comment]").filter({ hasText: q });
        await card.first().waitFor({ timeout: 20000 });
        await card.first().scrollIntoViewIfNeeded();
        const snap = async (st: string) => {
          const f = await card.first().evaluate((el) => ({
            who: (el.querySelector("[data-ask-decider]") as HTMLElement | null)
              ?.innerText,
            buttons: [...el.querySelectorAll("button")].map(
              (b) =>
                `${b.innerText.trim()}${(b as HTMLButtonElement).disabled ? " [disabled]" : ""}`,
            ),
            text: (el as HTMLElement).innerText,
          }));
          if (OUT) {
            mkdirSync(OUT, { recursive: true });
            appendFileSync(
              `${OUT}/facts.jsonl`,
              `${JSON.stringify({ viewer, state: st, w, theme, ...f })}\n`,
            );
            await card.first().screenshot({
              path: `${OUT}/product-${viewer}-${st}-${w}-${theme}.png`,
            });
          }
        };
        await snap(state);
        if (state === "decided") {
          const fold = card.first().locator("[data-ask-decided]");
          if (viewer === "signedout-chosen") {
            await expect(fold).toBeVisible();
            await fold.click();
            await expect(card.first().locator("[data-ask]")).toBeVisible();
          } else {
            await expect(fold).toHaveCount(0);
          }
          if (/^(asker|decider|weigher|reader)-chosen$/.test(viewer)) {
            // #3801: the who-asked-whom line stays on a decided card.
            await expect(
              card.first().locator("[data-ask-chosen]"),
            ).toContainText(/asked.*to decide/);
            await expect(
              card.first().getByRole("button", { name: "I'll decide this" }),
            ).toHaveCount(0);
          }
          await snap("decided-expanded");
        }
      }
    });
  }
}

// Interactions per viewer, and a named non-Claude agent. Facts only when DESIGN_SHOTS_DIR is set.
test("viewer interactions and a Codex asker", async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/a/${ID}?${D}`);
  await openAsks(page);
  const rec: Record<string, unknown> = {};
  const card = (q: string) =>
    page.locator("[data-comment]").filter({ hasText: q }).first();
  const codex = card("Monthly or yearly on the team page?");
  await codex.waitFor({ timeout: 20000 });
  rec.codexAsker = await codex
    .locator("[data-ask-chosen]")
    .innerText()
    .catch(() => null);
  // Weigher: click an option, then look for a take-back.
  const weigher = card("Monthly or yearly on the annual plan page?");
  await weigher.getByText("Yearly first").first().click();
  rec.weigherAfterClick = await weigher.evaluate((el) =>
    [...el.querySelectorAll("button")].map((b) => b.innerText.trim()),
  );
  // Decider: open Something else, type.
  const dec = card("Monthly or yearly on the pricing table?");
  await dec.getByRole("button", { name: /Something else/ }).click();
  rec.deciderOther = await dec.evaluate((el) => ({
    fields: el.querySelectorAll("textarea,input").length,
    buttons: [...el.querySelectorAll("button")].map((b) => b.innerText.trim()),
  }));
  // Asker: take it back.
  const asker = card("Monthly or yearly shown first?");
  await expect(asker.locator("[data-ask-chosen-reason]")).toHaveText(
    "Sam owns pricing.",
  );
  await asker.getByRole("button", { name: "I'll decide this" }).click();
  await expect(asker.locator("[data-ask-chosen]")).toHaveCount(0);
  await expect(asker.locator("[data-ask-chosen-reason]")).toHaveCount(0);
  rec.askerAfterTakeBack = await asker.evaluate((el) => ({
    who: (el.querySelector("[data-ask-decider]") as HTMLElement | null)
      ?.innerText,
    chosen: (el.querySelector("[data-ask-chosen]") as HTMLElement | null)
      ?.innerText,
    buttons: [...el.querySelectorAll("button")].map((b) => b.innerText.trim()),
  }));
  if (OUT) {
    mkdirSync(OUT, { recursive: true });
    appendFileSync(
      `${OUT}/interactions.json`,
      `${JSON.stringify(rec, null, 1)}\n`,
    );
  }
  expect(rec.codexAsker).toMatch(/Your Codex asked\s+Sam/);
  // Take it back: the card now says you decide, with no who-chose line.
  await expect(asker.locator("[data-ask-decider]")).not.toContainText(/asked/);
  await expect(
    asker.getByRole("button", { name: "I'll decide this" }),
  ).toHaveCount(0);
  // An unlinked Codex (no product) and an unknown agent, each named from its own identity.
  await expect(
    card("Monthly or yearly on the settings page?").locator(
      "[data-ask-chosen]",
    ),
  ).toContainText(/Your Codex asked\s+Sam/);
  await expect(
    card("Monthly or yearly on the status page?").locator("[data-ask-chosen]"),
  ).toContainText(/Your agent asked\s+Sam/);
});
