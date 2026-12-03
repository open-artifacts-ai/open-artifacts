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
    await expect(
      page
        .getByRole("listitem")
        .filter({ hasText: name })
        .getByText("Owner", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Leave instance" }).click();
    await expect(
      dialog.getByRole("button", { name: "Hand over billing" }),
    ).toBeDisabled();
    await dialog
      .getByLabel("New billing contact")
      .selectOption({ label: name });
    await dialog.getByRole("button", { name: "Hand over billing" }).click();
    await expect(
      dialog.getByRole("button", { name: "Leave instance" }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(
      page.getByRole("listitem").filter({ hasText: name }),
    ).toContainText("Billing contact");
    await page.getByRole("button", { name: "Leave instance" }).click();
    const left = page.waitForResponse(
      (r) =>
        r.request().method() === "DELETE" &&
        r.url().includes("/api/v1/members/"),
    );
    await dialog.getByRole("button", { name: "Leave instance" }).click();
    expect((await left).status()).toBe(204);
  });
}
