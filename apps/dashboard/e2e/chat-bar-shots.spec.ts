// #3832: shots of the chat bar for the design review, only when
// CHAT_SHOTS_DIR is set (CI writes nothing).
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";

const OUT = process.env.CHAT_SHOTS_DIR;

async function open(page: Page, width: number, scheme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: scheme });
  await page.setViewportSize({ width, height: 844 });
  await page.clock.install({ time: new Date("2026-12-03T12:00:00Z") });
  await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=bus");
  await page
    .getByRole("button", { name: /^Comments/ })
    .first()
    .click();
  await page.getByRole("tab", { name: "Chat", exact: true }).click();
  await page.getByRole("button", { name: "Pick an agent" }).click();
  await page.getByLabel("Who answers this page?").selectOption({
    label: "manager (github.com/open-artifacts-ai/open-artifacts)",
  });
  await page.getByRole("button", { name: "Save agent" }).click();
  await expect(page.getByText("No agent is answering.")).toHaveCount(0);
}

async function shot(page: Page, name: string) {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${OUT}/${name}.png`, animations: "disabled" });
}

for (const scheme of ["light", "dark"] as const) {
  for (const width of [1280, 390]) {
    test(`chat bar ${width} ${scheme}`, async ({ page }) => {
      await open(page, width, scheme);
      const field = page.getByRole("textbox", { name: "Message" });
      await shot(page, `${width}-${scheme}-empty`);
      await field.fill("Are you there?");
      await shot(page, `${width}-${scheme}-text`);
      const upload = page.waitForRequest(
        (req) =>
          req.method() === "PUT" && req.url().includes("/__mock-chat-upload/"),
      );
      await page
        .locator("#oa-panel-chat [data-attach-input]")
        .setInputFiles(
          fileURLToPath(new URL("./fixtures/chat-photo.heic", import.meta.url)),
        );
      await upload;
      await expect(page.locator("[data-attached] img")).toBeVisible();
      await shot(page, `${width}-${scheme}-photo`);
    });
  }
}
