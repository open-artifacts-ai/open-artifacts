import { expect, test } from "@playwright/test";

for (const width of [1280, 390]) {
  test(`an owner confirms promotion in Members at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/settings/members?hosted=1");
    const role = page.getByRole("combobox", { name: "Role for Bob Builder" });
    const name = "Bob Builder";
    await role.click();
    await page.getByRole("option", { name: "Make owner" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("manage sign-in settings");
    const response = page.waitForResponse(
      (r) =>
        r.request().method() === "PATCH" &&
        r.url().includes("/api/v1/members/"),
    );
    await dialog.getByRole("button", { name: "Make owner" }).click();
    expect((await response).status()).toBe(200);
    for (const owner of ["Ada Lovelace", name]) {
      await expect(
        page.getByRole("combobox", { name: `Role for ${owner}` }),
      ).toBeDisabled();
      await expect(
        page.getByRole("button", { name: `More for ${owner}` }),
      ).toBeVisible();
    }
    await page.getByRole("button", { name: "More for Ada Lovelace" }).click();
    await page.getByRole("menuitem", { name: "Leave instance" }).click();
    await expect(dialog).toContainText(
      "You hold billing, so you can't leave yet.",
    );
    await expect(
      dialog.getByRole("button", { name: "Leave instance" }),
    ).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "More for Bob Builder" }).click();
    await page.getByRole("menuitem", { name: "Make member" }).click();
    await expect(role).toBeEnabled();
    await expect(role).toHaveText("Member");
  });
}
