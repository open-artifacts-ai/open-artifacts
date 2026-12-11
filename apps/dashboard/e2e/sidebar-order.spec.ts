import { expect, test } from "@playwright/test";

test("desktop sidebar orders primary nav as Library, Inbox, Decisions (#3534, asks.phase2 GA)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const primary = page.getByRole("navigation", { name: "Primary" });
  const links = primary.getByRole("link");
  await expect(links).toHaveCount(3);
  await expect(links.nth(0)).toHaveAttribute("href", "/");
  await expect(links.nth(0)).toContainText("Library");
  await expect(links.nth(0)).toHaveAttribute("aria-current", "page");
  await expect(links.nth(1)).toHaveAttribute("href", "/inbox");
  await expect(links.nth(1)).toContainText("Inbox");
  await expect(links.nth(2)).toHaveAttribute("href", "/decisions");
  await expect(links.nth(2)).toContainText("Decisions");

  const workspace = page.getByRole("navigation", { name: "Workspace" });
  const wsLinks = workspace.getByRole("link");
  await expect(wsLinks).toHaveCount(3);
  await expect(wsLinks.nth(0)).toContainText("Archived");
  await expect(wsLinks.nth(1)).toContainText("Trash");
  await expect(wsLinks.nth(2)).toContainText("Settings");

  await links.nth(1).click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(links.nth(1)).toHaveAttribute("aria-current", "page");
});

test("mobile drawer orders primary nav as Library, Inbox, Decisions (#3534, asks.phase2 GA)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "Toggle navigation" }).click();
  const primary = page.getByRole("navigation", { name: "Primary" });
  const links = primary.getByRole("link");
  await expect(links).toHaveCount(3);
  await expect(links.nth(0)).toHaveAttribute("href", "/");
  await expect(links.nth(0)).toContainText("Library");
  await expect(links.nth(1)).toHaveAttribute("href", "/inbox");
  await expect(links.nth(1)).toContainText("Inbox");
  await expect(links.nth(2)).toHaveAttribute("href", "/decisions");
  await expect(links.nth(2)).toContainText("Decisions");
});
