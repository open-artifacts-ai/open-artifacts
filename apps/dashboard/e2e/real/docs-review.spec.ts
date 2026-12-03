import { expect, publishViaApi, test, uniq } from "./fixtures";

test("Docs editor saves through the real local room and survives reload", async ({
  page,
  member,
}, info) => {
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
  await expect(page.locator('.oa-docstate[data-state="saved"]')).toBeVisible();
  await page.reload();
  await expect(editor).toContainText("Locally saved proof.");
  await page.screenshot({
    path: info.outputPath("editor-reload.png"),
    fullPage: true,
  });
});
