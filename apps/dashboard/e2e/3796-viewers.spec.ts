// #3796 viewer matrix: "Something else…" is the decider's row only. Shoots every viewer x
// state at 1280 and 390, light and dark. PNGs only when DESIGN_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const OUT = process.env.DESIGN_SHOTS_DIR;

type Row = {
  viewer: string;
  state: string;
  q: string;
  query: string;
  // Whether the card offers the row: the decider keeps it after a pick (to change it); an own-words decision is not an offer.
  offer: boolean;
};
const DEC = "mock=deciders&viewers=1&ownwords=1";
const rows: Row[] = [
  {
    viewer: "decider",
    state: "open",
    q: "Which hero image goes on the launch post?",
    query: DEC,
    offer: true,
  },
  {
    viewer: "decider",
    state: "decided",
    q: "Decider decided: which hero image?",
    query: DEC,
    offer: false,
  },
  {
    viewer: "decider",
    state: "decided-ownwords",
    q: "Decider decided in own words: which hero image?",
    query: DEC,
    offer: false,
  },
  {
    viewer: "weigher",
    state: "open",
    q: "Which pricing table goes on the landing page?",
    query: DEC,
    offer: false,
  },
  {
    viewer: "weigher",
    state: "decided",
    q: "Which plan card is shown first?",
    query: DEC,
    offer: false,
  },
  {
    viewer: "weigher",
    state: "decided-ownwords",
    q: "Weigher decided in own words: which pricing table?",
    query: DEC,
    offer: false,
  },
  {
    viewer: "asker",
    state: "decided-ownwords",
    q: "Asker decided in own words: monthly or yearly first?",
    query: DEC,
    offer: false,
  },
  {
    viewer: "guest",
    state: "decided-ownwords",
    q: "Weigher decided in own words: which pricing table?",
    query: `${DEC}&role=guest`,
    offer: false,
  },
  {
    viewer: "reader",
    state: "open",
    q: "Reader open: which pricing table?",
    query: DEC,
    offer: false,
  },
  {
    viewer: "reader",
    state: "decided",
    q: "Reader decided: which pricing table?",
    query: DEC,
    offer: false,
  },
  {
    viewer: "reader",
    state: "decided-ownwords",
    q: "Reader decided in own words: which pricing table?",
    query: DEC,
    offer: false,
  },
  {
    viewer: "asker",
    state: "open",
    q: "Asker open: monthly or yearly first?",
    query: DEC,
    offer: false,
  },
  {
    viewer: "asker",
    state: "decided",
    q: "Asker decided: monthly or yearly first?",
    query: DEC,
    offer: false,
  },
  {
    viewer: "askerdecider",
    state: "open",
    q: "Asker-decider open: which hero image?",
    query: DEC,
    offer: true,
  },
  {
    viewer: "askerdecider",
    state: "decided",
    q: "Decider decided: which hero image?",
    query: DEC,
    offer: false,
  },
  {
    viewer: "guest",
    state: "open",
    q: "Which pricing table goes on the landing page?",
    query: `${DEC}&role=guest`,
    offer: false,
  },
  {
    viewer: "guest",
    state: "decided",
    q: "Which plan card is shown first?",
    query: `${DEC}&role=guest`,
    offer: false,
  },
  {
    viewer: "guest",
    state: "reader-open",
    q: "Reader open: which pricing table?",
    query: `${DEC}&role=guest`,
    offer: false,
  },
  {
    viewer: "signedout",
    state: "open",
    q: "Reader open: which pricing table?",
    query: "mock=signed-out&viewers=1",
    offer: false,
  },
  {
    viewer: "signedout",
    state: "decided",
    q: "Reader decided: which pricing table?",
    query: "mock=signed-out&viewers=1",
    offer: false,
  },
  {
    viewer: "signedout",
    state: "decided-ownwords",
    q: "Reader decided in own words: which pricing table?",
    query: "mock=signed-out&viewers=1",
    offer: false,
  },
  {
    viewer: "risky",
    state: "open",
    q: "Risky open: deploy v0.171.0 to production?",
    query: DEC,
    offer: false,
  },
];

