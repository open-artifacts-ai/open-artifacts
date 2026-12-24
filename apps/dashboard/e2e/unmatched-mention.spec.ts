// #2306: an @name that matches no agent shows an inline role=status line, and sending still works.
import { expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page

const openComments = async (
  page: import("@playwright/test").Page,
  width: number,
) => {
  if (width < 640) {
    await page.getByRole("button", { name: /^Comments/ }).click();
    const sheet = page.locator("[data-sheet-height]");
    await expect(sheet).toBeVisible();
    return sheet;
  }
  const col = page.getByRole("complementary", { name: "Side panel" });
  const toggle = page.getByRole("button", { name: /^Comments/ });
  await expect(toggle).toBeVisible();
  if (!(await col.isVisible())) await toggle.click();
  await expect(col).toBeVisible();
  return col;
};

for (const width of [1280, 390])
  for (const theme of ["light", "dark"] as const)
    test(`unmatched mention line at ${width}px ${theme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({
        width,
        height: width < 640 ? 844 : 900,
      });
      await page.goto(`/a/${ID}?mock=agents`);
      const scope = await openComments(page, width);
      const box = scope
        .getByRole("textbox", { name: "Comment on the whole page" })
        .first();
      await box.click();
      await box.fill("@OA Manager hello, and @Zed Ops what do you think?");
      const line = scope.getByRole("status").filter({ hasText: "@Zed Ops" });
      await expect(line).toHaveText(
        "@Zed Ops won't be notified. To notify someone, pick them from the @ list.",
      );
      await expect(
        scope.getByText("@OA Manager won't be notified"),
      ).toHaveCount(0);
      await scope.getByRole("button", { name: "Comment", exact: true }).click();
      await expect(
        scope
          .getByRole("paragraph")
          .filter({
            hasText: "@OA Manager hello, and @Zed Ops what do you think?",
          }),
      ).toBeVisible();
    });
