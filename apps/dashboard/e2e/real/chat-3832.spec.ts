// #3832: the chat composer is the mock's one-line bar and stays in view on a
// phone. Happy path first (type in the bar, the agent answers, the reply
// shows), then the failure this fixes: with a long conversation the field and
// Send are still inside the 390x844 screen without scrolling.

import type { Page } from "@playwright/test";
import { spendDeviceCodes } from "./bus-confirm";
import {
  chatLog,
  openChatTab,
  openMember,
  startChatAgent,
} from "./chat-harness";
import { expect, test } from "./fixtures";

test.afterEach(async () => {
  await spendDeviceCodes();
});

test.skip(
  ({ browserName }) => browserName !== "chromium",
  "chromium covers the flow",
);

async function expectBarInView(page: Page) {
  for (const target of [
    page.getByRole("textbox", { name: "Message" }),
    page.getByRole("button", { name: "Add a photo" }),
    page.getByRole("button", { name: "Send", exact: true }),
  ]) {
    await expect(target).toBeInViewport({ ratio: 1 });
  }
}

test("on a phone the bar sends, the agent answers, and the bar stays in view", {
  tag: "@smoke",
}, async ({ browser }) => {
  test.setTimeout(120_000);
  const { page } = await openMember(browser, "chat-bar");
  await page.setViewportSize({ width: 390, height: 844 });
  const agent = await startChatAgent(page);
  try {
    const id = await agent.publish({ title: `Chat bar ${Date.now()}` });
    await openChatTab(page, id);
    const field = page.getByRole("textbox", { name: "Message" });
    await expect(field).toHaveAttribute(
      "placeholder",
      `Message ${agent.name}…`,
    );
    await expect(page.getByRole("button", { name: "Take photo" })).toHaveCount(
      0,
    );
    await expectBarInView(page);

    await field.fill("hello");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      chatLog(page).getByText("hello", { exact: true }),
    ).toBeVisible();
    const notice = await agent.nextChatNotice();
    expect(notice.artifactId).toBe(id);
    await agent.answer(notice, "Yes, I am here.");
    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();

    // The failure: a long conversation pushed the bar off the screen.
    for (let n = 1; n <= 8; n++) {
      await field.fill(`message number ${n}`);
      await field.press("Enter");
      await expect(
        chatLog(page).getByText(`message number ${n}`, { exact: true }),
      ).toBeVisible();
    }
    await expectBarInView(page);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  } finally {
    await agent.close();
    await page.context().close();
  }
});
