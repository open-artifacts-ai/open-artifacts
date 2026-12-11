import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";

const SHOTS_DIR = process.env.OA_FOLDER_GRID_SHOTS_DIR;
const MOCK_HTML =
  process.env.OA_FOLDER_MOCK_HTML ?? "/tmp/mock-4223-folder-searchbox.html";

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

test("folders.enabled off (kill-switch): zero folder UI, zero folder requests, and zero errors", async ({
  page,
}) => {
  const errs = trackErrors(page);
  const folderRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/v1/folders")) folderRequests.push(req.url());
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/?flags=folders.enabled=false");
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
  await page.goto("/?hosted=1&flags=folders.enabled=false");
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
    // The legacy folder header (New sheet): library.header_v2 is GA, so pin it off.
    await page.goto(
      "/f/FldQ4Launch00001?flags=folders.enabled,library.header_v2=false",
    );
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
    // The legacy folder header: library.header_v2 is GA, so this test pins it off.
    const errs = trackErrors(page);
    await page.emulateMedia({ colorScheme: scheme });

    // Desktop 1280px: defaults to preview grid (ArtifactCard).
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(
      "/f/FldQ4Launch00001?flags=folders.enabled,library.header_v2=false",
    );
    await page.evaluate(() => localStorage.removeItem("oa.library.view"));
    await page.reload();
    await expect(
      page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeVisible();

    const layoutGroup = page.getByRole("group", { name: "Folder layout" });
    const gridBtn = layoutGroup.getByRole("button", { name: "Grid view" });
    const listBtn = layoutGroup.getByRole("button", { name: "List view" });
    const headerActions = page.locator("[data-folder-actions]");

    await expect(gridBtn).toHaveAttribute("aria-pressed", "true");
    await expect(listBtn).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".lib-card").first()).toBeVisible();
    await expect(page.locator(".lib-row")).toHaveCount(0);

    // #4193: Compact 38px subfolder chip matching Library + size-6 overflow menu.
    const subChip = page.locator("[data-folder-chip]").first();
    await expect(subChip).toBeVisible();
    const chipBox = await subChip.boundingBox();
    expect(chipBox).not.toBeNull();
    expect(chipBox?.height ?? 0, "compact subfolder chip height").toBeCloseTo(
      38,
      0,
    );
    const chipMore = subChip.getByRole("button", { name: /^Actions for / });
    await expect(chipMore).toBeVisible();
    const moreBox = await chipMore.boundingBox();
    expect(moreBox?.width ?? 0, "compact size-6 overflow width").toBeCloseTo(
      24,
      0,
    );
    expect(moreBox?.height ?? 0, "compact size-6 overflow height").toBeCloseTo(
      24,
      0,
    );

    // #4193: Inline Select button sits in [data-folder-actions] with zero extra row at rest.
    await expect(page.getByRole("button", { name: "Select" })).toHaveCount(1);
    const selectBtn = headerActions.getByRole("button", { name: "Select" });
    await expect(selectBtn).toBeVisible();
    await expect(selectBtn).toHaveAttribute("aria-pressed", "false");
    await expect(
      page.getByRole("group", { name: "Selection actions" }),
    ).toHaveCount(0);
    const [selectBox, layoutBox, newBox] = await Promise.all([
      selectBtn.boundingBox(),
      layoutGroup.boundingBox(),
      headerActions.getByRole("button", { name: /^New$/i }).boundingBox(),
    ]);
    expect(selectBox).not.toBeNull();
    expect(layoutBox).not.toBeNull();
    expect(newBox).not.toBeNull();
    expect(
      Math.abs((selectBox?.y ?? 0) - (layoutBox?.y ?? 0)),
      "Select aligns on same header row as Grid/List toggle",
    ).toBeLessThanOrEqual(4);
    expect(
      Math.abs((layoutBox?.y ?? 0) - (newBox?.y ?? 0)),
      "Grid/List toggle aligns on same header row as New",
    ).toBeLessThanOrEqual(4);
    // #4223: Zero duplicate in-page search bar inside FolderView; single top SearchBox
    // displays removable `in Q4 Launch ×` scope chip with zero horizontal overflow.
    await expect(page.locator("[data-folder-search-bar]")).toHaveCount(0);
    await expect(page.getByRole("searchbox")).toHaveCount(1);
    const scopeChip = page.locator("header [data-scope-chip]");
    await expect(scopeChip).toBeVisible();
    await expect(scopeChip).toHaveAttribute("data-scope-kind", "folder");
    await expect(scopeChip).toContainText("in Q4 Launch");
    await expect(
      scopeChip.getByRole("button", { name: "Search everywhere" }),
    ).toBeVisible();

    await noOverflow(page);
    await snap(page, `folder-grid-desktop-1280-${scheme}`);

    // #4193: Clicking Select switches to Done, opens Selection actions bar ABOVE Pages heading,
    // and clicking a page title toggles selection without navigating away from /f/:folderId.
    await selectBtn.click();
    const doneBtn = headerActions.getByRole("button", { name: "Done" });
    await expect(doneBtn).toBeVisible();
    await expect(doneBtn).toHaveAttribute("aria-pressed", "true");
    const selBar = page.getByRole("group", { name: "Selection actions" });
    await expect(selBar).toBeVisible();
    await expect(selBar.getByText("0 selected")).toBeVisible();

    const pagesHeading = page.getByRole("heading", { level: 2, name: "Pages" });
    const [selBarBox, pagesHeadingBox] = await Promise.all([
      selBar.boundingBox(),
      pagesHeading.boundingBox(),
    ]);
    expect(selBarBox).not.toBeNull();
    expect(pagesHeadingBox).not.toBeNull();
    expect(
      selBarBox?.y ?? 0,
      "Folder View desktop selection bar renders above Pages heading",
    ).toBeLessThan(pagesHeadingBox?.y ?? 0);

    // Click the page title link in Grid view: toggles selection once, outlines card, keeps /f/:folderId URL.
    const firstGridCard = page.locator(".lib-card").first();
    await firstGridCard.getByRole("link").click();
    await expect(page).toHaveURL(/\/f\/FldQ4Launch00001/);
    await expect(selBar.getByText("1 selected")).toBeVisible();
    await expect(firstGridCard).toHaveAttribute("data-selected", "true");
    // #4252 P3 (c): FolderView keeps PR-base / v7:606 Delete color-mix border and no mobile Selected cue.
    await expect(firstGridCard.locator("[data-card-selected-cue]")).toHaveCount(
      0,
    );
    const folderDeleteBorder = await selBar
      .getByRole("button", { name: "Delete" })
      .evaluate((el) => {
        const probeMix = document.createElement("span");
        probeMix.style.borderColor =
          "color-mix(in srgb, var(--oa-danger) 40%, var(--oa-border))";
        const probeFull = document.createElement("span");
        probeFull.style.borderColor = "var(--oa-danger)";
        document.body.append(probeMix, probeFull);
        const expectedMix = getComputedStyle(probeMix).borderTopColor;
        const fullDanger = getComputedStyle(probeFull).borderTopColor;
        probeMix.remove();
        probeFull.remove();
        return {
          actual: getComputedStyle(el).borderTopColor,
          expectedMix,
          fullDanger,
        };
      });
    expect(folderDeleteBorder.actual).toBe(folderDeleteBorder.expectedMix);
    expect(folderDeleteBorder.actual).not.toBe(folderDeleteBorder.fullDanger);
    await noOverflow(page);
    await snap(page, `folder-select-desktop-1280-${scheme}`);

    // Keyboard Space and Enter on the focused Grid checkbox each toggle cleanly once (no double-toggle).
    const firstGridCheckbox = firstGridCard.getByRole("checkbox");
    await firstGridCheckbox.focus();
    await page.keyboard.press("Space");
    await expect(selBar.getByText("0 selected")).toBeVisible();
    await expect(firstGridCard).not.toHaveAttribute("data-selected", "true");
    await page.keyboard.press("Space");
    await expect(selBar.getByText("1 selected")).toBeVisible();
    await expect(firstGridCard).toHaveAttribute("data-selected", "true");
    await page.keyboard.press("Enter");
    await expect(selBar.getByText("0 selected")).toBeVisible();
    await expect(firstGridCard).not.toHaveAttribute("data-selected", "true");
    await page.keyboard.press("Enter");
    await expect(selBar.getByText("1 selected")).toBeVisible();
    await expect(firstGridCard).toHaveAttribute("data-selected", "true");

    // Clicking Done exits selection mode cleanly back to Select.
    await doneBtn.click();
    await expect(selBar).toHaveCount(0);
    await expect(selectBtn).toBeVisible();
    await expect(selectBtn).toHaveAttribute("aria-pressed", "false");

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

    // List view selection: clicking a row title link toggles selection once and keeps /f/:folderId URL.
    await selectBtn.click();
    await expect(selBar).toBeVisible();
    const firstListRow = page.locator(".lib-row").first();
    const firstListCell = firstListRow.locator("[data-row-title-cell]");
    const [listChkBox, listIconBox, listLinkBox] = await Promise.all([
      firstListCell.getByRole("checkbox").boundingBox(),
      firstListCell.locator("svg").first().boundingBox(),
      firstListCell.getByRole("link").boundingBox(),
    ]);
    expect((listChkBox?.x ?? 0) + (listChkBox?.width ?? 0)).toBeLessThanOrEqual(
      (listIconBox?.x ?? 0) + 1,
    );
    expect(
      (listIconBox?.x ?? 0) + (listIconBox?.width ?? 0),
    ).toBeLessThanOrEqual((listLinkBox?.x ?? 0) + 1);
    await firstListRow.getByRole("link").click();
    await expect(page).toHaveURL(/\/f\/FldQ4Launch00001/);
    await expect(selBar.getByText("1 selected")).toBeVisible();
    await expect(firstListRow).toHaveAttribute("data-selected", "true");

    // Keyboard Space and Enter on the focused List checkbox each toggle cleanly once (no double-toggle).
    const firstListCheckbox = firstListRow.getByRole("checkbox");
    await firstListCheckbox.focus();
    await page.keyboard.press("Space");
    await expect(selBar.getByText("0 selected")).toBeVisible();
    await expect(firstListRow).not.toHaveAttribute("data-selected", "true");
    await page.keyboard.press("Space");
    await expect(selBar.getByText("1 selected")).toBeVisible();
    await expect(firstListRow).toHaveAttribute("data-selected", "true");
    await page.keyboard.press("Enter");
    await expect(selBar.getByText("0 selected")).toBeVisible();
    await expect(firstListRow).not.toHaveAttribute("data-selected", "true");
    await page.keyboard.press("Enter");
    await expect(selBar.getByText("1 selected")).toBeVisible();
    await expect(firstListRow).toHaveAttribute("data-selected", "true");

    await doneBtn.click();
    await expect(selBar).toHaveCount(0);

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

    // Switch back to Grid inside folder with header_v2 ON (#4382: LibraryToolbarV2 View layout toggle).
    await page.goto(
      "/f/FldQ4Launch00001?hosted=solo&flags=folders.enabled,library.header_v2",
    );
    await expect(
      page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeVisible();
    const v2Layout = page.getByRole("group", { name: "View layout" });
    const v2GridBtn = v2Layout.getByRole("button", { name: "Grid view" });
    const v2ListBtn = v2Layout.getByRole("button", { name: "List view" });
    await expect(v2ListBtn).toHaveAttribute("aria-pressed", "true");
    await v2GridBtn.click();
    await expect(page).toHaveURL(/view=grid/);
    await expect(v2GridBtn).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".lib-card").first()).toBeVisible();
    expect(
      await page.evaluate(() => localStorage.getItem("oa.library.view")),
    ).toBe("grid");

    // Inclusive breakpoint checks at exact 600px (bottom-docked selection bar) and exact 520px (equal 26px header controls).
    await page.setViewportSize({ width: 600, height: 844 });
    await page.goto(
      "/f/FldQ4Launch00001?flags=folders.enabled,library.header_v2=false",
    );
    await expect(
      page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeVisible();
    await headerActions.getByRole("button", { name: "Select" }).click();
    const bar600 = page.getByRole("group", { name: "Selection actions" });
    await expect(bar600).toBeVisible();
    const bar600Pos = await bar600.evaluate(
      (el) => getComputedStyle(el).position,
    );
    expect(
      bar600Pos,
      "Selection bar is fixed bottom-docked at exact 600px",
    ).toBe("fixed");
    await noOverflow(page);

    await page.setViewportSize({ width: 520, height: 844 });
    const [done520Box, layout520Box, new520Box] = await Promise.all([
      headerActions.getByRole("button", { name: "Done" }).boundingBox(),
      layoutGroup.boundingBox(),
      headerActions.getByRole("button", { name: /^New$/i }).boundingBox(),
    ]);
    expect(
      done520Box?.height ?? 0,
      "Done button height at exact 520px",
    ).toBeCloseTo(26, 0);
    expect(
      layout520Box?.height ?? 0,
      "Grid|List toggle height at exact 520px",
    ).toBeCloseTo(26, 0);
    expect(
      new520Box?.height ?? 0,
      "+ New button height at exact 520px",
    ).toBeCloseTo(26, 0);
    await bar600.getByRole("button", { name: "Cancel" }).click();
    const select520Box = await headerActions
      .getByRole("button", { name: "Select" })
      .boundingBox();
    expect(
      select520Box?.height ?? 0,
      "Select button height at exact 520px",
    ).toBeCloseTo(26, 0);
    await noOverflow(page);

    // Mobile 390px: Grid default (full-width single column) and List switched, compact icon toggle beside + New, 0px overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(
      "/f/FldQ4Launch00001?flags=folders.enabled,library.header_v2=false",
    );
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
    // #4193 on 390px phone: compact subfolder chip + inline Select on single header cluster + zero overflow.
    const mobSubChip = page.locator("[data-folder-chip]").first();
    await expect(mobSubChip).toBeVisible();
    const mobChipBox = await mobSubChip.boundingBox();
    expect(mobChipBox?.height ?? 0).toBeCloseTo(38, 0);
    await expect(page.getByRole("button", { name: "Select" })).toHaveCount(1);
    const mobSelectBtn = headerActions.getByRole("button", { name: "Select" });
    await expect(mobSelectBtn).toBeVisible();
    const [mobSelectBox, mobLayoutBox, mobNewBox] = await Promise.all([
      mobSelectBtn.boundingBox(),
      layoutGroup.boundingBox(),
      headerActions.getByRole("button", { name: /^New$/i }).boundingBox(),
    ]);
    expect(
      Math.abs((mobSelectBox?.y ?? 0) - (mobLayoutBox?.y ?? 0)),
      "390px Select aligns on same row as Grid/List toggle",
    ).toBeLessThanOrEqual(4);
    expect(
      Math.abs((mobLayoutBox?.y ?? 0) - (mobNewBox?.y ?? 0)),
      "390px Grid/List toggle aligns on same row as New",
    ).toBeLessThanOrEqual(4);
    // #4223 on 390px phone: single top SearchBox drops "in " prefix, zero duplicate search bar, 0px overflow.
    await expect(page.locator("[data-folder-search-bar]")).toHaveCount(0);
    await expect(page.getByRole("searchbox")).toHaveCount(1);
    const mobScopeChip = page.locator("header [data-scope-chip]");
    await expect(mobScopeChip).toBeVisible();
    await expect(mobScopeChip).toContainText("Q4 Launch");
    await expect(mobScopeChip).not.toContainText("in Q4 Launch");
    await noOverflow(page);
    await snap(page, `folder-grid-mobile-390-${scheme}`);

    // #4193 on 390px phone: Select toggles to Done and docks Selection actions bar to the bottom.
    await mobSelectBtn.click();
    const mobDoneBtn = headerActions.getByRole("button", { name: "Done" });
    await expect(mobDoneBtn).toBeVisible();
    const mobSelBar = page.getByRole("group", { name: "Selection actions" });
    await expect(mobSelBar).toBeVisible();
    const mobBarStyle = await mobSelBar.evaluate((el) => {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return { position: s.position, bottom: r.bottom };
    });
    expect(mobBarStyle.position).toBe("fixed");
    expect(mobBarStyle.bottom).toBeGreaterThan(700);
    // #4252 P3: 390px FolderView keeps selection checkbox leading before format icon and title (no order-last).
    const firstMobCard = page.locator(".lib-card").first();
    const firstMobTitleRow = firstMobCard.locator("[data-card-title-row]");
    const firstMobSelectControl = firstMobTitleRow.locator(
      "[data-card-select-control]",
    );
    await expect(firstMobSelectControl).toBeVisible();
    await expect(firstMobSelectControl).not.toHaveClass(
      /max-\[600px\]:order-last/,
    );
    const [mobChkOrder, mobChkBox, mobIconBox, mobHeadingBox] =
      await Promise.all([
        firstMobSelectControl.evaluate((el) => getComputedStyle(el).order),
        firstMobSelectControl.getByRole("checkbox").boundingBox(),
        firstMobTitleRow.locator("svg").first().boundingBox(),
        firstMobTitleRow.getByRole("heading", { level: 3 }).boundingBox(),
      ]);
    expect(mobChkOrder, "390px FolderView checkbox has no order-last").toBe(
      "0",
    );
    expect(
      (mobChkBox?.x ?? 0) + (mobChkBox?.width ?? 0),
      "390px FolderView checkbox stays leading before format icon",
    ).toBeLessThanOrEqual((mobIconBox?.x ?? 0) + 1);
    expect(
      (mobIconBox?.x ?? 0) + (mobIconBox?.width ?? 0),
      "390px FolderView format icon stays before title",
    ).toBeLessThanOrEqual((mobHeadingBox?.x ?? 0) + 1);
    await page.getByRole("checkbox").first().click();
    await expect(mobSelBar.getByText("1 selected")).toBeVisible();
    // #4252 P3 (c): FolderView renders no root-Library mobile Selected cue on 390px phone either.
    await expect(page.locator("[data-card-selected-cue]")).toHaveCount(0);
    await noOverflow(page);
    await snap(page, `folder-select-mobile-390-${scheme}`);

    await mobSelBar.getByRole("button", { name: "Cancel" }).click();
    await expect(mobSelBar).toHaveCount(0);
    await expect(mobSelectBtn).toBeVisible();

    await listBtn.click();
    await expect(page).toHaveURL(/view=list/);
    await expect(listBtn).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".lib-row").first()).toBeVisible();
    await noOverflow(page);
    await snap(page, `folder-list-mobile-390-${scheme}`);

    expect(errs).toEqual([]);
  });

  test(`folder-scoped top SearchBox (#4223): single bar, chip removal/restore, /search?folderId=..., long name & 390px overflow (${scheme})`, async ({
    page,
  }) => {
    const errs = trackErrors(page);
    await page.emulateMedia({ colorScheme: scheme });

    // Desktop 1280x800
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/f/FldQ4Launch00001?flags=folders.enabled");
    await expect(
      page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeVisible();

    await expect(page.locator("[data-folder-search-bar]")).toHaveCount(0);
    await expect(page.getByRole("searchbox")).toHaveCount(1);
    const scopeChip = page.locator("header [data-scope-chip]");
    const searchInput = page.locator("header input[type='search']");
    const restoreBtn = page.locator("header [data-folder-restore-scope]");

    await expect(scopeChip).toBeVisible();
    await expect(scopeChip).toContainText("in Q4 Launch");
    await expect(searchInput).toHaveAttribute(
      "placeholder",
      "Search Q4 Launch",
    );
    await noOverflow(page);
    await snap(page, `folder-normal-desktop-1280-${scheme}`);

    // Unscope via × on /f/:folderId -> chip disappears, Scope to folder appears, placeholder switches.
    await scopeChip.getByRole("button", { name: "Search everywhere" }).click();
    await expect(scopeChip).toHaveCount(0);
    await expect(restoreBtn).toBeVisible();
    await expect(searchInput).toHaveAttribute(
      "placeholder",
      "Search titles and content",
    );
    await noOverflow(page);
    await snap(page, `folder-unscoped-desktop-1280-${scheme}`);

    // Restore folder scope via Scope to folder -> chip returns.
    await restoreBtn.click();
    await expect(scopeChip).toBeVisible();
    await expect(scopeChip).toContainText("in Q4 Launch");

    // Backspace on empty input removes chip; restore again before searching.
    await searchInput.focus();
    await searchInput.press("Backspace");
    await expect(scopeChip).toHaveCount(0);
    await expect(restoreBtn).toBeVisible();
    await restoreBtn.click();
    await expect(scopeChip).toBeVisible();

    // Scoped search navigates to /search?q=Meeting&folderId=FldQ4Launch00001 and finds descendant "Meeting notes".
    await searchInput.fill("Meeting");
    await searchInput.press("Enter");
    await expect(page).toHaveURL(/\/search\?.*folderId=FldQ4Launch00001/);
    await expect(scopeChip).toBeVisible();
    await expect(scopeChip).toContainText("in Q4 Launch");
    await expect(
      page.getByRole("link", { name: "Meeting notes" }),
    ).toBeVisible();
    await noOverflow(page);

    // Clearing the unfiltered folder-scoped search returns to /f/FldQ4Launch00001.
    await searchInput.fill("");
    await expect(page).toHaveURL(/\/f\/FldQ4Launch00001/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeVisible();

    // Scoped search for an outside-folder page ("Parser script") yields no results;
    // removing chip via × searches all of Library and finds "Parser script".
    await searchInput.fill("Parser");
    await searchInput.press("Enter");
    await expect(page).toHaveURL(/\/search\?.*folderId=FldQ4Launch00001/);
    await expect(page.getByText(/No results for “Parser”/)).toBeVisible();
    await scopeChip.getByRole("button", { name: "Search everywhere" }).click();
    await expect(page).not.toHaveURL(/folderId=/);
    await expect(scopeChip).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: "Parser script" }),
    ).toBeVisible();
    await noOverflow(page);

    // Long folder name truncates cleanly inside top SearchBox chip at desktop 1280x800 and 390x844 with 0px overflow.
    await page.goto("/f/FldQ4Launch00001?flags=folders.enabled");
    await expect(
      page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeVisible();
    await page.getByRole("button", { name: /^New$/i }).click();
    await page.getByRole("menuitem", { name: /New folder/i }).click();
    const longName = "Q4 2026 Enterprise Architecture & Design Reviews";
    const dlg = page.getByRole("dialog", { name: "New folder" });
    await dlg.getByLabel("Folder name").fill(longName);
    await dlg.getByRole("button", { name: "Create" }).click();
    await page.getByRole("link", { name: longName }).first().click();
    await expect(
      page.getByRole("heading", { level: 1, name: longName }),
    ).toBeVisible();
    await expect(scopeChip).toBeVisible();
    await expect(scopeChip).toContainText(`in ${longName}`);
    await noOverflow(page);
    await snap(page, `folder-long-desktop-1280-${scheme}`);

    // Mobile 390x844: Long folder name truncates cleanly in top SearchBox (dropping "in "), 0px overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(scopeChip).toBeVisible();
    await expect(scopeChip).not.toContainText(`in ${longName}`);
    const [mobChipBox, mobSearchBox] = await Promise.all([
      scopeChip.boundingBox(),
      searchInput.boundingBox(),
    ]);
    expect(mobChipBox).not.toBeNull();
    expect(mobSearchBox).not.toBeNull();
    expect(mobChipBox?.width ?? 0).toBeLessThanOrEqual(
      (mobSearchBox?.width ?? 0) * 0.46 + 2,
    );
    const mobInputFontSize = await searchInput.evaluate((el) =>
      Number.parseFloat(getComputedStyle(el).fontSize),
    );
    expect(mobInputFontSize).toBeGreaterThanOrEqual(16);
    await noOverflow(page);
    await snap(page, `folder-long-mobile-390-${scheme}`);

    // Mobile 390x844 Normal folder & Unscoped state.
    await page.goto("/f/FldQ4Launch00001?flags=folders.enabled");
    await expect(
      page.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeVisible();
    await expect(scopeChip).toBeVisible();
    await expect(scopeChip).toContainText("Q4 Launch");
    await expect(searchInput).toHaveAttribute("placeholder", "Search");
    await noOverflow(page);
    await snap(page, `folder-normal-mobile-390-${scheme}`);

    await scopeChip.getByRole("button", { name: "Search everywhere" }).click();
    await expect(scopeChip).toHaveCount(0);
    await expect(restoreBtn).toBeVisible();
    await noOverflow(page);
    await snap(page, `folder-unscoped-mobile-390-${scheme}`);

    expect(errs).toEqual([]);
  });
}

test.describe("Design of Record Section 5 reference shots", () => {
  test.skip(
    !SHOTS_DIR || !existsSync(MOCK_HTML),
    "Only runs when OA_FOLDER_GRID_SHOTS_DIR is set and Design of Record v6 mock HTML exists",
  );

  for (const scheme of ["light", "dark"] as const) {
    test(`captures Section 5 mock reference shots (${scheme})`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`file://${MOCK_HTML}#s-folder`);
      await page.locator(`[data-theme-pick="${scheme}"]`).click();
      await page.locator("#folder-proto").scrollIntoViewIfNeeded();
      await page.locator('[data-fscope-demo="normal"]').click();
      await snap(page, `mock-normal-desktop-1280-${scheme}`);

      await page.locator('[data-fscope-demo="long"]').click();
      await snap(page, `mock-long-desktop-1280-${scheme}`);

      await page.locator('[data-fscope-demo="unscoped"]').click();
      await snap(page, `mock-unscoped-desktop-1280-${scheme}`);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator("#s-folder .phone-grid").scrollIntoViewIfNeeded();
      await snap(page, `mock-mobile-390-${scheme}`);
    });
  }
});
