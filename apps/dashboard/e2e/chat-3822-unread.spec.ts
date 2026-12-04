import { expect, test } from "@playwright/test";

// #3822: a delivered message the agent has not read after 60 s shows the mock's stopped notice.
const shots = process.env.CHAT_SHOTS_DIR;

for (const scheme of ["light", "dark"] as const) {
  for (const width of [1280, 390]) {
    test(`unread line at ${width}px, ${scheme}`, async ({ page }) => {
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
      const input = page.getByRole("textbox", { name: "Message" });
      await input.fill("Are you there?");
      await input.press("Enter");
      const line = page.getByText(
        "manager has not read your message. Its session may be older than page chat. Restart it, or pick another agent.",
      );
      await expect(line).toHaveCount(0);
      await page.clock.fastForward(61_000);
      // Let the 5 s chat poll run again after the jump.
      await expect(async () => {
        await page.clock.runFor(5_000);
        await expect(line).toBeVisible({ timeout: 500 });
      }).toPass();
      await expect(
        page
          .locator("#oa-panel-chat .stop")
          .getByRole("button", { name: "Pick an agent" }),
      ).toBeVisible();
      if (shots)
        await page
          .locator("#oa-panel-chat")
          .screenshot({ path: `${shots}/unread-${width}-${scheme}.png` });
    });
  }
}
