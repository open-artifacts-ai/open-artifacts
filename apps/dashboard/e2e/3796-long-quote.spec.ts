// #3796 review: a written weigh-in that is one unbroken 250-character link wraps
// inside the card, in full, with its author, at phone and desktop widths in both
// themes, under the green written decision and on an open card. The pre-v2
// cards: comments.ask_cards_v2 is GA, so the spec pins it off.
import { expect, test } from "@playwright/test";
import { openAsks } from "./3804-open";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const URL_ = `https://example.org/${"a".repeat(250)}`;
const OUT = process.env.DESIGN_SHOTS_DIR;

const cases = [
  {
    name: "decided",
    q: "Long link, weigher decided in own words: which pricing table?",
  },
  { name: "open", q: "Long link, open: which pricing table?" },
];

for (const w of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    for (const c of cases) {
      test(`a long written weigh-in wraps inside the ${c.name} card at ${w}px in ${theme}`, async ({
        page,
      }) => {
        await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
        await page.goto(
          `/a/${ID}?mock=deciders&viewers=1&longquote=1&flags=comments.ask_cards_v2=false`,
        );
        const panel = page.getByRole("complementary", { name: "Comments" });
        if (w < 600 || !(await panel.isVisible())) await openAsks(page);
        const folded = page.getByRole("button", {
          name: new RegExp(
            `^${c.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} .*Show$`,
          ),
        });
        const card = page
          .locator("[data-comment]")
          .filter({ has: page.getByText(c.q, { exact: true }) })
          .first();
        await expect(card.or(folded).first()).toBeVisible();
        if (await folded.first().isVisible()) await folded.first().click();
        await expect(card).toBeVisible();
        const row = card.locator("[data-own-words-row]");
        await expect(row).toHaveCount(1);
        const quote = row.locator("[data-own-words-text]");
        await expect(quote).toBeVisible();
        // The full quote and its author are there, none truncated.
        await expect(quote).toHaveText(URL_);
        await expect(row).toContainText("Priya Nair");
        const q = await quote.boundingBox();
        const cb = await card.boundingBox();
        if (!q || !cb) throw new Error("no boxes");
        expect(q.x + q.width).toBeLessThanOrEqual(cb.x + cb.width + 0.5);
        const rb = await row.boundingBox();
        if (!rb) throw new Error("no row box");
        expect(rb.x + rb.width).toBeLessThanOrEqual(cb.x + cb.width + 0.5);
        // The page itself does not scroll sideways.
        expect(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth,
          ),
        ).toBe(true);
        if (c.name === "decided") {
          const fold = card.locator("[data-unpicked]");
          await fold.locator("summary").click();
          await expect(fold.locator("li")).toHaveCount(2);
          const labels = (await fold.locator("li").allInnerTexts()).join("|");
          expect(labels).toContain("three columns");
          expect(labels).toContain("two columns");
          expect(await fold.locator("[data-own-words-row]").count()).toBe(0);
          // The decider's own written text box stays inside the card.
          const own = await card.locator("[data-own-decided]").boundingBox();
          if (!own) throw new Error("no decided box");
          expect(own.x + own.width).toBeLessThanOrEqual(cb.x + cb.width + 0.5);
        }
        if (
          OUT &&
          ((w === 390 && theme === "dark") || (w === 1280 && theme === "light"))
        ) {
          await card.screenshot({
            path: `${OUT}/long-quote-${c.name}-${w}-${theme}.png`,
          });
        }
        const after = await card.boundingBox();
        if (!after) throw new Error("no card box");
        expect(q.x + q.width).toBeLessThanOrEqual(after.x + after.width + 0.5);
      });
    }
  }
}

// #3796 review: a long display name wraps inside the card too. The author's
// right edge sits inside the card beside the quote's, the full name and the
// "weighed in" label are there, and a short name stays on one line with its face.
const NAME = "Maria Fernanda Alexandra Valentina de la Cruz Santiago";
const nameCases = [
  {
    name: "decided, own words",
    q: "Long name, weigher decided in own words: which pricing table?",
    decided: true,
    typed: true,
  },
  {
    name: "open, own words",
    q: "Long name, open: which pricing table?",
    decided: false,
    typed: true,
  },
  {
    name: "decided, option pick",
    q: "Long name, picked an option, decided: which pricing table?",
    decided: true,
    typed: false,
  },
  {
    name: "open, option pick",
    q: "Long name, picked an option, open: which pricing table?",
    decided: false,
    typed: false,
  },
];

for (const w of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    for (const c of nameCases) {
      test(`a long author name stays inside the ${c.name} card at ${w}px in ${theme}`, async ({
        page,
      }) => {
        await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
        await page.goto(
          `/a/${ID}?mock=deciders&viewers=1&longquote=1&flags=comments.ask_cards_v2=false`,
        );
        const panel = page.getByRole("complementary", { name: "Comments" });
        if (w < 600 || !(await panel.isVisible())) await openAsks(page);
        const folded = page.getByRole("button", {
          name: new RegExp(
            `^${c.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} .*Show$`,
          ),
        });
        const card = page
          .locator("[data-comment]")
          .filter({ has: page.getByText(c.q, { exact: true }) })
          .first();
        await expect(card.or(folded).first()).toBeVisible();
        if (await folded.first().isVisible()) await folded.first().click();
        await expect(card).toBeVisible();
        const author = card.locator("[data-weigh-names]").first();
        await expect(author).toBeVisible();
        await expect(author).toContainText(NAME);
        if (c.decided) await expect(author).toContainText("weighed in");
        if (c.typed) {
          await expect(
            card.locator("[data-own-words-row] [data-own-words-text]"),
          ).toContainText("Two columns");
        }
        const cb = await card.boundingBox();
        const ab = await author.boundingBox();
        if (!cb || !ab) throw new Error("no boxes");
        expect(ab.x + ab.width).toBeLessThanOrEqual(cb.x + cb.width + 0.5);
        expect(ab.x).toBeGreaterThanOrEqual(cb.x - 0.5);
        if (c.typed) {
          const qb = await card
            .locator("[data-own-words-row] [data-own-words-text]")
            .boundingBox();
          if (!qb) throw new Error("no quote box");
          expect(qb.x + qb.width).toBeLessThanOrEqual(cb.x + cb.width + 0.5);
        }
        expect(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth,
          ),
        ).toBe(true);
        if (
          OUT &&
          ((w === 390 && theme === "dark") || (w === 1280 && theme === "light"))
        ) {
          await author.scrollIntoViewIfNeeded();
          await page.screenshot({
            path: `${OUT}/long-name-${c.name.replace(/\W+/g, "-")}-${w}-${theme}.png`,
          });
        }
      });
    }
  }
}

test("a short author name sits on one line with its face", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(
    `/a/${ID}?mock=deciders&viewers=1&longquote=1&flags=comments.ask_cards_v2=false`,
  );
  await page.getByRole("button", { name: /asks? for you$/ }).click();
  const card = page
    .locator("[data-comment]")
    .filter({
      has: page.getByText("Long link, open: which pricing table?", {
        exact: true,
      }),
    })
    .first();
  const row = card.locator("[data-own-words-row]");
  const face = row
    .locator("[data-weigh-names]")
    .locator("xpath=preceding-sibling::*[1]");
  const name = row.locator("[data-weigh-names]");
  await expect(name).toHaveText("Priya Nair");
  const fb = await face.boundingBox();
  const nb = await name.boundingBox();
  if (!fb || !nb) throw new Error("no boxes");
  expect(nb.x).toBeGreaterThanOrEqual(fb.x + fb.width - 0.5);
  expect(nb.height).toBeLessThan(24);
});
