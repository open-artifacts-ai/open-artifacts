import { parseInboxQuery, R } from "@oa/shared";
import { expect, test } from "@playwright/test";

const id = "Cd5fGhJkLm6nPqRs";
const flags = "mock=foryou&flags=viewer.top_nav_v2";
const shots = process.env.OA_4659_SHOTS;

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`#4659 Inbox return skips versions and restores page and scroll at ${width} ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.emulateMedia({ colorScheme: theme });
      await page.addInitScript(
        ({ path, id, parsed }) => {
          const original = window.fetch;
          window.fetch = async (input, init) => {
            const url = new URL(
              input instanceof Request ? input.url : input,
              location.href,
            );
            if (url.pathname !== path) return original(input, init);
            const items = Array.from({ length: 25 }, (_, i) => ({
              id: `update:${i}`,
              agentState: null,
              agentHarness: null,
              level: "update",
              kind: "comment",
              scope: "updates",
              text: `Board memo review ${i}`,
              href: `/a/${i === 14 ? id : `other${i}`}`,
              artifact: {
                id: i === 14 ? id : `other${i}`,
                title: i === 14 ? "Landing page" : `Memo ${i}`,
              },
              createdAt: "2026-12-09T12:00:00Z",
              readAt: null,
              actor: null,
              folder: null,
              project: null,
              snoozed: false,
            }));
            return Response.json({
              items,
              parsed,
              group: "page",
              scope: "all",
              sort: "priority",
              total: 50,
              page: 2,
              pageSize: 25,
              hasMore: false,
            });
          };
        },
        { path: R.inboxSearch, id, parsed: parseInboxQuery("board") },
      );
      await page.goto(
        `/inbox?${flags}&q=board&scope=all&sort=priority&group=page&page=2`,
      );
      const row = page.locator(`#oa-main .oa-ib-row-link[href="/a/${id}"]`);
      await expect(row).toBeAttached();
      const url = page.url();
      const main = page.locator("#oa-main");
      const scroll = () => main.evaluate((el) => el.scrollTop + window.scrollY);
      await row.evaluate((el) =>
        el.scrollIntoView({ block: "center", behavior: "instant" }),
      );
      await expect.poll(scroll).toBeGreaterThan(0);
      const top = await scroll();
      await row.click();
      const link = page.getByRole("link", { name: "Inbox", exact: true });
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute(
        "href",
        new URL(url).pathname + new URL(url).search,
      );
      if (width === 390) {
        expect((await link.boundingBox())?.height).toBe(28);
        expect(
          await link.evaluate((el) => {
            const r = el.getBoundingClientRect();
            const topY = Math.max(1, r.top - 3);
            const bottomY = r.bottom + 7;
            return (
              document.elementFromPoint(r.x + r.width / 2, topY) === el &&
              document.elementFromPoint(r.x + r.width / 2, bottomY) === el
            );
          }),
        ).toBe(true);
      }
      const more = page.getByRole("button", { name: "More actions" });
      await expect(more).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      expect(
        await page.evaluate(() =>
          Math.max(
            ...Array.from(
              document.querySelectorAll(
                "html,[data-topnav-mobile],[data-topnav-bar1],[data-topnav-bar2],.mob-row",
              ),
              (el) => el.scrollWidth - el.clientWidth,
            ),
          ),
        ),
      ).toBe(0);
      if (shots)
        await page.screenshot({
          path: `${shots}/web-${width}-${theme}.png`,
          clip: { x: 0, y: 0, width, height: 96 },
        });
      await more.click();
      await page.getByRole("menuitem", { name: "Version history" }).click();
      await page.locator('[data-version="1"]').click();
      await expect(page).toHaveURL(/\/v\/1/);
      await page.keyboard.press("Escape");
      await link.click();
      await expect(page).toHaveURL(url);
      await expect(row).toBeAttached();
      await expect.poll(scroll).toBe(top);
      await page.goForward();
      await expect(link).toBeVisible();
    });
  }
}
test("#4659 direct viewer keeps the ordinary Back action", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`/a/${id}?${flags}`);
  await expect(
    page.getByRole("button", { name: "Back", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".oa-inbox-return")).toHaveCount(0);
  if (shots) {
    for (const width of [390, 1280])
      for (const theme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 800 });
        await page.emulateMedia({ colorScheme: theme });
        await expect(
          page.getByRole("button", { name: "More actions" }),
        ).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({
          path: `${shots}/direct-web-${width}-${theme}.png`,
          clip: { x: 0, y: 0, width, height: 96 },
        });
      }
  }
});

test("#4659 Library opens keep the regular viewer breadcrumb", async ({
  page,
}) => {
  await page.goto(`/?${flags}&view=list`);
  await page
    .getByRole("link", { name: "Landing page", exact: true })
    .first()
    .click();
  await expect(
    page.getByRole("navigation", { name: "Breadcrumb" }),
  ).toBeVisible();
  await expect(page.locator(".oa-inbox-return")).toHaveCount(0);
});
