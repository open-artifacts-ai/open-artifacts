import { expect, type Page } from "@playwright/test";

// The signed-in user's flag selects the contract. A missing control never
// switches the test to a different layout.
export async function openDetails(page: Page, topNavV2: boolean) {
  if (topNavV2) {
    await page.getByRole("button", { name: "More actions" }).click();
    await page
      .getByRole("menuitem", { name: "Properties", exact: true })
      .click();
  } else {
    await page.getByRole("button", { name: /^Version: / }).click();
    await page.getByRole("tab", { name: "Details" }).click();
  }
  const details = page.locator(".oa-details");
  await expect(details.getByText("Format", { exact: true })).toBeVisible();
  return details;
}

export async function expectReadOnlyDetails(page: Page, topNavV2: boolean) {
  const details = await openDetails(page, topNavV2);
  await expect(details.locator("form, .info-actions, button")).toHaveCount(0);
}

export async function expectViewerShare(page: Page, topNavV2: boolean) {
  const share = page.getByRole("button", { name: "Share", exact: true });
  if (!topNavV2) {
    await expect(share).toHaveCount(0);
    return;
  }
  // #4700 gives a member viewer a copy-only popover.
  await share.click();
  const dialog = page.getByRole("dialog", { name: "Share artifact" });
  await expect(
    dialog.getByRole("button", { name: "Copy link", exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Close share" }),
  ).toBeVisible();
  await expect(dialog.getByRole("button")).toHaveCount(2);
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}
