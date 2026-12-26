// #4812 Slice 1 (DoR A5ZTAxjtCUSB6zHg v5). The flag is read only by the
// dashboard, so each test sets it on the real server's own /me answer.
import { R } from "@oa/shared";
import type { Page } from "@playwright/test";
import { freshSignInUrl } from "./bus-confirm";
import { expect, publishViaApi, test } from "./fixtures";

const FLAG = "dashboard.sticky_top_bar";
const header = (page: Page) => page.locator(".oa-shell-header");
const bar = (page: Page) => page.locator(".oa-sticky-slot");

async function setFlag(page: Page, on: boolean) {
  await page.route(`**${R.me}`, async (route) => {
    const res = await route.fetch();
    if (!res.ok()) return route.fulfill({ response: res });
    const me = await res.json();
    await route.fulfill({
      response: res,
      json: { ...me, flags: { ...me.flags, [FLAG]: on } },
    });
  });
}

/** #oa-main scrolls on desktop, the window on a phone. */
const scrollTo = (page: Page, y: number) =>
  page.evaluate((top) => {
    const main = document.getElementById("oa-main");
    if (main) main.scrollTop = top;
    window.scrollTo(0, top);
  }, y);

async function seed(page: Page, pat: string) {
  const make = async (name: string, parentId?: string) => {
    const res = await page.request.post(R.folders, {
      headers: { "X-OA-Request": "1" },
      data: { name, ...(parentId ? { parentId } : {}) },
    });
    await expect(res).toBeOK();
    return (await res.json()).id as string;
  };
  const launch = await make("Launch");
  const rollout = await make("Q4 rollout", launch);
  const research = await make("Customer research", rollout);
  for (let i = 1; i <= 14; i++)
    for (const folderId of [undefined, research])
      await publishViaApi(pat, {
        title: `${folderId ? "Interview" : "Release note"} ${i}`,
        folderId,
        format: "markdown",
        content: `# Note ${i}`,
      });
  return research;
}

