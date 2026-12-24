// #2381 S2: the Decisions tab. Shots only when DECISIONS_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const OUT = process.env.DECISIONS_SHOTS_DIR;
const shot = async (
  loc: { screenshot: (o: { path: string }) => Promise<unknown> },
  name: string,
) => {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await loc.screenshot({ path: `${OUT}/${name}.png` });
};

for (const w of [1280]) {
  for (const theme of ["light"] as const) {
    test(`${w} ${theme}: flat shelf Comments filters replace Decisions tab`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: w, height: w < 600 ? 844 : 900 });
      await page.goto(`/a/${ID}?mock=decisions`);
      await page.getByRole("button", { name: /^Comments/ }).click();
      const pane =
        w <= 600
          ? page.getByRole("dialog")
          : page.locator("aside").filter({ has: page.getByRole("tab") });
      await expect(page.getByRole("tab", { name: /Decisions/ })).toHaveCount(0);
      const filters = page.getByRole("group", { name: "Filter comments" });
      await expect(filters).toBeVisible();
      await expect(filters.getByRole("button", { name: /^All/ })).toBeVisible();
      await expect(
        filters.getByRole("button", { name: /^Asks/ }),
      ).toBeVisible();
      await expect(
        filters.getByRole("button", { name: /^Resolved/ }),
      ).toBeVisible();
      await expect(page.getByText(/^Show resolved/)).toHaveCount(0);
      await expect(page.locator("[data-send-hint]")).toBeHidden();
      await filters.getByRole("button", { name: /^Asks/ }).click();
      await expect(filters).not.toContainText(/Split|Sign-?off/i);
      await expect(page.locator("[data-thread]").first()).toBeVisible();
      await shot(pane.first(), `${w}-${theme}-asks`);
      await filters.getByRole("button", { name: /^Resolved/ }).click();
      await expect(page.locator("[data-thread]").first()).toBeVisible();
      await shot(pane.first(), `${w}-${theme}-resolved`);
    });
  }
}

test("the comment composer has no Ask mode switcher (asks are agent-only)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/a/De6gHjKmNp7qRsTu?mock=decisions`);
  await page.getByRole("button", { name: /^Comments/ }).click();
  const field = page.getByRole("textbox", {
    name: "Comment on the whole page",
  });
  await field.fill("We will cap the beta waitlist at 20 a day.");
  await expect(page.getByRole("group", { name: "Post type" })).toHaveCount(0);
  await expect(
    page.getByRole("textbox", { name: "Question", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Post ask" })).toHaveCount(0);
});

test("the Select/Pin surface keeps the Ask switch off the composer", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/a/Fg8jKmNpQr9sTuVw?mock=decisions");
  await page.getByRole("button", { name: /^Comments/ }).click();
  await expect(
    page.getByRole("button", { name: "Pin", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("group", { name: "Post type" })).toHaveCount(0);
  await expect(
    page.getByRole("textbox", { name: "Comment on the whole page" }),
  ).toBeVisible();
});
