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
      { qs: "&hosted=plan-team", sub: "DeepSeek v4.1 Flash" },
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
});
