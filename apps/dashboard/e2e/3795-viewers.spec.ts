// #3795 viewer matrix: the own-words field and "Decide: my own answer" are the decider's only; the after-weigh-in line names the decider. Shoots every viewer x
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

for (const w of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    for (const r of rows) {
      test(`${r.viewer} ${r.state} at ${w}px in ${theme}`, async ({ page }) => {
        await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
        await page.goto(`/a/${ID}?${r.query}`);
        const toggle = page
          .getByRole("button", { name: /asks? for you$|comments/i })
          .first();
        if (
          !(await page
            .getByRole("complementary", { name: "Side panel" })
            .isVisible())
        )
          await toggle.click();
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
        const own = card.getByRole("button", { name: "Decide: my own answer" });
        const field = card.getByPlaceholder("Say what you'd like instead");
        const rec = (k: string, v: string) =>
          test.info().annotations.push({ type: k, description: v });
        // Before any pick: nobody but the decider gets the own-words field or button.
        await expect(own).toHaveCount(0);
        await expect(field).toHaveCount(0);
        if (OUT) {
          mkdirSync(OUT, { recursive: true });
          await card.screenshot({
            path: `${OUT}/product-${r.viewer}-${r.state}-${w}-${theme}.png`,
          });
        }
        if (r.state !== "open" && r.state !== "reader-open") return;
        // Interaction: click the first option the viewer can click.
        const opt = card.getByRole("button", { name: /three columns/ });
        const clickable = r.offer ? 0 : await opt.count();
        rec("clickable", String(clickable));
        if (clickable) {
          rec("disabled", String(await opt.first().isDisabled()));
          if (await opt.first().isDisabled()) return;
          if (r.viewer === "asker") {
            await expect(card.getByText("Something else")).toHaveCount(0);
            return;
          }
          await opt.first().click({ timeout: 4000 });
          await card.getByRole("button", { name: "Send now" }).click();
          rec("text", ((await card.innerText()) ?? "").replace(/\n+/g, " / "));
          const ans = card.locator("[data-ask-answer]");
          await expect(ans.first()).toBeVisible();
          const expectedFooter =
            r.viewer === "guest"
              ? "Your view is in. Maya Chen decides. As a guest you weigh in; you don't decide.Change"
              : "Your view is in. Maya Chen decides.Change";
          await expect(ans.first()).toHaveText(expectedFooter);
          rec("footer", ((await ans.first().textContent()) ?? "").trim());
          rec(
            "buttons",
            (await card.getByRole("button").allTextContents()).join(" | "),
          );
          if (!r.offer) {
            await expect(own).toHaveCount(0);
            await expect(field).toHaveCount(0);
            await expect(card.getByText("Something else")).toHaveCount(0);
          }
          if (OUT)
            await card.screenshot({
              path: `${OUT}/product-${r.viewer}-${r.state}-picked-${w}-${theme}.png`,
            });
        }
        // The decider: Something else opens the field and the button reads "Decide: my own answer".
        if (r.offer) {
          const se = card.getByRole("button", { name: /Something else/ });
          if (await se.count()) {
            await se.click();
            await expect(field).toBeVisible();
            await field.fill("Two columns, Business as a line.");
            await expect(own).toBeEnabled();
            await expect(
              card.getByRole("button", { name: "Send" }),
            ).toHaveCount(0);
            if (OUT)
              await card.screenshot({
                path: `${OUT}/product-${r.viewer}-${r.state}-ownwords-${w}-${theme}.png`,
              });
          }
        }
      });
    }
  }
}

for (const w of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    for (const [viewer, q] of [
      ["decider", "Which hero image goes on the launch post?"],
      ["askerdecider", "Asker-decider open: which hero image?"],
    ]) {
      test(`${viewer} pick at ${w}px in ${theme}`, async ({ page }) => {
        await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
        await page.goto(`/a/${ID}?${DEC}`);
        const toggle = page
          .getByRole("button", { name: /asks? for you$|comments/i })
          .first();
        if (
          !(await page
            .getByRole("complementary", { name: "Side panel" })
            .isVisible())
        )
          await toggle.click();
        const card = page
          .locator("[data-comment]")
          .filter({ has: page.getByText(q, { exact: true }) })
          .first();
        await card
          .getByRole("button", { name: /three columns/ })
          .first()
          .click();
        await card.getByRole("button", { name: "Send now" }).click();
        if (viewer === "decider") {
          await expect(card.locator("[data-decided-tag]")).toHaveCount(1);
        }
        test.info().annotations.push({
          type: "after-pick",
          description: ((await card.innerText()) ?? "").replace(/\n+/g, " / "),
        });
        if (OUT)
          await card.screenshot({
            path: `${OUT}/product-${viewer}-open-decided-by-click-${w}-${theme}.png`,
          });
      });
    }
  }
}

