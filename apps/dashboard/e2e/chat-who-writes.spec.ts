// #3825: a member whose access doesn't let them write in the chat reads it and
// is told so; no box that fails with "Not found". Shots only when CHAT_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const OUT = process.env.CHAT_SHOTS_DIR;
const GUIDE = "HjAmNpQrSt2uVwXy"; // Onboarding guide: Me is a viewer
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
    test(`${theme} ${width}px: a viewer-share member reads the chat and gets a line, no box`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: 844 });
      await openChat(page, GUIDE, "?mock=chat-seeded");
      await expect(
        page.getByRole("log").getByText("Where do I start?").first(),
      ).toBeVisible();
      await expect(page.getByText(LINE, { exact: true })).toBeVisible();
      await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(
        0,
      );
      await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0);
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

test("the mock refuses a Send from a viewer-share member", async ({ page }) => {
  await openChat(page, GUIDE, "?mock=chat-seeded");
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
