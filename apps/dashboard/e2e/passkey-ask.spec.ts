// #2263, #2864: asks never start a passkey prompt (no passkey on asks for now), on the mock API.
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page

async function open(page: Page, query = "") {
  await page.goto(`/a/${ID}?mock=asks${query}`);
  // The Comments pane opens by itself; asks for the reader sit behind one button.
  await page
    .getByRole("button", { name: /ask for you$/ })
    .last()
    .click();
  const card = page
    .locator("[data-ask]")
    .filter({ hasText: "Which layout do we ship?" });
  await expect(card).toBeVisible();
  return card;
}

test("an ordinary ask is unchanged", { tag: "@smoke" }, async ({ page }) => {
  let called = false;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: {
        get: async () => {
          (window as unknown as { __pk: boolean }).__pk = true;
          return null;
        },
      },
    });
  });
  const card = await open(page);
  await expect(card.locator("[data-passkey-hint]")).toHaveCount(0);
  await card.locator("[data-option=wide]").click();
  await card.getByRole("button", { name: "Send now" }).click();
  await expect(
    card.locator("[data-option=wide] [data-decided-tag]"),
  ).toContainText("decided");
  await expect(card.locator("[data-ask-verified]")).toHaveCount(0);
  called = await page.evaluate(
    () => (window as unknown as { __pk?: boolean }).__pk === true,
  );
  expect(called).toBe(false);
});

for (const width of [1280, 390]) {
  test(`option picture enlarges independently at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 840 });
    const card = await open(page, "&optionPicture=1");
    const picture = card.getByRole("button", {
      name: "Enlarge picture: Full-bleed image",
    });
    await expect(picture).toHaveAttribute("data-picture", "ok");
    const withinRow = await card
      .locator("[data-option=wide]")
      .evaluate((button) => {
        const row = button.closest("li");
        return (
          !!row &&
          button.getBoundingClientRect().right <=
            row.getBoundingClientRect().right + 1
        );
      });
    expect(withinRow).toBe(true);
    const shot = test.info().outputPath(`ask-options-${width}px.png`);
    await card.screenshot({ path: shot });
    await test
      .info()
      .attach("Ask options", { path: shot, contentType: "image/png" });
    await picture.click();
    await expect(
      page.getByRole("dialog").getByRole("img", { name: "Full-bleed image" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(card.locator("[data-option=wide]")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await card.locator("[data-option=wide]").click();
    await card.getByRole("button", { name: "Send now" }).click();
    await expect(card.locator("[data-ask-answer]")).toHaveText(
      "Change my answer",
    );
    await expect(picture).toBeVisible();
    await expect(card.locator("[data-option=compact]")).toHaveCount(0);
    await card.getByRole("button", { name: "Show other options" }).click();
    await expect(card.locator("[data-option=compact]")).toBeVisible();
  });
}
