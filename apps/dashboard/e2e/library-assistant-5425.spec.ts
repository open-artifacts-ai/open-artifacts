import { expect, type Page, test } from "@playwright/test";

// #5425: the Library Assistant against its design (SwTcYuugFHj4ogd3 v7).
const ON = "flags=agents.hosted_ai,slides.enabled";
const INSTALLS = [
  ["self-hosted", ""],
  ["hosted", "&hosted=solo"],
] as const;

const pill = (page: Page) =>
  page.getByRole("button", { name: "Open Assistant" }).first();
const dialog = (page: Page) => page.getByRole("dialog");

async function ask(page: Page, text: string) {
  await dialog(page).getByLabel("Prompt").fill(text);
  await dialog(page).getByLabel("Prompt").press("Control+Enter");
}

async function open(page: Page, url: string) {
  await page.goto(url);
  await pill(page).click();
  await expect(dialog(page)).toBeVisible();
}

for (const [install, q] of INSTALLS) {
  test.describe(install, () => {
    test("shows nothing while the flag is off", async ({ page }) => {
      await page.goto(`/?folders=1${q}`);
      await expect(
        page.getByRole("heading", { name: "Library" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Open Assistant" }),
      ).toHaveCount(0);
    });

    test("answers with a linked source, then saves it as a page", async ({
      page,
    }) => {
      await open(page, `/?${ON}${q}`);
      await ask(page, "Which color for Ask badges?");
      await expect(dialog(page).getByText(/Use gold for Ask/)).toBeVisible();
      await expect(dialog(page).getByLabel("Prompt")).toBeFocused();
      await expect(
        dialog(page).locator('.oa-lib-reply a[href^="/a/"]'),
      ).toBeVisible();
      await dialog(page).getByRole("button", { name: "Save as page" }).click();
      await expect(dialog(page).getByText("Library · Only me")).toBeVisible();
      await dialog(page).getByRole("button", { name: "Create Doc" }).click();
      await expect(page).toHaveURL(/\/a\//);
      await expect(dialog(page)).toHaveCount(0);
    });

    test("drafts slides, and a format change redrafts", async ({ page }) => {
      await open(page, `/?${ON}${q}`);
      await ask(page, "Make slides about Ask badge colors");
      const panel = dialog(page);
      await expect(panel.getByText(/01 OF 02/)).toBeVisible();
      await panel.getByRole("button", { name: "Next slide →" }).click();
      await expect(panel.getByText("Keep counts legible")).toBeVisible();
      await panel.getByLabel("Format").selectOption("html");
      await expect(
        panel.getByRole("button", { name: "Keep Slides" }),
      ).toBeFocused();
      await panel.getByRole("button", { name: "Keep Slides" }).click();
      await expect(panel.getByLabel("Format")).toBeFocused();
      await expect(panel.getByLabel("Format")).toHaveValue("slides");
      await panel.getByLabel("Format").selectOption("html");
      await panel.getByRole("button", { name: "Redraft as HTML" }).click();
      await expect(
        panel.getByRole("button", { name: "Create HTML" }),
      ).toBeVisible();
      await panel.getByRole("button", { name: "Revise" }).click();
      await expect(panel.getByLabel("Prompt")).toHaveValue(
        "Make slides about Ask badge colors",
      );
    });

    test("Escape closes and returns focus to the pill", async ({ page }) => {
      await open(page, `/?${ON}${q}`);
      await expect(dialog(page).getByLabel("Prompt")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(dialog(page)).toHaveCount(0);
      await expect(pill(page)).toBeFocused();
    });

    test("an empty Library offers to start with Assistant", async ({
      page,
    }) => {
      await page.goto(`/?mock=empty-library&${ON}${q}`);
      const starter = page.locator("[data-library-assistant-starter]");
      await expect(
        starter.getByRole("heading", { name: "Start with Assistant" }),
      ).toBeVisible();
      await starter.getByRole("button", { name: "Open Assistant" }).click();
      await expect(dialog(page)).toBeVisible();
    });

    test("a failure keeps the prompt and offers Retry", async ({ page }) => {
      await open(page, `/?${ON}${q}`);
      await ask(page, "mock error");
      await expect(dialog(page).getByRole("alert")).toContainText(
        "Your prompt is still here.",
      );
      await expect(dialog(page).getByLabel("Prompt")).toHaveValue("mock error");
      await expect(
        dialog(page).getByRole("button", { name: "Retry" }),
      ).toBeVisible();
    });

    test("Stop keeps the prompt", async ({ page }) => {
      await open(page, `/?${ON}${q}`);
      await ask(page, "mock wait");
      await expect(dialog(page).getByText("Working on it…")).toBeVisible();
      await dialog(page).getByRole("button", { name: "Stop" }).click();
      await expect(dialog(page).getByLabel("Prompt")).toHaveValue("mock wait");
    });

    test("a lost create reply offers a status check", async ({ page }) => {
      await open(page, `/?${ON}${q}`);
      await ask(page, "Make a lost page");
      await dialog(page).getByRole("button", { name: "Create Doc" }).click();
      await expect(
        dialog(page).getByText("The save response was lost."),
      ).toBeVisible();
      await expect(
        dialog(page).getByRole("button", { name: "Check status" }),
      ).toBeVisible();
    });

    test("a shared folder needs the access checkbox", async ({ page }) => {
      await page.goto(
        `/f/FldQ4Launch00001?folders=1&${ON},folders.enabled${q}`,
      );
      await pill(page).click();
      await ask(page, "Make a doc about badges");
      const create = dialog(page).getByRole("button", { name: "Create Doc" });
      await expect(create).toBeDisabled();
      const box = dialog(page).getByRole("checkbox", {
        name: "I understand all folder members can access this page.",
      });
      await box.check();
      await expect(create).toBeEnabled();
      await dialog(page).getByLabel("Format").selectOption("html");
      await dialog(page).getByRole("button", { name: "Keep Doc" }).click();
      await expect(box).not.toBeChecked();
      await expect(create).toBeDisabled();
    });
  });
}

test("hosted shows the model pill with three models coming soon", async ({
  page,
}) => {
  await open(page, `/?${ON}&hosted=solo`);
  await dialog(page).getByRole("button", { name: /model/i }).click();
  await expect(page.getByText("Coming soon")).toHaveCount(3);
  // Escape closes the menu first, not the panel.
  await page.keyboard.press("Escape");
  await expect(page.getByText("Coming soon")).toHaveCount(0);
  await expect(dialog(page)).toBeVisible();
});

test("self-hosted shows a static model badge", async ({ page }) => {
  await open(page, `/?${ON}`);
  await expect(dialog(page).getByText(/Self-hosted/)).toBeVisible();
  await expect(
    dialog(page).getByRole("button", { name: /model/i }),
  ).toHaveCount(0);
});

test("a guest gets no Assistant", async ({ page }) => {
  await page.goto(`/?hosted=solo&role=guest&${ON}`);
  await expect(
    page.getByRole("heading", { name: /Library|Shared/ }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open Assistant" }),
  ).toHaveCount(0);
});

test("a phone fits the panel and keeps 16px type", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, `/?${ON}&hosted=solo`);
  const box = await dialog(page).boundingBox();
  expect(box?.x).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(390);
  await expect(dialog(page).getByLabel("Prompt")).toHaveCSS(
    "font-size",
    "16px",
  );
});
