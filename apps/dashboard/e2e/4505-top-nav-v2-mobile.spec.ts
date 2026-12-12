// #4505: under viewer.top_nav_v2 the 390px bar keeps every core control and
// never overflows sideways. Comments is always a direct button; Edit, Full
// screen and Attachments live in the ••• menu. No sleeps: locators only.
import { expect, type Page, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs"; // Landing page, owned by the mock user

const url = (o: { asks: boolean; edit: boolean; attachments: boolean }) => {
  const flags = [
    "viewer.top_nav_v2",
    `artifacts.inline_edit=${o.edit}`,
    `artifacts.attachments=${o.attachments}`,
  ].join(",");
  return `/a/${ID}?mock=foryou&${o.asks ? "deciders=1" : "foryou=calm"}&flags=${flags}`;
};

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
    for (const edit of [false, true]) {
      for (const attachments of [false, true]) {
        test(`390px bar: ${asks ? "N asks" : "0 asks"}, edit ${edit}, attachments ${attachments}, ${theme}`, async ({
          page,
        }) => {
          await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"));
          await page.setViewportSize({ width: 390, height: 844 });
          await page.emulateMedia({ colorScheme: theme });
          await page.goto(url({ asks, edit, attachments }));
          const bar = page.locator("[data-topnav-mobile]");
          const comments = bar.getByRole("button", { name: /^Comments/ });
          await expect(comments).toBeVisible();
          await expect(
            bar.getByRole("button", { name: "Share" }),
          ).toBeVisible();
          await expect(bar.locator("[data-versions-chip]")).toBeVisible();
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

          await bar.getByRole("button", { name: "More actions" }).click();
          const menu = page.getByRole("menu");
          await expect(
            menu.getByRole("menuitem", { name: "Full screen" }),
          ).toBeVisible();
          await expect(
            menu.getByRole("menuitem", { name: "Edit" }),
          ).toHaveCount(edit ? 1 : 0);
          await expect(
            menu.getByRole("menuitem", { name: "Attachments" }),
          ).toHaveCount(attachments ? 1 : 0);
          await expect(
            menu.getByRole("menuitem", { name: /^Comments/ }),
          ).toHaveCount(0);
          await expectNoOverflow(page);

          if (attachments) {
            await menu.getByRole("menuitem", { name: "Attachments" }).click();
            await expect(
              page.getByRole("tab", { name: /Attachments/ }),
            ).toBeVisible();
          } else {
            await page.keyboard.press("Escape");
            await comments.click();
            await expect(comments).toHaveAttribute("aria-expanded", "true");
          }
          await expectNoOverflow(page);
        });
      }
    }
  }
}
