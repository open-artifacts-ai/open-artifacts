// #4505: under TopNavV2 the 390px bar keeps every core control and
// never overflows sideways. Comments is always a direct button; Edit, Full
// screen and Version history live in the ••• menu. No sleeps: locators only.
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page, owned by the mock user

const url = (o: { asks: boolean }) =>
  `/a/${ID}?mock=foryou&${o.asks ? "deciders=1" : "foryou=calm"}`;

async function expectNoOverflow(page: Page) {
  const m = await page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>("[data-topnav-mobile]");
    if (!bar) throw new Error("no mobile bar");
    const right = bar.getBoundingClientRect().right;
    const clipped = Array.from(
      bar.querySelectorAll<HTMLElement>("button, h1"),
    ).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && (r.right > innerWidth + 0.5 || r.left < -0.5);
    }).length;
    return {
      doc: document.documentElement.scrollWidth,
      barScroll: bar.scrollWidth,
      barClient: bar.clientWidth,
      right,
      clipped,
    };
  });
  expect(m.doc).toBeLessThanOrEqual(390);
  expect(m.barScroll).toBeLessThanOrEqual(m.barClient);
  expect(m.right).toBeLessThanOrEqual(390);
  expect(m.clipped).toBe(0);
}

for (const theme of ["light", "dark"] as const) {
  for (const asks of [false, true]) {
    test(`390px bar: ${asks ? "N asks" : "0 asks"}, ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: theme });
      await page
        .context()
        .route("**/api/v1/artifacts/*/attachments", (route) =>
          route.fulfill({ json: { items: [] } }),
        );
      await page.goto(url({ asks }));
      const bar = page.locator("[data-topnav-mobile]");
      const comments = bar.getByRole("button", { name: /^Comments/ });
      await expect(comments).toBeVisible();
      await expect(bar.getByRole("button", { name: "Share" })).toBeVisible();
      const versionChip = bar.locator("[data-versions-chip]");
      await expect(versionChip).toHaveCount(1);
      await expect(versionChip).toBeVisible();
      await expect(bar.locator("[data-for-you-bell]")).toBeVisible();
      const pill = bar.locator("[data-asks-for-you]");
      if (asks) {
        await expect(pill).toHaveCount(1);
        await expect(pill).toBeVisible();
        await expect(comments).toContainText(/\d/);
      } else {
        await expect(pill).toHaveCount(0);
      }
      await expect(
        bar.getByRole("button", { name: /^Published by/ }),
      ).toBeVisible();
      await expectNoOverflow(page);

      await expect(bar.getByRole("button", { name: /^Files/ })).toHaveCount(1);
      await bar.getByRole("button", { name: "More actions" }).click();
      const menu = page.getByRole("menu");
      await expect(
        menu.getByRole("menuitem", { name: "Full screen" }),
      ).toBeVisible();
      await expect(menu.getByRole("menuitem", { name: "Edit" })).toHaveCount(1);
      await expect(
        menu.getByRole("menuitem", { name: /^Comments/ }),
      ).toHaveCount(0);
      await expectNoOverflow(page);

      await expect(
        menu.getByRole("menuitem", { name: "Version history" }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await bar.getByRole("button", { name: /^Files/ }).click();
      await expect(page.getByRole("tab", { name: /Files/ })).toBeVisible();
      await expectNoOverflow(page);
    });
  }
}

// #4505 (iOS standalone PWA, viewport-fit=cover): the mobile bar owns the
// status-bar inset and .oa-bare gives its own up, so it is padded exactly once.
// Chromium has no notch, so the test re-injects the page's own rules with
// env(safe-area-inset-top, 0px) replaced by 47px (an iPhone's inset).
test("390px bar pads the status-bar inset once, and 0px where there is none", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url({ asks: false }));
  const bar = page.locator("[data-topnav-mobile]");
  await expect(bar).toBeVisible();
  const measure = () =>
    page.evaluate(() => {
      const bare = document.querySelector<HTMLElement>(".oa-bare");
      const el = document.querySelector<HTMLElement>("[data-topnav-mobile]");
      if (!bare || !el) throw new Error("missing .oa-bare or mobile bar");
      return {
        bare: Number.parseFloat(getComputedStyle(bare).paddingTop),
        bar: Number.parseFloat(getComputedStyle(el).paddingTop),
        top: el.getBoundingClientRect().top,
        position: getComputedStyle(el).position,
      };
    });
  // No inset: the bar is unchanged (py-2 = 8px) and sits at the top.
  expect(await measure()).toMatchObject({
    bare: 0,
    bar: 8,
    top: 0,
    position: "sticky",
  });
  await page.evaluate(() => {
    const css: string[] = [];
    for (const sheet of Array.from(document.styleSheets)) {
      for (const rule of Array.from(sheet.cssRules)) {
        if (rule.cssText.includes("safe-area-inset-top")) {
          css.push(
            rule.cssText.replaceAll("env(safe-area-inset-top, 0px)", "47px"),
          );
        }
      }
    }
    const style = document.createElement("style");
    style.textContent = css.join("\n");
    document.head.append(style);
  });
  // A 47px inset: the bar takes it (8 + 47), .oa-bare does not (no double pad).
  await expect.poll(async () => (await measure()).bar).toBe(55);
  expect(await measure()).toMatchObject({ bare: 0, top: 0 });
});

// #4505: signed-out viewers never get the v2 bar (useKnownViewer is false on
// a 401), so at 390px they see the classic bar: Full screen and Log in in the
// bar, nothing clipped. TopNavV2's own signed-out ••• menu is covered in vitest.
for (const theme of ["light", "dark"] as const) {
  test(`390px signed out: Full screen and Log in reachable, no overflow, ${theme}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: theme });
    await page.goto("/a/Fg8jKmNpQr9sTuVw?mock=signed-out");
    const bar = page.locator(".oa-vt");
    await expect(bar.getByRole("link", { name: "Full screen" })).toBeVisible();
    await expect(bar.getByRole("link", { name: "Log in" })).toBeVisible();
    await expect(page.locator("[data-topnav-mobile]")).toHaveCount(0);
    const doc = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(doc).toBeLessThanOrEqual(390);
  });
}

