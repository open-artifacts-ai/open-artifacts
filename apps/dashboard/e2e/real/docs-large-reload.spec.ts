import { expect, publishViaApi, test, uniq } from "./fixtures";

// Same bounded, unbroken input that stalled fresh reload before the CSS fix.
test("legal 2MB unbroken Docs state reloads with every character intact", async ({
  page,
  member,
}) => {
  let stored = 0;
  page.on("websocket", (socket) =>
    socket.on("framereceived", (event) => {
      if (event.payload === '{"type":"update_ack"}') stored++;
    }),
  );
  const artifact = await publishViaApi(member.pat, {
    title: `Unbroken ${uniq()}`,
    format: "doc",
    content: "Capacity fixture.\n",
  });
  await page.goto(`/a/${artifact.id}`);
  const editor = page.locator('.ProseMirror[contenteditable="true"]');
  await expect(editor).toBeVisible();
  for (const [letter, length] of [
    ["a", 700000],
    ["b", 700000],
    ["c", 680000],
  ] as const) {
    const before = stored;
    await editor.click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.insertText(letter.repeat(length));
    await expect.poll(() => stored).toBeGreaterThan(before);
  }
  await page.reload();
  await expect(editor).toContainText("c".repeat(100));
  await expect
    .poll(() =>
      editor.evaluate((node) => {
        const content = node.cloneNode(true) as HTMLElement;
        content.querySelectorAll(".oa-doc-caret").forEach((c) => {
          c.remove();
        });
        return content.textContent?.length;
      }),
    )
    .toBe(2080017);
});

test("normal bilingual marks, selection, remote caret and CSS zoom remain usable", async ({
  page,
  member,
}, info) => {
  const artifact = await publishViaApi(member.pat, {
    title: `Typography ${uniq()}`,
    format: "doc",
    content:
      "# AV To office 中文\n\nNormal AV To office text. 中文段落與標點。 **Bold text 粗體** and *italic 斜體* with [a link](https://example.com).\n\nA second paragraph stays readable at a narrow measure.\n",
  });
  await page.goto(`/a/${artifact.id}`);
  const editor = page.locator('.ProseMirror[contenteditable="true"]');
  await expect(editor).toContainText("中文段落與標點。");
  await expect(editor.locator("strong")).toContainText("Bold text 粗體");
  await expect(editor.locator("em")).toContainText("italic 斜體");
  await expect(editor.locator("a")).toHaveAttribute(
    "href",
    "https://example.com",
  );
  const remote = await page.context().newPage();
  await remote.goto(`/a/${artifact.id}`);
  const other = remote.locator('.ProseMirror[contenteditable="true"]');
  await expect(other).toContainText("中文段落");
  await other.click();
  await other.locator("strong").evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await expect
    .poll(() => remote.evaluate(() => window.getSelection()?.toString()))
    .toBe("Bold text 粗體");
  await expect(page.locator(".oa-doc-caret").first()).toBeAttached();
  await page.screenshot({
    path: info.outputPath("docs-normal-bilingual.png"),
    fullPage: false,
  });
  await page.evaluate(() => {
    document.documentElement.style.zoom = "1.25";
  });
  await expect(editor.locator("strong")).toBeVisible();
  const bounds = await editor.boundingBox();
  expect(bounds!.width).toBeLessThan(1280);
  await page.screenshot({
    path: info.outputPath("docs-bilingual-css-zoom125.png"),
    fullPage: false,
  });
  await remote.close();
});
