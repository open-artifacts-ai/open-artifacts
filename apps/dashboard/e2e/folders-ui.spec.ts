import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";

const SHOTS_DIR = process.env.OA_FOLDER_GRID_SHOTS_DIR;
const MOCK_HTML = "/tmp/mock-folder-view-v3.html";

async function snap(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({
    path: path.join(SHOTS_DIR, `${name}.png`),
    animations: "disabled",
  });
}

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

  test(`folder view grid default + Grid/List picker persistence at desktop 1280px and mobile 390px (${scheme})`, async ({
    page,
  }) => {
    const errs = trackErrors(page);
    await page.emulateMedia({ colorScheme: scheme });

    // Desktop 1280px: defaults to preview grid (ArtifactCard).
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/f/FldQ4Launch00001?flags=folders.enabled");
    await page.evaluate(() => localStorage.removeItem("oa.library.view"));
    await page.reload();
    await expect(
      page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeVisible();

    const layoutGroup = page.getByRole("group", { name: "Folder layout" });
    const gridBtn = layoutGroup.getByRole("button", { name: "Grid view" });
    const listBtn = layoutGroup.getByRole("button", { name: "List view" });

    await expect(gridBtn).toHaveAttribute("aria-pressed", "true");
    await expect(listBtn).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".lib-card").first()).toBeVisible();
    await expect(page.locator(".lib-row")).toHaveCount(0);
    await noOverflow(page);
    await snap(page, `folder-grid-desktop-1280-${scheme}`);

    // Switch to List -> renders ArtifactRow, writes ?view=list and oa.library.view.
    await listBtn.click();
    await expect(page).toHaveURL(/view=list/);
    await expect(listBtn).toHaveAttribute("aria-pressed", "true");
    await expect(gridBtn).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".lib-row").first()).toBeVisible();
    await expect(page.locator("[data-library-list-header]")).toBeVisible();
    await expect(page.locator(".lib-card")).toHaveCount(0);
    expect(
      await page.evaluate(() => localStorage.getItem("oa.library.view")),
    ).toBe("list");
    await noOverflow(page);
    await snap(page, `folder-list-desktop-1280-${scheme}`);

    // Persists across reload.
    await page.reload();
    await expect(
      page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeVisible();
    await expect(page).toHaveURL(/view=list/);
    await expect(listBtn).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".lib-row").first()).toBeVisible();

    // Persists across navigation into a subfolder without ?view= in href.
    await page.getByRole("link", { name: "Design Specs" }).first().click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Design Specs" }),
    ).toBeVisible();
    await expect(listBtn).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".lib-row").first()).toBeVisible();

    // Persists across navigation to root Library (with library.header_v2 ON).
    await page.goto("/?hosted=solo&flags=folders.enabled,library.header_v2");
    await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
    await expect(page.locator(".lib-row").first()).toBeVisible();

    // Switch back to Grid inside folder with header_v2 ON.
    await page.goto(
      "/f/FldQ4Launch00001?hosted=solo&flags=folders.enabled,library.header_v2",
    );
    await expect(
      page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeVisible();
    await expect(listBtn).toHaveAttribute("aria-pressed", "true");
    await gridBtn.click();
    await expect(page).toHaveURL(/view=grid/);
    await expect(gridBtn).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".lib-card").first()).toBeVisible();
    expect(
      await page.evaluate(() => localStorage.getItem("oa.library.view")),
    ).toBe("grid");

    // Mobile 390px: Grid default (full-width single column) and List switched, compact icon toggle beside + New, 0px overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/f/FldQ4Launch00001?flags=folders.enabled");
    await expect(
      page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeVisible();
    await expect(gridBtn).toHaveAttribute("aria-pressed", "true");
    const firstCard = page.locator(".lib-card").first();
    await expect(firstCard).toBeVisible();
    const cardGrid = firstCard.locator("..");
    const [cardBox, gridBox, { padLeft, padRight }] = await Promise.all([
      firstCard.boundingBox(),
      cardGrid.boundingBox(),
      cardGrid.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          padLeft: Number.parseFloat(style.paddingLeft) || 0,
          padRight: Number.parseFloat(style.paddingRight) || 0,
        };
      }),
    ]);
    expect(cardBox).not.toBeNull();
    expect(gridBox).not.toBeNull();
    const gridContentWidth = (gridBox?.width ?? 0) - padLeft - padRight;
    expect(gridContentWidth).toBeGreaterThan(0);
    expect(
      Math.abs((cardBox?.width ?? 0) - gridContentWidth),
      "FolderView ArtifactCard spans full parent grid content width on 390px phone",
    ).toBeLessThanOrEqual(2);
    await noOverflow(page);
    await snap(page, `folder-grid-mobile-390-${scheme}`);

    await listBtn.click();
    await expect(page).toHaveURL(/view=list/);
    await expect(listBtn).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".lib-row").first()).toBeVisible();
    await noOverflow(page);
    await snap(page, `folder-list-mobile-390-${scheme}`);

    expect(errs).toEqual([]);
  });
}

test.describe("Design of Record Section 5 reference shots", () => {
  test.skip(
    !SHOTS_DIR || !existsSync(MOCK_HTML),
    "Only runs when OA_FOLDER_GRID_SHOTS_DIR is set and /tmp/mock-folder-view-v3.html exists",
  );

  for (const scheme of ["light", "dark"] as const) {
    test(`captures Section 5 mock reference shots (${scheme})`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`file://${MOCK_HTML}#s-folder`);
      await page.locator(`[data-theme-pick="${scheme}"]`).click();
      await page.locator("#folder-proto").scrollIntoViewIfNeeded();
      await snap(page, `mock-s5-grid-desktop-1280-${scheme}`);

      await page.locator("#btn-fview-list").click();
      await snap(page, `mock-s5-list-desktop-1280-${scheme}`);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator("#s-folder .phone-grid").scrollIntoViewIfNeeded();
      await snap(page, `mock-s5-mobile-390-${scheme}`);
    });
  }
});
