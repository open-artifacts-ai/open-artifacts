// #5285: Real-server verification (both self-hosted and hosted HOSTED=1) of zero
// horizontal scrolling in the left navigation sidebar across desktop & 390px mobile
// drawer, light & dark themes, with deeply nested long folder names (8 levels),
// distinguishable depth hierarchy past level 6, and deep error-row geometry.
import { type Me, R } from "@oa/shared";
import { expect, test, uniq } from "./fixtures";

const DEPTH = 8;

test(
  "sidebar never scrolls horizontally across desktop/390px and light/dark (#5285)",
  {
    tag: "@smoke",
  },
  async ({ page, member }, testInfo) => {
    const meRes = await page.request.get(R.me, {
      headers: { authorization: `Bearer ${member.pat}` },
    });
    expect(meRes.ok(), `GET /me: ${meRes.status()}`).toBe(true);
    const me: Me = await meRes.json();
    const expectedHosted = process.env.OA_E2E_HOSTED === "1";
    expect(Boolean(me.instance.hosted)).toBe(expectedHosted);

    const tag = uniq();
    const folderIds: string[] = [];
    let parentId: string | null = null;
    for (let i = 0; i < DEPTH; i++) {
      const res = await page.request.post(R.folders, {
        headers: { authorization: `Bearer ${member.pat}` },
        data: {
          name: `Nest${i}_${tag}_${"LongUnbrokenFolderTitleSegment".repeat(2)}`,
          ...(parentId ? { parentId } : {}),
        },
      });
      expect(res.ok(), `create folder level ${i}: ${res.status()}`).toBe(true);
      const body = (await res.json()) as { id: string };
      folderIds.push(body.id);
      parentId = body.id;
    }

    const cases = [
      { name: "desktop-light", width: 1280, height: 800, theme: "light" },
      { name: "desktop-dark", width: 1280, height: 800, theme: "dark" },
      { name: "mobile-light", width: 390, height: 844, theme: "light" },
      { name: "mobile-dark", width: 390, height: 844, theme: "dark" },
    ] as const;

    for (const c of cases) {
      await page.setViewportSize({ width: c.width, height: c.height });
      await page.emulateMedia({ colorScheme: c.theme });
      await page.goto("/");

      if (c.width < 600) {
        await page
          .getByRole("button", { name: /Toggle navigation|Open menu/ })
          .click();
      }

      const rootItem = page.locator(
        `[data-folder-rail-item="${folderIds[0]}"]`,
      );
      await expect(rootItem).toBeVisible();

      // Expand every nested folder level down to the 8th level (depth 7).
      for (let i = 0; i < folderIds.length - 1; i++) {
        const btn = page
          .locator(`[data-folder-rail-item="${folderIds[i]}"] > .oa-ft-row`)
          .getByRole("button", { name: /Expand/ });
        await btn.click();
        await expect(
          page.locator(`[data-folder-rail-item="${folderIds[i + 1]}"]`),
        ).toBeVisible();
      }

      const content = page.locator('[data-sidebar="content"]').first();
      await expect(content).toBeVisible();

      const metrics = await content.evaluate((el, ids) => {
        const style = getComputedStyle(el);
        el.scrollLeft = 100;
        const contentRect = el.getBoundingClientRect();
        const overflowing: string[] = [];
        for (const row of el.querySelectorAll(
          '.oa-ft-row, .sync-root, [data-sidebar="separator"], [data-sidebar="menu-button"]',
        )) {
          const r = row.getBoundingClientRect();
          if (r.width > 0 && r.right > contentRect.right + 1) {
            overflowing.push(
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
          overflowing,
          iconLefts,
          linkWidths,
        };
      }, folderIds);

      expect(metrics.overflowX, `${c.name} overflowX`).toBe("hidden");
      expect(metrics.overflowY, `${c.name} overflowY`).toBe("auto");
      expect(
        metrics.scrollWidth,
        `${c.name} scrollWidth <= clientWidth`,
      ).toBeLessThanOrEqual(metrics.clientWidth);
      expect(metrics.scrollLeft, `${c.name} scrollLeft`).toBe(0);
      expect(metrics.overflowing, `${c.name} overflowing rows`).toEqual([]);
      expect(metrics.iconLefts, `${c.name} depth icons`).toHaveLength(DEPTH);
      for (let i = 0; i < DEPTH - 1; i++) {
        expect(
          metrics.iconLefts[i + 1],
          `${c.name} depth ${i + 1} > depth ${i}`,
        ).toBeGreaterThan(metrics.iconLefts[i]);
      }
      for (let i = 0; i < DEPTH; i++) {
        expect(
          metrics.linkWidths[i],
          `${c.name} depth ${i} link width`,
        ).toBeGreaterThanOrEqual(40);
      }

      const sidebar = page.locator('[data-sidebar="sidebar"]').first();
      if (c.width < 600) {
        await expect
          .poll(async () => Math.round((await sidebar.boundingBox())?.x ?? -1))
          .toBe(0);
      }
      await sidebar.screenshot({ path: testInfo.outputPath(`${c.name}.png`) });
    }

    // Verify deep level 8 child fetch failure renders without vertical/horizontal clipping.
    const deepestId = folderIds[DEPTH - 1];
    await page.route(`**/api/v1/folders/${deepestId}/children*`, (route) =>
      route.fulfill({ status: 500, json: { error: "simulated failure" } }),
    );
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/");
    for (let i = 0; i < DEPTH - 1; i++) {
      await page
        .locator(`[data-folder-rail-item="${folderIds[i]}"] > .oa-ft-row`)
        .getByRole("button", { name: /Expand/ })
        .click();
      await expect(
        page.locator(`[data-folder-rail-item="${folderIds[i + 1]}"]`),
      ).toBeVisible();
    }
    await page
      .locator(`[data-folder-rail-item="${deepestId}"] > .oa-ft-row`)
      .getByRole("button", { name: /Expand/ })
      .click();
    const errRow = page.locator(
      `[data-folder-rail-item="${deepestId}"] > .oa-ft-err-sub`,
    );
    await expect(errRow).toBeVisible();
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
        contentScrollWidth: content.scrollWidth,
        contentClientWidth: content.clientWidth,
        retryInside:
          br.top >= er.top - 1 &&
          br.bottom <= er.bottom + 1 &&
          br.right <= cr.right + 1,
      };
    });
    expect(errGeo).not.toBeNull();
    expect(errGeo?.errScrollHeight).toBeLessThanOrEqual(
      (errGeo?.errClientHeight ?? 0) + 1,
    );
    expect(errGeo?.contentScrollWidth).toBeLessThanOrEqual(
      errGeo?.contentClientWidth ?? 0,
    );
    expect(errGeo?.retryInside).toBe(true);
  },
);
