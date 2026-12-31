/// <reference types="node" />
import { R } from "@oa/shared";
import { APP, expect, loginAs, test, uniq } from "./fixtures";
import { publishSlides } from "./publishSlides";

test("editor presents from a second window with private notes and live console", async ({
  page,
  member,
  browser,
}, testInfo) => {
  const deck = await publishSlides(member);
  await page.goto(`/a/${deck.id}`);
  await page.getByRole("button", { name: "Present", exact: true }).click();
  const stageFrame = await page.locator(".oa-vframe").boundingBox();
  const stageRail = await page.locator(".oa-slide-controls").boundingBox();
  expect(
    stageFrame && stageRail && stageFrame.y + stageFrame.height <= stageRail.y,
  ).toBe(true);
  // The real authorized response may gain fields during a rolling deploy.
  await page.context().route("**/presenter-notes", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), futureAdditiveField: true },
    });
  });
  const newWindow = page.context().waitForEvent("page");
  await page.getByRole("button", { name: "Presenter view" }).click();
  const presenter = await newWindow;
  await expect(
    presenter.getByRole("main", { name: "Presenter view" }),
  ).toBeVisible();
  await expect(
    presenter.getByText("Open with the audience question."),
  ).toBeVisible();
  await expect(page.locator(".oa-slide-controls")).toBeHidden();
  await expect(
    presenter
      .frameLocator('iframe[title="Current slide preview"]')
      .locator('.os-page:not([hidden]) [data-slide-id="cover"]'),
  ).toBeVisible();
  await expect(presenter.locator(".pr-next strong")).toHaveText(
    "Great work starts with clear focus.",
  );
  await expect(presenter.locator(".sc-pos")).toContainText("Slide 1 / 4");

  async function checkLiveFlow(label: string) {
    const width = presenter.viewportSize()?.width ?? 0;
    if (width <= 640) {
      const geometry = await presenter
        .locator(".phone-remote")
        .evaluate((root) => {
          const box = (selector: string) => {
            const r = root.querySelector(selector)?.getBoundingClientRect();
            if (!r) throw new Error(selector);
            return { top: r.top, bottom: r.bottom };
          };
          return {
            head: box(".pr-head"),
            preview: box(".pr-preview"),
            next: box(".pr-next"),
            notes: box(".pr-notes"),
            scrollWidth: document.documentElement.scrollWidth,
          };
        });
      expect(geometry.head.bottom).toBeLessThanOrEqual(geometry.preview.top);
      expect(geometry.preview.bottom).toBeLessThanOrEqual(geometry.next.top);
      expect(geometry.next.bottom).toBeLessThanOrEqual(geometry.notes.top);
      expect(geometry.scrollWidth).toBeLessThanOrEqual(width);
      const blankBtn = presenter.getByRole("button", { name: "Blank" });
      await expect(blankBtn).toBeVisible();
      expect(
        await blankBtn.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return (
            document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) ===
            el
          );
        }),
      ).toBe(true);
    } else {
      const geometry = await presenter
        .locator(".pc-console")
        .evaluate((root) => {
          const box = (selector: string) => {
            const r = root.querySelector(selector)?.getBoundingClientRect();
            if (!r) throw new Error(selector);
            return { top: r.top, bottom: r.bottom };
          };
          return {
            head: box(".pc-head"),
            grid: box(".pc-grid"),
            next: box(".pr-next"),
            notes: box(".pr-notes"),
            scrollWidth: document.documentElement.scrollWidth,
          };
        });
      expect(geometry.head.bottom).toBeLessThanOrEqual(geometry.grid.top);
      expect(geometry.next.bottom).toBeLessThanOrEqual(geometry.notes.top);
      expect(geometry.scrollWidth).toBeLessThanOrEqual(width);
    }
    await presenter.screenshot({
      path: testInfo.outputPath(`${label}.png`),
      fullPage: true,
      animations: "disabled",
    });
  }

  const liveCurFrame = presenter.frameLocator(
    'iframe[title="Current slide preview"]',
  );
  const liveNextBtn = presenter.getByRole("button", { name: "Next →" });
  const livePrevBtn = presenter.getByRole("button", { name: "← Prev" });
  const liveMeta = presenter.locator(".pr-meta strong");
  const livePathSteps = liveCurFrame.locator(
    '.os-page:not([hidden]) [data-slide-id="path"] [data-osd-step]',
  );
  const liveRevealedSteps = liveCurFrame.locator(
    '.os-page:not([hidden]) [data-slide-id="path"] [data-osd-step="revealed"]',
  );

  for (const theme of ["light", "dark"]) {
    await presenter.evaluate((t) => {
      document.documentElement.dataset.theme = t;
    }, theme);
    await presenter.setViewportSize({ width: 390, height: 844 });
    await expect(presenter.locator(".phone-remote")).toBeVisible();
    await expect(liveMeta).toHaveText("1 / 4");
    await expect(
      liveCurFrame.locator('.os-page:not([hidden]) [data-slide-id="cover"]'),
    ).toBeVisible();
    await checkLiveFlow(`presenter-live-390-${theme}-short`);

    // Advance Slide 1 -> Slide 2 -> Slide 3 (empty notes).
    await liveNextBtn.click();
    await expect(liveMeta).toHaveText("2 / 4");
    await liveNextBtn.click();
    await expect(liveMeta).toHaveText("3 / 4");
    await expect(livePathSteps).toHaveCount(2);
    await expect(liveRevealedSteps).toHaveCount(0);
    await checkLiveFlow(`presenter-live-390-${theme}-empty`);

    // Reveal both build steps on Slide 3, then advance to Slide 4 (long notes).
    for (const s of [1, 2]) {
      await liveNextBtn.click();
      await expect(liveRevealedSteps).toHaveCount(s);
    }
    await liveNextBtn.click();
    await expect(liveMeta).toHaveText("4 / 4");
    await expect(
      liveCurFrame.locator('.os-page:not([hidden]) [data-slide-id="closing"]'),
    ).toBeVisible();
    await checkLiveFlow(`presenter-live-390-${theme}-long`);

    // Return cleanly to Slide 1 / 4 (stepping back through Slide 3's 2 steps).
    await livePrevBtn.click();
    await expect(liveMeta).toHaveText("3 / 4");
    await expect(liveRevealedSteps).toHaveCount(2);
    for (const s of [1, 0]) {
      await livePrevBtn.click();
      await expect(liveRevealedSteps).toHaveCount(s);
    }
    await livePrevBtn.click();
    await expect(liveMeta).toHaveText("2 / 4");
    await livePrevBtn.click();
    await expect(liveMeta).toHaveText("1 / 4");
    await expect(
      liveCurFrame.locator('.os-page:not([hidden]) [data-slide-id="cover"]'),
    ).toBeVisible();
  }
  await presenter.setViewportSize({ width: 1280, height: 720 });
  await expect(presenter.locator(".pc-console")).toBeVisible();
  await checkLiveFlow("presenter-live-desktop");

  // A refreshed signed URL must not reload the already-playing preview iframe.
  const previewSources = await presenter
    .locator(".oa-presenter-preview iframe")
    .evaluateAll((frames) =>
      frames.map((frame) => (frame as HTMLIFrameElement).src),
    );
  let refreshes = 0;
  await presenter.route("**/api/v1/artifacts/*/content-url*", async (route) => {
    const response = await route.fetch();
    const payload = (await response.json()) as {
      url: string;
      [key: string]: unknown;
    };
    const probe = refreshes + 1;
    await route.fulfill({
      response,
      json: { ...payload, url: `${payload.url}&refreshProbe=${probe}` },
    });
    refreshes = probe;
  });
  await presenter.clock.install();
  await presenter.clock.fastForward(541_000);
  const refreshed = presenter.waitForResponse(
    (res) => res.url().includes("/content-url") && res.ok(),
  );
  await presenter.evaluate(() => window.dispatchEvent(new Event("focus")));
  await refreshed;
  await expect.poll(() => refreshes, { timeout: 5_000 }).toBeGreaterThan(0);
  await presenter.clock.runFor(50);
  await expect
    .poll(() =>
      presenter
        .locator(".oa-presenter-preview iframe")
        .evaluateAll((frames) =>
          frames.map((frame) => (frame as HTMLIFrameElement).src),
        ),
    )
    .toEqual(previewSources);

  // Keyboard navigation and blanking sync from LiveConsole to the paired stage.
  await presenter.keyboard.press("ArrowRight");
  await expect(presenter.locator(".sc-pos")).toContainText("Slide 2 / 4");
  await expect(
    presenter.getByText("Pause on the alignment metric."),
  ).toBeVisible();
  await expect(
    liveCurFrame.locator(
      '.os-page:not([hidden]) [data-slide-id="opportunity"]',
    ),
  ).toBeVisible();
  await presenter.keyboard.press("b");
  await expect(
    page.locator('.oa-slide-blank[data-color="black"]'),
  ).toBeVisible();
  await presenter.keyboard.press("b");
  await expect(page.locator(".oa-slide-blank")).toHaveCount(0);

  const viewerEmail = `slides-viewer-${uniq()}@x.com`;
  const share = await fetch(APP + R.shares(deck.id), {
    method: "PUT",
    headers: {
      authorization: `Bearer ${member.pat}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ email: viewerEmail, role: "viewer" }),
  });
  expect(share.ok, share.ok ? "" : await share.text()).toBe(true);
  const viewerContext = await browser.newContext({ baseURL: APP });
  const viewer = await viewerContext.newPage();
  await loginAs(viewer, viewerEmail, "guest");
  const refused = await viewer.request.get(APP + R.presenterNotes(deck.id, 1));
  expect(refused.status()).toBe(404);
  await viewer.goto(`/a/${deck.id}`);
  await viewer.getByRole("button", { name: "Present", exact: true }).click();
  await expect(
    viewer.getByRole("button", { name: "Presenter view" }),
  ).toHaveCount(0);
  await viewerContext.close();

  // Closing presenter restores stage controls & clears blanking; reopening reconnects.
  await presenter.keyboard.press("b");
  await expect(
    page.locator('.oa-slide-blank[data-color="black"]'),
  ).toBeVisible();
  await presenter.close();
  await expect(page.locator(".oa-slide-controls")).toBeVisible();
  await expect(page.locator(".oa-slide-blank")).toHaveCount(0);
  const reopenedWindow = page.context().waitForEvent("page");
  await page.getByRole("button", { name: "Presenter view" }).click();
  const reopenedPresenter = await reopenedWindow;
  await expect(page.locator(".oa-slide-controls")).toBeHidden();
  await expect(page.locator(".oa-slide-blank")).toHaveCount(0);
  await expect(
    reopenedPresenter.getByRole("main", { name: "Presenter view" }),
  ).toBeVisible();
  await expect(reopenedPresenter.locator(".sc-pos")).toContainText(
    "Slide 2 / 4",
  );
  await reopenedPresenter.keyboard.press("b");
  await expect(
    page.locator('.oa-slide-blank[data-color="black"]'),
  ).toBeVisible();
  await expect(reopenedPresenter.locator(".pr-blank-badge")).toBeVisible();

  // Cancellable beforeunload and bfcache-persisted pagehide/pageshow must not
  // clear an active blank screen.
  await reopenedPresenter.evaluate(() => {
    window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: true }),
    );
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
  });
  await expect(
    page.locator('.oa-slide-blank[data-color="black"]'),
  ).toBeVisible();
  await expect(page.locator(".oa-slide-controls")).toBeHidden();
  await expect(reopenedPresenter.locator(".pr-blank-badge")).toBeVisible();

  // A duplicate presenter tab sharing the same session URL navigating away or
  // reloading must not expose a slide blanked by the active presenter.
  const duplicatePresenter = await page.context().newPage();
  await duplicatePresenter.goto(reopenedPresenter.url());
  await expect(duplicatePresenter.locator(".sc-pos")).toContainText(
    "Slide 2 / 4",
  );
  await expect(duplicatePresenter.locator(".pr-blank-badge")).toBeVisible();
  await duplicatePresenter.goto("about:blank");
  await duplicatePresenter.close();
  await expect(
    page.locator('.oa-slide-blank[data-color="black"]'),
  ).toBeVisible();
  await expect(page.locator(".oa-slide-controls")).toBeHidden();
  await expect(reopenedPresenter.locator(".pr-blank-badge")).toBeVisible();

  await reopenedPresenter.close();
  await expect(page.locator(".oa-slide-controls")).toBeVisible();
  await expect(page.locator(".oa-slide-blank")).toHaveCount(0);

  // A refused popup must not leave an error behind after native fullscreen exit.
  await page.evaluate(() => {
    window.open = () => null;
  });
  await page.getByRole("button", { name: "Presenter view" }).click();
  await expect(
    page.getByText("Allow pop-ups to open Presenter view."),
  ).toBeVisible();
  await page.evaluate(async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
    else document.dispatchEvent(new Event("fullscreenchange"));
  });
  await page.getByRole("button", { name: "Present", exact: true }).click();
  await expect(
    page.getByText("Allow pop-ups to open Presenter view."),
  ).toHaveCount(0);
});

test.describe("desktop presenter console", () => {
  test.use({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) OpenArtifacts/1.0.0 Chrome/134.0.0.0 Electron/35.0.0 Safari/537.36",
  });

  test("desktop editor presents with visual next preview, signed-URL refresh, reset, narrow layout, and reconnect/disconnect state", async ({
    page,
    member,
  }, testInfo) => {
    const deck = await publishSlides(member);
    await page.goto(`/a/${deck.id}`);
    await page.getByRole("button", { name: "Present", exact: true }).click();
    // Start a live session on stage so stage blanking ("b") can be exercised
    // and verified cleared by desktop Presenter's Reset control.
    await page.getByRole("button", { name: "Go live" }).click();
    await expect(
      page.getByRole("button", { name: /Live · .* watching/ }),
    ).toBeVisible();
    const newWindow = page.context().waitForEvent("page");
    await page.getByRole("button", { name: "Presenter view" }).click();
    const presenter = await newWindow;
    await expect(
      presenter.getByRole("main", { name: "Presenter view" }),
    ).toBeVisible();
    await expect(
      presenter.getByText("Open with the audience question."),
    ).toBeVisible();
    await expect(page.locator(".oa-slide-controls")).toBeHidden();
    if (process.env.OA_SLIDES_STAGE_SHOT)
      await page.screenshot({
        path: process.env.OA_SLIDES_STAGE_SHOT,
        animations: "disabled",
      });
    const curFrame = presenter.frameLocator(
      'iframe[title="Current slide preview"]',
    );
    await expect(
      curFrame.locator('.os-page:not([hidden]) [data-slide-id="cover"]'),
    ).toBeVisible();
    await expect(
      presenter
        .frameLocator('iframe[title="Next slide preview"]')
        .locator('.os-page:not([hidden]) [data-slide-id="opportunity"]'),
    ).toBeVisible();
    if (process.env.OA_SLIDES_PRESENTER_SHOT)
      await presenter.screenshot({
        path: process.env.OA_SLIDES_PRESENTER_SHOT,
        animations: "disabled",
      });

    async function checkDesktopFlow(label: string) {
      const width = presenter.viewportSize()?.width ?? 0;
      const geometry = await presenter
        .locator(".oa-presenter")
        .evaluate((root) => {
          const box = (selector: string) => {
            const r = root.querySelector(selector)?.getBoundingClientRect();
            if (!r) throw new Error(selector);
            return { top: r.top + scrollY, bottom: r.bottom + scrollY };
          };
          return {
            toolbar: box(".desktop-presenter-toolbar"),
            current: box(".oa-presenter-current"),
            upNext: box('.oa-presenter-side > section[aria-label="Up next"]'),
            notes: box(".oa-presenter-notes"),
            width: document.documentElement.scrollWidth,
            bottom: root.getBoundingClientRect().bottom + scrollY,
          };
        });
      expect(geometry.toolbar.bottom).toBeLessThanOrEqual(geometry.current.top);
      if (width <= 720)
        expect(geometry.current.bottom).toBeLessThanOrEqual(
          geometry.upNext.top,
        );
      expect(geometry.upNext.bottom).toBeLessThanOrEqual(geometry.notes.top);
      expect(geometry.notes.bottom).toBeLessThanOrEqual(geometry.bottom);
      expect(geometry.width).toBeLessThanOrEqual(width);
      const resetBtn = presenter.getByRole("button", { name: "Reset" });
      await resetBtn.scrollIntoViewIfNeeded();
      expect(
        await resetBtn.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return (
            document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) ===
            el
          );
        }),
      ).toBe(true);
      await presenter
        .locator(".desktop-presenter-toolbar")
        .scrollIntoViewIfNeeded();
      await presenter.screenshot({
        path: testInfo.outputPath(`${label}.png`),
        fullPage: true,
        animations: "disabled",
      });
    }

    const nextBtn = presenter.getByRole("button", { name: "Next →" });
    const prevBtn = presenter.getByRole("button", { name: "← Prev" });
    const pos = presenter.locator(".desktop-presenter-toolbar span").first();
    const timer = presenter.locator(".desktop-presenter-toolbar time");

    const advanceToSlide3WithSteps = async () => {
      await expect(pos).toHaveText("Slide 2 / 4");
      await nextBtn.click();
      await expect(pos).toHaveText("Slide 3 / 4");
      await expect(
        curFrame.locator(
          '.os-page:not([hidden]) [data-slide-id="path"] [data-osd-step]',
        ),
      ).toHaveCount(2);
      const revealed = curFrame.locator(
        '.os-page:not([hidden]) [data-slide-id="path"] [data-osd-step="revealed"]',
      );
      await expect(revealed).toHaveCount(0);
      for (const s of [1, 2]) {
        await nextBtn.click();
        await expect(revealed).toHaveCount(s);
      }
    };

    // Narrow-layout checks across light & dark themes and short/empty/long notes.
    for (const theme of ["light", "dark"]) {
      await presenter.evaluate((t) => {
        document.documentElement.dataset.theme = t;
      }, theme);
      await presenter.setViewportSize({ width: 390, height: 844 });
      await expect(pos).toHaveText("Slide 1 / 4");
      await expect(
        curFrame.locator('.os-page:not([hidden]) [data-slide-id="cover"]'),
      ).toBeVisible();
      await checkDesktopFlow(`presenter-desktop-390-${theme}-short`);

      await nextBtn.click();
      await advanceToSlide3WithSteps();
      await checkDesktopFlow(`presenter-desktop-390-${theme}-empty`);

      await nextBtn.click();
      await expect(pos).toHaveText("Slide 4 / 4");
      await expect(
        curFrame.locator('.os-page:not([hidden]) [data-slide-id="closing"]'),
      ).toBeVisible();
      await checkDesktopFlow(`presenter-desktop-390-${theme}-long`);

      // Return cleanly to Slide 1 / 4 (stepping back through Slide 3's 2 steps).
      const revealed = curFrame.locator(
        '.os-page:not([hidden]) [data-slide-id="path"] [data-osd-step="revealed"]',
      );
      await prevBtn.click();
      await expect(pos).toHaveText("Slide 3 / 4");
      await expect(revealed).toHaveCount(2);
      for (const s of [1, 0]) {
        await prevBtn.click();
        await expect(revealed).toHaveCount(s);
      }
      await prevBtn.click();
      await expect(pos).toHaveText("Slide 2 / 4");
      await prevBtn.click();
      await expect(pos).toHaveText("Slide 1 / 4");
      await expect(
        curFrame.locator('.os-page:not([hidden]) [data-slide-id="cover"]'),
      ).toBeVisible();
    }
    await presenter.setViewportSize({ width: 1280, height: 720 });
    await checkDesktopFlow("presenter-desktop");

    // A refreshed signed URL must not reload either already-playing preview.
    const previewSources = await presenter
      .locator(".oa-presenter-preview iframe")
      .evaluateAll((frames) =>
        frames.map((frame) => (frame as HTMLIFrameElement).src),
      );
    let refreshes = 0;
    await presenter.route(
      "**/api/v1/artifacts/*/content-url*",
      async (route) => {
        const response = await route.fetch();
        const payload = (await response.json()) as {
          url: string;
          [key: string]: unknown;
        };
        const probe = refreshes + 1;
        await route.fulfill({
          response,
          json: {
            ...payload,
            url: `${payload.url}&refreshProbe=${probe}`,
          },
        });
        refreshes = probe;
      },
    );
    await presenter.clock.install();
    await presenter.clock.fastForward(541_000);
    const refreshed = presenter.waitForResponse(
      (res) => res.url().includes("/content-url") && res.ok(),
    );
    await presenter.evaluate(() => window.dispatchEvent(new Event("focus")));
    await refreshed;
    await expect.poll(() => refreshes, { timeout: 5_000 }).toBeGreaterThan(0);
    await presenter.clock.runFor(50);
    await expect
      .poll(() =>
        presenter
          .locator(".oa-presenter-preview iframe")
          .evaluateAll((frames) =>
            frames.map((frame) => (frame as HTMLIFrameElement).src),
          ),
      )
      .toEqual(previewSources);

    // Navigate through Slide 2 -> Slide 3 (both build steps) -> Slide 4.
    await nextBtn.click();
    await expect(pos).toHaveText("Slide 2 / 4");
    await expect(
      presenter.getByText("Pause on the alignment metric."),
    ).toBeVisible();
    await advanceToSlide3WithSteps();
    await nextBtn.click();
    await expect(pos).toHaveText("Slide 4 / 4");
    // The next preview stays mounted at the end, so returning after URL expiry
    // uses its already-loaded document rather than an expired signed URL.
    const nextPreview = presenter.locator('iframe[title="Next slide preview"]');
    await expect(nextPreview).toHaveCount(1);
    await expect(nextPreview).toBeHidden();
    await prevBtn.click();
    await expect(pos).toHaveText("Slide 3 / 4");
    await expect(nextPreview).toBeVisible();
    await expect(nextPreview).toHaveAttribute("src", previewSources[1]);
    await expect(
      presenter
        .frameLocator('iframe[title="Next slide preview"]')
        .locator('.os-page:not([hidden]) [data-slide-id="closing"]'),
    ).toBeVisible();

    // Pause freezes elapsed timer; Reset resets both timer ("00:00") and stage blanking.
    await expect(timer).not.toHaveText("00:00");
    await presenter.getByRole("button", { name: "Pause" }).click();
    await expect(
      presenter.getByRole("button", { name: "Resume" }),
    ).toBeVisible();
    const pausedTime = await timer.textContent();
    await presenter.clock.fastForward(5_000);
    await expect(timer).toHaveText(pausedTime ?? "");

    await page.bringToFront();
    await page.keyboard.press("b");
    await expect(
      page.locator('.oa-slide-blank[data-color="black"]'),
    ).toBeVisible();
    await presenter.bringToFront();
    await presenter.getByRole("button", { name: "Reset" }).click();
    await expect(timer).toHaveText("00:00");
    await expect(page.locator(".oa-slide-blank")).toHaveCount(0);

    // Closing desktop presenter restores stage controls; reopening reconnects,
    // and exiting the audience stage shows "Audience window disconnected.".
    await page.bringToFront();
    await page.keyboard.press("b");
    await expect(
      page.locator('.oa-slide-blank[data-color="black"]'),
    ).toBeVisible();
    await presenter.close();
    await expect(page.locator(".oa-slide-controls")).toBeVisible();
    await expect(page.locator(".oa-slide-blank")).toHaveCount(0);

    const reopenedWindow = page.context().waitForEvent("page");
    await page.getByRole("button", { name: "Presenter view" }).click();
    const reopenedPresenter = await reopenedWindow;
    await expect(page.locator(".oa-slide-controls")).toBeHidden();
    await expect(page.locator(".oa-slide-blank")).toHaveCount(0);
    await expect(
      reopenedPresenter.getByRole("main", { name: "Presenter view" }),
    ).toBeVisible();
    await expect(
      reopenedPresenter.locator(".desktop-presenter-toolbar span").first(),
    ).toHaveText("Slide 3 / 4");

    await page.bringToFront();
    await page
      .frameLocator("iframe.oa-vframe")
      .locator('[data-slide-id="path"]')
      .click();
    await page.keyboard.press("Escape");
    // Native fullscreen may consume the first Escape before the page sees it.
    if (
      await page.getByRole("button", { name: "Exit presentation" }).isVisible()
    )
      await page.keyboard.press("Escape");
    await expect(
      reopenedPresenter.getByText("Audience window disconnected."),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Present", exact: true }),
    ).toBeFocused();
    for (const theme of ["light", "dark"]) {
      await reopenedPresenter.setViewportSize({ width: 390, height: 844 });
      await reopenedPresenter.evaluate((t) => {
        document.documentElement.dataset.theme = t;
      }, theme);
      const reset = reopenedPresenter.getByRole("button", { name: "Reset" });
      await reset.scrollIntoViewIfNeeded();
      expect(
        await reset.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return (
            document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) ===
            el
          );
        }),
      ).toBe(true);
      await reopenedPresenter
        .locator(".desktop-presenter-toolbar")
        .scrollIntoViewIfNeeded();
      await reopenedPresenter.screenshot({
        path: testInfo.outputPath(
          `presenter-desktop-390-${theme}-disconnected.png`,
        ),
        fullPage: true,
        animations: "disabled",
      });
    }
    await reopenedPresenter.close();
  });
});
