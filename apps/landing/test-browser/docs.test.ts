import { CONNECTOR_DOCS_URLS } from "@oa/desktop-core";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const server = createTestHarness({
  workers: [{ configPath: "./wrangler.jsonc" }],
});
let base: URL;
let browser: Browser;
beforeAll(async () => {
  ({ url: base } = await server.listen());
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  await server.close();
});

it("serves Desktop’s exact links and Markdown mirrors through Workers", async () => {
  for (const url of Object.values(CONNECTOR_DOCS_URLS)) {
    const { pathname } = new URL(url);
    const response = await fetch(new URL(pathname, base));
    expect(response.status, url).toBe(200);
    expect(await response.text(), url).toContain(`href="${pathname}.md"`);
    const markdown = await fetch(new URL(`${pathname}.md`, base));
    expect(markdown.status, url).toBe(200);
    expect(await markdown.text(), url).toMatch(/^# /);
  }
});

for (const width of [1280, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    it(`keeps docs navigation and code in view at ${width}px in ${colorScheme}`, async () => {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        colorScheme,
      });
      for (const [path, current] of [
        ["/docs", "/docs/get-started/"],
        ["/docs/desktop/", "/docs/desktop/"],
        ["/docs/connectors/", "/docs/connect-agents/"],
        ["/docs/claude-and-chatgpt/", "/docs/claude-and-chatgpt/"],
        ["/docs/connectors/codex", "/docs/connectors/codex/"],
        ["/docs/connectors/chatgpt", "/docs/connectors/chatgpt/"],
        ["/docs/setup/", "/docs/setup/"],
        ["/docs/mcp-tools/", "/docs/mcp-tools/"],
      ]) {
        await page.goto(new URL(path, base).href);
        await page.evaluate(() => document.fonts.ready);
        const nav = page.getByRole("navigation", { name: "Docs" });
        expect(await nav.getByRole("link").first().getAttribute("href")).toBe(
          "/docs/get-started/",
        );
        expect(
          await nav.locator('[aria-current="page"]').getAttribute("href"),
        ).toBe(current);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
          path,
        ).toBe(width);
        if (path === "/docs/mcp-tools/" || path === "/docs/setup/") {
          const firstColWidths = await page
            .locator(".prose table tr td:first-child")
            .evaluateAll((cells) =>
              cells.map((c) => c.getBoundingClientRect().width),
            );
          expect(
            Math.min(...firstColWidths),
            `${path} key column width`,
          ).toBeGreaterThanOrEqual(path === "/docs/mcp-tools/" ? 120 : 90);
        }
        if (width === 390) {
          expect(
            await page
              .locator("pre")
              .evaluateAll((blocks) =>
                blocks.every((block) => block.scrollWidth <= block.clientWidth),
              ),
            path,
          ).toBe(true);
        }
      }
      await page.close();
    });
  }
}
