import { R } from "@oa/shared";
import type { Page } from "@playwright/test";
import { APP, expect, test } from "./fixtures";
import { publishSlides } from "./publishSlides";

for (const width of [1280, 390, 320, 430, 560, 1120])
  for (const colorScheme of ["light", "dark"] as const) {
    test(`Live slides ${width} ${colorScheme}`, async ({
      page,
      browser,
      member,
    }, info) => {
      const me = await (await page.request.get(APP + R.me)).json();
      expect(!!me.instance.hosted).toBe(process.env.OA_E2E_HOSTED === "1");
      const deck = await publishSlides(member, true);
      const path = `/a/${deck.id}`;
      const viewport = { width, height: 844 };
      async function shot(tab: Page, name: string) {
        expect(
          await tab.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
        await tab.screenshot({
          path: info.outputPath(`${width}-${colorScheme}-${name}.png`),
          animations: "disabled",
        });
      }
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme });
      await page.goto(path);

      const enabled = me.flags["slides.live_present"];
      async function checkFooter(state: string) {
        const row = page.locator(".oa-slide-row");
        await expect(row.getByRole("button", { name: "Next" })).toBeEnabled();
        const sizes = await row.evaluate((el) => ({
          width: el.clientWidth,
          scroll: el.scrollWidth,
          height: el.getBoundingClientRect().height,
          buttons: Array.from(el.querySelectorAll("button"), (button) => ({
            top: button.getBoundingClientRect().top,
            hit: button.offsetHeight,
            face: button.firstElementChild?.getBoundingClientRect().height,
          })),
        }));
        const compact =
          sizes.width <= 850 ||
          (await page.evaluate(() => matchMedia("(pointer:coarse)").matches));
        expect(sizes.height).toBe(compact ? 45 : 39);
        expect(sizes.scroll).toBeLessThanOrEqual(sizes.width);
        expect(new Set(sizes.buttons.map((b) => b.top)).size).toBe(1);
        for (const button of sizes.buttons) {
          expect(button.face).toBe(28);
          expect(button.hit).toBe(compact ? 44 : 28);
        }
        if (width === 390 && state === "viewer") {
          for (const label of ["Read slide text", "Present"])
            await expect(row.getByText(label, { exact: true })).toBeVisible();
        }
        await info.attach(state, {
          body: JSON.stringify(sizes),
          contentType: "application/json",
        });
        await shot(page, state);
      }
      await expect(
        page.getByRole("button", { name: "Present", exact: true }),
      ).toBeVisible();
      if (enabled)
        await expect(
          page.getByRole("button", { name: "Go live" }),
        ).toBeEnabled();
      await checkFooter(enabled ? "enabled" : "viewer");
      await page.getByRole("button", { name: "Present", exact: true }).click();
      await expect(page.locator("[data-presenting]")).toBeVisible();
      await checkFooter(enabled ? "pre" : "stage");
      if (!enabled) {
        await expect(page.getByText(/Go live/)).toHaveCount(0);
        await page.goto(`${path}?live=1`);
        await expect(page.locator(".oa-slide-controls")).toBeVisible();
        await expect(page.locator(".live-stage")).toHaveCount(0);
        return;
      }

      await page.getByText(/Go live/).click();
      const session = page.getByRole("button", { name: /Live · .* watching/ });
      await expect(session).toBeEnabled();
      await checkFooter("present");
      await session.click();
      await expect(page.getByLabel("End live")).toBeEnabled();
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          value: {
            writeText: async (value: string) => {
              document.body.dataset.copied = value;
            },
          },
        });
      });
      await page.getByLabel("Copy live link").click();
      await expect(page.locator("body")).toHaveAttribute(
        "data-copied",
        `${APP}${path}?live=1`,
      );
      await page.keyboard.press("Escape");
      await expect(session).toHaveAttribute("aria-expanded", "false");
      await expect(page.locator("[data-presenting]")).toBeVisible();
      if (width !== 390 && width !== 1280) return;
      const audience = await browser.newPage({
        baseURL: APP,
        viewport,
        colorScheme,
      });
      await audience.goto(path);
      await expect(audience.getByText(/is presenting live/)).toBeVisible();
      await expect(
        audience
          .frameLocator(".oa-vframe")
          .locator('.os-page:not([hidden]) [data-slide-id="cover"]'),
      ).toBeVisible();
      await shot(audience, "banner");
      // Hold the reconnect until its pill has been captured, independently
      // of the network speed and the socket's reconnect backoff.
      let drop: (() => Promise<void>) | undefined;
      let resume: (() => void) | undefined;
      const reconnect = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let disconnected = false;
      await audience.routeWebSocket(
        `**${R.events(deck.id)}`,
        async (socket) => {
          if (disconnected) await reconnect;
          socket.connectToServer();
          drop = () => socket.close();
        },
      );
      await audience.getByText("Join live").click();
      await expect(audience).toHaveURL(`${APP + path}?live=1`);
      await expect(audience.getByText(/Following/)).toBeVisible();
      const slide = (id: string) =>
        audience
          .frameLocator('iframe[title="Live slides"]')
          .locator(`.os-page:not([hidden]) [data-slide-id="${id}"]`);
      await expect(slide("cover")).toBeVisible();
      await page.getByRole("button", { name: /Next/ }).click();
      await expect(slide("opportunity")).toBeVisible();
      await audience.mouse.move(100, 100);
      await shot(audience, "following");
      await audience.getByLabel("Previous slide").click();
      await expect(slide("cover")).toBeVisible();
      await expect(audience.getByText(/Following paused/)).toBeVisible();
      await expect(audience.locator(".aud-label")).toHaveCSS(
        "white-space",
        "normal",
      );
      await expect(audience.locator(".aud-label > span").last()).toHaveText(
        "Slide 1/4",
      );
      await shot(audience, "paused");
      await audience.getByText("Re-sync to presenter").click();
      await expect(slide("opportunity")).toBeVisible();
      const popup = page.waitForEvent("popup");
      await page.getByRole("button", { name: "Presenter view" }).click();
      const remote = await popup;
      await remote.setViewportSize(viewport);
      await remote.emulateMedia({ colorScheme });
      await expect(remote.getByText("Take control here")).toBeEnabled();
      await expect(remote.locator(".handoff-strip > span")).toHaveText(
        /^Presenting live from another device \(\d+ watching\)$/,
      );
      await shot(remote, "console-handoff");
      await remote.getByText("Take control here").click();
      await expect(remote.getByLabel("End live")).toBeEnabled();
      await expect(
        remote.getByText("Pause on the alignment metric."),
      ).toBeVisible();
      await shot(remote, "console");
      await expect(remote.locator("details, summary")).toHaveCount(0);
      const phone = width === 390;
      await expect(remote.locator(".pr-dock")).toHaveCount(phone ? 1 : 0);
      if (phone) {
        await expect(remote.locator(".pr-btn")).toHaveCount(3);
        for (const button of await remote.locator(".pr-btn").all())
          await expect(button).toHaveCSS("height", "48px");
      } else {
        await expect(remote.locator(".pc-console > :last-child")).toHaveClass(
          "pc-grid",
        );
      }
      const other = await page.context().newPage();
      await other.setViewportSize(viewport);
      await other.emulateMedia({ colorScheme });
      await other.goto(path);
      await other.getByRole("button", { name: "Present", exact: true }).click();
      await expect(other.getByText("Take control here")).toBeEnabled();
      await expect(other.locator(".handoff-strip > span")).toHaveText(
        /^Presenting live from another device \(\d+ watching\)$/,
      );
      await expect(
        other.getByRole("button", { name: /Live · .* watching/ }),
      ).toBeDisabled();
      await expect(other.getByLabel("Copy live link")).toHaveCount(0);
      await expect(
        other.getByRole("button", { name: "Exit presentation" }),
      ).toBeVisible();
      await shot(other, "handoff");
      await other.close();
      async function drive(label: string, key: string) {
        if (phone) await remote.getByText(label, { exact: true }).click();
        else await remote.keyboard.press(key);
      }
      await drive("Blank", "b");
      await expect(audience.getByText("Screen blanked")).toBeVisible();
      await shot(audience, "blank");
      await drive("Unblank", "b");
      await expect(audience.getByText("Following")).toBeVisible();
      await drive("← Prev", "ArrowLeft");
      await expect(slide("cover")).toBeVisible();
      await drive("Next →", "ArrowRight");
      await expect(slide("opportunity")).toBeVisible();
      disconnected = true;
      if (!drop || !resume) throw Error("Missing live socket");
      await drop();
      await expect(
        audience.getByText("Reconnecting to live session…"),
      ).toBeVisible();
      await shot(audience, "reconnecting");
      resume();
      await expect(audience.getByText("Following")).toBeVisible();
      await remote.getByLabel("End live").click();
      await expect(audience.getByText("Presentation ended")).toBeVisible();
      await shot(audience, "ended");
      await audience.getByText("Browse slides").click();
      await expect(audience).toHaveURL(APP + path);
      await audience.close();
    });
  }

