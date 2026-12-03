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
  await expect.poll(stored).toBeGreaterThan(0);
  await expect(editor).toContainText("Locally saved proof.");
  await expect(page.locator('.oa-docstate[data-state="saved"]')).toBeVisible();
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
  await remote.keyboard.press("ControlOrMeta+Home");
  await remote.keyboard.insertText("Remote prefix. ");
  await expect.poll(stored).toBeGreaterThan(0);
  await expect(page.locator(".ProseMirror")).toContainText("Remote prefix.");
  await expect(page.locator(".oa-doc-anchor")).toContainText(
    "Original paragraph.",
  );
  await remote.close();
  await page.reload();
  await expect(page.locator(".oa-doc-anchor")).toContainText(
    "Original paragraph.",
  );
  await page.screenshot({
    path: info.outputPath("remote-anchor-reload.png"),
    fullPage: true,
  });
});
