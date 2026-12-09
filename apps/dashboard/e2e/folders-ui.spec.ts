import { expect, type Page, test } from "@playwright/test";

const noOverflow = async (page: Page) => {
  const over = await page.evaluate(
    () => (document.scrollingElement?.scrollWidth ?? 0) - innerWidth,
  );
  expect(over, "horizontal overflow px").toBeLessThanOrEqual(0);
};

const trackErrors = (page: Page) => {
  const errs: string[] = [];
  page.on("pageerror", (e) => errs.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errs.push(`console.error: ${m.text()}`);
  });
  return errs;
};

test("folders.enabled off (default): zero folder UI, zero folder requests, and zero errors", async ({
  page,
}) => {
  const errs = trackErrors(page);
  const folderRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/v1/folders")) folderRequests.push(req.url());
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
  await expect(page.getByRole("button", { name: /New folder/i })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("navigation", { name: "My Artifacts" }),
  ).toHaveCount(0);
  await expect(page.getByText("Spaces are now team folders")).toHaveCount(0);
  await noOverflow(page);
  expect(folderRequests).toEqual([]);
  expect(errs).toEqual([]);
});

test("folders.enabled off on hosted Spaces: Spaces label untouched, no banner, no folder controls", async ({
  page,
}) => {
  const errs = trackErrors(page);
  const folderRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/v1/folders")) folderRequests.push(req.url());
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/?hosted=1");
  await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
  await expect(page.getByRole("navigation", { name: "Spaces" })).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Team folders" }),
  ).toHaveCount(0);
  await expect(page.getByText("Spaces are now team folders")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /New folder/i })).toHaveCount(
    0,
  );
  await noOverflow(page);
  expect(folderRequests).toEqual([]);
  expect(errs).toEqual([]);
});

for (const scheme of ["light", "dark"] as const) {
  test(`folders.enabled on at desktop 1280px (${scheme}): rail, folder view, dialogs, trash`, async ({
    page,
  }) => {
    const errs = trackErrors(page);
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/?flags=folders.enabled");
    await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();

    // Rail keeps Inbox, shows My Artifacts folders, and expands chevron
    await expect(
      page
        .getByRole("navigation", { name: "Primary" })
        .getByRole("link", { name: /Inbox/i }),
    ).toBeVisible();
    const rail = page.getByRole("navigation", { name: "My Artifacts" });
    await expect(rail.getByRole("link", { name: "Q4 Launch" })).toBeVisible();
    await rail.getByRole("button", { name: "Expand Q4 Launch" }).click();
    await expect(
      rail.getByRole("link", { name: "Design Specs" }),
    ).toBeVisible();

    // Open Design Specs folder and verify breadcrumb + inherited share dialog
    await rail.getByRole("link", { name: "Design Specs" }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Design Specs" }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("navigation", { name: "Breadcrumb" })
        .getByRole("link", { name: "Q4 Launch" }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Folder menu" }).click();
    await page.getByRole("menuitem", { name: "Share…" }).click();
    const shareDlg = page.getByRole("dialog", { name: 'Share "Design Specs"' });
    await expect(shareDlg.getByText("bob@example.com")).toBeVisible();
    await expect(shareDlg.getByText("from Q4 Launch")).toBeVisible();
    await shareDlg.getByRole("button", { name: "Done" }).click();

    // Open New menu and create a subfolder
    await page.getByRole("button", { name: /^New$/i }).click();
    await page.getByRole("menuitem", { name: /New folder/i }).click();
    const newDlg = page.getByRole("dialog", { name: "New folder" });
    await newDlg.getByLabel("Folder name").fill("Mockups");
    await newDlg.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("link", { name: "Mockups" })).toBeVisible();

    // Trash shows trashed folder row with Restore
    await page.getByRole("link", { name: "Trash" }).click();
    await expect(page.getByText("Old Drafts")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Restore Old Drafts" }),
    ).toBeVisible();

    await noOverflow(page);
    expect(errs).toEqual([]);
  });

  test(`folders.enabled on at phone 390px (${scheme}): responsive layout, bottom sheet, no overflow`, async ({
    page,
  }) => {
    const errs = trackErrors(page);
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/f/FldQ4Launch00001?flags=folders.enabled");
    await expect(
      page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Design Specs" }),
    ).toBeVisible();

    // Phone New button opens bottom sheet modal
    await page.getByRole("button", { name: /^New$/i }).click();
    const sheet = page.getByRole("dialog", { name: "New" });
    await expect(
      sheet.getByRole("button", { name: /New folder/i }),
    ).toBeVisible();
    await expect(
      sheet.getByRole("button", { name: /New page/i }),
    ).toBeVisible();
    await expect(
      sheet.getByRole("button", { name: /Upload a file/i }),
    ).toBeVisible();
    await sheet.getByRole("button", { name: "Cancel" }).click();

    await noOverflow(page);
    expect(errs).toEqual([]);
  });

  test(`folders.enabled on hosted Spaces (${scheme}): Team folders rail, Inbox, dismissible banner, reload persistence`, async ({
    page,
  }) => {
    const errs = trackErrors(page);
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/?hosted=1&flags=folders.enabled");
    await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();

    // Primary rail keeps Inbox; personal space stays My Artifacts; shared spaces use "Team folders".
    await expect(
      page
        .getByRole("navigation", { name: "Primary" })
        .getByRole("link", { name: /Inbox/i }),
    ).toBeVisible();
    const personalNav = page.getByRole("navigation", { name: "My Artifacts" });
    await expect(
      personalNav.getByRole("link", { name: "My Artifacts" }),
    ).toBeVisible();
    await expect(
      personalNav.getByRole("link", { name: "Q4 Launch" }),
    ).toBeVisible();
    const teamNav = page.getByRole("navigation", { name: "Team folders" });
    await expect(teamNav.getByText("Team folders")).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Spaces" })).toHaveCount(
      0,
    );

    // One-time transition banner renders once with zero overflow at 1280px and 390px.
    const banner = page
      .getByRole("status")
      .filter({ hasText: "Spaces are now team folders" });
    await expect(banner).toBeVisible();
    await noOverflow(page);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(banner).toBeVisible();
    await noOverflow(page);

    // Dismiss persists across reload.
    await banner.getByRole("button", { name: "Dismiss" }).click();
    await expect(banner).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.reload();
    await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
    await expect(
      page.getByRole("navigation", { name: "Team folders" }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("navigation", { name: "My Artifacts" })
        .getByRole("link", { name: "Q4 Launch" }),
    ).toBeVisible();
    await expect(page.getByText("Spaces are now team folders")).toHaveCount(0);

    // Tree auto-expands along active path on direct folder load.
    await page.goto("/f/FldDesignSpecs02?hosted=1&flags=folders.enabled");
    await expect(
      page.getByRole("heading", { level: 1, name: "Design Specs" }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("navigation", { name: "My Artifacts" })
        .getByRole("link", { name: "Design Specs" }),
    ).toBeVisible();

    await noOverflow(page);
    expect(errs).toEqual([]);
  });
}
