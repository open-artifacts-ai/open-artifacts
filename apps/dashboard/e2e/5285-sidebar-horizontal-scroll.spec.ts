// #5285: Left navigation sidebar must never scroll horizontally across normal items,
// deeply nested / long folder names, and Desktop Synced Folders, in both self-hosted
// and hosted modes, desktop and 390px mobile drawer, light and dark themes.
import { expect, type Page, test } from "@playwright/test";

const DEEP_NAMES = Array.from(
  { length: 8 },
  (_, i) =>
    `DeeplyNestedLevel${i}_${"SuperLongUnbrokenFolderSegment".repeat(2)}`,
);

const EXTRA_NAMES = Array.from(
  { length: 18 },
  (_, i) =>
    `WorkspaceFolder_${String(i + 1).padStart(2, "0")}_LongProjectTitleWithoutBreak`,
);

async function installDesktopBridge(page: Page) {
  await page.addInitScript(() => {
    const folders = [
      {
        id: "sync-1",
        name: "SynchronizedEngineeringArchitectureDocumentsAndRunbooks2026",
        status: "synced",
        syncedCount: 42,
      },
      {
        id: "sync-2",
        name: "Finance_Annual_Budget_Models_Q4_Final_v99_SuperLongUnbroken",
        status: "paused",
        syncedCount: 0,
      },
    ];
    (window as unknown as { oaDesktop?: unknown }).oaDesktop = {
      isDesktop: true,
      openTab: async () => {},
      openAgentsPanel: async () => {},
      openDesktopSettings: async () => {},
      openSyncedFolders: async () => {},
      pickAndAddFolder: async () => {},
      getDesktopSidebarState: async () => ({
        liveAgentCount: 2,
        connectedAppCount: 1,
        folders,
      }),
      subscribeDesktopSidebarState: () => () => {},
    };
  });
}

async function seedDeepFolders(page: Page): Promise<string[]> {
  return page.evaluate(
    async ({ deepNames, extraNames }) => {
      const ids: string[] = [];
      let parentId: string | null = null;
      for (const name of deepNames) {
        const res = await fetch("/api/v1/folders", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(parentId ? { name, parentId } : { name }),
        });
        if (!res.ok) {
          throw new Error(`POST /api/v1/folders failed: ${res.status}`);
        }
        const created = (await res.json()) as { id: string };
        ids.push(created.id);
        parentId = created.id;
      }
      for (const name of extraNames) {
        const res = await fetch("/api/v1/folders", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name }),
        });
        if (!res.ok) {
          throw new Error(`POST /api/v1/folders failed: ${res.status}`);
        }
      }
      return ids;
    },
    { deepNames: DEEP_NAMES, extraNames: EXTRA_NAMES },
  );
}

async function assertNoHorizontalScroll(page: Page) {
  const content = page.locator('[data-sidebar="content"]').first();
  await expect(content).toBeVisible();

  const metrics = await content.evaluate((el) => {
    const style = getComputedStyle(el);
    el.scrollLeft = 120;
    const contentRect = el.getBoundingClientRect();
    const overflowingRows: string[] = [];
    for (const row of el.querySelectorAll(
      '.oa-ft-row, .sync-root, [data-sidebar="separator"], [data-sidebar="menu-button"]',
    )) {
      const r = row.getBoundingClientRect();
      if (r.width > 0 && r.right > contentRect.right + 1) {
        overflowingRows.push(
          `${row.className || row.getAttribute("data-sidebar")}: right=${r.right.toFixed(1)} > ${contentRect.right.toFixed(1)}`,
        );
      }
    }
    return {
      overflowX: style.overflowX,
      overflowY: style.overflowY,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollLeft: el.scrollLeft,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      overflowingRows,
    };
  });

  expect(metrics.overflowX).toBe("hidden");
  expect(metrics.overflowY).toBe("auto");
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
  expect(metrics.scrollLeft).toBe(0);
  expect(metrics.overflowingRows).toEqual([]);
  return metrics;
}

const MATRIX = [
  { mode: "self-hosted", query: "", width: 1280, height: 640, theme: "light" },
  { mode: "self-hosted", query: "", width: 390, height: 640, theme: "dark" },
  {
    mode: "hosted",
    query: "hosted=1&",
    width: 1280,
    height: 640,
    theme: "dark",
  },
  {
    mode: "hosted",
    query: "hosted=1&",
    width: 390,
    height: 640,
    theme: "light",
  },
] as const;

for (const { mode, query, width, height, theme } of MATRIX) {
  test(`zero horizontal scroll in ${mode} at ${width}px (${theme}) with deep folders & Synced Folders`, async ({
    browser,
  }) => {
    const ctx = await browser.newContext({
      viewport: { width, height },
      colorScheme: theme,
    });
    const page = await ctx.newPage();
    await installDesktopBridge(page);
    const url = `/?${query}flags=folders.enabled=true,desktop.app=true,desktop.local_sync=true`;
    await page.goto(url);
    await expect(
      page.getByRole("heading", { level: 1, name: "Library" }),
    ).toBeVisible();

    const deepIds = await seedDeepFolders(page);

    // Create one folder through the UI so React Query invalidates `fk.all`
    // without reloading the page (which would reset MSW's in-memory store).
    await page.getByRole("button", { name: "New folder" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill("TriggerRefreshFolder");
    await dialog.getByRole("button", { name: /^Create/i }).click();
    await expect(dialog).toBeHidden();

    if (width < 600) {
      await page
        .getByRole("button", { name: /Toggle navigation|Open menu/ })
        .click();
    }

    // Wait for top-level deep folder to render in the rail.
    const rootFolder = page.locator(`[data-folder-rail-item="${deepIds[0]}"]`);
    await expect(rootFolder).toBeVisible();

    // Expand all 8 nested levels.
    for (let i = 0; i < deepIds.length - 1; i++) {
      const expandBtn = page
        .locator(`[data-folder-rail-item="${deepIds[i]}"] > .oa-ft-row`)
        .getByRole("button", { name: /Expand/ });
      await expandBtn.click();
      await expect(
        page.locator(`[data-folder-rail-item="${deepIds[i + 1]}"]`),
      ).toBeVisible();
    }

    // Expand Synced Folders with long folder names.
    const syncedBtn = page.getByRole("button", { name: "Synced Folders" });
    await expect(syncedBtn).toBeVisible();
    await syncedBtn.click();
    await expect(
      page.getByTitle(
        "SynchronizedEngineeringArchitectureDocumentsAndRunbooks2026",
      ),
    ).toBeVisible();

    const metrics = await assertNoHorizontalScroll(page);

    // Verify vertical scrolling is preserved when content exceeds sidebar height.
    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
    const scrolledTop = await page
      .locator('[data-sidebar="content"]')
      .first()
      .evaluate((el) => {
        el.scrollTop = 120;
        return el.scrollTop;
      });
    expect(scrolledTop).toBeGreaterThan(0);

    await ctx.close();
  });
}
