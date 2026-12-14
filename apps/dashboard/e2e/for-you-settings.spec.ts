// #3024 step 3: Settings › Notifications, rebuilt from the approved mock
// (https://artifacts.leourbina.com/a/xzjpm4gQSC4S8cgX): axe, no sideways
// scroll, the mute list, and the page at desktop and phone, light and dark.
// FOR_YOU_SHOTS_DIR picks where the PNGs go (none when unset).
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, type Page, test } from "@playwright/test";

const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js", {
  paths: [new URL("../../../packages/ui", import.meta.url).pathname],
});
const OUT = process.env.FOR_YOU_SHOTS_DIR;
// Headless Chromium reports notifications "denied" whatever is granted: a
// Notification at "default" here, so the banner is Off, not Blocked.
// e2e/push.spec.ts covers the live path.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: {
        permission: "default",
        requestPermission: async () => "default",
      },
    }),
  );
});

/**
 * The whole page in one shot (Design, #3615): the shell scrolls inside
 * #oa-main, so the viewport grows to that scroller's height instead of using a
 * full-page capture (which paints sticky bars mid-page). Nothing about the
 * layout is changed, so the shot is the page as it renders.
 */
async function fullShot(page: Page, path: string, width: number) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await settled(page);
  const height = await page.evaluate(() => {
    const main = document.getElementById("oa-main");
    return Math.max(
      main?.scrollHeight ?? 0,
      document.documentElement.scrollHeight,
    );
  });
  await page.setViewportSize({ width, height: Math.min(height, 8000) });
  await page.evaluate(() => window.scrollTo(0, 0));
  await settled(page);
  await page.screenshot({ path });
}

const settled = (page: Page) =>
  page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running"),
  );

async function axe(page: Page) {
  await page.mouse.move(0, 0);
  await settled(page);
  await page.addScriptTag({ path: AXE });
  const v = await page.evaluate(async () => {
    // @ts-expect-error injected
    const res = await axe.run(document, { resultTypes: ["violations"] });
    return res.violations
      .filter(
        (x: { impact: string }) =>
          x.impact === "serious" || x.impact === "critical",
      )
      .map(
        (x: {
          id: string;
          impact: string;
          nodes: { target: string[]; failureSummary?: string }[];
        }) =>
          `${x.impact} ${x.id}: ${x.nodes
            .map((n) => `${n.target.join(" ")} (${n.failureSummary ?? ""})`)
            .slice(0, 4)
            .join(" | ")}`,
      );
  });
  expect(v, v.join("\n")).toEqual([]);
}

async function noSidewaysScroll(page: Page) {
  const r = await page.evaluate(() => ({
    sw: (document.scrollingElement as Element).scrollWidth,
    iw: innerWidth,
  }));
  expect(r.sw).toBeLessThanOrEqual(r.iw);
}

for (const { width, theme } of [
  { width: 1280, theme: "light" },
  { width: 1280, theme: "dark" },
  { width: 390, theme: "light" },
  { width: 390, theme: "dark" },
] as const) {
  test(`notification settings at ${width} ${theme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/settings/notifications?mock=foryou");

    // One page. The matrix is gone.
    const banner = page.getByRole("region", {
      name: "Off on this computer",
    });
    await expect(banner).toBeVisible();
    await expect(page.getByText("In Open Artifacts")).toHaveCount(0);
    await expect(page.getByText("This browser", { exact: true })).toHaveCount(
      0,
    );

    // What interrupts you: three choices, asks and @-mentions by default.
    await expect(
      page.getByRole("region", { name: "Notify me about" }),
    ).toContainText(
      "Controls what sends push notifications. Asks show in Inbox > Needs you; @-mentions, replies, and shares show in Updates.",
    );
    const mentions = page.getByRole("radio", { name: /^Asks and @-mentions/ });
    await expect(mentions).toBeChecked();
    await expect(
      page.getByRole("radio", { name: /^Everything for me/ }),
    ).toBeVisible();
    await expect(page.getByRole("radio", { name: /^Nothing/ })).toBeVisible();

    // Every device, the pause, quiet hours, the lock screen, the muted list.
    await expect(
      page.getByRole("region", { name: "Your devices" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "30 min" })).toBeVisible();
    await expect(
      page.getByRole("combobox", { name: "Quiet hours start" }),
    ).toHaveText("22:00");
    await expect(
      page.getByRole("combobox", { name: "Quiet hours end" }),
    ).toHaveText("07:30");
    await expect(
      page.getByRole("switch", {
        name: "Show the text of the ask or comment",
      }),
    ).toBeVisible();
    const muted = page.getByRole("region", { name: "Muted" });
    await expect(muted.getByRole("listitem")).toHaveCount(2);
    // Today's email switch stays.
    await expect(
      page.getByRole("region", { name: "Notifications", exact: true }),
    ).toBeVisible();

    await axe(page);
    await noSidewaysScroll(page);
    if (OUT) {
      mkdirSync(OUT, { recursive: true });
      await fullShot(page, `${OUT}/s1-settings-${width}-${theme}.png`, width);
    }

    // Live: a level, a pause and the mute list all work.
    await page.getByRole("radio", { name: /Everything for me/ }).click();
    await expect(
      page.getByRole("radio", { name: /Everything for me/ }),
    ).toBeChecked();
    // The pause chips stay visible in this shot: at 390 they sit under the
    // label, never beside it (Design, #3615).
    await expect(page.getByRole("button", { name: "1 h" })).toBeVisible();
    for (const chip of ["30 min", "1 h", "Until tomorrow"])
      expect(
        (await page.getByRole("button", { name: chip }).boundingBox())?.y,
      ).toBeGreaterThan(
        (await page.getByText("Pause notifications").boundingBox())?.y ?? 0,
      );
    await muted.getByRole("button", { name: "Unmute OA Polish" }).click();
    await expect(muted.getByRole("listitem")).toHaveCount(1);
    await axe(page);
    await noSidewaysScroll(page);

    if (OUT) {
      await fullShot(
        page,
        `${OUT}/s2-settings-changed-${width}-${theme}.png`,
        width,
      );
    }
  });
}
