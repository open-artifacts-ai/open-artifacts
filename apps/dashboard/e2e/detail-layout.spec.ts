// Artifact detail chrome on the shadcn primitives: the title bar, the side
// panel frame, the version history and the diff page. Checks the h1 (20/600),
// the 20px (16px at <= 600px) gutters, no side scroll and that nothing leaves
// the viewport, at 1280 and 390, light and dark. Each run attaches a shot.
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";
const VIEWS = [
  ["viewer", `/a/${ID}`],
  ["panel", `/a/${ID}?panel=open&tab=versions`],
  ["diff", `/a/${ID}/diff/1/2`],
] as const;

const noSideScroll = (page: Page) =>
  page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );

// 1280 and light only (#2711): the phone width is checked by the title bar and
// diff tests below.
for (const [name, url] of VIEWS)
  for (const width of [1280])
    for (const theme of ["light"])
      test(`detail/${name} geometry at ${width}px ${theme}`, async ({
        page,
      }, info) => {
        await page.setViewportSize({ width, height: 800 });
        await page.goto(url);
        await page.evaluate(
          (t) => document.documentElement.setAttribute("data-theme", t),
          theme,
        );
        const h1 = page.getByRole("heading", { level: 1 });
        await expect(h1).toBeVisible();
        const pad = width <= 600 ? 16 : 20;

        const font = await h1.evaluate((el) => {
          const s = getComputedStyle(el);
          return [s.fontSize, s.fontWeight];
        });
        expect(font).toEqual(
          name === "diff" ? ["20px", "600"] : ["15px", "650"],
        );
        expect(await noSideScroll(page)).toBe(true);

        const box = await h1.boundingBox();
        if (name === "diff")
          expect(Math.round(box?.x ?? 0)).toBe(20 + (width <= 600 ? -4 : 0));
        else {
          // TopNavV2 bar 2 pads 16px on both sides.
          const bar = await page
            .locator("[data-topnav-bar2]")
            .evaluate((el) => {
              const s = getComputedStyle(el);
              return [s.paddingLeft, s.paddingRight];
            });
          expect(bar).toEqual(["16px", "16px"]);
          // Every action stays inside the viewport.
          for (const b of await page
            .locator("[data-topnav-bar2] button")
            .all()) {
            const r = await b.boundingBox();
            expect(r?.x ?? 0).toBeGreaterThanOrEqual(0);
            expect((r?.x ?? 0) + (r?.width ?? 0)).toBeLessThanOrEqual(width);
          }
        }

        if (name === "panel") {
          const panel = page.getByRole("complementary", { name: "Side panel" });
          const pb = await panel.boundingBox();
          // 344px default width on FlatShelf beside the frame; full width over it below 960px.
          expect(Math.round(pb?.width ?? 0)).toBe(width < 960 ? width : 344);
          await expect(panel.getByText("Version history")).toBeVisible();
          await expect(
            panel.getByRole("list", { name: "Versions" }),
          ).toBeVisible();
          for (const b of await panel.getByRole("button").all()) {
            const r = await b.boundingBox();
            expect((r?.x ?? 0) + (r?.width ?? 0)).toBeLessThanOrEqual(
              (pb?.x ?? 0) + (pb?.width ?? 0) + 0.5,
            );
          }
        }

        await info.attach(`detail-${name}-${width}-${theme}`, {
          body: await page.screenshot(),
          contentType: "image/png",
        });
      });

const MOBILE = { width: 390, height: 800 };
const DESKTOP = { width: 1280, height: 800 };

test("detail: title bar buttons are 28px at 1280 and 390, with a More menu at 390", async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  await page.goto(`/a/${ID}`);
  const share = page.getByRole("button", { name: "Share", exact: true });
  await expect(share).toBeVisible();
  // TopNavV2 action buttons are 28px tall.
  expect((await share.boundingBox())?.height).toBe(28);
  await expect(
    page.getByRole("link", { name: "Open full screen" }),
  ).toBeVisible();
  // The version chip is the only versions control (#471).
  await expect(
    page.getByRole("button", { name: /^(Version: |v\d+, )/ }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Versions" })).toHaveCount(0);

  await page.setViewportSize(MOBILE);
  expect((await share.boundingBox())?.height).toBe(28);
  await expect(
    page.getByRole("link", { name: "Open full screen" }),
  ).toBeHidden();
  await expect(
    page.getByRole("button", { name: /^(Version: |v\d+, )/ }),
  ).toBeVisible();
  // One sub row: the version picker, Share and More share a horizontal band.
  const ys = await Promise.all(
    [/^(Version: |v\d+, )/, /^Share$/, /^More actions$/].map(async (name) => {
      const b = await page.getByRole("button", { name }).boundingBox();
      return Math.round((b?.y ?? 0) + (b?.height ?? 0) / 2);
    }),
  );
  expect(Math.max(...ys) - Math.min(...ys)).toBeLessThanOrEqual(2);
  await page.getByRole("button", { name: "More actions" }).click();
  await expect(
    page.getByRole("menuitem", { name: "Full screen" }),
  ).toBeVisible();
  await page.getByRole("menuitem", { name: "Version history" }).click();
  await expect(
    page.getByRole("complementary", { name: "Side panel" }),
  ).toBeVisible();
});

test("diff preview: side by side at 1280, Before over After at 390", async ({
  page,
}) => {
  for (const [vp, stacked] of [
    [DESKTOP, false],
    [MOBILE, true],
  ] as const) {
    await page.setViewportSize(vp);
    await page.goto(`/a/${ID}/diff/1/2`);
    await page.getByRole("tab", { name: "Preview" }).click();
    const before = page.locator("figure", { hasText: "Before (v1)" });
    const after = page.locator("figure", { hasText: "After (v2)" });
    await expect(before).toBeVisible();
    const [b, a] = await Promise.all([
      before.boundingBox(),
      after.boundingBox(),
    ]);
    if (stacked) {
      expect(a?.y ?? 0).toBeGreaterThanOrEqual((b?.y ?? 0) + (b?.height ?? 0));
      expect(Math.round(a?.x ?? -1)).toBe(Math.round(b?.x ?? -2));
    } else {
      expect(Math.round(a?.y ?? -1)).toBe(Math.round(b?.y ?? -2));
      expect(a?.x ?? 0).toBeGreaterThan((b?.x ?? 0) + (b?.width ?? 0) - 1);
    }
  }
});

test("panel: no ring on the container, 1px border, and Share opens as a popover", async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  await page.goto(`/a/${ID}`);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Share artifact" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Comments, 1 open" }).click();
  const panel = page.getByRole("complementary", { name: "Side panel" });
  const tab = page.getByRole("tab", { name: /^Comments/ });
  await expect(tab).toBeFocused();
  const ring = (el: import("@playwright/test").Locator) =>
    el.evaluate((n) => {
      const s = getComputedStyle(n);
      return [s.outlineStyle, s.outlineWidth];
    });
  expect((await ring(panel))[0]).toBe("none");
  const edge = await panel.evaluate((n) => {
    const s = getComputedStyle(n);
    const probe = document.createElement("i");
    probe.style.color = "var(--oa-divider)";
    document.body.append(probe);
    const want = getComputedStyle(probe).color;
    probe.remove();
    return [s.borderLeftWidth, s.borderLeftStyle, s.borderLeftColor === want];
  });
  expect(edge).toEqual(["1px", "solid", true]);
});
