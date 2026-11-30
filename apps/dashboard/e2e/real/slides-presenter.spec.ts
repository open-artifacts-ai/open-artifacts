/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { R } from "@oa/shared";
import { APP, expect, loginAs, test, uniq } from "./fixtures";

const root = fileURLToPath(new URL("./fixtures/slides-demo/", import.meta.url));

function deckFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const path = join(dir, item.name);
    if (item.isDirectory()) return deckFiles(path);
    return item.name === "README.md" || item.name === "FONT-LICENSE"
      ? []
      : [path];
  });
}

test("editor presents from a second window with private notes and visual next preview", async ({
  page,
  member,
  browser,
}) => {
  const uploaded: Record<string, { uploadId: string }> = {};
  let artifactId = "";
  for (const path of deckFiles(root)) {
    const name = relative(root, path).replaceAll("\\", "/");
    const bytes = readFileSync(path);
    const reserved = await fetch(APP + R.uploads, {
      method: "POST",
      headers: {
        authorization: `Bearer ${member.pat}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        path: name,
        size: bytes.length,
        ...(artifactId && { artifactId }),
      }),
    });
    expect(reserved.ok, reserved.ok ? "" : await reserved.text()).toBe(true);
    const upload = (await reserved.json()) as {
      artifactId: string;
      uploadId: string;
      url: string;
    };
    artifactId = upload.artifactId;
    expect(
      (await fetch(upload.url, { method: "PUT", body: bytes })).status,
    ).toBe(204);
    uploaded[name] = { uploadId: upload.uploadId };
  }

  const published = await fetch(APP + R.artifacts, {
    method: "POST",
    headers: {
      authorization: `Bearer ${member.pat}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      id: artifactId,
      title: "Ideas Into Action",
      format: "slides",
      entry: "public-fixture.html",
      files: uploaded,
      presenterNotes: {
        cover: "Open with the audience question.",
        opportunity: "Pause on the alignment metric.",
      },
    }),
  });
  expect(published.ok, published.ok ? "" : await published.text()).toBe(true);
  const deck = (await published.json()) as { id: string; version: number };

  await page.goto(`/a/${deck.id}`);
  await page.getByRole("button", { name: "Present", exact: true }).click();
  const stageFrame = await page.locator(".oa-vframe").boundingBox();
  const stageRail = await page.locator(".oa-slide-controls").boundingBox();
  expect(
    stageFrame && stageRail && stageFrame.y + stageFrame.height <= stageRail.y,
  ).toBe(true);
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

  // A refreshed signed URL must not reload either already-playing preview.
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

  await presenter.getByRole("button", { name: "Next", exact: true }).click();
  await expect(presenter.locator(".oa-presenter-head span").last()).toHaveText(
    "2 / 4",
  );
  await expect(
    presenter.getByText("Pause on the alignment metric."),
  ).toBeVisible();
  await presenter.getByLabel("JUMP").fill("4");
  await presenter.getByRole("button", { name: "Go", exact: true }).click();
  await expect(presenter.locator(".oa-presenter-head span").last()).toHaveText(
    "4 / 4",
  );
  // The next preview stays mounted at the end, so returning after URL expiry
  // uses its already-loaded document rather than an expired signed URL.
  const nextPreview = presenter.locator('iframe[title="Next slide preview"]');
  await expect(nextPreview).toHaveCount(1);
  await expect(nextPreview).toBeHidden();
  await presenter.getByRole("button", { name: "Previous" }).click();
  await expect(presenter.locator(".oa-presenter-head span").last()).toHaveText(
    "3 / 4",
  );
  await expect(nextPreview).toBeVisible();
  await expect(nextPreview).toHaveAttribute("src", previewSources[1]);
  await expect(
    presenter
      .frameLocator('iframe[title="Next slide preview"]')
      .locator('.os-page:not([hidden]) [data-slide-id="closing"]'),
  ).toBeVisible();

  await presenter.getByRole("button", { name: "Black" }).click();
  await expect(
    page.locator('.oa-slide-blank[data-color="black"]'),
  ).toBeVisible();
  await presenter.getByRole("button", { name: "White" }).click();
  await expect(
    page.locator('.oa-slide-blank[data-color="white"]'),
  ).toBeVisible();
  await presenter.getByRole("button", { name: "Reset" }).click();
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

  await presenter.getByRole("button", { name: "Black" }).click();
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
  await page.bringToFront();
  // The audience iframe owns focus while the presenter window is connected.
  await page
    .frameLocator("iframe.oa-vframe")
    .locator('[data-slide-id="path"]')
    .click();
  await page.keyboard.press("Escape");
  // Native fullscreen may consume the first Escape before the page sees it.
  if (await page.getByRole("button", { name: "Exit presentation" }).isVisible())
    await page.keyboard.press("Escape");
  await expect(
    reopenedPresenter.getByText("Audience window disconnected."),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Present", exact: true }),
  ).toBeFocused();
  await reopenedPresenter.close();
});
