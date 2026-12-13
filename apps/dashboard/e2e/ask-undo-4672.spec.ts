import { expect, test } from "@playwright/test";

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Undo send and Unsend at ${width}px in ${theme}`, async ({ page }) => {
      test.setTimeout(90_000);
      const writes: string[] = [];
      page.on("request", (r) => {
        if (new URL(r.url()).pathname.endsWith("/answer"))
          writes.push(r.method());
      });
      await page.clock.install({ time: new Date("2026-12-13T10:00:00Z") });
      await page.setViewportSize({ width, height: 1200 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=deciders&flags=asks.undo_send");
      await page.getByRole("button", { name: /asks? for you$/ }).click();
      const card = page
        .locator("[data-ask]")
        .filter({ hasText: "Which hero image goes on the launch post?" });
      const button = (name: string) =>
        card.getByRole("button", { name, exact: true });
      const choice = card.locator('[data-option="b"]');
      await expect(choice).toBeVisible();
      await page.clock.pauseAt(new Date("2026-12-13T10:02:00Z"));
      await choice.click();
      await expect(card).toContainText("Sending in 5s");
      await expect(choice).toHaveAttribute("aria-pressed", "true");
      const shot = async (state: string) => {
        const bar = card.locator(".snack");
        expect(
          await bar.evaluate((el) => el.scrollWidth <= el.clientWidth),
        ).toBe(true);
        if (process.env.DESIGN_SHOTS_DIR) {
          await page.mouse.move(0, 0);
          await bar.screenshot({
            path: `${process.env.DESIGN_SHOTS_DIR}/bar-${width}-${theme}-${state}.png`,
            animations: "disabled",
          });
          await card.screenshot({
            path: `${process.env.DESIGN_SHOTS_DIR}/app-${width}-${theme}-${state}.png`,
            animations: "disabled",
          });
        }
      };
      await shot("pending");
      await page.clock.fastForward(4000);
      await expect(card).toContainText("Sending in 1s");
      await button("Undo send").click();
      await page.clock.fastForward(1100);
      expect(writes).toEqual([]);
      await expect(choice).toBeEnabled();
      await choice.click();
      await page.clock.resume();
      await button("Send now").click();
      await expect(button("Unsend")).toBeVisible();
      await expect(button("Add to your answer")).toBeVisible();
      await shot("sent");
      await button("Change").click();
      await card.locator('[data-option="a"]').click();
      await button("Undo send").click();
      await expect(choice).toHaveAttribute("aria-pressed", "true");
      await expect(button("Change")).toBeFocused();
      expect(writes).toEqual(["POST"]);
      await button("Unsend").click();
      await expect(choice).toBeEnabled();
      await expect(card).toContainText("Answer unsent");
      expect(writes).toEqual(["POST", "DELETE"]);
      await choice.click();
      await page.clock.fastForward(5000);
      await expect(button("Unsend")).toBeVisible();
      await page.clock.fastForward(300000);
      await expect(card.locator(".snack")).toHaveCount(0);
      await expect(button("Change")).toBeVisible();
      await expect(button("Add to your answer")).toBeVisible();
      expect(writes).toEqual(["POST", "DELETE", "POST"]);
    });
  }
}
