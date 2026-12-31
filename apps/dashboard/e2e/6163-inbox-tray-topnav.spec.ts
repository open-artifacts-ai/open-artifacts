// #6163: Inbox tray (embedded) TopNavV2 matches normal artifact TopNavV2 1:1
// per OA Design ruling (#6163#issuecomment-8245041458):
// Edit | 🔗 | vN | [asks] | [comments] | 📎 | ✉️ | ⤢ (Open full page) | ⋯
import { writeFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";

const LANDING = "Cd5fGhJkLm6nPqRs"; // owned, private, v2 current
const FLAGS = "flags=inbox.slide_over_tray,knowledge.graph";

const ARTIFACT = `<!doctype html><style>body{font:16px system-ui;margin:24px}</style>
<h1>Landing page</h1><p>Inbox tray TopNavV2 alignment verification.</p>`;

async function actionSlots(actions: Locator): Promise<string[]> {
  return actions.evaluate((el) =>
    Array.from(el.children).map((child) => {
      if (child.classList.contains("vsep")) return "sep";
      if (child.getAttribute("aria-label") === "Edit artifact") return "edit";
      if (child.hasAttribute("data-connections-btn")) return "connections";
      if (child.hasAttribute("data-versions-chip")) return "version";
      if (child.hasAttribute("data-asks-for-you")) return "asks";
      if (child.hasAttribute("data-oa-keep-selection")) return "comments";
      if (child.getAttribute("title") === "Files") return "files";
      if (child.hasAttribute("data-share-trigger")) return "share";
      if (
        child.getAttribute("aria-label") === "Open full screen" ||
        child.getAttribute("aria-label") === "Open full page"
      )
        return "expand";
      if (child.hasAttribute("data-viewer-more")) return "more";
      return `other:${child.tagName}:${child.getAttribute("aria-label") ?? child.textContent}`;
    }),
  );
}

async function expectBarFits(bar: Locator) {
  const metrics = await bar.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const clipped = Array.from(
      el.querySelectorAll<HTMLElement>("button, a, h1"),
    ).filter((node) => {
      const r = node.getBoundingClientRect();
      return (
        r.width > 0 &&
        (r.right > rect.right + 1 ||
          r.left < rect.left - 1 ||
          r.bottom > rect.bottom + 1)
      );
    }).length;
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      clipped,
    };
  });
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
  expect(metrics.clipped).toBe(0);
}

async function shot(page: Page, name: string) {
  if (!process.env.OA_6163_SHOTS) return;
  await page.evaluate(() => document.fonts.ready);
  const body = await page.screenshot({ animations: "disabled" });
  writeFileSync(`${process.env.OA_6163_SHOTS}/${name}.png`, body);
}

test.beforeEach(async ({ context }) => {
  await context.route("https://content.example.com/**", (r) =>
    r.fulfill({ contentType: "text/html", body: ARTIFACT }),
  );
});

for (const hosted of [false, true]) {
  for (const theme of ["light", "dark"] as const) {
    test(`desktop 1280px & 1024px normal vs Inbox tray TopNavV2 parity (${theme}, ${hosted ? "hosted" : "self-hosted"})`, async ({
      page,
    }) => {
      const mode = hosted ? "hosted" : "sh";
      const hq = hosted ? "&hosted=1" : "";
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: 1280, height: 800 });

      // 1. Normal artifact view at 1280px (with mock=foryou so Asks badge also appears)
      await page.goto(`/a/${LANDING}?mock=foryou&${FLAGS}${hq}`);
      const normalBar = page.locator("[data-topnav-bar2]");
      const normalActions = normalBar.locator("[data-topnav-actions]");
      await expect(normalActions.locator("[data-versions-chip]")).toBeVisible();
      await expect(
        normalActions.locator("[data-connections-btn]"),
      ).toBeVisible();
      await expect(normalActions.locator("[data-asks-for-you]")).toBeVisible();
      const normalSlots = await actionSlots(normalActions);
      expect(normalSlots).toEqual([
        "edit",
        "connections",
        "version",
        "sep",
        "asks",
        "comments",
        "files",
        "share",
        "expand",
        "more",
      ]);
      await expectBarFits(normalBar);
      await shot(page, `normal-1280-${theme}-${mode}`);

      // 2. Inbox tray view at 1280px
      await page.goto(`/inbox?mock=foryou&open=${LANDING}&${FLAGS}${hq}`);
      const tray = page.locator("[data-inbox-tray]");
      const trayBar = tray.locator("[data-topnav-bar2]");
      const trayActions = trayBar.locator("[data-topnav-actions]");
      await expect(trayActions.locator("[data-versions-chip]")).toBeVisible();
      await expect(trayActions.locator("[data-connections-btn]")).toBeVisible();
      await expect(trayActions.locator("[data-asks-for-you]")).toBeVisible();
      expect(
        await trayBar.locator(".flex-1 [data-versions-chip]").count(),
      ).toBe(0);
      const traySlots = await actionSlots(trayActions);
      expect(traySlots).toEqual(normalSlots);
      await expectBarFits(trayBar);
      await shot(page, `tray-1280-${theme}-${mode}`);

      // 3. Connections toggle works live inside the Inbox tray
      await trayActions.locator("[data-connections-btn]").click();
      await expect(tray.locator("[data-connections-panel]")).toBeVisible();
      await trayActions.locator("[data-connections-btn]").click();
      await expect(tray.locator("[data-connections-panel]")).toHaveCount(0);

      // 4. Narrow desktop 1024px (including long title truncation) fits cleanly with zero overflow
      await page.setViewportSize({ width: 1024, height: 800 });
      await expect(trayBar).toBeVisible();
      await expectBarFits(trayBar);
      await shot(page, `tray-1024-${theme}-${mode}`);

      const longTitle =
        "Q1 2027 Enterprise Launch Readiness, Security Audit, and Self-Hosted Deployment Parity Checklist";
      await trayBar.locator("[data-rename-title]").click();
      const titleInput = trayBar.getByRole("textbox", { name: "Title" });
      await titleInput.fill(longTitle);
      await titleInput.press("Enter");
      await expect(trayBar.locator("h1")).toContainText(
        "Q1 2027 Enterprise Launch Readiness",
      );
      await expectBarFits(trayBar);
      await shot(page, `tray-1024-long-${theme}-${mode}`);
    });

    test(`mobile 390px normal view & Inbox fallback have zero regression (${theme}, ${hosted ? "hosted" : "self-hosted"})`, async ({
      page,
    }) => {
      const mode = hosted ? "hosted" : "sh";
      const hq = hosted ? "&hosted=1" : "";
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: 390, height: 844 });

      await page.goto(`/inbox?mock=foryou&open=${LANDING}&${FLAGS}${hq}`);
      await expect(page).toHaveURL(new RegExp(`/a/${LANDING}`));
      await expect(page.locator("[data-inbox-tray]")).toHaveCount(0);
      const mob = page.locator("[data-topnav-mobile]");
      await expect(mob.locator("[data-versions-chip]")).toBeVisible();
      await expect(mob.locator("[data-connections-btn]")).toBeVisible();
      await expectBarFits(mob);
      await shot(page, `mobile-390-${theme}-${mode}`);
    });
  }
}
