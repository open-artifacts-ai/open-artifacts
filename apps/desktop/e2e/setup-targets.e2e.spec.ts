import { writeFile } from "node:fs/promises";
import {
  _electron as electron,
  expect,
  type Locator,
  test,
} from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

import { ensureElectronBinary } from "../scripts/ensure-electron.mjs";

let server: ViteDevServer;
test.beforeAll(async () => {
  server = await createServer({
    server: { port: 0 },
    plugins: [
      {
        name: "setup-targets",
        transformIndexHtml: {
          order: "pre",
          handler: (html) =>
            html.replace("/src/renderer/main.tsx", "/e2e/setup-targets.tsx"),
        },
      },
    ],
  });
  await server.listen();
});
test.afterAll(async () => {
  await server?.close();
});

async function checkTarget(button: Locator, face = 24) {
  await button.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const result = await button.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hits = [];
    const overlaps = [];
    for (let offset = -24; offset <= 23; offset++) {
      // Chromium can include a partial pixel at fractional boundaries.
      if (offset === -23 || offset === 22) continue;
      const sampleY = Math.ceil(y) + offset;
      if (
        Math.abs(offset + 0.5) < 22 &&
        document
          .elementsFromPoint(x, sampleY)
          .some((node) => node.matches("button, a[href]") && node !== el)
      )
        overlaps.push(offset);
      if (document.elementFromPoint(x, sampleY)?.closest("button") === el)
        hits.push(offset);
    }
    return { face: rect.height, hits, overlaps };
  });
  expect(result, button.toString()).toEqual({
    face,
    overlaps: [],
    hits: Array.from({ length: 44 }, (_, i) => i - 22),
  });
}
test.use({
  viewport: { width: 390, height: 844 },
  page: async ({ viewport }, use, testInfo) => {
    const { binaryPath, skipped } = await ensureElectronBinary();
    if (skipped) throw new Error(`Electron unavailable at ${binaryPath}`);
    const entry = testInfo.outputPath("setup-targets.cjs");
    await writeFile(
      entry,
      `const { app, BrowserWindow } = require("electron");
       let window;
       app.whenReady().then(() => {
         window = new BrowserWindow({
           ...${JSON.stringify(viewport)}, useContentSize: true, show: false,
         });
         window.loadURL("about:blank");
       });`,
    );
    const app = await electron.launch({
      executablePath: binaryPath,
      args: [entry, `--user-data-dir=${testInfo.outputPath("profile")}`],
    });
    try {
      await use(await app.firstWindow());
    } finally {
      await app.close();
    }
  },
});
for (const surface of ["onboarding", "connectors"]) {
  test(`${surface} compact controls have independent 44px targets`, async ({
    page,
  }) => {
    const url = `${server.resolvedUrls?.local[0]}?${surface}`;
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    await page.goto(url);
    await checkTarget(button("Re-check"));
    await checkTarget(page.getByRole("switch"), 28);
    const disclosure = button("Show all supported apps");
    await checkTarget(disclosure, 28);
    await disclosure.click();
    await checkTarget(button("Hide other apps"), 28);
    await checkTarget(button("Set up Pi"));
    await button("Set up Pi").click();
    await checkTarget(button("Re-check Pi"));
    await checkTarget(button("Cancel"));
    await page.goto(`${url}&guided`);
    await button("Set up Pi").click();
    await checkTarget(button("Done"));
    await page.goto(`${url}&empty`);
    await checkTarget(button("Re-check"));
    await checkTarget(disclosure, 28);
  });
}
