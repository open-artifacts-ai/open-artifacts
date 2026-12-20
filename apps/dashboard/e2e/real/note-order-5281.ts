import { R } from "@oa/shared";
import type { Locator } from "@playwright/test";
import { expect, publishViaApi, test } from "./fixtures";

const headers = { "X-OA-Request": "1" };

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

for (const [w, h, scheme] of [
  [1280, 800, "light"],
  [1280, 800, "dark"],
  [390, 844, "light"],
  [390, 844, "dark"],
] as const) {
  test(`#5281 ${w}px ${scheme}: newly submitted whole-page note appears immediately at top, stays after reconciliation and reload`, async ({
    page,
    member,
  }) => {
    const meRes = await page.request.get(R.me);
    await expect(meRes).toBeOK();
    const me = (await meRes.json()) as { instance?: { hosted?: boolean } };
    expect(Boolean(me.instance?.hosted)).toBe(
      process.env.OA_E2E_HOSTED === "1",
    );

    const { id } = await publishViaApi(member.pat, {
      format: "markdown",
      title: `Note order ${w} ${scheme}`,
      content: "# Status\n\nChecking whole-page comment ordering.",
      comments: true,
    });
    for (let i = 1; i <= 4; i++) {
      const res = await page.request.post(R.comments(id), {
        headers,
        data: {
          anchor: { kind: "note" },
          body: `Seeded older note ${i} with enough text to occupy vertical space in the rail.`,
        },
      });
      await expect(res).toBeOK();
    }

    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`/a/${id}`);
    const commentsBtn = page.getByRole("button", { name: /^Comments/ }).first();
    await commentsBtn.click();

    const composer = page.locator("[data-oa-composer]").filter({
      has: page.getByRole("textbox", { name: "Comment on the whole page" }),
    });
    const box = composer.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    await expect(box).toBeVisible();
    const threads = page.locator("[data-thread]");
    await expect(threads).toHaveCount(4);

    // Scroll down slightly before submitting to confirm scroll recovery.
    await composer.evaluate((el) => {
      for (let n = el.parentElement; n; n = n.parentElement) {
        const o = getComputedStyle(n).overflowY;
        if (o === "auto" || o === "scroll") {
          n.scrollTop = 80;
          break;
        }
      }
    });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      (url) => url.pathname === R.comments(id),
      async (route) => {
        if (route.request().method() === "POST") {
          await gate;
        }
        await route.continue();
      },
    );

    const body = `Fresh top note ${w} ${scheme}`;
    await box.fill(body);
    await composer
      .getByRole("button", { name: "Comment", exact: true })
      .click();

    try {
      await expect(threads.first()).toContainText(body);
      await expect(
        threads.first().locator("[data-comment][data-sending]"),
      ).toBeVisible();
      await expectCardRightBelowComposer(composer, threads.first());
    } finally {
      release();
    }

    await expect(
      threads.first().locator("[data-comment][data-sending]"),
    ).toHaveCount(0);
    await expect(threads.first()).toContainText(body);
    await expectCardRightBelowComposer(composer, threads.first());

    await page.unrouteAll();

    // Reload and verify persisted order still puts the newly created note first.
    await page.reload();
    const reloadBtn = page.getByRole("button", { name: /^Comments/ }).first();
    await expect(reloadBtn).toBeVisible();
    const pressed = await reloadBtn.getAttribute("aria-pressed");
    const expanded = await reloadBtn.getAttribute("aria-expanded");
    if (pressed !== "true" && expanded !== "true") {
      await reloadBtn.click();
    }
    const reopened = page.locator("[data-thread]");
    await expect(reopened).toHaveCount(5);
    await expect(reopened.first()).toContainText(body);
  });
}
