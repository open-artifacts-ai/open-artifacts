// #3797 audit: the decided (and open) ask card as each viewer sees it. PNGs and a text dump are written only when
// VIEWERS_DIR is set; the assertions are what no viewer may get.
import { appendFileSync, mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const OUT = process.env.VIEWERS_DIR;

type Card = { state: string; q: string };
type Viewer = { name: string; url: string; cards: Card[] };
const VIEWERS: Viewer[] = [
  {
    name: "decider",
    url: "mock=deciders&matrix=1&ownwords=1",
    cards: [
      { state: "open", q: "Which hero image goes on the launch post?" },
      { state: "decided", q: "Which footer goes on the docs?" },
    ],
  },
  {
    name: "weigher",
    url: "mock=deciders&matrix=1&ownwords=1",
    cards: [
      { state: "open", q: "Which pricing table goes on the landing page?" },
      { state: "decided", q: "Which plan card is shown first?" },
      { state: "decided-ownwords", q: "Which tagline goes on the page?" },
    ],
  },
  {
    name: "reader",
    url: "mock=deciders&matrix=1&ownwords=1",
    cards: [
      { state: "open", q: "Which logo goes on the docs?" },
      { state: "decided", q: "Which badge goes on the docs?" },
    ],
  },
  {
    name: "asker",
    url: "mock=deciders&matrix=1&ownwords=1",
    cards: [
      { state: "open", q: "Monthly or yearly shown first?" },
      { state: "decided", q: "Monthly or yearly on the invoice?" },
    ],
  },
  {
    name: "askerdecider",
    url: "mock=deciders&matrix=1&ownwords=1",
    cards: [
      { state: "open", q: "Which sidebar order?" },
      { state: "decided", q: "Which sidebar icon set?" },
    ],
  },
  {
    name: "guest",
    url: "mock=deciders&matrix=1&ownwords=1&role=guest",
    cards: [
      { state: "open", q: "Which pricing table goes on the landing page?" },
      { state: "decided", q: "Which plan card is shown first?" },
      { state: "open-reader", q: "Which logo goes on the docs?" },
      { state: "decided-reader", q: "Which badge goes on the docs?" },
    ],
  },
  {
    name: "signedout",
    url: "mock=signed-out&matrix=1&ownwords=1",
    cards: [
      { state: "open", q: "Which logo goes on the docs?" },
      { state: "decided", q: "Which badge goes on the docs?" },
      { state: "decided-weigher", q: "Which plan card is shown first?" },
    ],
  },
];

async function open(page: Page, url: string, w: number) {
  await page.goto(`/a/${ID}?${url}`);
  await page.getByRole("button", { name: /^Comments/ }).click();
  void w;
}

test.use({ timezoneId: "UTC" });

for (const w of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    for (const v of VIEWERS) {
      test(`${v.name} ${w} ${theme}`, async ({ page }) => {
        await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: w, height: 1800 });
        await open(page, v.url, w);
        if (OUT) mkdirSync(OUT, { recursive: true });
        for (const c of v.cards) {
          const card = page
            .locator("[data-comment]")
            .filter({ hasText: c.q })
            .first();
          await card.waitFor();
          const decided = c.state.startsWith("decided");
          if (decided) {
            await expect(card.locator("[data-ask-from]")).toContainText(
              "asked",
            );
          }
          // no viewer of a decided card gets the old surfaces
          if (decided) {
            await expect(card.locator("[data-ask-decided]")).toHaveCount(0);
            await expect(
              card.getByText("Reply to ask for a change"),
            ).toHaveCount(0);
            await expect(card.getByText(/weigh in$/)).toHaveCount(0);
            await expect(card.getByText(/Something else/)).toHaveCount(0);
          }
          const buttons = await card
            .locator("button")
            .evaluateAll((bs) =>
              bs.map(
                (b) =>
                  `${(b.textContent ?? "").trim().replace(/\s+/g, " ")}${(b as HTMLButtonElement).disabled ? " [disabled]" : ""}`,
              ),
            );
          const text = (await card.innerText()).replace(/\s*\n\s*/g, " | ");
          if (OUT && w === 1280 && theme === "light")
            appendFileSync(
              `${OUT}/dump.txt`,
              `${v.name} ${c.state}\n  text: ${text}\n  buttons: ${JSON.stringify(buttons)}\n`,
            );
          if (OUT)
            await page
              .locator("[data-thread]")
              .filter({ has: card })
              .first()
              .screenshot({
                path: `${OUT}/product-${v.name}-${c.state}-${w}-${theme}.png`,
              });
        }
      });
    }
  }
}

// The decider decides live on the open card, then adds to the answer.
for (const w of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`decider live ${w} ${theme}`, async ({ page }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: w, height: 1800 });
      await open(page, "mock=deciders&matrix=1&ownwords=1", w);
      const q = "Which hero image goes on the launch post?";
      const card = page
        .locator("[data-comment]")
        .filter({ hasText: q })
        .first();
      const thread = page
        .locator("[data-thread]")
        .filter({ has: card })
        .first();
      const shot = async (n: string) => {
        if (OUT)
          await thread.screenshot({
            path: `${OUT}/product-decider-live-${n}-${w}-${theme}.png`,
          });
      };
      await card.locator("[data-option]").first().click();
      await expect(card.locator("[data-ask-from]")).toContainText("asked");
      await expect(card.locator("[data-decided-tag]")).toHaveCount(1);
      if (OUT && w === 1280 && theme === "light")
        appendFileSync(
          `${OUT}/dump.txt`,
          `decider live-picked\n  text: ${(await card.innerText()).replace(/\s*\n\s*/g, " | ")}\n`,
        );
      await shot("picked");
      // own words on another open decider card
      const q2 = "What do we call the weekly email?";
      const c2 = page.locator("[data-comment]").filter({ hasText: q2 }).first();
      const t2 = page.locator("[data-thread]").filter({ has: c2 }).first();
      await c2.getByRole("button", { name: "Something else…" }).click();
      await c2.getByPlaceholder(/./).fill("Weekly Wrap");
      await c2.getByRole("button", { name: "Send", exact: true }).click();
      await expect(c2.locator("[data-own-decided]")).toBeVisible();
      await expect(c2.getByRole("button", { name: "Change" })).toBeVisible();
      if (OUT && w === 1280 && theme === "light")
        appendFileSync(
          `${OUT}/dump.txt`,
          `decider live-ownwords\n  text: ${(await c2.innerText()).replace(/\s*\n\s*/g, " | ")}\n`,
        );
      if (OUT)
        await t2.screenshot({
          path: `${OUT}/product-decider-live-ownwords-${w}-${theme}.png`,
        });
    });
  }
}
