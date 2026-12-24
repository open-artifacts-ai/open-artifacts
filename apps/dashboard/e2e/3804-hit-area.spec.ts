// #3804: the whole bordered row (not the picture) picks the option; the corner mark never does.
import { expect, type Page, test } from "@playwright/test";
import { openAsks } from "./3804-open";

const ID = "Cd5fGhJkLm6nPqRs";
const HERO = "Which hero goes on the landing page?";

async function open(page: Page, w: number, q: string) {
  await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
  await page.setViewportSize({ width: w, height: 1000 });
  await page.goto(`/a/${ID}?mock=asks&${q}`);
  await openAsks(page);
  const card = page.locator("[data-comment]").filter({ hasText: HERO }).first();
  await expect(card).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  return card;
}

for (const w of [390, 720, 1280]) {
  test(`a tap in the row padding picks the option at ${w}`, async ({
    page,
  }) => {
    const card = await open(page, w, "pv=decider-open");
    const box = card.locator("[data-option-box]").nth(1);
    const opt = box.locator("[data-option]");
    await expect(opt).toHaveAttribute("aria-pressed", "false");
    const id = await opt.getAttribute("data-option");
    if (!id) throw new Error("no option id");
    const b = await box.boundingBox();
    if (!b) throw new Error("no box");
    // 6px from the left, 12px from the top of the border box: row padding.
    await page.mouse.click(b.x + 6, b.y + 12);
    // Picking a pictured option collapses unpicked rows immediately, so match by option id rather than pre-click index.
    await expect(card.locator(`[data-option="${id}"]`)).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
}

test("the same padding tap on a pictured row, left edge below the picture, picks", async ({
  page,
}) => {
  const card = await open(page, 390, "pv=decider-open");
  const box = card.locator("[data-option-box]").first();
  const opt = box.locator("[data-option]");
  const id = await opt.getAttribute("data-option");
  if (!id) throw new Error("no option id");
  const b = await box.boundingBox();
  const p = await box.locator("button[data-picture]").boundingBox();
  if (!b || !p) throw new Error("no box");
  // The 8px strip under the picture is padding of the row, not the picture.
  await page.mouse.click(b.x + 6, b.y + b.height - 3);
  await expect(card.locator(`[data-option="${id}"]`)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("the enlarge control opens the lightbox and does not pick", async ({
  page,
}) => {
  const card = await open(page, 390, "pv=decider-open");
  const box = card.locator("[data-option-box]").first();
  await box.locator("button[data-picture]").click();
  await expect(page.locator("[data-lightbox]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-lightbox]")).toHaveCount(0);
  await expect(box.locator("[data-option]")).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expect(card.locator("[data-ask-answer]")).toHaveCount(0);
});

test("a read-only viewer: control disabled, padding tap does nothing", async ({
  page,
}) => {
  const card = await open(page, 390, "pv=reader-open");
  const box = card.locator("[data-option-box]").nth(1);
  const opt = box.locator("[data-option]");
  await expect(opt).toBeDisabled();
  const b = await box.boundingBox();
  if (!b) throw new Error("no box");
  await page.mouse.click(b.x + 6, b.y + b.height - 3);
  await expect(opt).toHaveAttribute("aria-pressed", "false");
  await expect(card.locator("[data-ask-answer]")).toHaveCount(0);
});

for (const theme of ["light", "dark"] as const)
  test(`image failure then padding tap picks, then Change to Centred (${theme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    const card = await open(page, 390, "pv=decider-open");
    const box = card.locator("[data-option-box]").first();
    await box.locator("button[data-picture] img").dispatchEvent("error");
    await expect(box.locator("[data-picture=gone]")).toHaveCount(1);
    const firstId = await box
      .locator("[data-option]")
      .getAttribute("data-option");
    if (!firstId) throw new Error("no option id");
    const b = await box.boundingBox();
    if (!b) throw new Error("no box");
    await page.mouse.click(b.x + 6, b.y + 12);
    await card.getByRole("button", { name: "Send now" }).click();
    await expect(card.locator(`[data-option="${firstId}"]`)).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(card.locator("[data-ask-answer]").first()).toBeVisible();
    await card.getByRole("button", { name: /^Change( my answer)?$/ }).click();
    const second = card.locator("[data-option-box]").nth(1);
    const secondId = await second
      .locator("[data-option]")
      .getAttribute("data-option");
    if (!secondId) throw new Error("no option id");
    const c = await second.boundingBox();
    if (!c) throw new Error("no box");
    await page.mouse.click(c.x + 6, c.y + 12);
    await card.getByRole("button", { name: "Send now" }).click();
    await expect(card.locator(`[data-option="${secondId}"]`)).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