for (const w of [1280, 720, 390]) {
  for (const theme of ["light", "dark"] as const) {
    for (const r of rows) {
      test(`${r.viewer} ${r.state} at ${w}px in ${theme}`, async ({ page }) => {
        await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
        await page.goto(`/a/${ID}?${r.query}`);
        // The panel is open on a wide page; on a phone the Comments button opens it.
        // On a phone the visible control is "N asks for you" (there is no Comments button).
        const panel = page.getByRole("complementary", { name: "Comments" });
        if (w < 600)
          await page.getByRole("button", { name: /asks? for you$/ }).click();
        else if (!(await panel.isVisible()))
          await page.getByRole("button", { name: /^Comments/ }).click();
        // A decided ask folds to one row; open it.
        const folded = page.getByRole("button", {
          name: new RegExp(
            `^${r.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} .*Show$`,
          ),
        });
        if (await folded.count()) await folded.first().click();
        const card = page
          .locator("[data-comment]")
          .filter({ has: page.getByText(r.q, { exact: true }) })
          .first();
        await expect(card).toBeVisible();
        // The row is offered only to the decider; a recorded own-words decision never lists it.
        const rows = await card.getByText("Something else").count();
        test
          .info()
          .annotations.push({ type: "rows", description: String(rows) });
        expect.soft(rows).toBe(r.offer ? 1 : 0);
        // A recorded own-words decision shows the typed words in the green box to every viewer,
        // and its disclosure lists only the original unpicked options.
        if (r.state.includes("ownwords")) {
          await expect(
            card.locator("[data-own-decided] [data-own-words-text]"),
          ).toBeVisible();
          const fold = card.locator("[data-unpicked]");
          await fold.locator("summary").click();
          await expect(fold.locator("li")).toHaveCount(2);
          const labels = (await fold.locator("li").allInnerTexts()).join("|");
          expect(labels).toContain("three columns");
          expect(labels).toContain("two columns");
          expect(labels).not.toContain("Something else");
          // A stored written weigh-in survives the written decision: Priya's name and
          // quote in one row beside it, outside the fold (review of b4be333bb).
          if (/^(Reader|Decider|Weigher) decided in own words/.test(r.q)) {
            const row = card.locator("[data-own-words-row]");
            await expect(row).toHaveCount(1);
            await expect(row).toBeVisible();
            await expect(row).toContainText("Priya Nair");
            await expect(row).toContainText("Keep the monthly price.");
            expect(await fold.locator("[data-own-words-row]").count()).toBe(0);
          }
        }
        if (OUT) {
          mkdirSync(OUT, { recursive: true });
          await card.screenshot({
            path: `${OUT}/product-${r.viewer}-${r.state}-${w}-${theme}.png`,
          });
        }
      });
    }
  }
}

// Change as the eligible decider: the "Something else" row is offered again on an ordinary ask.
// (Own words: the seeded own-words fixtures offer no Change, and the viewer-matrix mock cannot
// record own words; the unit test "Change reopens the box..." covers that path.)
for (const w of [1280, 390]) {
  test(`decider decides with an option, then Change offers Something else again at ${w}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
    await page.goto(`/a/${ID}?${DEC}`);
    const panel = page.getByRole("complementary", { name: "Comments" });
    if (w < 600)
      await page.getByRole("button", { name: /asks? for you$/ }).click();
    else if (!(await panel.isVisible()))
      await page.getByRole("button", { name: /^Comments/ }).click();
    const card = page
      .locator("[data-comment]")
      .filter({
        has: page.getByText("Which hero image goes on the launch post?", {
          exact: true,
        }),
      })
      .first();
    await expect(
      card.getByRole("button", { name: /Something else/ }),
    ).toBeEnabled();
    await card.locator("[data-option]").first().click();
    // #3797: the decided card carries the tag on the option and the "Decided HH:MM." footer.
    await expect(card.locator("[data-decided-tag]")).toHaveText(
      "✓ You decided",
    );
    await expect(card.locator("[data-ask-decided-foot]")).toContainText(
      "Decided",
    );
    await expect(
      card.getByRole("button", { name: /Something else/ }),
    ).toHaveCount(0);
    await card.getByRole("button", { name: "Change" }).click();
    await expect(
      card.getByRole("button", { name: /Something else/ }),
    ).toBeEnabled();
  });
}
