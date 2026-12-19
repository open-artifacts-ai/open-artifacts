import { expect, publishViaApi, test } from "./fixtures";

test("Paid and hosted flag off retain the selection-to-note flow", async ({
  page,
  member,
}) => {
  test.skip(
    !process.env.OA_E2E_FLAG_OVERRIDES?.includes("docs.enabled=false") ||
      (process.env.OA_E2E_PLAN !== "paid" && process.env.OA_E2E_HOSTED !== "1"),
    "Requires a flag-off Paid or hosted fixture",
  );
  const { id } = await publishViaApi(member.pat, {
    format: "doc",
    title: "Release notes",
    comments: true,
    content: "Review the introduction together.",
  });
  await page.goto("/a/" + id);
  const prose = page.locator(".ProseMirror");
  await expect(prose).toContainText("Review the introduction together.");
  await prose
    .locator("p")
    .first()
    .evaluate((el) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(r);
    });
  const note = page.locator(".oa-doc-note-button");
  await expect(note).toBeVisible();
  if (process.env.DOC_PARITY_SHOTS)
    await page.screenshot({
      path: process.env.DOC_PARITY_SHOTS + "/off.jpg",
      animations: "disabled",
    });
  await note.click();
  await expect(
    page.getByRole("textbox", { name: "Comment on the whole page" }),
  ).toHaveValue("> Review the introduction together.\n\n");
  await expect(
    page.locator(".oa-doc-anchor,.oa-doc-ask-chip,.oa-doc-agent-edit"),
  ).toHaveCount(0);
});
