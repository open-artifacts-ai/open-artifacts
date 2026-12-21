// #5480: on iOS standalone PWAs (viewport-fit=cover, non-zero
// env(safe-area-inset-top)), AppLayout's opaque sticky header owns the top
// safe-area inset so controls sit below the Dynamic Island / status bar, while
// #oa-main does not add a duplicate blank gap below it.
// Chromium has no notch, so the test re-injects the page's own rules with
// env(safe-area-inset-top, 0px) replaced by 59px (iPhone Dynamic Island).
import { expect, type Page, test } from "@playwright/test";

const SAFE_TOP = 59;

async function injectSafeAreaTop(page: Page, px: number) {
  await page.evaluate((value) => {
    const css: string[] = [];
    const walk = (rules: CSSRuleList) => {
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSMediaRule) {
          const inner: string[] = [];
          for (const sub of Array.from(rule.cssRules)) {
            if (sub.cssText.includes("safe-area-inset-top")) {
              inner.push(
                sub.cssText.replaceAll(
                  "env(safe-area-inset-top, 0px)",
                  `${value}px`,
                ),
              );
            }
          }
          if (inner.length > 0) {
            css.push(`@media ${rule.conditionText} { ${inner.join("\n")} }`);
          }
          continue;
        }
        if (rule.cssText.includes("safe-area-inset-top")) {
          css.push(
            rule.cssText.replaceAll(
              "env(safe-area-inset-top, 0px)",
              `${value}px`,
            ),
          );
        }
      }
    };
    for (const sheet of Array.from(document.styleSheets)) {
      walk(sheet.cssRules);
    }
    const style = document.createElement("style");
    style.dataset.testSafeArea = "1";
    style.textContent = css.join("\n");
    document.head.append(style);
  }, px);
}

