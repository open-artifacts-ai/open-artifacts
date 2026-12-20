import type { Page } from "@playwright/test";
import { expect, publishViaApi, test, uniq } from "./fixtures";

function storedUpdates(page: Page) {
  let n = 0;
  page.on("websocket", (socket) =>
    socket.on("framereceived", (event) => {
      if (
        typeof event.payload === "string" &&
        event.payload === '{"type":"update_ack"}'
      )
        n++;
    }),
  );
  return () => n;
}

async function expectStored(page: Page, stored: () => number) {
  // An ACK can belong to a prefix. Once the full edit is visible, wait for
  // the room to clear its batch, socket buffer and all outstanding ACKs.
  await expect.poll(stored).toBeGreaterThan(0);
  await expect(page.locator(".oa-doc:not([data-reload-guard])")).toBeVisible();
}

test("Docs editor saves through the real local room and survives reload", async ({
  page,
  member,
}, info) => {
  const stored = storedUpdates(page);
  const artifact = await publishViaApi(member.pat, {
    title: `Local Docs ${uniq()}`,
    format: "doc",
    content: "# Local proof\n\nOriginal paragraph.\n",
  });
  await page.goto(`/a/${artifact.id}`);
  const editor = page.locator('.ProseMirror[contenteditable="true"]');
  await expect(editor).toContainText("Original paragraph.");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" Locally saved proof.");
  await expect(editor).toContainText("Locally saved proof.");
  await expectStored(page, stored);
  // Main's quiet chrome (#4139) hides normal Saved/Saving.
  await expect(page.locator(".oa-docstate")).toHaveCount(0);
  await expect(
    page.getByRole("status").filter({ hasText: /Saving|Saved/ }),
  ).toHaveCount(0);
  await page.reload();
  await expect(editor).toContainText("Locally saved proof.");
  await page.screenshot({
    path: info.outputPath("editor-reload.png"),
    fullPage: true,
  });
});

test("real local comment anchor survives a remote edit and reload", async ({
  page,
  member,
}, info) => {
  const artifact = await publishViaApi(member.pat, {
    title: `Anchor ${uniq()}`,
    format: "doc",
    content: "Original paragraph.\n",
  });
  const response = await page.request.post(
    `/api/v1/artifacts/${artifact.id}/comments`,
    {
      headers: { authorization: `Bearer ${member.pat}` },
      data: {
        body: "Local anchor proof",
        anchor: {
          kind: "text",
          exact: "Original paragraph.",
          prefix: "",
          suffix: "",
        },
        notifyPageAgent: false,
      },
    },
  );
  expect(response.status(), await response.text()).toBe(201);
  await page.goto(`/a/${artifact.id}`);
  await expect(page.locator(".oa-doc-anchor")).toContainText(
    "Original paragraph.",
  );
  const remote = await page.context().newPage();
  const stored = storedUpdates(remote);
  await remote.goto(`/a/${artifact.id}`);
  const editor = remote.locator('.ProseMirror[contenteditable="true"]');
  await expect(editor).toContainText("Original paragraph.");
  await editor.click();
  await editor
    .locator("p")
    .first()
    .evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      range.collapse(true);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
  await remote.keyboard.insertText("Remote prefix. ");
  await expect(editor).toContainText("Remote prefix.");
  await expectStored(remote, stored);
  await expect
    .poll(() =>
      page.locator(".ProseMirror").evaluate((node) => {
        const content = node.cloneNode(true) as HTMLElement;
        content.querySelectorAll(".oa-doc-caret").forEach((caret) => {
          caret.remove();
        });
        return content.textContent;
      }),
    )
    .toMatch(/^Remote prefix\. Original paragraph\./);
  await expect(page.locator(".oa-doc-anchor")).toContainText(
    "Original paragraph.",
  );
  await remote.close();
  await page.reload();
  await expect(page.locator(".ProseMirror")).toContainText("Remote prefix.");
  await expect(page.locator(".oa-doc-anchor")).toContainText(
    "Original paragraph.",
  );
  await page.screenshot({
    path: info.outputPath("remote-anchor-reload.png"),
    fullPage: true,
  });
});
