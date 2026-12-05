// #3797 audit: the decided (and open) ask card as each viewer sees it. PNGs and a text dump are written only when
// VIEWERS_DIR is set; the assertions are what no viewer may get.
import { appendFileSync, mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { openAsks } from "./3801-open";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const OUT = process.env.VIEWERS_DIR;

type Card = { state: string; q: string };
type Viewer = { name: string; url: string; cards: Card[] };
const FLAGS = "flags=comments.ask_cards_v2";
const VIEWERS: Viewer[] = [
  {
    name: "decider",
    url: `mock=deciders&matrix=1&ownwords=1&${FLAGS}`,
    cards: [
      { state: "open", q: "Which hero image goes on the launch post?" },
      { state: "decided", q: "Which footer goes on the docs?" },
    ],
  },
  {
    name: "weigher",
    url: `mock=deciders&matrix=1&ownwords=1&${FLAGS}`,
    cards: [
      { state: "open", q: "Which pricing table goes on the landing page?" },
      { state: "decided", q: "Which plan card is shown first?" },
      { state: "decided-ownwords", q: "Which tagline goes on the page?" },
    ],
  },
  {
    name: "reader",
    url: `mock=deciders&matrix=1&ownwords=1&${FLAGS}`,
    cards: [
      { state: "open", q: "Which logo goes on the docs?" },
      { state: "decided", q: "Which badge goes on the docs?" },
    ],
  },
  {
    name: "asker",
    url: `mock=deciders&matrix=1&ownwords=1&${FLAGS}`,
    cards: [
      { state: "open", q: "Monthly or yearly shown first?" },
      { state: "decided", q: "Monthly or yearly on the invoice?" },
    ],
  },
  {
    name: "askerdecider",
    url: `mock=deciders&matrix=1&ownwords=1&${FLAGS}`,
    cards: [
      { state: "open", q: "Which sidebar order?" },
      { state: "decided", q: "Which sidebar icon set?" },
    ],
  },
  {
    name: "guest",
    url: `mock=deciders&matrix=1&ownwords=1&role=guest&${FLAGS}`,
    cards: [
      { state: "open", q: "Which pricing table goes on the landing page?" },
      { state: "decided", q: "Which plan card is shown first?" },
      { state: "open-reader", q: "Which logo goes on the docs?" },
      { state: "decided-reader", q: "Which badge goes on the docs?" },
    ],
  },
  {
    name: "signedout",
    url: `mock=signed-out&matrix=1&ownwords=1&${FLAGS}`,
    cards: [
      { state: "open", q: "Which logo goes on the docs?" },
      { state: "decided", q: "Which badge goes on the docs?" },
      { state: "decided-weigher", q: "Which plan card is shown first?" },
    ],
  },
];

async function open(page: Page, url: string) {
  await page.goto(`/a/${ID}?${url}`);
  await openAsks(page);
}

test.use({ timezoneId: "UTC" });

for (const w of [1280, 720, 390]) {
  for (const theme of ["light", "dark"] as const) {
    for (const v of VIEWERS) {
      test(`${v.name} ${w} ${theme}`, async ({ page }) => {
        await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: w, height: 1800 });
        await open(page, v.url);
        if (OUT) mkdirSync(OUT, { recursive: true });
        for (const c of v.cards) {
          const card = page
            .locator("[data-comment]")
            .filter({ hasText: c.q })
            .first();
          await card.waitFor();
          const decided = c.state.startsWith("decided");
          if (decided) {
            if (v.name === "signedout") {
              // Signed-out /me returns 401 so comments.ask_cards_v2 is false (legacy fold).
              await expect(card.locator("[data-ask-decided]")).toHaveCount(1);
            } else {
              await expect(card.locator("[data-ask-from]")).toContainText(
                "asked",
              );
              // no signed-in viewer of a decided card gets the old surfaces
              await expect(card.locator("[data-ask-decided]")).toHaveCount(0);
              await expect(
                card.getByText("Reply to ask for a change"),
              ).toHaveCount(0);
              await expect(card.getByText(/you can weigh in/)).toHaveCount(0);
              await expect(card.getByText(/Something else/)).toHaveCount(0);
            }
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
for (const w of [1280, 720, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`decider live ${w} ${theme}`, async ({ page }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: w, height: 1800 });
      await open(page, `mock=deciders&matrix=1&ownwords=1&${FLAGS}`);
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
      await c2
        .getByRole("button", { name: "Decide: my own answer", exact: true })
        .click();
      await expect(c2.locator("[data-own-decided]")).toBeVisible();
      await expect(
        c2.getByRole("button", { name: "Change", exact: true }),
      ).toBeVisible();
      // a team ask draws its options above the box; Change is the mock's blue underlined link
      await expect(c2.locator("[data-unpicked]")).toHaveCount(0);
      await expect(
        c2.getByRole("button", { name: "Change", exact: true }),
      ).toHaveCSS("text-decoration-line", "underline");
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

// Each viewer of a decided card: one footer, the decision where the mock draws it, the who-decides line kept.
test.describe("decided card per viewer", () => {
  test.use({ viewport: { width: 1280, height: 1800 } });
  const card = async (page: Page, url: string, q: string) => {
    await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
    await open(page, url);
    const c = page.locator("[data-comment]").filter({ hasText: q }).first();
    await c.waitFor();
    return c;
  };
  const U = `mock=deciders&matrix=1&ownwords=1&${FLAGS}`;

  test("a weigher sees the decider's own words in the green box", async ({
    page,
  }) => {
    const c = await card(page, U, "Which tagline goes on the page?");
    const box = c.locator("[data-own-decided]");
    await expect(box).toContainText(
      "Ship it in two columns, with Business as a line.",
    );
    await expect(box.locator("[data-decided-tag]")).toContainText("decided");
    await expect(box).toContainText("own words, not one of the options");
    await expect(c.locator("[data-ask-decided-foot]")).toHaveText(
      /^Decided \d\d:\d\d\.$/,
    );
    await expect(c.getByRole("button", { name: /Something else/ })).toHaveCount(
      0,
    );
    await expect(c.getByRole("button", { name: /Decide/ })).toHaveCount(0);
  });

  test("a team ask decided in own words lists its options above the green box, not folded", async ({
    page,
  }) => {
    const c = await card(page, U, "Which tagline goes on the page?");
    await expect(c.locator("[data-unpicked]")).toHaveCount(0);
    await expect(c.locator("[data-option]").first()).toBeVisible();
    const [opt, box] = await Promise.all([
      c.locator("[data-option]").first().boundingBox(),
      c.locator("[data-own-decided]").boundingBox(),
    ]);
    expect((opt?.y ?? 0) + (opt?.height ?? 0)).toBeLessThanOrEqual(
      (box?.y ?? 0) + 1,
    );
  });

  test("a weigher keeps the who-decides line on a decided card", async ({
    page,
  }) => {
    const c = await card(page, U, "Which plan card is shown first?");
    await expect(c.locator("[data-ask-decider]")).toContainText("decides");
    await expect(c.locator("[data-ask-decided-foot]")).toBeVisible();
    await expect(c.locator("[data-ask-answer]")).toHaveCount(0);
  });

  test("the decider's closed card has one footer and no duplicate line", async ({
    page,
  }) => {
    const c = await card(page, U, "Which footer goes on the docs?");
    await expect(c.locator("[data-ask-answer]")).toHaveCount(0);
    await expect(c.getByText(/ decided B/)).toHaveCount(0);
    await expect(c.locator("[data-ask-decided-foot]")).toHaveText(
      /^Decided \d\d:\d\d\.$/,
    );
  });

  test("the decider's live pick puts Change in the footer row", async ({
    page,
  }) => {
    const c = await card(page, U, "Which hero image goes on the launch post?");
    await c.locator("[data-option]").first().click();
    const foot = c.locator("[data-ask-decided-foot]");
    await expect(foot).toBeVisible();
    await expect(c.locator("[data-ask-answer]")).toHaveCount(0);
    const row = foot.locator("xpath=..");
    await expect(row.getByRole("button", { name: "Change" })).toHaveCount(1);
    // Change reads as a blue underlined link on its own line under the footer, not plain text.
    const change = row.getByRole("button", { name: "Change" });
    await expect(change).toHaveCSS("text-decoration-line", "underline");
    const [bar, link] = await Promise.all([
      foot.boundingBox(),
      change.boundingBox(),
    ]);
    expect(link?.y ?? 0).toBeGreaterThan(
      (bar?.y ?? 0) + (bar?.height ?? 0) - 1,
    );
    expect(await change.evaluate((e) => getComputedStyle(e).color)).not.toBe(
      await foot.evaluate((e) => getComputedStyle(e).color),
    );
  });

  test("the asker who is the decider sees no duplicate line", async ({
    page,
  }) => {
    const c = await card(page, U, "Which sidebar icon set?");
    await expect(c.locator("[data-ask-answer]")).toHaveCount(0);
    await expect(c.locator("[data-ask-decided-foot]")).toBeVisible();
  });

  test("the asker who is not the decider sees the decider line and no Change", async ({
    page,
  }) => {
    const c = await card(page, U, "Monthly or yearly on the invoice?");
    await expect(c.locator("[data-ask-decider]")).toContainText(
      "asked Sam Rivera to decide",
    );
    await expect(c.locator("[data-ask-answer]")).toHaveCount(0);
    await expect(c.getByRole("button", { name: "Change" })).toHaveCount(0);
  });

  test("an unaddressed reader sees one footer, no Something else, no Change", async ({
    page,
  }) => {
    const c = await card(page, U, "Which badge goes on the docs?");
    await expect(c.locator("[data-ask-answer]")).toHaveCount(0);
    await expect(c.getByText(/Something else/)).toHaveCount(0);
    await expect(c.getByRole("button", { name: "Change" })).toHaveCount(0);
    await expect(c.locator("[data-ask-decided-foot]")).toBeVisible();
  });

  test("a signed-out visitor sees the legacy decided fold and no Change", async ({
    page,
  }) => {
    const c = await card(
      page,
      `mock=signed-out&matrix=1&ownwords=1&${FLAGS}`,
      "Which badge goes on the docs?",
    );
    await expect(c.locator("[data-ask-decided]")).toBeVisible();
    await expect(c.locator("[data-ask-decided-foot]")).toHaveCount(0);
    await expect(c.getByRole("button", { name: "Change" })).toHaveCount(0);
    await c.locator("[data-ask-decided]").click();
    await expect(c.locator("[data-ask-answer]")).toBeVisible();
    await expect(c.getByRole("button", { name: "Change" })).toHaveCount(0);
  });

  test("a guest sees one footer, no Change, and read-only disabled options on open and closed asks", async ({
    page,
  }) => {
    const c = await card(
      page,
      `${U}&role=guest`,
      "Which badge goes on the docs?",
    );
    await expect(c.locator("[data-ask-answer]")).toHaveCount(0);
    await expect(c.getByRole("button", { name: "Change" })).toHaveCount(0);
    await expect(c.locator("[data-ask-decided-foot]")).toBeVisible();
    await expect(c.locator("[data-option]").first()).toBeVisible();
    await expect(c.locator("[data-option]:not([disabled])")).toHaveCount(0);
    const openAsk = page
      .locator("[data-comment]")
      .filter({ hasText: "Which logo goes on the docs?" })
      .first();
    await openAsk.waitFor();
    await expect(openAsk.locator("[data-option]").first()).toBeVisible();
    await expect(openAsk.locator("[data-option]:not([disabled])")).toHaveCount(
      0,
    );
  });
});
