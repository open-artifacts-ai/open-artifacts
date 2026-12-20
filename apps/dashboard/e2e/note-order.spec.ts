// #3032 / #5281: a whole-page comment you just posted is immediately at the top
// of the list right below the composer (optimistically and after reconciliation),
// never below older notes or the fold.
import { expect, type Locator, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page

test.use({
  launchOptions: { args: ["--disable-features=LocalNetworkAccessChecks"] },
});

const gateNotePost = (page: Page) =>
  page.addInitScript(() => {
    const w = window as unknown as { __releaseNotePost?: () => void };
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    w.__releaseNotePost = () => release?.();
    const real = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      const method = (
        init?.method ??
        (input as Request).method ??
        "GET"
      ).toUpperCase();
      if (
        method === "POST" &&
        /\/comments$/.test(new URL(url, location.href).pathname)
      ) {
        await gate;
      }
      return real(input, init);
    };
  });

async function expectCardRightBelowComposer(
  composer: Locator,
  firstCard: Locator,
) {
  await expect(firstCard).toBeInViewport({ ratio: 1 });
  const [cBox, tBox] = await Promise.all([
    composer.boundingBox(),
    firstCard.boundingBox(),
  ]);
  expect(cBox).not.toBeNull();
  expect(tBox).not.toBeNull();
  if (!cBox || !tBox) return;
  expect(tBox.y).toBeGreaterThanOrEqual(cBox.y + cBox.height - 2);
  expect(tBox.y - (cBox.y + cBox.height)).toBeLessThan(48);
}

for (const layout of ["top_nav_v2", "legacy"] as const) {
  for (const [w, h] of [
    [1280, 800],
    [390, 844],
  ] as const) {
    for (const scheme of ["light", "dark"] as const) {
      test(`${layout} ${w}px ${scheme}: posted page note recovers scroll and renders fully right below composer immediately and after reconciliation`, async ({
        page,
      }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize({ width: w, height: h });
        await gateNotePost(page);
        if (layout === "top_nav_v2") {
          await page.goto(
            `/a/${ID}?mock=agents&flags=viewer.top_nav_v2&panel=open&tab=comments`,
          );
        } else {
          await page.goto(`/a/${ID}?mock=agents`);
          await page.getByRole("button", { name: /^Comments/ }).click();
        }
        const composer = page.locator("[data-oa-composer]").filter({
          has: page.getByRole("textbox", { name: "Comment on the whole page" }),
        });
        const box = composer.getByRole("textbox", {
          name: "Comment on the whole page",
        });
        await expect(box).toBeVisible();
        const threads = page.locator("[data-thread]");
        await expect.poll(() => threads.count()).toBeGreaterThan(2);

        const body = `New page note ${layout} ${w} ${scheme}`;
        await box.fill(body);

        // Scroll the comments scroller down to a nonzero offset right before
        // submitting, assert scrollTop > 0, and submit via keyboard so
        // Playwright does not auto-scroll the container back before onSubmit.
        const scrolledTo = await composer.evaluate((el) => {
          for (let n = el.parentElement; n; n = n.parentElement) {
            const o = getComputedStyle(n).overflowY;
            if (o === "auto" || o === "scroll") {
              n.scrollTop = 80;
              return n.scrollTop;
            }
          }
          return 0;
        });
        expect(scrolledTo).toBeGreaterThan(0);

        await box.press("Control+Enter");

        // Immediately on submit (while POST is in flight), scroll recovers to 0
        // and the optimistic note is first, fully visible, right below composer.
        await expect(threads.first()).toContainText(body);
        await expect(
          threads.first().locator("[data-comment][data-sending]"),
        ).toBeVisible();
        await expect
          .poll(() =>
            composer.evaluate((el) => {
              for (let n = el.parentElement; n; n = n.parentElement) {
                const o = getComputedStyle(n).overflowY;
                if (o === "auto" || o === "scroll") return n.scrollTop;
              }
              return -1;
            }),
          )
          .toBe(0);
        await expectCardRightBelowComposer(composer, threads.first());

        // Release POST and verify it stays first and fully visible after reconciliation.
        await page.evaluate(() =>
          (
            window as unknown as { __releaseNotePost?: () => void }
          ).__releaseNotePost?.(),
        );
        await expect(
          threads.first().locator("[data-comment][data-sending]"),
        ).toHaveCount(0);
        await expect(threads.first()).toContainText(body);
        await expectCardRightBelowComposer(composer, threads.first());
      });
    }
  }
}