test("late editor follows Slide 3 step 1 and the phone tracks control after fullscreen exit", async ({
  page,
  member,
}) => {
  const me = await (await page.request.get(APP + R.me)).json();
  test.skip(!me.flags["slides.live_present"], "Requires slides.live_present");
  const deck = await publishSlides(member);
  const path = `/a/${deck.id}`;
  await page.goto(path);
  await page.getByRole("button", { name: "Go live" }).click();
  await expect(page.locator("[data-presenting]")).toBeVisible();
  const end = page.getByLabel("End live");
  const session = page.getByRole("button", { name: /Live · .* watching/ });
  await expect(session).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-presenting]")).toHaveCount(0);
  await session.click();
  await expect(end).toBeEnabled();
  await expect(page.getByLabel("Copy live link")).toBeVisible();
  await expect(page.locator(".live-banner")).toHaveCount(0);
  await page.screenshot({
    path: test.info().outputPath("after-fullscreen.png"),
    animations: "disabled",
  });
  const next = page
    .locator(".oa-slide-controls")
    .getByRole("button", { name: /Next/ });
  for (const [index, step] of [
    [1, 0],
    [2, 0],
    [2, 1],
  ]) {
    const synced = page.waitForResponse((response) => {
      if (
        !response.url().endsWith(R.presentation(deck.id)) ||
        response.request().method() !== "POST"
      )
        return false;
      const body = response.request().postDataJSON();
      return (
        body.action === "sync" && body.index === index && body.step === step
      );
    });
    await next.click();
    expect((await synced).ok()).toBe(true);
  }
  // No matching BroadcastChannel peer exists for this standalone console.
  const phone = await page.context().newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.goto(
    `${path}/v/${deck.version}/presenter#session=${"x".repeat(24)}`,
  );
  const take = phone.getByText("Take control here");
  await expect(take).toBeEnabled();
  await expect(phone.locator(".live-pill")).toHaveText("Live · 2");
  const editor = await page.context().newPage();
  await editor.goto(`${path}?live=1`);
  const stage = editor.locator(".live-stage");
  const step = stage
    .frameLocator("iframe")
    .locator(
      '.os-page:not([hidden]) [data-slide-id="path"] [data-osd-step="revealed"]',
    );
  await expect(step).toHaveCount(1);
  await expect(stage.locator(".aud-label")).toContainText("Following");
  await expect(stage.getByText(/Following paused/)).toHaveCount(0);
  await expect(
    editor.locator(
      ".oa-viewer,.oa-slides-workspace,.oa-slides-filmstrip,.oa-slides-bottom-dock,.oa-slides-canvas-stage,.oa-slide-controls,.oa-vframe",
    ),
  ).toHaveCount(0);
  await expect(phone.locator(".live-pill")).toHaveText("Live · 3");
  await editor.mouse.move(50, 50);
  await editor.screenshot({
    path: test.info().outputPath("late-editor.png"),
    animations: "disabled",
  });
  await editor.keyboard.press("ArrowLeft");
  await expect(step).toHaveCount(0);
  await editor.getByText("Re-sync to presenter").click();
  await expect(stage).toBeFocused();
  await editor.keyboard.press("Space");
  await expect(step).toHaveCount(1);
  await expect(stage.getByText(/Following paused/)).toHaveCount(0);
  await take.click();
  await expect(phone.getByLabel("End live")).toBeEnabled();
  await expect(end).toHaveCount(0);
  await expect(page.getByText("Join live")).toBeVisible();
  await page.getByRole("button", { name: "Present", exact: true }).click();
  await page.getByText("Exit presentation").click();
  await expect(phone.getByLabel("End live")).toBeEnabled();
  await page.getByRole("button", { name: "Present", exact: true }).click();
  await page.getByText("Take control here").click();
  await expect(take).toBeEnabled();
  await page.keyboard.press("Escape");
  await session.click();
  await end.click();
  await expect(phone.getByText(/Go live/)).toBeVisible();
  await expect(stage.getByText("Presentation ended")).toBeVisible();
});

test.describe("touch slide controls", () => {
  test.use({ hasTouch: true, viewport: { width: 1280, height: 844 } });
  test("keeps a compact face and fits the available column", async ({
    page,
    member,
  }) => {
    const deck = await publishSlides(member);
    await page.goto(`/a/${deck.id}`);
    const bar = page.locator(".oa-slide-controls");
    const present = bar.getByRole("button", { name: "Present", exact: true });
    await expect(present).toHaveCSS("height", "44px");
    await expect(present.locator("span")).toHaveCSS("height", "28px");
    await bar.evaluate((el) => {
      el.style.width = "320px";
    });
    await expect(present.locator("i")).toBeHidden();
    await expect(bar.getByRole("button", { name: "Next" })).toHaveCSS(
      "width",
      "44px",
    );
    expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
  });
});