export function stickyTopBarSpec() {
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test.describe(`Sticky top bar · ${width}px · ${colorScheme}`, () => {
        test.use({
          viewport: { width, height: width === 390 ? 700 : 620 },
          colorScheme,
          reducedMotion: "reduce",
        });
        const phone = width === 390;

        test("flag on and off on the Library and a deep folder", async ({
          page,
          member,
        }) => {
          test.setTimeout(150_000);
          const shot = (name: string) =>
            page.screenshot({
              path: test.info().outputPath(`${name}.png`),
            });
          const login = await page.request.get(
            freshSignInUrl(member.email, "/"),
            { maxRedirects: 0 },
          );
          expect(login.status()).toBe(302);
          const me = await (await page.request.get(R.me)).json();
          expect(Boolean(me.instance.hosted)).toBe(
            process.env.OA_E2E_HOSTED === "1",
          );
          const folder = await seed(page, member.pat);
          const cards = page.locator("article[data-artifact-id]");
          const search = header(page).getByRole("searchbox");

          // Off: today's header, however far the page is scrolled.
          await setFlag(page, false);
          await page.goto("/");
          await expect(cards.first()).toBeVisible();
          await scrollTo(page, 900);
          await expect(search).toBeVisible();
          await expect(bar(page)).toHaveCount(0);
          await expect(header(page)).not.toHaveAttribute("data-sticky");
          await shot("off-scrolled");

          await page.unroute(`**${R.me}`);
          await setFlag(page, true);
          await page.goto("/");
          await expect(cards.first()).toBeVisible();
          await expect(header(page)).toHaveAttribute("data-sticky", "top");
          await expect(search).toBeVisible();
          await shot("top");

          await scrollTo(page, 900);
          await expect(header(page)).toHaveAttribute("data-sticky", "bar");
          await expect(bar(page).getByText("Library")).toBeVisible();
          await expect(search).toBeHidden();
          await expect(header(page)).toHaveCSS("height", "48px");
          const controls = bar(page).locator(".libv2-btn:not(.libv2-seg-btn)");
          await expect(controls).toHaveCount(phone ? 3 : 5);
          for (const box of await controls.evaluateAll((nodes) =>
            nodes.map((n) => n.getBoundingClientRect().toJSON()),
          )) {
            expect(box.height).toBe(30);
            expect(box.right).toBeLessThanOrEqual(width);
          }
          if (!phone) {
            const view = bar(page).locator(".libv2-seg");
            expect((await view.boundingBox())?.height).toBe(30);
            const seg = await view
              .locator(".libv2-seg-btn")
              .first()
              .boundingBox();
            const box = await view.boundingBox();
            expect(seg?.height).toBe(24);
            expect((seg?.y ?? 0) - (box?.y ?? 0)).toBe(3);
            // Whole pixels, as drawn.
            expect(box?.y).toBe(18);
          }
          await shot("scrolled");
          await bar(page).getByRole("button", { name: "Search" }).click();
          await expect(search).toBeFocused();
          await shot("search");
          await search.press("Escape");
          await expect(header(page)).toHaveAttribute("data-sticky", "bar");
          await expect(
            bar(page).getByRole("button", { name: "Search" }),
          ).toBeFocused();

          await bar(page)
            .getByRole("button", { name: /Filter/ })
            .click();
          const filters = page.locator("[data-library-filter-popover]");
          await expect(filters).toBeVisible();
          await shot("filter");
          await page.keyboard.press("Escape");
          await expect(filters).toBeHidden();

          await bar(page).getByRole("button", { name: /^New/ }).click();
          await expect(page.getByRole("menuitem").first()).toBeVisible();
          await shot("new");
          await page.keyboard.press("Escape");
          await expect(page.getByRole("menuitem")).toHaveCount(0);

          if (!phone) {
            await bar(page)
              .getByRole("button", { name: /^Sort:/ })
              .click();
            await page.getByRole("menuitem", { name: "Title" }).click();
            await expect(page).toHaveURL(/sort=title/);
            await scrollTo(page, 900);
            await bar(page).getByRole("button", { name: "List view" }).click();
            await expect(page).toHaveURL(/view=list/);
            await page.goto("/?view=grid");
            await expect(cards.first()).toBeVisible();
            await scrollTo(page, 900);
          }

          // Select: the bar holds the actions on desktop; on a phone they
          // stay in the bottom bar.
          if (phone) {
            await scrollTo(page, 0);
            await page.getByRole("button", { name: "Select" }).click();
          } else {
            await bar(page).getByRole("button", { name: "Select" }).click();
          }
          await page.getByRole("checkbox").nth(8).check();
          await scrollTo(page, 900);
          const actions = page.locator("[data-library-selection-bar]");
          await expect(actions).toHaveCount(1);
          await expect(
            actions.getByRole("button", { name: "Move" }),
          ).toBeInViewport();
          await expect(header(page)).toHaveAttribute(
            "data-sticky",
            phone ? "bar" : "selecting",
          );
          await shot("selecting");

          await page.goto(`/f/${folder}`);
          await expect(cards.first()).toBeVisible();
          await shot("deep-top");
          await scrollTo(page, 900);
          if (phone) {
            await expect(
              bar(page).getByText("Customer research"),
            ).toBeVisible();
          } else {
            const path = bar(page).getByRole("navigation", {
              name: "Folder path",
            });
            await expect(path).toContainText("…");
            await expect(path).toContainText("Q4 rollout");
            await expect(path).toContainText("Customer research");
            await expect(path).not.toContainText("Launch");
          }
          await shot("deep-scrolled");
          if (!phone) {
            // A long name costs the parent and its arrow, then itself.
            const nav = bar(page).getByRole("navigation", {
              name: "Folder path",
            });
            const long = "Customer research interviews and follow ups ".repeat(
              2,
            );
            await expect(
              await page.request.patch(R.folder(folder), {
                headers: { "X-OA-Request": "1" },
                data: { name: long.trim() },
              }),
            ).toBeOK();
            await page.reload();
            await expect(cards.first()).toBeVisible();
            await scrollTo(page, 900);
            await expect(nav).not.toContainText("Q4 rollout");
            await expect(nav.locator("svg")).toHaveCount(1);
            await expect(nav.locator("[aria-current]")).toBeInViewport();
            await shot("deep-long");
          }

          if (!phone) {
            await bar(page).getByRole("button", { name: "Select" }).click();
            await page.getByRole("checkbox").nth(8).check();
            await expect(header(page)).toHaveAttribute(
              "data-sticky",
              "selecting",
            );
            await expect(
              header(page).getByRole("button", { name: "Archive" }),
            ).toBeInViewport();
            await shot("folder-selecting");
          }

          // Every other page keeps today's header.
          await page.goto("/archived");
          await expect(header(page)).toHaveAttribute("data-sticky", "top");
          await expect(bar(page)).toBeEmpty();
        });
      });
    }
  }
}