for (const mode of [
  { label: "self-hosted", query: "" },
  { label: "hosted", query: "?hosted=1" },
] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`390px ${mode.label} ${theme}: header owns safe-area-inset-top, no double pad, stays reachable`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(`/${mode.query}`);

      const header = page.locator("header.oa-shell-header");
      const main = page.locator("#oa-main[data-shell-main]");
      await expect(header).toBeVisible();
      await expect(main).toBeVisible();
      await expect(
        page.getByRole("heading", { name: "Library" }),
      ).toBeVisible();

      // Zero inset (desktop / mobile Safari tab): unchanged 48px header, 0px main top pad.
      const base = await page.evaluate(() => {
        const h = document.querySelector<HTMLElement>("header.oa-shell-header");
        const m = document.querySelector<HTMLElement>("#oa-main");
        if (!h || !m) throw new Error("missing shell header or main");
        return {
          headerHeight: h.getBoundingClientRect().height,
          headerPadTop: Number.parseFloat(getComputedStyle(h).paddingTop),
          headerPosition: getComputedStyle(h).position,
          mainPadTop: Number.parseFloat(getComputedStyle(m).paddingTop),
        };
      });
      expect(base).toEqual({
        headerHeight: 48,
        headerPadTop: 0,
        headerPosition: "sticky",
        mainPadTop: 0,
      });

      // Simulated iPhone standalone PWA safe-area-inset-top: 59px.
      await injectSafeAreaTop(page, SAFE_TOP);
      await expect
        .poll(() =>
          header.evaluate((el) =>
            Number.parseFloat(getComputedStyle(el).paddingTop),
          ),
        )
        .toBe(SAFE_TOP);

      const metrics = await page.evaluate(() => {
        const h = document.querySelector<HTMLElement>("header.oa-shell-header");
        const m = document.querySelector<HTMLElement>("#oa-main");
        const h1 = document.querySelector<HTMLElement>("#oa-main h1");
        if (!h || !m || !h1) throw new Error("missing shell elements");
        const menu = h.querySelector<HTMLElement>(
          'button[aria-label="Toggle navigation"], button[aria-label^="Open menu"]',
        );
        const search = h.querySelector<HTMLElement>('input[type="search"]');
        const bell = h.querySelector<HTMLElement>("[data-for-you-bell]");
        const account = h.querySelector<HTMLElement>(
          'button[title="Account menu"]',
        );
        const topOf = (el: HTMLElement | null) =>
          el ? el.getBoundingClientRect().top : null;
        return {
          headerTop: h.getBoundingClientRect().top,
          headerHeight: h.getBoundingClientRect().height,
          headerBottom: h.getBoundingClientRect().bottom,
          mainPadTop: Number.parseFloat(getComputedStyle(m).paddingTop),
          h1Top: h1.getBoundingClientRect().top,
          scrollWidth: document.documentElement.scrollWidth,
          controls: {
            menu: topOf(menu),
            search: topOf(search),
            bell: topOf(bell),
            account: topOf(account),
          },
        };
      });
      expect(metrics.headerTop).toBe(0);
      expect(metrics.headerHeight).toBe(48 + SAFE_TOP);
      expect(metrics.mainPadTop).toBe(0);
      expect(metrics.scrollWidth).toBeLessThanOrEqual(390);
      // Every interactive header control sits cleanly below the 59px status bar.
      for (const [name, top] of Object.entries(metrics.controls)) {
        if (top === null) continue;
        expect(top, `${name} top`).toBeGreaterThanOrEqual(SAFE_TOP);
      }
      // No duplicate 59px blank band above the Library heading inside #oa-main.
      expect(metrics.h1Top - metrics.headerBottom).toBeLessThan(48);

      // Search focus/blur + mobile drawer open/close + background resume keep header reachable.
      const searchInput = header.locator('input[type="search"]');
      await searchInput.click();
      await searchInput.blur();
      const menuBtn = header.getByRole("button", {
        name: /Toggle navigation|Open menu/,
      });
      await menuBtn.click();
      await expect(
        page.getByRole("navigation", { name: "Primary" }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(header).toBeInViewport({ ratio: 1 });

      // Simulate scrolling down and resuming from background (pageshow + visibilitychange).
      await page.evaluate(() => {
        const spacer = document.createElement("div");
        spacer.style.cssText = "height:1200px;width:1px";
        document.getElementById("oa-main")?.append(spacer);
        window.scrollTo(0, 400);
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: true }),
        );
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await expect
        .poll(() => header.evaluate((el) => el.getBoundingClientRect().top))
        .toBe(0);
      const afterScrollMenuTop = await menuBtn.evaluate(
        (el) => el.getBoundingClientRect().top,
      );
      expect(afterScrollMenuTop).toBeGreaterThanOrEqual(SAFE_TOP);
      await menuBtn.click();
      await expect(
        page.getByRole("navigation", { name: "Primary" }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
    });
  }
}

test("1280px desktop header stays exact 48px with zero inset and static positioning", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const header = page.locator("header.oa-shell-header");
  await expect(header).toBeVisible();
  const m = await header.evaluate((el) => ({
    height: el.getBoundingClientRect().height,
    paddingTop: Number.parseFloat(getComputedStyle(el).paddingTop),
    position: getComputedStyle(el).position,
  }));
  expect(m).toEqual({ height: 48, paddingTop: 0, position: "static" });
});

test("non-shell routes (/no-access) keep safe-area-inset-top on #oa-main", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/no-access");
  const main = page.locator("#oa-main");
  await expect(main).toBeVisible();
  expect(await main.getAttribute("data-shell-main")).toBeNull();
  expect(await page.locator("header.oa-shell-header").count()).toBe(0);
  await injectSafeAreaTop(page, SAFE_TOP);
  await expect
    .poll(() =>
      main.evaluate((el) => Number.parseFloat(getComputedStyle(el).paddingTop)),
    )
    .toBe(SAFE_TOP);
});

test("viewer route (#oa-main.oa-bare) remains unaffected", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/a/Cd5fGhJkLm6nPqRs?mock=foryou&foryou=calm");
  const bare = page.locator("#oa-main.oa-bare");
  await expect(bare).toBeVisible();
  expect(await bare.getAttribute("data-shell-main")).toBeNull();
  expect(await page.locator("header.oa-shell-header").count()).toBe(0);
});
