// #3796 review: a written weigh-in that is one unbroken 250-character link wraps
// inside the card, in full, with its author, at phone and desktop widths in both
// themes, under the green written decision and on an open card.
import { expect, test } from "@playwright/test";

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
        await page.goto(`/a/${ID}?mock=deciders&viewers=1&longquote=1`);
        const panel = page.getByRole("complementary", { name: "Comments" });
        if (w < 600)
          await page.getByRole("button", { name: /asks? for you$/ }).click();
        else if (!(await panel.isVisible()))
          await page.getByRole("button", { name: /^Comments/ }).click();
        const folded = page.getByRole("button", {
          name: new RegExp(
            `^${c.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} .*Show$`,
          ),
        });
        if (await folded.count()) await folded.first().click();
        const card = page
          .locator("[data-comment]")
          .filter({ has: page.getByText(c.q, { exact: true }) })
          .first();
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
