// Run with OA_E2E_FEATURES=bus OA_E2E_FLAG_OVERRIDES=agents.hosted_ai=true.
import {
  type CommentThread,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_FLAG,
  R,
} from "@oa/shared";
import { expect, publishViaApi, test } from "./fixtures";

test("Assistant follows open threads without bus notices", async ({
  page,
  member,
}) => {
  test.skip(
    !process.env.OA_E2E_FLAG_OVERRIDES?.split(",").includes(
      `${HOSTED_AI_FLAG}=true`,
    ),
    "Requires the Assistant flag on the local fixture",
  );
  const me = await (await page.request.get(R.me)).json();
  expect(!!me.instance.hosted).toBe(process.env.OA_E2E_HOSTED === "1");
  expect(me.flags[HOSTED_AI_FLAG]).toBe(true);
  const { id } = await publishViaApi(member.pat, {
    title: "Release notes",
    format: "markdown",
    content: "# Release notes",
    visibility: "public",
    comments: "signed-in",
  });
  const headers = { "X-OA-Request": "1" };
  const root = await page.request.post(R.comments(id), {
    headers,
    data: {
      anchor: { kind: "note" },
      body: "@Assistant review this",
      mentions: [{ key: HOSTED_AI_AGENT_KEY }],
    },
  });
  expect(root.status(), await root.text()).toBe(201);
  const thread: CommentThread = await root.json();
  expect(thread.agents).toContainEqual(
    expect.objectContaining({ key: HOSTED_AI_AGENT_KEY }),
  );
  const box = page.getByRole("textbox", { name: "Reply", exact: true });
  const trigger = page
    .locator("[data-oa-composer]")
    .filter({ has: box })
    .locator("[data-notify-trigger]");
  const assistant = page
    .getByRole("menuitemcheckbox")
    .filter({ hasText: "Assistant" });
  const invalid = await page.request.post(R.commentReplies(id, thread.id), {
    headers,
    data: { body: "" },
  });
  expect(invalid.status()).toBe(400);
  const title = page.getByText("Notify when you post");
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`/a/${id}?thread=${thread.id}`);
      for (const explicit of [true, false]) {
        await box.fill(
          explicit ? "@Assistant follow up" : "Thanks for the review",
        );
        await expect(trigger).toHaveAccessibleName("Who is notified");
        await trigger.press("ArrowDown");
        await expect(title).toBeVisible();
        await expect(assistant).toContainText(
          explicit ? "mentioned" : "gets replies",
        );
        await expect(assistant).toHaveAttribute("aria-checked", "true");
        await expect(assistant.locator("[data-hosted-ai-mark]")).toBeVisible();
        await page.screenshot({
          path: test
            .info()
            .outputPath(`${width}-${colorScheme}-${explicit}.png`),
          animations: "disabled",
        });
        await page.keyboard.press("Escape");
        await expect(title).toHaveCount(0);
      }
    }
  }
  const posted = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === R.commentReplies(id, thread.id) &&
      r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  const response = await posted;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON().notify).toEqual([
    { key: HOSTED_AI_AGENT_KEY },
  ]);
  expect((await response.json()).notified ?? []).toEqual([]);
  // Mobile closes the sheet on reload. Reopen the persisted reply by permalink.
  await page.reload();
  await page.goto(`/a/${id}?thread=${thread.id}`);
  await expect(
    page.getByText("Thanks for the review", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(/Assistant didn't get this: it was offline too long/),
  ).toHaveCount(0);

  // Keep the existing participant while the dashboard flag is disabled.
  await page.route(`**${R.me}`, (route) =>
    route.fulfill({
      json: { ...me, flags: { ...me.flags, [HOSTED_AI_FLAG]: false } },
    }),
  );
  await page.goto(`/a/${id}?thread=${thread.id}`);
  await box.fill("Flag off");
  await expect(trigger).toHaveAccessibleName("No one is notified");
  await trigger.press("ArrowDown");
  await expect(title).toBeVisible();
  await expect(assistant).toHaveCount(0);
});
