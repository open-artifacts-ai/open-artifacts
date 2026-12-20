// #3032 / #5281: a whole-page comment you just posted is immediately at the top
// of the list right below the composer (optimistically and after reconciliation),
// never below older notes or the fold.
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page

test.use({
  launchOptions: { args: ["--disable-features=LocalNetworkAccessChecks"] },
});

const gateNotePost = (page: Page) =>
  page.addInitScript(() => {
    const w = window as unknown as { __releaseNotePost?: () => void };
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    w.__releaseNotePost = () => release?.();
    const real = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      const method = (
        init?.method ??
        (input as Request).method ??
        "GET"
      ).toUpperCase();
      if (
        method === "POST" &&
        /\/comments$/.test(new URL(url, location.href).pathname)
      ) {
        await gate;
      }
      return real(input, init);
    };
  });

for (const [w, h] of [
  [1280, 800],
  [390, 844],
] as const) {
  for (const scheme of ["light", "dark"] as const) {
    for (const hosted of [false, true] as const) {
      test(`${w}px ${scheme} ${hosted ? "hosted" : "self-hosted"}: a posted page note is first and in view immediately and after reconciliation`, async ({
        page,
      }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize({ width: w, height: h });
        await gateNotePost(page);
        const query = `mock=agents&flags=viewer.top_nav_v2${hosted ? "&hosted=1" : ""}&panel=open&tab=comments`;
        await page.goto(`/a/${ID}?${query}`);
        const box = page.getByRole("textbox", {
          name: "Comment on the whole page",
        });
        await expect(box).toBeVisible();
        // Older threads are there to land below: several, as in the report.
        const threads = page.locator("[data-thread]");
        await expect.poll(() => threads.count()).toBeGreaterThan(2);
        const body = `New page note ${w} ${scheme} ${hosted ? "hosted" : "self"}`;
        await box.fill(body);
        await page
          .getByRole("button", { name: "Comment", exact: true })
          .click();
        // Immediately on submit (while POST is in flight), the optimistic note
        // is the first thread card right below the composer and in view.
        await expect(threads.first()).toContainText(body);
        await expect(
          threads.first().locator("[data-comment][data-sending]"),
        ).toBeVisible();
        await expect(threads.first()).toBeInViewport();
        // Release the POST and verify it stays first after reconciliation.
        await page.evaluate(() =>
          (
            window as unknown as { __releaseNotePost?: () => void }
          ).__releaseNotePost?.(),
        );
        await expect(
          threads.first().locator("[data-comment][data-sending]"),
        ).toHaveCount(0);
        await expect(threads.first()).toContainText(body);
        await expect(threads.first()).toBeInViewport();
      });
    }
  }
}
