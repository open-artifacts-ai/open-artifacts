// #3825: a member whose access doesn't let them write in the chat reads it and
// is told so; no box that fails with "Not found". Shots only when CHAT_SHOTS_DIR is set.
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
    test(`${theme} ${width}px: a viewer-only member (private page) reads the chat and gets a line, no box`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 844 });
      await openChat(page, GUIDE, "?mock=chat-private-viewer");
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

test("the mock refuses a Send from a viewer-only member on a private page (404)", async ({
  page,
}) => {
  await openChat(page, GUIDE, "?mock=chat-private-viewer");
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

test("a commenter-share member (same access level as a viewer share) gets the box and sends", async ({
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
