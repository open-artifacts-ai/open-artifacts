// #3800 viewer matrix: the faces under each bar of the 4+ people card, as each viewer in each state.
// Shots and a facts file only when VIEWER_SHOTS_DIR is set.
import { appendFileSync, mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const OUT = process.env.VIEWER_SHOTS_DIR;
const VIEWERS: [string, string, string][] = [
  ["decider", "decider", ""],
  ["weigher", "weigher", ""],
  ["reader", "reader", ""],
  ["asker", "asker", ""],
  ["guest", "weigher", "&role=guest"],
];

for (const [viewer, fixture, extra] of VIEWERS)
  for (const state of ["open", "decided"])
    for (const w of [1280, 390])
      for (const theme of ["light", "dark"] as const)
        test(`${viewer} ${state} ${w} ${theme}`, async ({ page }) => {
          await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
          await page.setViewportSize({ width: w, height: 1800 });
          await page.emulateMedia({ colorScheme: theme });
          await page.goto(
            `/a/Cd5fGhJkLm6nPqRs?mock=deciders&barsas=${fixture}-${state}${extra}${w >= 600 ? "&panel=open&tab=comments" : ""}`,
          );
          if (w < 600)
            await page.getByRole("button", { name: /^Comments/ }).click();
          const card = page
            .locator("[data-comment]")
            .filter({ hasText: "What do we call the weekly email?" });
          await expect(card.first()).toBeVisible();
          const read = () =>
            card.first().evaluate((el) => ({
              faces: [...el.querySelectorAll("li")].map((li) => ({
                opt: li
                  .querySelector("[data-option]")
                  ?.getAttribute("data-option"),
                faces: li.querySelectorAll("[data-option-faces] [data-avatar]")
                  .length,
                bar: !!li.querySelector("[data-option-bar]"),
              })),
              buttons: [...el.querySelectorAll("button")].map((b) =>
                (b.textContent ?? "").trim().slice(0, 40),
              ),
              text: (el as HTMLElement).innerText
                .replace(/\n+/g, " | ")
                .slice(0, 700),
            }));
          const snap = async (key: string) => {
            const facts = await read();
            if (!OUT) return;
            mkdirSync(OUT, { recursive: true });
            await card
              .first()
              .screenshot({ path: `${OUT}/product-${key}.png` });
            appendFileSync(
              `${OUT}/facts.jsonl`,
              `${JSON.stringify({ key, ...facts })}\n`,
            );
          };
          const key = `${viewer}-${state}-${w}-${theme}`;
          await snap(key);
          if (state === "decided") {
            // The options sit folded behind "Show" on a decided card: open them to see the faces.
            await card.first().getByRole("button", { name: /Show/ }).click();
            await snap(`${viewer}-decidedshown-${w}-${theme}`);
          }
        });

// Interactions: what a click on an option does for each viewer, and whether the faces follow.
for (const [viewer, fixture, extra] of VIEWERS)
  test(`${viewer} clicks an option`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1800 });
    await page.goto(
      `/a/Cd5fGhJkLm6nPqRs?mock=deciders&barsas=${fixture}-open${extra}&panel=open&tab=comments`,
    );
    const card = page
      .locator("[data-comment]")
      .filter({ hasText: "What do we call the weekly email?" })
      .first();
    await expect(card).toBeVisible();
    const opt = card.locator('[data-option="c"]');
    const disabled = await opt.evaluate((el) => {
      const b = el.closest("button") ?? el.querySelector("button");
      return b ? (b as HTMLButtonElement).disabled : "no-button";
    });
    const faces = (id: string) =>
      card
        .locator("li")
        .filter({ has: page.locator(`[data-option="${id}"]`) })
        .locator("[data-option-faces] [data-avatar]")
        .count();
    const before = await faces("c");
    await opt.click({ force: true, timeout: 3000 }).catch(() => {});
    const after = await faces("c");
    const foot = await card.innerText();
    if (OUT)
      appendFileSync(
        `${OUT}/interactions.jsonl`,
        `${JSON.stringify({ viewer, disabled, before, after, buttonsAfter: foot.replace(/\n+/g, " | ").slice(-260) })}\n`,
      );
    expect(true).toBe(true);
  });