// Real clicks, one flow per role (#3795): the weigher's pick, the line, Change, and who is offered the own-words button.
const LINE = "Your view is in. Maya Chen decides.Change";
for (const w of [1280, 720, 390]) {
  for (const theme of ["light", "dark"] as const) {
    const open = async (
      page: import("@playwright/test").Page,
      q: string,
      query = DEC,
    ) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
      await page.goto(`/a/${ID}?${query}`);
      if (
        !(await page
          .getByRole("complementary", { name: "Side panel" })
          .isVisible())
      )
        await page
          .getByRole("button", { name: /asks? for you$|comments/i })
          .first()
          .click();
      return page
        .locator("[data-comment]")
        .filter({ has: page.getByText(q, { exact: true }) })
        .first();
    };
    test(`weigher picks, reads the line, changes the pick at ${w}px in ${theme}`, async ({
      page,
    }) => {
      const card = await open(
        page,
        "Which pricing table goes on the landing page?",
      );
      const own = card.getByRole("button", { name: "Decide: my own answer" });
      const elseRow = card.getByRole("button", { name: /Something else/ });
      await expect(card.locator("[data-ask-answer]")).toHaveCount(0);
      await expect(elseRow).toHaveCount(0);
      await card.getByRole("button", { name: /two columns/ }).click();
      await card.getByRole("button", { name: "Send now" }).click();
      const line = card.locator("[data-ask-answer]");
      await expect(line).toHaveText(LINE);
      await expect(line.getByRole("button", { name: "Change" })).toBeVisible();
      await expect(own).toHaveCount(0);
      await expect(elseRow).toHaveCount(0);
      await expect(card.getByText("Decided")).toHaveCount(0);
      // Change reopens the options: the line goes, the other option is clickable again, still no own-words offer.
      await line.getByRole("button", { name: "Change" }).click();
      await expect(
        card
          .locator("[data-ask-answer]")
          .getByRole("button", { name: "Change" }),
      ).toHaveCount(0);
      const a = card.getByRole("button", { name: /three columns/ });
      await expect(a).toBeEnabled();
      await expect(own).toHaveCount(0);
      await expect(elseRow).toHaveCount(0);
      await a.click();
      await card.getByRole("button", { name: "Send now" }).click();
      await expect(card.locator("[data-ask-answer]")).toHaveText(LINE);
      await expect(
        card.getByRole("button", { name: /three columns/ }),
      ).toHaveAttribute("aria-pressed", "true");
    });
    test(`decider is offered own words, empty is refused, the words decide at ${w}px in ${theme}`, async ({
      page,
    }) => {
      const card = await open(
        page,
        "Which hero image goes on the launch post?",
      );
      await card.getByRole("button", { name: /Something else/ }).click();
      const own = card.getByRole("button", { name: "Decide: my own answer" });
      await expect(own).toBeDisabled();
      await card
        .getByPlaceholder("Say what you'd like instead")
        .fill("Two columns, Business as a line.");
      await expect(own).toBeEnabled();
      await own.click();
      await expect(
        card.getByText("Two columns, Business as a line."),
      ).toBeVisible();
      await expect(own).toHaveCount(0);
      await expect(card.getByText(/Your view is in/)).toHaveCount(0);
    });
    test(`reader and guest keep their lines at ${w}px in ${theme}`, async ({
      page,
    }) => {
      const reader = await open(page, "Reader open: which pricing table?");
      await expect(
        reader.getByRole("button", { name: "Decide: my own answer" }),
      ).toHaveCount(0);
      await expect(reader.getByText(/Your view is in/)).toHaveCount(0);
      await expect(
        reader.getByRole("button", { name: /Something else/ }),
      ).toHaveCount(0);

      const guest = await open(
        page,
        "Which pricing table goes on the landing page?",
        `${DEC}&role=guest`,
      );
      await expect(
        guest.getByRole("button", { name: "Decide: my own answer" }),
      ).toHaveCount(0);
      await expect(
        guest.getByRole("button", { name: /Something else/ }),
      ).toHaveCount(0);
      await guest.getByRole("button", { name: /two columns/ }).click();
      await guest.getByRole("button", { name: "Send now" }).click();
      const guestLine = guest.locator("[data-ask-answer]");
      await expect(guestLine).toBeVisible();
      await expect(guestLine).toHaveText(
        "Your view is in. Maya Chen decides. As a guest you weigh in; you don't decide.Change",
      );
      await expect(
        guest.getByRole("button", { name: "Decide: my own answer" }),
      ).toHaveCount(0);
      await expect(
        guest.getByRole("button", { name: /Something else/ }),
      ).toHaveCount(0);
    });
  }
}
