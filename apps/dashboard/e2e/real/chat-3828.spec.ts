// #3828: chat has its own setting. The happy path (owner types, the linked
// agent answers), then the agent turns comments off through publish_artifact:
// the owner still reaches Chat, the history is there and the next reply shows.
// Local helper below: the harness's openChatTab clicks the "Comments" button,
// which a page with comments off shows as "Chat".

import type { Page } from "@playwright/test";
import { spendDeviceCodes } from "./bus-confirm";
import {
  chatLog,
  openChatTab,
  openMember,
  sendChat,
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

/** Open the page's Chat from the title bar, whatever the button is called. */
async function openChat(page: Page, id: string) {
  await page.goto(`/a/${id}`);
  const button = page
    .getByRole("button", { name: /^(Comments(, \d+ open)?|Chat)$/ })
    .first();
  const tab = page.getByRole("tab", { name: /^Chat( with .+)?$/ });
  // With comments off the panel is the chat alone and has no tabs.
  const box = page.getByRole("textbox", { name: "Message" });
  // The viewer remembers an open panel, so a visit may already show it (a
  // click would shut it), and a click before hydration is lost: click only a
  // closed panel, and wait for the button to say it opened before looking in.
  await expect(async () => {
    if ((await button.getAttribute("aria-expanded")) !== "true")
      await button.click();
    await expect(button).toHaveAttribute("aria-expanded", "true", {
      timeout: 4000,
    });
  }).toPass({ timeout: 30_000 });
  await expect(tab.or(box).first()).toBeVisible({ timeout: 20_000 });
  if (await tab.isVisible()) await tab.click();
  await expect(box).toBeVisible({ timeout: 20_000 });
}

test("comments off keeps Chat, its history and the agent's next reply", {
  tag: "@smoke",
}, async ({ browser }) => {
  test.setTimeout(150_000);
  const { page } = await openMember(browser, "chat-own-setting");
  const agent = await startChatAgent(page);
  try {
    // Happy path: the owner types, the agent answers, the reply shows.
    const id = await agent.publish({ title: `Chat own setting ${Date.now()}` });
    await openChatTab(page, id);
    await sendChat(page, "hello");
    const first = await agent.nextChatNotice();
    expect(first.artifactId).toBe(id);
    await agent.answer(first, "Yes, I am here.");
    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();

    // The failure: the agent turns comments off (settings only).
    const off = await agent.mcp.call("publish_artifact", {
      id,
      comments: false,
    });
    expect(off.ok, off.text).toBe(true);
    const sum = await page.request.get(`/api/v1/artifacts/${id}`);
    expect(await sum.json()).toMatchObject({ comments: false, chat: true });

    // The owner still reaches Chat, with the history, and writes in it.
    await openChat(page, id);
    // The agent's reply quotes "hello" too: the message itself is the first.
    await expect(
      chatLog(page).getByText("hello", { exact: true }).first(),
    ).toBeVisible();
    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();
    await sendChat(page, "still there?");
    const next = await agent.nextChatNotice();
    await agent.answer(next, "Still here.");
    await expect(
      chatLog(page).getByText("Still here.", { exact: true }),
    ).toBeVisible();
  } finally {
    await agent.close();
    await page.context().close();
  }
});
