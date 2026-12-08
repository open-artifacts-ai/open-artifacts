// #3800 viewer matrix: the faces under each bar of the 4+ people card, as each viewer in each state.
// Every case asserts the faces on screen, the picker names and whether the option controls are usable.
// Shots only when VIEWER_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, type Locator, test } from "@playwright/test";

const OUT = process.env.VIEWER_SHOTS_DIR;
const QUESTION = "What do we call the weekly email?";
// viewer, mock fixture, extra query, whether the viewer may pick while the card is open
const VIEWERS: [string, string, string, boolean][] = [
  ["decider", "decider", "", true],
  ["weigher", "weigher", "", true],
  ["reader", "reader", "", false],
  ["asker", "asker", "", false],
  ["guest", "reader", "&role=guest", false],
];

// Who picked what on the seeded card (packages/shared/src/mocks/comments.ts, seedBarsAs).
const SEEDED = {
  a: ["Picked by Sam Rivera, Priya Nair, Lee Park", 3],
  b: ["Picked by Dana Ortiz (guest)", 1],
} as const;

const row = (card: Locator, id: string) =>
  card
    .locator("li")
    .filter({ has: card.page().locator(`[data-option="${id}"]`) });

/** Exactly `count` faces, each on screen, with the picker names under that option (none when empty). */
async function expectFaces(
  card: Locator,
  id: string,
  count: number,
  names?: string,
) {
  const faces = row(card, id).locator("[data-option-faces] [data-avatar]");
  await expect(faces).toHaveCount(count);
  for (let i = 0; i < count; i++) await expect(faces.nth(i)).toBeVisible();
  const strip = row(card, id).locator("[data-option-faces]");
  if (count === 0) return expect(strip).toHaveCount(0);
  await expect(strip).toBeVisible();
  await expect(strip.locator(".sr-only")).toHaveText(names ?? "");
}

/** The mock's geometry: 18px faces, 4px apart, 6px under the painted bar (not the bar-plus-count box). */
async function expectFaceGeometry(card: Locator, id: string) {
  const option = row(card, id);
  // A reflow between separate boundingBox calls can move the entire option.
  // Read all three rectangles in one layout snapshot on each attempt.
  await expect
    .poll(() =>
      option.evaluate((el) => {
        const [first, second] = el.querySelectorAll(
          "[data-option-faces] [data-avatar]",
        );
        const meter = el.querySelector("[data-option-meter]");
        if (!first || !second || !meter) return null;
        const face = first.getBoundingClientRect();
        return {
          width: Math.round(face.width),
          height: Math.round(face.height),
          faceGap: Math.round(second.getBoundingClientRect().left - face.right),
          meterGap: Math.round(face.top - meter.getBoundingClientRect().bottom),
        };
      }),
    )
    .toEqual({ width: 18, height: 18, faceGap: 4, meterGap: 6 });
}

async function expectSeededFaces(card: Locator) {
  await expectFaceGeometry(card, "a");
  await expectFaces(card, "a", SEEDED.a[1], SEEDED.a[0]);
  await expectFaces(card, "b", SEEDED.b[1], SEEDED.b[0]);
  await expectFaces(card, "c", 0);
}

async function expectOptionsUsable(card: Locator, usable: boolean) {
  for (const id of ["a", "b", "c"]) {
    const control = card.locator(`[data-option="${id}"]`);
    if (usable) await expect(control).toBeEnabled();
    else await expect(control).toBeDisabled();
  }
}

for (const [viewer, fixture, extra, mayPick] of VIEWERS)
  for (const state of ["open", "decided"])
    for (const w of [1280, 720, 390])
      for (const theme of ["light", "dark"] as const)
        test(`${viewer} ${state} ${w} ${theme}`, async ({ page }) => {
          await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
          await page.setViewportSize({ width: w, height: 1800 });
          await page.emulateMedia({ colorScheme: theme });
          await page.goto(
            `/a/Cd5fGhJkLm6nPqRs?mock=deciders&flags=comments.ask_cards_v2&barsas=${fixture}-${state}${extra}${w >= 600 ? "&panel=open&tab=comments" : ""}`,
          );
          if (w < 600)
            await page
              .getByRole("button", { name: /asks? for you$|comments/i })
              .first()
              .click();
          const card = page
            .locator("[data-comment]")
            .filter({ hasText: QUESTION })
            .first();
          await expect(card).toBeVisible();
          const snap = async (key: string) => {
            if (!OUT) return;
            mkdirSync(OUT, { recursive: true });
            await card.screenshot({ path: `${OUT}/product-${key}.png` });
          };
          if (state === "open") {
            await expectSeededFaces(card);
            await expectOptionsUsable(card, mayPick);
            await snap(`${viewer}-${state}-${w}-${theme}`);
          } else {
            // #3797 (behind comments.ask_cards_v2): a decided ask stays a card, so its options and faces are already visible.
            await expectSeededFaces(card);
            // A decided card takes no more picks, whoever looks.
            await expectOptionsUsable(card, false);
            await snap(`${viewer}-decidedshown-${w}-${theme}`);
          }
        });

// Interactions: a viewer who may pick gets their own face under the option they click, and nothing else moves.
for (const [viewer, fixture, extra, mayPick] of VIEWERS) {
  if (viewer === "decider") continue; // the decider's click decides the card: it has its own specs
  test(`${viewer} clicks an option`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1800 });
    await page.goto(
      `/a/Cd5fGhJkLm6nPqRs?mock=deciders&flags=comments.ask_cards_v2&barsas=${fixture}-open${extra}&panel=open&tab=comments`,
    );
    const card = page
      .locator("[data-comment]")
      .filter({ hasText: QUESTION })
      .first();
    await expect(card).toBeVisible();
    await expectSeededFaces(card);
    const empty = card.locator('[data-option="c"]');
    if (!mayPick) {
      await expect(empty).toBeDisabled();
      // Nothing to click: the faces and names stay as they were.
      await expectSeededFaces(card);
      return;
    }
    await expect(empty).toBeEnabled();
    await empty.click();
    await card.getByRole("button", { name: "Weigh in: C" }).click();
    // The empty option gains the viewer's face and name; the other two do not move.
    await expect(
      row(card, "c").locator("[data-option-faces] [data-avatar]"),
    ).toHaveCount(1);
    await expectFaces(card, "c", 1, `Picked by ${PICKER[viewer]}`);
    await expectFaces(card, "a", SEEDED.a[1], SEEDED.a[0]);
    await expectFaces(card, "b", SEEDED.b[1], SEEDED.b[0]);
  });
}

const PICKER: Record<string, string> = {
  weigher: "Ada Lovelace",
};
