import { expect, test } from "@playwright/test";

const owner = "Cd5fGhJkLm6nPqRs";
const viewer = "HjAmNpQrSt2uVwXy";

for (const width of [390, 1280]) {
  for (const id of [owner, viewer]) {
    test(`flat shelf, Share and More for ${id === owner ? "owner" : "viewer"} at ${width}px`, async ({
      page,
      context,
    }) => {
      await page.setViewportSize({ width, height: 810 });
      await context.route("**/api/v1/artifacts/*/attachments", (route) =>
        route.fulfill({
          json: {
            items: [
              {
                accessible: true,
                artifactId: "De6gHjKmNp7qRsTu",
                title: "Meeting notes",
                format: "markdown",
                label: null,
                position: 0,
                attachedAt: "2026-12-01T10:00:00.000Z",
                visibility: "private",
                attachmentOnly: false,
              },
            ],
          },
        }),
      );
      await page.goto(
        `/a/${id}?mock=foryou&asks=1&flags=viewer.top_nav_v2,artifacts.attachments,share.panel_v2=${width === 390}`,
      );
      const files = page.getByRole("button", { name: "Files, 1 attached" });
      await files.click();
      const shelf = page.getByRole("complementary", { name: "Side panel" });
      await expect(shelf.getByRole("tab")).toHaveText([
        /Comments/,
        /Files/,
        "Info",
      ]);
      await expect(shelf.getByText("Meeting notes")).toBeVisible();
      await expect(
        shelf.getByRole("button", { name: "Attach", exact: true }),
      ).toHaveCount(id === owner ? 1 : 0);
      await page.getByRole("button", { name: "Share", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Share artifact" });
      await expect(dialog.getByRole("tab")).toHaveCount(0);
      await expect(
        dialog.getByRole("button", { name: "Copy link" }),
      ).toBeVisible();
      await expect(
        dialog.getByRole("button", { name: "Invite", exact: true }),
      ).toHaveCount(id === owner ? 1 : 0);
      if (id === owner) {
        await dialog.getByRole("button", { name: /Manage access/ }).click();
        await expect(
          dialog.getByText("General access", { exact: true }),
        ).toBeVisible();
      }
      await page.keyboard.press("Escape");
      await expect(shelf.getByRole("tab", { name: /Files/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await shelf.getByRole("tab", { name: /Comments/ }).click();
      await expect(shelf.getByRole("tablist")).toHaveCount(1);
      await expect(shelf.getByRole("button", { name: /^Asks/ })).toBeVisible();
      if (id === owner) {
        await shelf.getByRole("button", { name: /^Resolved/ }).click();
        await expect(shelf.locator("[data-resolved-line]")).toHaveCount(1);
        await shelf.getByRole("button", { name: /^Asks/ }).click();
        await expect(shelf.locator("[data-resolved-line]")).toHaveCount(0);
        await expect(shelf.locator("[data-thread]").first()).toBeVisible();
      }
      await page.getByRole("button", { name: "More actions" }).click();
      const menu = page.getByRole("menu");
      for (const name of ["Make a copy", "Delete"])
        await expect(menu.getByRole("menuitem", { name })).toHaveCount(
          id === owner ? 1 : 0,
        );
      await menu.getByRole("menuitem", { name: "Version history" }).click();
      await expect(shelf.getByRole("tablist")).toHaveCount(0);
      await expect(shelf.getByRole("list", { name: "Versions" })).toBeVisible();
      if (id === owner) {
        await shelf.locator('[data-version="1"]').click();
        await expect(page).toHaveURL(/\/v\/1/);
        await page.getByRole("button", { name: "New version" }).click();
        await expect(page).not.toHaveURL(/\/v\/1/);
      }
    });
  }
}
