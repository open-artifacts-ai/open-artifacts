import { expect, type Page, test } from "@playwright/test";

const url = "/settings/profile?flags=settings.theme_picker,app.command_palette";
const radio = (page: Page, name: string) =>
  page.getByRole("radio", { name, exact: true });
const stored = (page: Page) =>
  page.evaluate(() => localStorage.getItem("oa:theme"));

for (const os of ["light", "dark"] as const) {
  const opposite = os === "light" ? "dark" : "light";
  const label = opposite === "dark" ? "Dark" : "Light";
  test(`pre-paint override on a ${os} OS with the app bundle blocked`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: os });
    await page.addInitScript(
      (choice) => localStorage.setItem("oa:theme", choice),
      opposite,
    );
    await page.route("**/src/main.tsx*", (route) => route.abort());
    await page.goto(url);
    await expect(page.locator("#root")).toBeEmpty();
    await expect(page.locator("html")).toHaveAttribute("data-theme", opposite);
    await expect(page.locator("html")).toHaveCSS(
      "background-color",
      opposite === "light" ? "rgb(238, 240, 243)" : "rgb(19, 21, 24)",
    );
  });

  for (const width of [1280, 390]) {
    test(`Profile appearance at ${width}px, ${os} OS`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: os });
      await page.goto(url);
      const root = page.locator("html");
      const system = radio(page, "System");
      await expect(system).toBeChecked();
      await expect(root).toHaveCSS("color-scheme", os);
      await system.focus();
      await page.keyboard.press(
        opposite === "dark" ? "ArrowLeft" : "ArrowRight",
      );
      await expect(radio(page, label)).toBeFocused();
      await expect(radio(page, label)).toBeChecked();
      await expect(root).toHaveCSS("color-scheme", opposite);
      expect(await stored(page)).toBe(opposite);
      await page.reload();
      await expect(radio(page, label)).toBeChecked();
      await page.emulateMedia({ colorScheme: opposite });
      await expect(root).toHaveCSS("color-scheme", opposite);
      await page.emulateMedia({ colorScheme: os });
      await expect(root).toHaveCSS("color-scheme", opposite);
      await radio(page, label).press("Home");
      await expect(system).toBeChecked();
      await expect(root).not.toHaveAttribute("data-theme", /.+/);
      await expect(root).toHaveCSS("color-scheme", os);
      await page.emulateMedia({ colorScheme: opposite });
      await expect(root).toHaveCSS("color-scheme", opposite);
      await expect(system).toBeChecked();
      expect(await stored(page)).toBe("system");
      const name = page.getByLabel("Display name", { exact: true });
      await name.fill(
        "Maya Chen Garcia, International Research and Development Team",
      );
      await page.evaluate(() => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key === "oa:theme") {
            Storage.prototype.setItem = write;
            throw new DOMException("Full", "QuotaExceededError");
          }
          write.call(this, key, value);
        };
      });
      await radio(page, os === "light" ? "Light" : "Dark").click();
      await expect(page.getByRole("alert")).toContainText(
        "Couldn’t save appearance.",
      );
      await expect(system).toBeChecked();
      expect(await stored(page)).toBe("system");
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth,
        ),
      ).toBe(0);
      await page.getByRole("button", { name: "Retry" }).click();
      await expect(root).toHaveAttribute("data-theme", os);
      await expect(page.getByRole("alert")).toHaveCount(0);
      await expect(name).toHaveValue(
        "Maya Chen Garcia, International Research and Development Team",
      );
    });
  }
}

test("the palette and Profile sync in both directions across tabs", async ({
  page,
  context,
}) => {
  const peer = await context.newPage();
  for (const tab of [page, peer]) {
    await tab.emulateMedia({ colorScheme: "dark" });
    await tab.goto(url);
    await expect(radio(tab, "System")).toBeChecked();
  }
  await page.getByRole("switch", { name: "Keyboard shortcuts" }).click();
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  await dialog.getByRole("combobox").fill("toggle");
  await dialog.getByRole("option", { name: /Toggle Light/ }).click();
  await expect(radio(peer, "Light")).toBeChecked();
  await expect(radio(page, "Light")).toBeChecked();
  await radio(peer, "Dark").click();
  await expect(radio(page, "Dark")).toBeChecked();
  await radio(peer, "System").click();
  await expect(radio(page, "System")).toBeChecked();
  await peer.close();
});
