// #5285: Left navigation sidebar must never scroll horizontally across normal items,
// deeply nested / long folder names, Desktop Synced Folders, drag-and-drop overlays,
// deep error rows, and pagination controls across self-hosted and hosted modes,
// desktop (1280px) and mobile drawer (390px), light and dark themes.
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

async function seedDeepFolders(
  page: Page,
  extraNames: readonly string[] = EXTRA_NAMES,
): Promise<string[]> {
  return page.evaluate(
    async ({ deepNames, extras }) => {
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
      for (const name of extras) {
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
    { deepNames: DEEP_NAMES, extras: extraNames },
  );
}

async function triggerFolderRefresh(page: Page) {
  await page.getByRole("button", { name: "New folder" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("TriggerRefreshFolder");
  await dialog.getByRole("button", { name: /^Create/i }).click();
  await expect(dialog).toBeHidden();
}

async function assertSidebarGeometry(page: Page, deepIds: string[]) {
  const content = page.locator('[data-sidebar="content"]').first();
  await expect(content).toBeVisible();

  const metrics = await content.evaluate((el, ids) => {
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

    const iconLefts: number[] = [];
    const linkWidths: number[] = [];
    for (const id of ids) {
      const row = el.querySelector(
        `[data-folder-rail-item="${id}"] > .oa-ft-row`,
      );
      const icon = row?.querySelector(".oa-ft-folder-icon");
      const link = row?.querySelector(".oa-ft-link");
      if (icon && link) {
        iconLefts.push(icon.getBoundingClientRect().left);
        linkWidths.push(link.getBoundingClientRect().width);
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
      iconLefts,
      linkWidths,
    };
  }, deepIds);

  expect(metrics.overflowX).toBe("hidden");
  expect(metrics.overflowY).toBe("auto");
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
  expect(metrics.scrollLeft).toBe(0);
  expect(metrics.overflowingRows).toEqual([]);

  // Every adjacent depth (including level 6 -> level 7) must remain visually distinct
  // and keep positive label/link width.
  expect(metrics.iconLefts).toHaveLength(deepIds.length);
  for (let i = 0; i < metrics.iconLefts.length - 1; i++) {
    expect(
      metrics.iconLefts[i + 1],
      `depth ${i + 1} should be indented deeper than depth ${i}`,
    ).toBeGreaterThan(metrics.iconLefts[i]);
  }
  for (let i = 0; i < metrics.linkWidths.length; i++) {
    expect(
      metrics.linkWidths[i],
      `depth ${i} .oa-ft-link must keep readable width`,
    ).toBeGreaterThanOrEqual(40);
  }
  return metrics;
}

const MATRIX = [
  { mode: "self-hosted", query: "", width: 1280, height: 640, theme: "light" },
  { mode: "self-hosted", query: "", width: 1280, height: 640, theme: "dark" },
  { mode: "self-hosted", query: "", width: 390, height: 640, theme: "light" },
  { mode: "self-hosted", query: "", width: 390, height: 640, theme: "dark" },
  {
    mode: "hosted",
    query: "hosted=1&",
    width: 1280,
    height: 640,
    theme: "light",
  },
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
  {
    mode: "hosted",
    query: "hosted=1&",
    width: 390,
    height: 640,
    theme: "dark",
  },
] as const;

for (const { mode, query, width, height, theme } of MATRIX) {
  test(`zero horizontal scroll & depth separation in ${mode} at ${width}px (${theme})`, async ({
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
    await triggerFolderRefresh(page);

    if (width < 600) {
      await page
        .getByRole("button", { name: /Toggle navigation|Open menu/ })
        .click();
    }

    const rootFolder = page.locator(`[data-folder-rail-item="${deepIds[0]}"]`);
    await expect(rootFolder).toBeVisible();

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

    const metrics = await assertSidebarGeometry(page, deepIds);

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

for (const width of [1280, 390] as const) {
  test(`deep level 7 drag targets (valid+spring, invalid), error row, and pagination focus do not clip at ${width}px`, async ({
    browser,
  }) => {
    const ctx = await browser.newContext({
      viewport: { width, height: 800 },
      colorScheme: "light",
    });
    const page = await ctx.newPage();

    // Inject fetch hook BEFORE navigation so we can simulate a 500 error on
    // deep level 7 children and a paginated `nextCursor` on level 6 children.
    await page.addInitScript(() => {
      const origFetch = window.fetch.bind(window);
      (
        window as unknown as {
          __failFolderId?: string;
          __paginateFolderId?: string;
        }
      ).__failFolderId = "";
      window.fetch = async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof Request
              ? input.url
              : String(input);
        const state = window as unknown as {
          __failFolderId?: string;
          __paginateFolderId?: string;
        };
        if (
          state.__failFolderId &&
          url.includes(`/api/v1/folders/${state.__failFolderId}/children`)
        ) {
          return new Response(JSON.stringify({ error: "boom" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        const res = await origFetch(input, init);
        if (
          state.__paginateFolderId &&
          url.includes(
            `/api/v1/folders/${state.__paginateFolderId}/children`,
          ) &&
          res.ok
        ) {
          const data = (await res.clone().json()) as {
            folders: unknown[];
            artifacts: unknown[];
            nextCursor: string | null;
          };
          return new Response(
            JSON.stringify({ ...data, nextCursor: "cursor-page-2" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return res;
      };
    });

    await page.goto(
      "/?hosted=1&flags=folders.enabled=true,library.dnd_context_menu=true",
    );
    await expect(
      page.getByRole("heading", { level: 1, name: "Library" }),
    ).toBeVisible();

    const deepIds = await seedDeepFolders(page, []);
    await triggerFolderRefresh(page);

    // Configure level 6 (deepIds[6]) to fail on expand, and level 5 (deepIds[5])
    // to expose a nested `Load more…` button.
    await page.evaluate(
      ({ failId, paginateId }) => {
        const w = window as unknown as {
          __failFolderId?: string;
          __paginateFolderId?: string;
        };
        w.__failFolderId = failId;
        w.__paginateFolderId = paginateId;
      },
      { failId: deepIds[6], paginateId: deepIds[5] },
    );

    if (width < 600) {
      await page
        .getByRole("button", { name: /Toggle navigation|Open menu/ })
        .click();
    }

    // Expand levels 0..5 so level 6 (7th level, depth=6) is visible and collapsed.
    for (let i = 0; i < 6; i++) {
      const expandBtn = page
        .locator(`[data-folder-rail-item="${deepIds[i]}"] > .oa-ft-row`)
        .getByRole("button", { name: /Expand/ });
      await expandBtn.click();
      await expect(
        page.locator(`[data-folder-rail-item="${deepIds[i + 1]}"]`),
      ).toBeVisible();
    }

    const level7Row = page.locator(
      `[data-folder-rail-item="${deepIds[6]}"] > .oa-ft-row`,
    );
    await expect(level7Row).toBeVisible();

    if (width >= 600) {
      // 1a. Invalid dragover ("Different root" from "Different root folder") directly on deep level 7:
      //     deterministically pick the shared-space card ("Meeting notes") from All.
      await page.evaluate((targetId) => {
        const cards = Array.from(
          document.querySelectorAll<HTMLElement>("article[draggable='true']"),
        );
        const src = cards.find((c) => c.textContent?.includes("Meeting notes"));
        const tgt = document.querySelector<HTMLElement>(
          `[data-folder-rail-item="${targetId}"] > .oa-ft-row`,
        );
        if (!src || !tgt) {
          throw new Error("Missing shared-space drag source or target");
        }
        const dt = new DataTransfer();
        const sr = src.getBoundingClientRect();
        src.dispatchEvent(
          new DragEvent("dragstart", {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
            clientX: sr.left + 10,
            clientY: sr.top + 10,
          }),
        );
        requestAnimationFrame(() => {
          const tr = tgt.getBoundingClientRect();
          tgt.dispatchEvent(
            new DragEvent("dragover", {
              bubbles: true,
              cancelable: true,
              dataTransfer: dt,
              clientX: tr.left + tr.width / 2,
              clientY: tr.top + tr.height / 2,
            }),
          );
        });
      }, deepIds[6]);

      await expect(
        level7Row.locator('[data-drop-tag="invalid"]'),
      ).toBeVisible();
      const invalidGeo = await page.evaluate((targetId) => {
        const content = document.querySelector<HTMLElement>(
          '[data-sidebar="content"]',
        );
        const row = document.querySelector<HTMLElement>(
          `[data-folder-rail-item="${targetId}"] > .oa-ft-row`,
        );
        const link = row?.querySelector<HTMLElement>(".oa-ft-link");
        const tag = row?.querySelector<HTMLElement>(
          '[data-drop-tag="invalid"]',
        );
        if (!content || !row || !link || !tag) return null;
        const cr = content.getBoundingClientRect();
        const rr = row.getBoundingClientRect();
        const lr = link.getBoundingClientRect();
        const tr = tag.getBoundingClientRect();
        return {
          contentScrollWidth: content.scrollWidth,
          contentClientWidth: content.clientWidth,
          rowScrollWidth: row.scrollWidth,
          rowClientWidth: row.clientWidth,
          tagText: tag.textContent?.trim() ?? "",
          tagScrollWidth: tag.scrollWidth,
          tagClientWidth: tag.clientWidth,
          linkWidth: lr.width,
          nonOverlapping: tr.left >= lr.right - 1,
          tagInsideRow: tr.left >= rr.left - 1 && tr.right <= rr.right + 1,
          tagInsideContent: tr.right <= cr.right + 1,
        };
      }, deepIds[6]);
      expect(invalidGeo).not.toBeNull();
      expect(invalidGeo?.contentScrollWidth).toBeLessThanOrEqual(
        invalidGeo?.contentClientWidth ?? 0,
      );
      expect(invalidGeo?.rowScrollWidth).toBeLessThanOrEqual(
        invalidGeo?.rowClientWidth ?? 0,
      );
      expect(invalidGeo?.tagText).toBe("Different root");
      expect(invalidGeo?.tagScrollWidth).toBeLessThanOrEqual(
        invalidGeo?.tagClientWidth ?? 0,
      );
      expect(invalidGeo?.linkWidth).toBeGreaterThanOrEqual(64);
      expect(invalidGeo?.nonOverlapping).toBe(true);
      expect(invalidGeo?.tagInsideRow).toBe(true);
      expect(invalidGeo?.tagInsideContent).toBe(true);

      await page.evaluate((targetId) => {
        const tgt = document.querySelector<HTMLElement>(
          `[data-folder-rail-item="${targetId}"] > .oa-ft-row`,
        );
        tgt?.dispatchEvent(new DragEvent("dragleave", { bubbles: true }));
        const cards = Array.from(
          document.querySelectorAll<HTMLElement>("article[draggable='true']"),
        );
        const src = cards.find((c) => c.textContent?.includes("Meeting notes"));
        src?.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
      }, deepIds[6]);

      // Switch to Mine tab so the draggable card belongs to the personal space.
      await page.getByRole("tab", { name: "Mine" }).click();
      await expect(
        page.locator("article[draggable='true']").first(),
      ).toBeVisible();

      // Install and pause fake clock at a fixed time so the 600ms spring timer
      // never advances in real time before assertions and dragleave cleanup.
      const fixedTime = Date.UTC(2026, 11, 20, 12, 0, 0);
      await page.clock.install({ time: fixedTime });
      await page.clock.pauseAt(fixedTime + 60_000);

      // 1b. Valid + spring-armed dragover on collapsed level 7 (single "Spring 600ms" indicator).
      //     Pick a personal-space card ("Q4 report") so it can drop into personal folders.
      await page.evaluate((targetId) => {
        const cards = Array.from(
          document.querySelectorAll<HTMLElement>("article[draggable='true']"),
        );
        const src = cards.find((c) => c.textContent?.includes("Q4 report"));
        const tgt = document.querySelector<HTMLElement>(
          `[data-folder-rail-item="${targetId}"] > .oa-ft-row`,
        );
        if (!src || !tgt) {
          throw new Error("Missing personal drag source or target");
        }
        const dt = new DataTransfer();
        const sr = src.getBoundingClientRect();
        src.dispatchEvent(
          new DragEvent("dragstart", {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
            clientX: sr.left + 10,
            clientY: sr.top + 10,
          }),
        );
        requestAnimationFrame(() => {
          const tr = tgt.getBoundingClientRect();
          tgt.dispatchEvent(
            new DragEvent("dragover", {
              bubbles: true,
              cancelable: true,
              dataTransfer: dt,
              clientX: tr.left + tr.width / 2,
              clientY: tr.top + tr.height / 2,
            }),
          );
        });
      }, deepIds[6]);
      await page.clock.runFor(50);

      await expect(level7Row.locator("[data-spring-hint]")).toBeVisible();
      await expect(level7Row.locator(".oa-ft-drop-badge")).toHaveCount(0);

      const springGeo = await page.evaluate((targetId) => {
        const content = document.querySelector<HTMLElement>(
          '[data-sidebar="content"]',
        );
        const row = document.querySelector<HTMLElement>(
          `[data-folder-rail-item="${targetId}"] > .oa-ft-row`,
        );
        const link = row?.querySelector<HTMLElement>(".oa-ft-link");
        const spring = row?.querySelector<HTMLElement>("[data-spring-hint]");
        if (!content || !row || !link || !spring) return null;
        const cr = content.getBoundingClientRect();
        const rr = row.getBoundingClientRect();
        const lr = link.getBoundingClientRect();
        const sr = spring.getBoundingClientRect();
        return {
          contentScrollWidth: content.scrollWidth,
          contentClientWidth: content.clientWidth,
          rowScrollWidth: row.scrollWidth,
          rowClientWidth: row.clientWidth,
          springScrollWidth: spring.scrollWidth,
          springClientWidth: spring.clientWidth,
          linkWidth: lr.width,
          nonOverlapping: sr.left >= lr.right - 1,
          springInsideRow: sr.left >= rr.left - 1 && sr.right <= rr.right + 1,
          springInsideContent: sr.right <= cr.right + 1,
        };
      }, deepIds[6]);

      expect(springGeo).not.toBeNull();
      expect(springGeo?.contentScrollWidth).toBeLessThanOrEqual(
        springGeo?.contentClientWidth ?? 0,
      );
      expect(springGeo?.rowScrollWidth).toBeLessThanOrEqual(
        springGeo?.rowClientWidth ?? 0,
      );
      expect(springGeo?.springScrollWidth).toBeLessThanOrEqual(
        springGeo?.springClientWidth ?? 0,
      );
      expect(springGeo?.linkWidth).toBeGreaterThanOrEqual(64);
      expect(springGeo?.nonOverlapping).toBe(true);
      expect(springGeo?.springInsideRow).toBe(true);
      expect(springGeo?.springInsideContent).toBe(true);

      // Explicitly clear dragleave on level 7 before moving hover to level 6.
      await page.evaluate(
        ({ prevId, nextId }) => {
          const prev = document.querySelector<HTMLElement>(
            `[data-folder-rail-item="${prevId}"] > .oa-ft-row`,
          );
          const next = document.querySelector<HTMLElement>(
            `[data-folder-rail-item="${nextId}"] > .oa-ft-row`,
          );
          if (!prev || !next) throw new Error("Missing level 7 or level 6 row");
          prev.dispatchEvent(new DragEvent("dragleave", { bubbles: true }));
          const dt = new DataTransfer();
          const tr = next.getBoundingClientRect();
          next.dispatchEvent(
            new DragEvent("dragover", {
              bubbles: true,
              cancelable: true,
              dataTransfer: dt,
              clientX: tr.left + tr.width / 2,
              clientY: tr.top + tr.height / 2,
            }),
          );
        },
        { prevId: deepIds[6], nextId: deepIds[5] },
      );

      // 1c. Valid dragover on expanded deep level 6 ("Drop" indicator).
      const level6Row = page.locator(
        `[data-folder-rail-item="${deepIds[5]}"] > .oa-ft-row`,
      );
      await expect(level6Row.locator(".oa-ft-drop-badge")).toBeVisible();
      const dropGeo = await page.evaluate((targetId) => {
        const content = document.querySelector<HTMLElement>(
          '[data-sidebar="content"]',
        );
        const row = document.querySelector<HTMLElement>(
          `[data-folder-rail-item="${targetId}"] > .oa-ft-row`,
        );
        const link = row?.querySelector<HTMLElement>(".oa-ft-link");
        const drop = row?.querySelector<HTMLElement>(".oa-ft-drop-badge");
        if (!content || !row || !link || !drop) return null;
        const cr = content.getBoundingClientRect();
        const rr = row.getBoundingClientRect();
        const lr = link.getBoundingClientRect();
        const dr = drop.getBoundingClientRect();
        return {
          rowScrollWidth: row.scrollWidth,
          rowClientWidth: row.clientWidth,
          dropScrollWidth: drop.scrollWidth,
          dropClientWidth: drop.clientWidth,
          linkWidth: lr.width,
          nonOverlapping: dr.left >= lr.right - 1,
          dropInsideRow: dr.left >= rr.left - 1 && dr.right <= rr.right + 1,
          dropInsideContent: dr.right <= cr.right + 1,
        };
      }, deepIds[5]);
      expect(dropGeo).not.toBeNull();
      expect(dropGeo?.rowScrollWidth).toBeLessThanOrEqual(
        dropGeo?.rowClientWidth ?? 0,
      );
      expect(dropGeo?.dropScrollWidth).toBeLessThanOrEqual(
        dropGeo?.dropClientWidth ?? 0,
      );
      expect(dropGeo?.linkWidth).toBeGreaterThanOrEqual(64);
      expect(dropGeo?.nonOverlapping).toBe(true);
      expect(dropGeo?.dropInsideRow).toBe(true);
      expect(dropGeo?.dropInsideContent).toBe(true);

      await page.evaluate((targetId) => {
        const tgt = document.querySelector<HTMLElement>(
          `[data-folder-rail-item="${targetId}"] > .oa-ft-row`,
        );
        tgt?.dispatchEvent(new DragEvent("dragleave", { bubbles: true }));
        const cards = Array.from(
          document.querySelectorAll<HTMLElement>("article[draggable='true']"),
        );
        const src = cards.find((c) => c.textContent?.includes("Q4 report"));
        src?.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
      }, deepIds[5]);
      await page.clock.resume();
    }

    // 3. Deep error row at level 7: expand deepIds[6] (returns 500) and verify
    //    wrapped error text + Retry button do not clip vertically or horizontally.
    await level7Row.getByRole("button", { name: /Expand/ }).click();
    const errRow = page
      .locator(`[data-folder-rail-item="${deepIds[6]}"] > .oa-ft-err-sub`)
      .first();
    await expect(errRow).toBeVisible();
    const retryBtn = errRow.getByRole("button", { name: "Retry" });
    await retryBtn.focus();
    await expect(retryBtn).toBeFocused();

    const errGeo = await errRow.evaluate((el) => {
      const content = document.querySelector<HTMLElement>(
        '[data-sidebar="content"]',
      );
      const btn = el.querySelector<HTMLElement>(".oa-ft-retry-link");
      if (!content || !btn) return null;
      const cr = content.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      return {
        errScrollHeight: el.scrollHeight,
        errClientHeight: el.clientHeight,
        errScrollWidth: el.scrollWidth,
        errClientWidth: el.clientWidth,
        contentScrollWidth: content.scrollWidth,
        contentClientWidth: content.clientWidth,
        retryInsideErr:
          br.top >= er.top - 1 &&
          br.bottom <= er.bottom + 1 &&
          br.right <= er.right + 1,
        retryInsideContent: br.right <= cr.right + 1,
      };
    });
    expect(errGeo).not.toBeNull();
    expect(errGeo?.errScrollHeight).toBeLessThanOrEqual(
      (errGeo?.errClientHeight ?? 0) + 1,
    );
    expect(errGeo?.errScrollWidth).toBeLessThanOrEqual(
      (errGeo?.errClientWidth ?? 0) + 1,
    );
    expect(errGeo?.contentScrollWidth).toBeLessThanOrEqual(
      errGeo?.contentClientWidth ?? 0,
    );
    expect(errGeo?.retryInsideErr).toBe(true);
    expect(errGeo?.retryInsideContent).toBe(true);

    // 4. Nested pagination (`Load more…`) focus-ring clearance.
    const loadMoreBtn = page
      .locator(".oa-ft-load-more button", { hasText: /Load more/ })
      .first();
    await expect(loadMoreBtn).toBeVisible();
    await loadMoreBtn.focus();
    await expect(loadMoreBtn).toBeFocused();

    const pageGeo = await loadMoreBtn.evaluate((btn) => {
      const wrap = btn.closest<HTMLElement>(".oa-ft-load-more");
      const content = document.querySelector<HTMLElement>(
        '[data-sidebar="content"]',
      );
      if (!wrap || !content) return null;
      const ws = getComputedStyle(wrap);
      const cr = content.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      return {
        wrapOverflowX: ws.overflowX,
        wrapOverflowY: ws.overflowY,
        btnInsideContent: br.left >= cr.left && br.right <= cr.right + 1,
        contentScrollWidth: content.scrollWidth,
        contentClientWidth: content.clientWidth,
      };
    });
    expect(pageGeo).not.toBeNull();
    expect(pageGeo?.wrapOverflowX).not.toBe("hidden");
    expect(pageGeo?.wrapOverflowY).not.toBe("hidden");
    expect(pageGeo?.btnInsideContent).toBe(true);
    expect(pageGeo?.contentScrollWidth).toBeLessThanOrEqual(
      pageGeo?.contentClientWidth ?? 0,
    );

    await ctx.close();
  });
}
