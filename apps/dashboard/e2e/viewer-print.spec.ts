import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, test } from "@playwright/test";

const dist = join(process.cwd(), "../../packages/runtime/dist");
test.use({
  launchOptions: { args: ["--disable-features=LocalNetworkAccessChecks"] },
});

for (const width of [1280, 390]) {
  test(`menu and both shortcut locations print the artifact at ${width}px`, async ({
    page,
  }) => {
    const manifest = JSON.parse(
      readFileSync(join(dist, "runtime.manifest.json"), "utf8"),
    );
    await page.setViewportSize({ width, height: 800 });
    await page
      .context()
      .route("https://content.example.com/**", async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.startsWith("/_oa/")) {
          return route.fulfill({
            contentType: "text/javascript",
            path: join(dist, basename(path)),
          });
        }
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><script src="/_oa/${manifest["src/index.ts"].file}"></script>
        <script>let prints=0; window.print=()=>document.body.dataset.prints=String(++prints)</script>
        <body><p>First page</p><p style="margin-top:200vh">Last page</p></body>`,
        });
      });
    await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=1");
    const more = page.getByRole("button", { name: "More actions" });
    const body = page.frameLocator(".oa-vframe").locator("body");
    await expect(body).toContainText("Last page");
    await more.click();
    const print = page.getByRole("menuitem", { name: "Print / Save as PDF" });
    await expect(print).toBeVisible();
    await print.click();
    await expect(body).toHaveAttribute("data-prints", "1");
    const nonPlatformPrint =
      process.platform === "darwin" ? "Control+p" : "Meta+p";
    await more.press(nonPlatformPrint);
    await expect(body).toHaveAttribute("data-prints", "1");
    await more.press("ControlOrMeta+p");
    await expect(body).toHaveAttribute("data-prints", "2");
    await body.press(nonPlatformPrint);
    await expect(body).toHaveAttribute("data-prints", "2");
    await body.press("ControlOrMeta+p");
    await expect(body).toHaveAttribute("data-prints", "3");
    await page.emulateMedia({ media: "print" });
    await expect(page.getByText(/choose Print \/ Save as PDF/i)).toBeVisible();
    await expect(more).toBeHidden();
  });
}
