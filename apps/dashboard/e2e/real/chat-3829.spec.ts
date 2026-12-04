// #3829: the agent picker lists each live agent once and leaves out sessions
// that are gone. Happy path first (the linked agent answers), then the agent
// that answered goes down: the picker offers the other live agent exactly once,
// never the one that exited (nor the auto-name role either session left), and
// picking it gets the page answered again.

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

// The consent page's Secure cookie makes WebKit pointless for this flow.
test.skip(
  ({ browserName }) => browserName !== "chromium",
  "chromium covers the flow",
);

test("the picker lists the live agent once and not the one that went down", {
  tag: "@smoke",
}, async ({ browser }) => {
  test.setTimeout(180_000);
  const { page } = await openMember(browser, "chat-picker-owner");
  const first = await startChatAgent(page, "Picker first");
  const second = await startChatAgent(page, "Picker second");
  try {
    // Happy path: the page's agent answers.
    const id = await first.publish({ title: `Chat picker ${Date.now()}` });
    await openChatTab(page, id);
    await sendChat(page, "hello");
    await first.answer(await first.nextChatNotice(), "Yes, I am here.");
    await expect(
      chatLog(page).getByText("Yes, I am here.", { exact: true }),
    ).toBeVisible();

    // The failure: the answering agent exits.
    first.goDown();
    // #3823: the page's agent is known, so the owner sees the mock's stopped line, with Pick.
    const stopped = page.getByText(`${first.name} is stopped.`, {
      exact: false,
    });
    await expect(stopped).toBeVisible();
    await page.getByRole("button", { name: "Pick an agent" }).click();
    const select = page.getByLabel("Who answers this page?");
    const options = select.locator("option");
    await expect(
      options.filter({ hasText: new RegExp(`^${second.name} \\(`) }),
    ).toHaveCount(1);
    const labels = await options.evaluateAll((os) =>
      os.map((o) => o.textContent ?? ""),
    );
    expect(labels.filter((l) => l.startsWith(`${second.name} (`))).toHaveLength(
      1,
    );
    expect(labels.some((l) => l.startsWith(`${first.name} (`))).toBe(false);

    // Picking the live one gets the page answered again.
    await select.selectOption({
      label: labels.find((l) => l.startsWith(`${second.name} (`)) ?? "",
    });
    await page.getByRole("button", { name: "Save agent" }).click();
    await expect(stopped).toHaveCount(0);
    await sendChat(page, "anyone there?");
    await second.answer(await second.nextChatNotice(), "Second here.");
    await expect(
      chatLog(page).getByText("Second here.", { exact: true }),
    ).toBeVisible();
  } finally {
    await first.close();
    await second.close();
    await page.context().close();
  }
});