test.describe("compact touch controls (#5337)", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  for (const theme of ["light", "dark"] as const) {
    test(`gold Ask and bell, compact toolbar and filters in ${theme}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
      await page.emulateMedia({ colorScheme: theme });
      await page
        .context()
        .route("**/api/v1/artifacts/*/attachments", (route) =>
          route.fulfill({ json: { items: [] } }),
        );
      await page.goto(url({ asks: true }));
      const bar = page.locator("[data-topnav-mobile]");
      for (const selector of ["[data-asks-for-you]", "[data-bell-count]"]) {
        await expect(bar.locator(selector)).toHaveCSS(
          "background-color",
          "rgb(234, 179, 8)",
        );
      }
      const buttons = bar.locator(".mob-row.sub .vbtn");
      await expect(buttons).toHaveCount(5);
      for (const button of await buttons.all()) {
        await expect(button).toHaveCSS("height", "28px");
      }
      await expectNoOverflow(page);
      await bar.getByRole("button", { name: /^Comments/ }).click();
      const filters = page.locator("[data-flat-shelf] .fpill");
      await expect(filters).toHaveCount(3);
      for (const filter of await filters.all()) {
        await expect(filter).toHaveCSS("height", "30px");
      }
    });
  }
});

test.describe("390px touch view-only cue", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("tap opens and keeps the view-only tooltip open after settling, then dismisses on second tap, outside tap, and Escape", async ({
    page,
  }) => {
    const settle = () =>
      page.waitForFunction(() =>
        document
          .getAnimations()
          .every(
            (a) =>
              a.playState !== "running" ||
              a.effect?.getComputedTiming().iterations === Infinity,
          ),
      );

    await page.goto(`/a/${ID}?hosted=1&mock=contractor-live`);
    const mobileBar = page.locator("[data-topnav-mobile]");
    const cue = mobileBar.locator("[data-view-only-cue]");
    const tooltip = page.getByRole("tooltip", {
      name: "You can view this, but you can't change its data.",
    });

    await expect(cue).toBeVisible();
    await expect(cue).toHaveAccessibleName("Restricted");
    await settle();

    // First tap opens and stays open after animation settlement.
    await cue.tap();
    await settle();
    await expect(cue).toHaveAttribute("data-state", /open/);
    await expect(tooltip).toBeVisible();

    // Second tap dismisses.
    await cue.tap();
    await settle();
    await expect(cue).toHaveAttribute("data-state", "closed");
    await expect(tooltip).toHaveCount(0);

    // Outside tap (on the header title, outside the badge) dismisses.
    await cue.tap();
    await settle();
    await expect(cue).toHaveAttribute("data-state", /open/);
    await mobileBar.locator("h1").tap();
    await settle();
    await expect(cue).toHaveAttribute("data-state", "closed");
    await expect(tooltip).toHaveCount(0);

    // Escape dismisses.
    await cue.tap();
    await settle();
    await expect(cue).toHaveAttribute("data-state", /open/);
    await page.keyboard.press("Escape");
    await settle();
    await expect(cue).toHaveAttribute("data-state", "closed");
    await expect(tooltip).toHaveCount(0);
  });
});
