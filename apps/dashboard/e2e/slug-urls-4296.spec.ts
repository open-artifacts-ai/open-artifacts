// #4296: the dashboard's /@<handle>/<slug> route in a browser (mocked API).
// With artifacts.slug_urls on, an SPA load resolves the slug and renders the
// viewer; with it off the API refuses and the page is the standard Not found.
// The real-server spec (e2e/real/slug-urls.spec.ts) covers the server shell
// and the 308.
import { expect, test } from "@playwright/test";

test("flag on: a readable link renders the artifact viewer", async ({
  page,
}) => {
  await page.goto("/@leo/q4-report?flags=artifacts.slug_urls");
  await expect(page.locator("iframe.oa-vframe")).toHaveAttribute(
    "title",
    "Q4 report",
  );
  await expect(page.getByText("Page not found")).toHaveCount(0);
});

test("flag off: the same link is the standard Not found", async ({ page }) => {
  await page.goto("/@leo/q4-report");
  await expect(page.getByText("Page not found")).toBeVisible();
  await expect(page.locator("iframe.oa-vframe")).toHaveCount(0);
});
