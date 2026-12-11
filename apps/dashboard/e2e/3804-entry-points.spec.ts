// #3804: the padding tap picks from every entry point a pictured ask can be reached by in the mock.
// Not reachable here: For you (its mock, ?mock=foryou, seeds no pictured ask; the card shares
// the same Ask component, which the other entries exercise).
import { expect, type Page, test } from "@playwright/test";
import { openAsks } from "./3804-open";

const ID = "Cd5fGhJkLm6nPqRs";
const HERO = "Which hero goes on the landing page?";
const card = (page: Page) =>
  page.locator("[data-comment]").filter({ hasText: HERO }).first();

async function go(page: Page, w: number, q: string) {
  await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
  await page.setViewportSize({ width: w, height: 1000 });
  await page.goto(`/a/${ID}?mock=asks&${q}`);
}

async function tapPadding(page: Page, c: ReturnType<typeof card>, n: number) {
  const box = c.locator("[data-option-box]").nth(n);
  await box.scrollIntoViewIfNeeded();
  const id = await box.locator("[data-option]").getAttribute("data-option");
  if (!id) throw new Error("no option id");
  const b = await box.boundingBox();
  if (!b) throw new Error("no box");
  await page.mouse.click(b.x + 6, b.y + 12);
  // Picking a pictured option collapses unpicked rows immediately, so match by option id rather than pre-click index.
  await expect(c.locator(`[data-option="${id}"]`)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
}

for (const w of [1280, 720, 390])
  test(`thread card in the comments panel at ${w}`, async ({ page }) => {
    await go(page, w, "pv=decider-open");
    await openAsks(page);
    await expect(card(page)).toBeVisible();
    await tapPadding(page, card(page), 1);
  });

for (const w of [1280, 720, 390])
  test(`asks for you list at ${w}`, async ({ page }) => {
    await go(page, w, "pv=decider-open");
    await page.getByRole("button", { name: /asks? for you$/ }).click();
    await expect(card(page)).toBeVisible();
    await tapPadding(page, card(page), 2);
  });

for (const w of [1280, 720, 390])
  test(`decided card in Decisions stays closed, picture enlarges, at ${w}`, async ({
    page,
  }) => {
    await go(page, w, "pv=decider-decided");
    await openAsks(page);
    await page
      .getByRole("tab", { name: /Decisions/ })
      .first()
      .click();
    // Decisions lists decided asks, and a decided ask is closed: its options stay
    // disabled, a padding tap picks nothing, and the picture still opens full size.
    await page
      .locator("[data-decision]")
      .filter({ hasText: HERO })
      .getByRole("button")
      .first()
      .click();
    const row = page.locator("[data-decision-thread]");
    await row.getByRole("button", { name: "Show other options" }).click();
    const chosen = row.locator("[data-option-box]").first();
    const other = row.locator("[data-option-box]").nth(1);
    await expect(other.locator("[data-option]")).toBeDisabled();
    const b = await other.boundingBox();
    if (!b) throw new Error("no box");
    await page.mouse.click(b.x + 6, b.y + 12);
    await expect(other.locator("[data-option]")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await expect(row.locator("[data-ask-answer]")).toContainText("decided A");
    await chosen.locator("button[data-picture]").click();
    await expect(page.locator("[data-lightbox]")).toBeVisible();
  });

// The picture fails to load (request refused), not just drawn as gone.
for (const w of [1280, 390])
  test(`picture request fails, padding tap still picks at ${w}`, async ({
    page,
  }) => {
    await go(page, w, "pv=decider-open");
    await openAsks(page);
    const c = card(page);
    await c.locator("[data-option-box]").first().scrollIntoViewIfNeeded();
    // The mock serves pictures in the page, so a route cannot refuse them. Point the
    // first picture at bytes that are not an image: the browser's own load fails and
    // the card's onError draws "Picture not available".
    await c
      .locator("button[data-picture] img")
      .first()
      .evaluate((i: HTMLImageElement) => {
        i.src = "data:image/png;base64,bm90IGFuIGltYWdl";
      });
    await expect(c.locator("[data-picture=gone]")).toHaveCount(1);
    await expect(c.locator("button[data-picture]")).toHaveCount(2);
    await tapPadding(page, c, 0);
  });
