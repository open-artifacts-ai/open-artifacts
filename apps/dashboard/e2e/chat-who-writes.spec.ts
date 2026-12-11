// #3825 + #4201: a viewer-only member on a private page is denied comments and
// chat entirely (#4201: no Comments/Chat entry, 404 on GET/POST); a restricted
// commenter reads the chat and gets the read-only line with no composer (#3825);
// commenters and inherited team/space viewers keep the composer. Shots only
// when CHAT_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const OUT = process.env.CHAT_SHOTS_DIR;
const GUIDE = "HjAmNpQrSt2uVwXy"; // Onboarding guide: Me is a viewer (team-visible, explicit viewer share)
const LANDING = "Cd5fGhJkLm6nPqRs"; // Landing page: Me is the owner
const LINE =
  "You can read this chat. Your access to this page doesn't let you write in it.";

async function openChat(page: Page, id: string, query = "") {
  await page.goto(`/a/${id}${query}`);
  await page
    .getByRole("button", { name: /^Comments/ })
    .first()
    .click();
  await page.getByRole("tab", { name: "Chat", exact: true }).click();
}

for (const theme of ["light", "dark"] as const) {
  for (const width of [1280, 390]) {
    test(`${theme} ${width}px: a restricted commenter (private page) reads the chat and gets a line, no box`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 844 });
      await openChat(page, GUIDE, "?mock=chat-restricted-commenter");
      await expect(
        page.getByRole("log").getByText("Where do I start?").first(),
      ).toBeVisible();
      await expect(page.getByText(LINE, { exact: true })).toBeVisible();
      await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(
        0,
      );
      await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0);
      // The line wears the mock's system caption: .oa-chat .sys from chat.css (TUC).
      const sys = page.locator(".oa-chat .sys", { hasText: LINE });
      await expect(sys).toHaveText(LINE);
      const st = await sys.evaluate((el) => {
        const c = getComputedStyle(el);
        return {
          fontSize: c.fontSize,
          padding: c.padding,
          radius: c.borderTopLeftRadius,
          borderStyle: c.borderTopStyle,
          bg: c.backgroundColor,
        };
      });
      expect(st).toMatchObject({
        fontSize: "12px",
        padding: "4px 9px",
        radius: "8px",
        borderStyle: "dashed",
      });
      expect(st.bg).not.toMatch(/^rgba\(0, 0, 0, 0\)$|^transparent$/);
      if (OUT) {
        mkdirSync(OUT, { recursive: true });
        await page
          .locator("#oa-panel-chat")
          .screenshot({ path: `${OUT}/member-viewer-${theme}-${width}.png` });
      }
    });
  }
}

for (const width of [1280, 390]) {
  test(`${width}px: a viewer-only member on a private page is denied comments and chat (#4201)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/a/${GUIDE}?mock=chat-private-viewer`);
    await expect(
      page.getByRole("heading", { name: "Onboarding guide" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: /^(Comments|Chat)/ }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("tab", { name: "Chat", exact: true }),
    ).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0);
  });
}

test("the mock refuses comments and chat GET/POST from a viewer-only member on a private page (404)", async ({
  page,
}) => {
  await page.goto(`/a/${GUIDE}?mock=chat-private-viewer`);
  await expect(
    page.getByRole("heading", { name: "Onboarding guide" }),
  ).toBeVisible();
  const statuses = await page.evaluate(async (id) => {
    const getChat = await fetch(`/api/v1/artifacts/${id}/chat`);
    const postChat = await fetch(`/api/v1/artifacts/${id}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    const getComments = await fetch(`/api/v1/artifacts/${id}/comments`);
    const postComments = await fetch(`/api/v1/artifacts/${id}/comments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ anchor: { kind: "note" }, body: "hello" }),
    });
    return {
      getChat: getChat.status,
      postChat: postChat.status,
      getComments: getComments.status,
      postComments: postComments.status,
    };
  }, GUIDE);
  expect(statuses).toEqual({
    getChat: 404,
    postChat: 404,
    getComments: 404,
    postComments: 404,
  });
});

test("the mock refuses a Send from a restricted commenter on a private page (404)", async ({
  page,
}) => {
  await openChat(page, GUIDE, "?mock=chat-restricted-commenter");
  const status = await page.evaluate(async (id) => {
    const res = await fetch(`/api/v1/artifacts/${id}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    return res.status;
  }, GUIDE);
  expect(status).toBe(404);
});

test("the owner keeps the box and the line is absent", async ({ page }) => {
  await openChat(page, LANDING);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await expect(page.getByText(LINE, { exact: true })).toHaveCount(0);
});

test("a refused Send reads as a sentence, not a bare Not found", async ({
  page,
}) => {
  await openChat(page, LANDING, "?mock=chat-revoked");
  const box = page.getByRole("textbox", { name: "Message" });
  await box.fill("hello");
  await box.press("Enter");
  await expect(page.getByRole("alert")).toHaveText(
    "You can't message this page's agent.",
  );
});

test("a team-visible page with an explicit viewer share keeps the box: inherited team access (server inheritedCommentAccess)", async ({
  page,
}) => {
  await openChat(page, GUIDE);
  await expect(page.getByText(LINE, { exact: true })).toHaveCount(0);
  const box = page.getByRole("textbox", { name: "Message" });
  await expect(box).toBeVisible();
  await box.fill("hello from a team member");
  await box.press("Enter");
  await expect(
    page.getByRole("log").getByText("hello from a team member").first(),
  ).toBeVisible();
  const status = await page.evaluate(async (id) => {
    const res = await fetch(`/api/v1/artifacts/${id}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "again" }),
    });
    return res.status;
  }, GUIDE);
  expect(status).toBe(201);
});

test("a commenter-share member on a private page gets the box and sends", async ({
  page,
}) => {
  await openChat(page, GUIDE, "?mock=chat-commenter-share");
  await expect(page.getByText(LINE, { exact: true })).toHaveCount(0);
  const box = page.getByRole("textbox", { name: "Message" });
  await expect(box).toBeVisible();
  await box.fill("hello from a commenter");
  await box.press("Enter");
  await expect(
    page.getByRole("log").getByText("hello from a commenter").first(),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  const status = await page.evaluate(async (id) => {
    const res = await fetch(`/api/v1/artifacts/${id}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "again" }),
    });
    return res.status;
  }, GUIDE);
  expect(status).toBe(201);
});

test("a private page with an explicit viewer share in a space where the caller has a role keeps the box (inherited space access)", async ({
  page,
}) => {
  await openChat(page, GUIDE, "?hosted=1&mock=chat-space-viewer");
  await expect(page.getByText(LINE, { exact: true })).toHaveCount(0);
  const box = page.getByRole("textbox", { name: "Message" });
  await expect(box).toBeVisible();
  await box.fill("hello from a space member");
  await box.press("Enter");
  await expect(
    page.getByRole("log").getByText("hello from a space member").first(),
  ).toBeVisible();
  const status = await page.evaluate(async (id) => {
    const res = await fetch(`/api/v1/artifacts/${id}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "again" }),
    });
    return res.status;
  }, GUIDE);
  expect(status).toBe(201);
});
