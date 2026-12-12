// #3998 Slice 3a: Settings › Connections › Live telemetry streams, and the
// stream write-only scope of the Create token dialog, against the design of
// record (https://artifacts.leourbina.com/a/YH1VhNws13fxyh9E v2). Behind the
// artifacts.streams flag. Shots only when DESIGN_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const OUT = process.env.DESIGN_SHOTS_DIR;
const FLAG = "flags=artifacts.streams";

async function open(
  page: Page,
  width: number,
  theme: "light" | "dark",
  query: string,
) {
  await page.clock.setFixedTime(new Date("2026-12-12T12:00:00Z"));
  await page.setViewportSize({ width, height: 1000 });
  await page.emulateMedia({ colorScheme: theme });
  await page.goto(`/settings/connections?${query}`);
}

async function shot(page: Page, name: string) {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
}

const noOverflow = (page: Page) =>
  page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    const tag = `${width}-${theme}`;

    test(`streams card with live, refused and idle rows at ${tag}`, async ({
      page,
    }) => {
      await open(page, width, theme, `mock=streams&${FLAG}`);
      const card = page.getByRole("region", { name: "Live telemetry streams" });
      await expect(card).toBeVisible();
      await expect(card).toContainText("stream_health");
      const live = card.getByRole("listitem", { name: "Stream ci-build-logs" });
      await expect(live.getByText("Producer live")).toBeVisible();
      await expect(live).toContainText("4 active viewers");
      const bad = card.getByRole("listitem", { name: "Stream deploy-canary" });
      await expect(bad.locator("[data-refused=true]")).toContainText("14");
      await expect(
        card.getByRole("listitem", { name: "Stream gpu-train-01" }),
      ).toContainText("Idle");
      // Stream key rows in the tokens card: pills, and no GitHub toggle.
      const tokens = page.getByRole("region", {
        name: "Personal access tokens",
      });
      await expect(tokens.getByText("Stream: ci-build-logs")).toBeVisible();
      await expect(tokens.getByText("Write-only").first()).toBeVisible();
      await expect(tokens.getByRole("switch", { name: /GitHub/ })).toHaveCount(
        0,
      );
      expect(await noOverflow(page)).toBe(true);
      await shot(page, `settings-live-${tag}`);
    });

    test(`empty state at ${tag}`, async ({ page }) => {
      await open(page, width, theme, `mock=streams&streams=empty&${FLAG}`);
      await expect(
        page.getByText("No live telemetry streams yet"),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Copy CLI" }),
      ).toBeVisible();
      expect(await noOverflow(page)).toBe(true);
      await shot(page, `settings-empty-${tag}`);
    });

    test(`flag off hides the card and the scope at ${tag}`, async ({
      page,
    }) => {
      const streamRequests: string[] = [];
      page.on("request", (r) => {
        if (new URL(r.url()).pathname === "/api/v1/streams")
          streamRequests.push(r.url());
      });
      await open(page, width, theme, "mock=streams");
      await expect(
        page.getByRole("region", { name: "Personal access tokens" }),
      ).toBeVisible();
      await expect(page.getByText("Live telemetry streams")).toHaveCount(0);
      await page.getByRole("button", { name: "Create token" }).click();
      await expect(
        page.getByRole("dialog", { name: "Create token" }),
      ).toBeVisible();
      await expect(
        page.getByRole("radio", { name: "Stream write-only" }),
      ).toHaveCount(0);
      expect(streamRequests).toEqual([]);
      await shot(page, `settings-flag-off-${tag}`);
    });

    test(`create dialog validates the name and shows the key once at ${tag}`, async ({
      page,
    }) => {
      await open(page, width, theme, `mock=streams&streams=empty&${FLAG}`);
      await page.getByRole("button", { name: "Create stream key" }).click();
      const dialog = page.getByRole("dialog", { name: "Create token" });
      await expect(
        dialog.getByRole("radio", { name: "Stream write-only" }),
      ).toHaveAttribute("aria-checked", "true");
      const create = dialog.getByRole("button", { name: "Create" });
      await expect(create).toBeDisabled();
      await dialog.getByLabel("Label").fill("MacBook Pro · ci-build-logs");
      await dialog.getByLabel("Stream name").fill("Bad Name");
      await expect(dialog).toContainText("Use 1 to 64 lowercase letters");
      await expect(create).toBeDisabled();
      await shot(page, `dialog-invalid-${tag}`);
      await dialog.getByLabel("Stream name").fill("ci-build-logs");
      await expect(dialog).toContainText("in your artifact.");
      await shot(page, `dialog-form-${tag}`);
      await create.click();
      const done = page.getByRole("dialog", { name: "Stream key created" });
      await expect(done).toContainText("You will not see this key again.");
      await expect(
        done.getByRole("button", { name: "Copy key" }),
      ).toBeVisible();
      await expect(
        done.getByRole("button", { name: "Copy command" }),
      ).toBeVisible();
      await expect(done).toContainText(
        'oa-bus stream ci-build-logs --run "npm test -- --json"',
      );
      expect(await noOverflow(page)).toBe(true);
      await shot(page, `dialog-created-${tag}`);
    });
  }
}

// Scrolled 1280 shots: the tokens card and the streams card header (with
// "Create stream key") share one viewport.
async function scrolledShot(page: Page, name: string, bothCards: boolean) {
  const tokens = page.getByRole("region", { name: "Personal access tokens" });
  await tokens.scrollIntoViewIfNeeded();
  await tokens.evaluate((el) => {
    const top = el.getBoundingClientRect().top + window.scrollY;
    window.scrollTo(0, Math.max(0, top - 24));
  });
  if (bothCards) {
    const button = page.getByRole("button", { name: "Create stream key" });
    await expect(button).toBeInViewport();
  }
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: `${OUT}/${name}.png` });
}

for (const theme of ["light", "dark"] as const) {
  const tag = `1280-${theme}`;

  test(`scrolled live shot at ${tag}`, async ({ page }) => {
    await open(page, 1280, theme, `mock=streams&${FLAG}`);
    await expect(
      page.getByRole("region", { name: "Live telemetry streams" }),
    ).toBeVisible();
    await scrolledShot(page, `settings-live-${tag}-scrolled`, true);
  });

  test(`scrolled empty shot at ${tag}`, async ({ page }) => {
    await open(page, 1280, theme, `mock=streams&streams=empty&${FLAG}`);
    await expect(page.getByText("No live telemetry streams yet")).toBeVisible();
    await scrolledShot(page, `settings-empty-${tag}-scrolled`, true);
  });

  test(`scrolled flag-off shot at ${tag}, modal closed`, async ({ page }) => {
    await open(page, 1280, theme, "mock=streams");
    await page.getByRole("button", { name: "Create token" }).click();
    const dialog = page.getByRole("dialog", { name: "Create token" });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByText("Live telemetry streams")).toHaveCount(0);
    await scrolledShot(page, `settings-flag-off-${tag}-scrolled`, false);
  });
}
