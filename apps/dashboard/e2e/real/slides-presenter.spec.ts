/// <reference types="node" />
import { R } from "@oa/shared";
import { APP, expect, loginAs, test, uniq } from "./fixtures";
import { publishSlides } from "./publishSlides";

test("editor presents from a second window with private notes and live console", async ({
  page,
  member,
  browser,
}) => {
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
    refreshes++;
    await route.fulfill({
      response,
      json: { ...payload, url: `${payload.url}&refreshProbe=${refreshes}` },
    });
  });
  await presenter.clock.install();
  await presenter.clock.fastForward(541_000);
  await presenter.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => refreshes, { timeout: 5_000 }).toBeGreaterThan(0);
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
    presenter
      .frameLocator('iframe[title="Current slide preview"]')
      .locator('.os-page:not([hidden]) [data-slide-id="opportunity"]'),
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

  await presenter.keyboard.press("b");
  await expect(
    page.locator('.oa-slide-blank[data-color="black"]'),
  ).toBeVisible();
  await presenter.close();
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

  test("desktop editor presents with visual next preview, navigation, blanking, and disconnect state", async ({
    page,
    member,
  }) => {
    const deck = await publishSlides(member);
    await page.goto(`/a/${deck.id}`);
    await page.getByRole("button", { name: "Present", exact: true }).click();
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
    await expect(
      presenter
        .frameLocator('iframe[title="Current slide preview"]')
        .locator('.os-page:not([hidden]) [data-slide-id="cover"]'),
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

    const previewSources = await presenter
      .locator(".oa-presenter-preview iframe")
      .evaluateAll((frames) =>
        frames.map((frame) => (frame as HTMLIFrameElement).src),
      );
    const nextBtn = presenter.getByRole("button", { name: "Next →" });
    const prevBtn = presenter.getByRole("button", { name: "← Prev" });
    const pos = presenter.locator(".desktop-presenter-toolbar span").first();
    const curFrame = presenter.frameLocator(
      'iframe[title="Current slide preview"]',
    );
    await nextBtn.click();
    await expect(pos).toHaveText("Slide 2 / 4");
    await expect(
      presenter.getByText("Pause on the alignment metric."),
    ).toBeVisible();
    // Advance through slide 3 (including its build steps) to slide 4.
    await nextBtn.click();
    await expect(pos).toHaveText("Slide 3 / 4");
    const steps = curFrame.locator(
      '.os-page:not([hidden]) [data-slide-id="path"] [data-osd-step="revealed"]',
    );
    const totalSteps = await curFrame
      .locator('.os-page:not([hidden]) [data-slide-id="path"] [data-osd-step]')
      .count();
    for (let s = 1; s <= totalSteps; s++) {
      await nextBtn.click();
      await expect(steps).toHaveCount(s);
    }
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

    await presenter.getByRole("button", { name: "Pause" }).click();
    await expect(
      presenter.getByRole("button", { name: "Resume" }),
    ).toBeVisible();
    await presenter.getByRole("button", { name: "Reset" }).click();
    await expect(
      presenter.getByRole("button", { name: "Swap displays" }),
    ).toBeVisible();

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
      presenter.getByText("Audience window disconnected."),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Present", exact: true }),
    ).toBeFocused();
    await presenter.close();
  });
});
