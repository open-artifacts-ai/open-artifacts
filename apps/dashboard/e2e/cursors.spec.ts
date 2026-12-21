import { expect, test } from "@playwright/test";

const theme = "light";
test("enabled controls show a pointer and remain actionable", async ({
  page,
}) => {
  await page.goto("/");
  await page.evaluate((value) => {
    document.documentElement.dataset.theme = value;
  }, theme);
  const nav = page.getByRole("navigation", { name: "Primary" });
  await expect(
    nav.getByRole("link", { name: "Library", exact: true }),
  ).toHaveCSS("cursor", "pointer");
  await expect(
    page.getByRole("searchbox", { name: "Search artifacts" }),
  ).toHaveCSS("cursor", "text");

  const toggle = page.getByRole("button", { name: "Toggle navigation" });
  await expect(toggle).toHaveCSS("cursor", "pointer");
  await toggle.click();
  await expect(page.locator("[data-side][data-state]").first()).toHaveAttribute(
    "data-state",
    "collapsed",
  );

  const uploadTrigger = page.getByRole("button", {
    name: "Upload files or folder",
    exact: true,
  });
  await expect(uploadTrigger).toHaveCSS("cursor", "pointer");
  await uploadTrigger.click();
  const chooseFiles = page.getByRole("button", {
    name: "Choose files",
    exact: true,
  });
  await expect(chooseFiles).toBeVisible();
  await expect(chooseFiles).toHaveCSS("cursor", "pointer");
  const chooser = page.waitForEvent("filechooser");
  await chooseFiles.click();
  expect((await chooser).isMultiple()).toBe(true);
  await page.keyboard.press("Escape");
  await expect(chooseFiles).toHaveCount(0);

  const mine = page.getByRole("tab", { name: "Mine", exact: true });
  await expect(mine).toHaveCSS("cursor", "pointer");
  await mine.click();
  await expect(page).toHaveURL(/\/mine$/);
  await expect(mine).toHaveAttribute("aria-selected", "true");

  const account = page.getByRole("button", { name: "Account menu" });
  await expect(account).toHaveCSS("cursor", "pointer");
  await account.click();
  const signOut = page.getByRole("menuitem", { name: "Log out" });
  await expect(signOut).toBeVisible();
  await expect(signOut).toHaveCSS("cursor", "pointer");
  await page.keyboard.press("Escape");
  await expect(signOut).toHaveCount(0);

  const filter = page.locator("[data-library-filter-trigger]");
  await expect(filter).toHaveCSS("cursor", "pointer");
  await filter.click();
  const pop = page.locator("[data-library-filter-popover]");
  const firstFormat = pop
    .getByRole("group", { name: "Format" })
    .getByRole("button")
    .first();
  await expect(firstFormat).toBeVisible();
  await expect(firstFormat).toHaveCSS("cursor", "pointer");
  await firstFormat.click();
  await page.keyboard.press("Escape");
  await expect(pop).toHaveCount(0);
});
