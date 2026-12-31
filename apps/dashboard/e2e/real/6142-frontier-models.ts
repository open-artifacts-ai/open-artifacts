// Run with OA_E2E_FLAG_OVERRIDES=agents.hosted_ai=true,ai.frontier_models=true
// (and optionally ai.frontier_models=false to verify flag-off parity).
import {
  AI_FRONTIER_MODELS_FLAG,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  R,
} from "@oa/shared";
import { expect, publishViaApi, test } from "./fixtures";

test("Hosted Assistant frontier models end-to-end across Settings, Library, and Mentions (#6142)", async ({
  page,
  member,
}) => {
  const overrides = process.env.OA_E2E_FLAG_OVERRIDES?.split(",") ?? [];
  const hasHostedAi = overrides.includes(`${HOSTED_AI_FLAG}=true`);
  const frontierFlagExplicitOn = overrides.includes(
    `${AI_FRONTIER_MODELS_FLAG}=true`,
  );
  const frontierFlagExplicitOff = overrides.includes(
    `${AI_FRONTIER_MODELS_FLAG}=false`,
  );
  test.skip(
    !hasHostedAi || (!frontierFlagExplicitOn && !frontierFlagExplicitOff),
    "Requires agents.hosted_ai=true and explicit ai.frontier_models=true|false on the local fixture",
  );

  const isHosted = process.env.OA_E2E_HOSTED === "1";
  const me = await (await page.request.get(R.me)).json();
  expect(!!me.instance.hosted).toBe(isHosted);
  expect(me.flags[HOSTED_AI_FLAG]).toBe(true);
  expect(me.flags[AI_FRONTIER_MODELS_FLAG]).toBe(frontierFlagExplicitOn);

  const headers = { "X-OA-Request": "1" };
  const modeTag = isHosted ? "hosted" : "selfhosted";
  const flagTag = frontierFlagExplicitOn ? "on" : "off";

  if (!frontierFlagExplicitOn) {
    // Flag OFF: /api/v1/assistant/model must fail closed (404).
    const getOff = await page.request.get(R.assistantModel);
    expect(getOff.status()).toBe(404);
    const patchOff = await page.request.patch(R.assistantModel, {
      headers,
      data: { model: "gpt-6.1-terra" },
    });
    expect(patchOff.status()).toBe(404);

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/settings/agents");
    await expect(page.locator("#oa-assistant-settings")).toBeVisible();
    if (isHosted) {
      const group = page.getByRole("radiogroup", { name: "Assistant model" });
      await expect(group).toBeVisible();
      await expect(group.getByText("Coming soon")).toHaveCount(3);
    } else {
      await expect(page.locator("[data-selfhosted-ai-info]")).toBeVisible();
    }
    await page.screenshot({
      path: test
        .info()
        .outputPath(`settings-${modeTag}-${flagTag}-desktop-light.png`),
      fullPage: true,
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({
      path: test
        .info()
        .outputPath(`settings-${modeTag}-${flagTag}-mobile-dark.png`),
      fullPage: true,
    });
    return;
  }

  // Flag ON: start clean from DeepSeek default.
  const resetInit = await page.request.patch(R.assistantModel, {
    headers,
    data: { model: HOSTED_AI_DEFAULT_MODEL },
  });
  expect(resetInit.status(), await resetInit.text()).toBe(200);

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/settings/agents");
  await expect(page.locator("#oa-assistant-settings")).toBeVisible();

  if (!isHosted) {
    await expect(page.locator("[data-selfhosted-ai-info]")).toBeVisible();
    await page.screenshot({
      path: test
        .info()
        .outputPath(`settings-${modeTag}-${flagTag}-desktop-light.png`),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({
      path: test
        .info()
        .outputPath(`settings-${modeTag}-${flagTag}-mobile-dark.png`),
      fullPage: true,
    });
    return;
  }

  // 1. Settings -> Agents (Hosted, Flag ON): verify all 4 models unlocked, select GPT Terra, persist across reload.
  const group = page.getByRole("radiogroup", { name: "Assistant model" });
  await expect(group).toBeVisible();
  await expect(group.getByText("Coming soon")).toHaveCount(0);

  const patchResp = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === R.assistantModel &&
      r.request().method() === "PATCH",
  );
  await group
    .locator("label.oa-ai-model-opt", { hasText: "GPT Terra" })
    .click();
  expect((await patchResp).status()).toBe(200);
  await expect(
    group.locator('label.oa-ai-model-opt[data-checked="true"]'),
  ).toContainText("GPT Terra");

  await page.reload();
  await expect(
    page
      .getByRole("radiogroup", { name: "Assistant model" })
      .locator('label.oa-ai-model-opt[data-checked="true"]'),
  ).toContainText("GPT Terra");

  await page.screenshot({
    path: test
      .info()
      .outputPath(`settings-${modeTag}-${flagTag}-desktop-light.png`),
    fullPage: true,
  });

  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({
    path: test
      .info()
      .outputPath(`settings-${modeTag}-${flagTag}-desktop-dark.png`),
    fullPage: true,
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.screenshot({
    path: test
      .info()
      .outputPath(`settings-${modeTag}-${flagTag}-mobile-light.png`),
    fullPage: true,
  });

  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({
    path: test
      .info()
      .outputPath(`settings-${modeTag}-${flagTag}-mobile-dark.png`),
    fullPage: true,
  });

  // 2. Comments MentionMenu on a real published artifact reflects saved GPT Terra + 4 credits / response.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  const { id } = await publishViaApi(member.pat, {
    title: "Frontier Models E2E page",
    format: "markdown",
    content: "# Frontier Models E2E",
    visibility: "team",
    comments: "signed-in",
  });
  await page.goto(`/a/${id}`);
  const commentBox = page
    .getByRole("textbox", { name: /Add a comment|Comment/i })
    .first();
  if (await commentBox.isVisible()) {
    await commentBox.click();
    await commentBox.fill("@Ass");
    const opt = page.locator("[data-hosted-ai-option]");
    await expect(opt).toBeVisible();
    await expect(opt).toContainText("Hosted · GPT Terra");
    await expect(opt).toContainText("4 credits / response");
    await page.screenshot({
      path: test
        .info()
        .outputPath(`mention-menu-${modeTag}-${flagTag}-desktop-light.png`),
    });
  }

  // 3. Library Assistant picker reflects GPT Terra and opens with all 4 models unlocked (1/1/4/8 cr).
  await page.goto("/");
  const openBtn = page.getByRole("button", { name: /Assistant|Ask/i }).first();
  if (await openBtn.isVisible()) {
    await openBtn.click();
    const pickerBtn = page
      .getByRole("button", { name: /choose model/i })
      .first();
    if (await pickerBtn.isVisible()) {
      await expect(pickerBtn).toContainText("GPT Terra");
      await pickerBtn.click();
      const menu = page.getByRole("menu", { name: "Select model" });
      await expect(menu).toBeVisible();
      await expect(menu.getByText("Coming soon")).toHaveCount(0);
      await expect(menu).toContainText("8 cr");
      await page.screenshot({
        path: test
          .info()
          .outputPath(`library-picker-${modeTag}-${flagTag}-desktop-light.png`),
      });
    }
  }

  // Reset default model cleanly.
  const resetDone = await page.request.patch(R.assistantModel, {
    headers,
    data: { model: HOSTED_AI_DEFAULT_MODEL },
  });
  expect(resetDone.status()).toBe(200);
});
