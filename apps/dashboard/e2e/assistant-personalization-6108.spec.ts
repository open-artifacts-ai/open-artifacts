import { expect, test } from "@playwright/test";

// #6108 Slice 2: Per-member Assistant personalization UI in mock mode
// (hosted + self-hosted, flag OFF + ON, 1280px & 390px, light & dark).
const FLAGS_ON = "flags=agents.hosted_ai,ai.assistant_personalization";
const FLAGS_OFF = "flags=agents.hosted_ai";

// Tiny valid 1x1 PNG (67 bytes) for real file upload E2E coverage.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);

test.describe("Assistant personalization (#6108)", () => {
  test("flag OFF renders zero personalization controls in hosted and self-hosted", async ({
    page,
  }) => {
    for (const q of ["", "&hosted=plan-team"]) {
      await page.goto(`/settings/agents?${FLAGS_OFF}${q}`);
      await expect(page.getByText(/Summon with/)).toBeVisible();
      await expect(
        page.locator("[data-assistant-personalization]"),
      ).toHaveCount(0);
      await expect(page.getByLabel("Assistant handle")).toHaveCount(0);
    }
  });

  test("flag ON validates handles live, saves custom handle + animal, and resets in hosted and self-hosted", async ({
    page,
  }) => {
    for (const mode of [
      { qs: "&hosted=plan-team", sub: "Built-in assistant" },
      { qs: "", sub: "Self-hosted AI" },
    ]) {
      await page.goto(`/settings/agents?${FLAGS_ON}${mode.qs}`);
      await expect(
        page.locator('[data-personalization-loaded="true"]'),
      ).toBeVisible();
      await expect(page.getByText(mode.sub).first()).toBeVisible();

      const handleInput = page.getByLabel("Assistant handle");
      const saveBtn = page.getByRole("button", { name: "Save identity" });

      // Reserved fallback alias
      await handleInput.fill("Assistant");
      await expect(
        page.getByText(/@Assistant is reserved as everyone's fallback alias/),
      ).toBeVisible();
      await expect(saveBtn).toBeDisabled();

      // Teammate collision
      await handleInput.fill("Maya");
      await expect(
        page.getByText(/@Maya is already taken by a teammate/),
      ).toBeVisible();
      await expect(saveBtn).toBeDisabled();

      // Reserved bus role collision
      await handleInput.fill("Design");
      await expect(
        page.getByText(/@Design is reserved for a workspace bus role/),
      ).toBeVisible();
      await expect(saveBtn).toBeDisabled();

      // Valid custom handle + animal mark + color
      await handleInput.fill("Jarvis");
      await expect(
        page.getByText(/@Jarvis is available\. @Assistant continues to work/),
      ).toBeVisible();
      await page.getByRole("tab", { name: "Animal + color" }).click();
      await page.getByRole("button", { name: "Fox" }).click();
      await page.getByRole("button", { name: "Color 9" }).click();

      await expect(page.locator("[data-assistant-preview-handle]")).toHaveText(
        "@Jarvis",
      );
      await expect(saveBtn).toBeEnabled();
      await saveBtn.click();
      await expect(page.getByText(/Saved identity as @Jarvis/)).toBeVisible();

      // Reset to default
      await page.getByRole("button", { name: "Reset to default" }).click();
      await expect(
        page.getByText(/Reset to default @Assistant and Open Artifacts mark/),
      ).toBeVisible();
      await expect(page.locator("[data-assistant-preview-handle]")).toHaveText(
        "@Assistant",
      );
    }
  });

  test("handles 409 conflict race rollback and custom raster upload validation/upload/remove", async ({
    page,
  }) => {
    // 409 conflict rollback
    await page.goto(
      `/settings/agents?${FLAGS_ON}&hosted=plan-team&assistantfail=409`,
    );
    await expect(
      page.locator('[data-personalization-loaded="true"]'),
    ).toBeVisible();
    await page.getByLabel("Assistant handle").fill("Jarvis");
    await expect(
      page.getByRole("button", { name: "Save identity" }),
    ).toBeEnabled();
    await page.getByRole("button", { name: "Save identity" }).click();
    await expect(page.locator(".oa-ai-error-banner")).toContainText(
      "@Jarvis is already taken by a teammate",
    );

    // Upload validation (>2 MB error) + valid PNG upload + remove
    await page.goto(`/settings/agents?${FLAGS_ON}&hosted=plan-team`);
    await expect(
      page.locator('[data-personalization-loaded="true"]'),
    ).toBeVisible();
    await page.getByRole("tab", { name: "Upload photo" }).click();

    const fileInput = page.locator(
      '[data-assistant-personalization] input[type="file"]',
    );
    await fileInput.setInputFiles({
      name: "oversize.png",
      mimeType: "image/png",
      buffer: Buffer.alloc(2 * 1024 * 1024 + 512, 1),
    });
    await expect(page.locator(".oa-ai-error-banner")).toContainText(
      "Choose a PNG, JPEG, or WebP image that is 2 MB or smaller.",
    );

    await fileInput.setInputFiles({
      name: "avatar.png",
      mimeType: "image/png",
      buffer: TINY_PNG,
    });
    await expect(page.locator(".oa-ai-error-banner")).toHaveCount(0);
    await page.getByRole("button", { name: "Save identity" }).click();
    await expect(
      page.locator('[data-assistant-preview] [data-avatar-kind="upload"] img'),
    ).toBeVisible();

    await page.getByRole("button", { name: "Remove photo" }).click();
    await expect(
      page.locator('[data-assistant-preview] [data-avatar-kind="default"]'),
    ).toBeVisible();
  });

  test("Library pill, drawer header, Personalize link, and responsive 390px dark/light states", async ({
    page,
  }) => {
    for (const vp of [
      { width: 1280, height: 860, scheme: "light" as const },
      { width: 390, height: 844, scheme: "dark" as const },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.emulateMedia({ colorScheme: vp.scheme });
      await page.goto(`/?${FLAGS_ON}&hosted=plan-team&assistant=jarvis`);
      const openBtn = page.getByRole("button", { name: "Open @Jarvis" });
      await expect(openBtn).toBeVisible();
      await expect(openBtn.locator('[data-animal="fox"]')).toBeVisible();

      await openBtn.click();
      const dialog = page.getByRole("dialog");
      await expect(
        dialog.getByRole("heading", { name: "@Jarvis" }),
      ).toBeVisible();
      await expect(
        dialog.getByPlaceholder("Ask @Jarvis or describe a page to create…"),
      ).toBeVisible();
      const personalizeLink = dialog.getByRole("link", { name: "Personalize" });
      await expect(personalizeLink).toBeVisible();

      // Verify zero horizontal overflow on 390px
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(1);

      // Personalize link navigates to Settings -> Agents
      await personalizeLink.click();
      await expect(page).toHaveURL(/\/settings\/agents/);
      await expect(
        page.locator('[data-personalization-loaded="true"]'),
      ).toBeVisible();
    }
  });

  test("#6138: Save identity bar sits directly under Handle & Avatar above Model/Connectors/Instructions and saves @Monito + photo in one click", async ({
    page,
  }) => {
    for (const cfg of [
      {
        qs: "&hosted=plan-team",
        hosted: true,
        width: 1280,
        height: 900,
        scheme: "light" as const,
      },
      {
        qs: "&hosted=plan-team",
        hosted: true,
        width: 390,
        height: 844,
        scheme: "dark" as const,
      },
      {
        qs: "",
        hosted: false,
        width: 1280,
        height: 900,
        scheme: "dark" as const,
      },
      {
        qs: "",
        hosted: false,
        width: 390,
        height: 844,
        scheme: "light" as const,
      },
    ]) {
      await page.setViewportSize({ width: cfg.width, height: cfg.height });
      await page.emulateMedia({ colorScheme: cfg.scheme });
      await page.goto(`/settings/agents?${FLAGS_ON}${cfg.qs}`);
      await expect(
        page.locator('[data-personalization-loaded="true"]'),
      ).toBeVisible();

      const avatarPanel = page.locator(".oa-ai-avatar-panel");
      const saveBar = page.locator("[data-assistant-save-bar]");
      const belowBlock = cfg.hosted
        ? page.locator(".oa-ai-model-grid")
        : page.locator("[data-selfhosted-ai-info]");
      const instructions = page.locator(".oa-ai-inst-field");

      const [avBox, barBox, belowBox, instBox] = await Promise.all([
        avatarPanel.boundingBox(),
        saveBar.boundingBox(),
        belowBlock.boundingBox(),
        instructions.boundingBox(),
      ]);
      expect(avBox && barBox && belowBox && instBox).toBeTruthy();
      if (avBox && barBox && belowBox && instBox) {
        expect(barBox.y).toBeGreaterThanOrEqual(avBox.y + avBox.height - 2);
        expect(barBox.y + barBox.height).toBeLessThanOrEqual(belowBox.y + 2);
        expect(belowBox.y).toBeLessThan(instBox.y);
      }

      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(1);
    }

    // Combined @Monito + uploaded photo save in ONE Save click
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`/settings/agents?${FLAGS_ON}&hosted=plan-team`);
    await expect(
      page.locator('[data-personalization-loaded="true"]'),
    ).toBeVisible();
    await page.getByLabel("Assistant handle").fill("Monito");
    await expect(page.getByText(/@Monito is available/)).toBeVisible();
    await page.getByRole("tab", { name: "Upload photo" }).click();
    await page
      .locator('[data-assistant-personalization] input[type="file"]')
      .setInputFiles({
        name: "monito.png",
        mimeType: "image/png",
        buffer: TINY_PNG,
      });
    await page.getByRole("button", { name: "Save identity" }).click();
    await expect(page.getByText(/Saved identity as @Monito/)).toBeVisible();
    await expect(
      page.locator('[data-assistant-preview] [data-avatar-kind="upload"] img'),
    ).toBeVisible();
  });

  test("#6138: saving @Monito + photo in Settings tab immediately updates an already-open Library tab without reload", async ({
    context,
  }) => {
    // Tab 1: already-open Library showing default @Assistant (sharedMock=1 shares mock server state via localStorage)
    const libraryTab = await context.newPage();
    await libraryTab.addInitScript(() => {
      if (!window.sessionStorage.getItem("oa:e2e:cleared-shared-mock")) {
        window.localStorage.removeItem("oa:mock:assistant-identity");
        window.sessionStorage.setItem("oa:e2e:cleared-shared-mock", "1");
      }
    });
    await libraryTab.goto(`/?${FLAGS_ON}&hosted=plan-team&sharedMock=1`);
    await expect(
      libraryTab.getByRole("button", { name: "Open Assistant" }),
    ).toBeVisible();

    // Tab 2: Settings -> Agents saves @Monito + custom PNG
    const settingsTab = await context.newPage();
    await settingsTab.goto(
      `/settings/agents?${FLAGS_ON}&hosted=plan-team&sharedMock=1`,
    );
    await expect(
      settingsTab.locator('[data-personalization-loaded="true"]'),
    ).toBeVisible();

    await settingsTab.getByLabel("Assistant handle").fill("Monito");
    await expect(settingsTab.getByText(/@Monito is available/)).toBeVisible();
    await settingsTab.getByRole("tab", { name: "Upload photo" }).click();
    await settingsTab
      .locator('[data-assistant-personalization] input[type="file"]')
      .setInputFiles({
        name: "monito.png",
        mimeType: "image/png",
        buffer: TINY_PNG,
      });
    await settingsTab.getByRole("button", { name: "Save identity" }).click();
    await expect(
      settingsTab.getByText(/Saved identity as @Monito/),
    ).toBeVisible();

    // Tab 1 (already-open Library) updates to @Monito + uploaded photo WITHOUT reloading!
    await libraryTab.bringToFront();
    const monitoPill = libraryTab.getByRole("button", { name: "Open @Monito" });
    await expect(monitoPill).toBeVisible();
    await expect(
      monitoPill.locator(
        'img[src="/api/v1/assistant/avatars/MockUser00000001?v=1"]',
      ),
    ).toBeVisible();

    await settingsTab.close();
    await libraryTab.close();
  });
});
