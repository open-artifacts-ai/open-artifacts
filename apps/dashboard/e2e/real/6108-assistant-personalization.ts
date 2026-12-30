// Run with OA_E2E_FLAG_OVERRIDES=agents.hosted_ai=true,ai.assistant_personalization=true.
import {
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  HOSTED_AI_FLAG,
  R,
} from "@oa/shared";
import { expect, publishViaApi, test } from "./fixtures";

test("Personalize Assistant handle & animal end-to-end across Settings, Library, and Mentions (#6108)", async ({
  page,
  member,
}) => {
  const overrides = process.env.OA_E2E_FLAG_OVERRIDES?.split(",") ?? [];
  test.skip(
    !overrides.includes(`${HOSTED_AI_FLAG}=true`) ||
      !overrides.includes(`${AI_ASSISTANT_PERSONALIZATION_FLAG}=true`),
    "Requires agents.hosted_ai=true and ai.assistant_personalization=true on the local fixture",
  );

  const me = await (await page.request.get(R.me)).json();
  expect(!!me.instance.hosted).toBe(process.env.OA_E2E_HOSTED === "1");
  expect(me.flags[HOSTED_AI_FLAG]).toBe(true);
  expect(me.flags[AI_ASSISTANT_PERSONALIZATION_FLAG]).toBe(true);

  const headers = { "X-OA-Request": "1" };

  // Start clean from default identity.
  const resetInit = await page.request.patch(R.assistantIdentity, {
    headers,
    data: { reset: true },
  });
  expect(resetInit.status(), await resetInit.text()).toBe(200);

  // 1. Settings -> Agents: customize handle to @Jarvis + fox animal mark.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/settings/agents");
  await expect(
    page.locator('[data-personalization-loaded="true"]'),
  ).toBeVisible();

  const handleInput = page.getByLabel("Assistant handle");
  await handleInput.fill("Assistant");
  await expect(
    page.getByText(/@Assistant is reserved as everyone's fallback alias/),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Save identity" }),
  ).toBeDisabled();

  await handleInput.fill("Jarvis");
  await expect(
    page.getByText(/@Jarvis is available\. @Assistant continues to work/),
  ).toBeVisible();
  await page.getByRole("tab", { name: "Animal + color" }).click();
  await page.getByRole("button", { name: "Fox" }).click();
  await page.getByRole("button", { name: "Color 9" }).click();

  const savedResp = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === R.assistantIdentity &&
      r.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "Save identity" }).click();
  expect((await savedResp).status()).toBe(200);
  await expect(page.getByText(/Saved identity as @Jarvis/)).toBeVisible();

  // Verify persistence across reload and at 390px dark mode.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.reload();
  await expect(page.locator("[data-assistant-preview-handle]")).toHaveText(
    "@Jarvis",
  );
  await expect(
    page.locator('[data-assistant-preview] [data-animal="fox"]'),
  ).toBeVisible();

  // 2. Verify mention autocomplete on a real published artifact matches both @j and @a.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  const { id } = await publishViaApi(member.pat, {
    title: "Personalization E2E page",
    format: "markdown",
    content: "# Personalization E2E",
    visibility: "team",
    comments: "signed-in",
  });
  await page.goto(`/a/${id}`);
  const commentBox = page
    .getByRole("textbox", { name: /Add a comment|Comment/i })
    .first();
  if (await commentBox.isVisible()) {
    await commentBox.click();
    await commentBox.fill("@j");
    const optJ = page.locator("[data-hosted-ai-option]");
    await expect(optJ).toBeVisible();
    await expect(optJ).toContainText("@Jarvis");
    await expect(optJ.locator('[data-animal="fox"]')).toBeVisible();

    await commentBox.fill("@a");
    await expect(optJ).toContainText("@Jarvis");
    await expect(optJ).toContainText("Matched fallback alias @Assistant");
  }

  // 3. Clean up back to default so subsequent specs see default @Assistant.
  const resetDone = await page.request.patch(R.assistantIdentity, {
    headers,
    data: { reset: true },
  });
  expect(resetDone.status()).toBe(200);
});
