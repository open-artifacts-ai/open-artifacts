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
}, testInfo) => {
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
        closing: "Long presenter note for ordinary layout regression. ".repeat(
          80,
        ),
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

  async function checkFlow(label: string) {
    const geometry = await presenter
      .locator(".oa-presenter")
      .evaluate((root) => {
        const box = (selector: string) => {
          const r = root.querySelector(selector)?.getBoundingClientRect();
          if (!r) throw new Error(selector);
          return { top: r.top + scrollY, bottom: r.bottom + scrollY };
        };
        return {
          notes: box(".oa-presenter-notes"),
          jump: box(".oa-presenter-jump"),
          controls: box(".oa-presenter-controls"),
          width: document.documentElement.scrollWidth,
          scrollHeight: document.documentElement.scrollHeight,
          viewport: innerHeight,
          bottom: root.getBoundingClientRect().bottom + scrollY,
        };
      });
    expect(geometry.notes.bottom).toBeLessThanOrEqual(geometry.jump.top);
    expect(geometry.jump.bottom).toBeLessThanOrEqual(geometry.controls.top);
    expect(geometry.controls.bottom).toBeLessThanOrEqual(geometry.bottom);
    expect(geometry.width).toBeLessThanOrEqual(
      presenter.viewportSize()?.width ?? 0,
    );
    if (presenter.viewportSize()?.width === 390)
      expect(geometry.scrollHeight).toBeGreaterThan(geometry.viewport);
    const input = presenter.getByLabel("JUMP");
    await input.scrollIntoViewIfNeeded();
    expect(
      await input.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) ===
          el
        );
      }),
    ).toBe(true);
    await input.click();
    await expect(input).toBeFocused();
    await presenter.locator(".oa-presenter-head").scrollIntoViewIfNeeded();
    await presenter.screenshot({
      path: testInfo.outputPath(`${label}.png`),
      fullPage: true,
      animations: "disabled",
    });
  }
  for (const theme of ["light", "dark"]) {
    await presenter.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await presenter.setViewportSize({ width: 390, height: 844 });
    for (const [slide, notes, id] of [
      ["1", "short", "cover"],
      ["3", "empty", "path"],
      ["4", "long", "closing"],
    ]) {
      await presenter.getByLabel("JUMP").fill(slide);
      await presenter.getByRole("button", { name: "Go", exact: true }).click();
      await expect(
        presenter.locator(".oa-presenter-head span").last(),
      ).toHaveText(`${slide} / 4`);
      await expect(
        presenter
          .frameLocator('iframe[title="Current slide preview"]')
          .locator(`.os-page:not([hidden]) [data-slide-id="${id}"]`),
      ).toBeVisible();
      await checkFlow(`presenter-390-${theme}-${notes}`);
    }
  }
  await presenter.getByLabel("JUMP").fill("1");
  await presenter.getByRole("button", { name: "Go", exact: true }).click();
  await expect(presenter.locator(".oa-presenter-head span").last()).toHaveText(
    "1 / 4",
  );
  await presenter.setViewportSize({ width: 1280, height: 720 });
  await checkFlow("presenter-desktop");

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
  for (const theme of ["light", "dark"]) {
    await reopenedPresenter.setViewportSize({ width: 390, height: 844 });
    await reopenedPresenter.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    const jump = reopenedPresenter.getByLabel("JUMP");
    await jump.scrollIntoViewIfNeeded();
    expect(
      await jump.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) ===
          el
        );
      }),
    ).toBe(true);
    await reopenedPresenter
      .locator(".oa-presenter-head")
      .scrollIntoViewIfNeeded();
    await reopenedPresenter.screenshot({
      path: testInfo.outputPath(`presenter-390-${theme}-disconnected.png`),
      fullPage: true,
      animations: "disabled",
    });
  }
  await reopenedPresenter.close();

  // A refused popup must not leave an error behind after native fullscreen exit.
  await page.evaluate(() => {
    window.open = () => null;
  });
  await page.getByRole("button", { name: "Present", exact: true }).click();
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
