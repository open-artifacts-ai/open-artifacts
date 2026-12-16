import { type Comment, type CommentThread, R } from "@oa/shared";
import {
  APP,
  expect,
  freshEmail,
  loginAs,
  publishViaApi,
  test,
} from "./fixtures";

const headers = { "X-OA-Request": "1" };

for (const role of ["member", "guest"] as const) {
  test(`#3744 a ${role} deletes their first comment and keeps another person's reply`, async ({
    browser,
    page,
    member,
  }) => {
    const { id } = await publishViaApi(member.pat, {
      format: "markdown",
      title: "Design review",
      content: "# Project schedule\n\nReview the launch date with the team.",
      comments: true,
    });
    const author = await browser.newPage({ baseURL: APP });
    try {
      const email = freshEmail("reviewer");
      await loginAs(author, email, role);
      const share = await page.request.put(R.shares(id), {
        headers,
        data: { email, role: "commenter" },
      });
      await expect(share).toBeOK();
      const posted = await author.request.post(R.comments(id), {
        headers,
        data: { anchor: { kind: "note" }, body: "Can we move the launch?" },
      });
      await expect(posted).toBeOK();
      const t: CommentThread = await posted.json();
      const cid = t.comments[0].id;
      const replied = await page.request.post(R.commentReplies(id, t.id), {
        headers,
        data: { body: "Friday works for the team." },
      });
      await expect(replied).toBeOK();
      const reply: Comment = await replied.json();
      const link = `/a/${id}?thread=${t.id}`;
      await author.goto(link);
      const root = author.locator(`[data-comment="${cid}"]`);
      const kept = author.locator(`[data-comment="${reply.id}"]`);
      await root.getByRole("button", { name: "Comment actions" }).click();
      await root.getByRole("button", { name: "Delete", exact: true }).click();
      const dialog = root.getByRole("alertdialog");
      await expect(dialog).toContainText("Delete this comment?");
      const response = author.waitForResponse(
        (res) =>
          res.request().method() === "DELETE" &&
          new URL(res.url()).pathname === R.comment(id, t.id, cid),
      );
      // Hold the list refresh so it can't hide a stale confirmation after 204.
      let release!: () => void;
      const refresh = new Promise<void>((resolve) => {
        release = resolve;
      });
      await author.route(
        (url) => url.pathname === R.comments(id),
        async (route) => {
          await refresh;
          await route.continue();
        },
      );
      try {
        await dialog.getByRole("button", { name: "Delete" }).click();
        expect((await response).status()).toBe(204);
        await expect(root).toContainText("Comment deleted");
        expect(
          await root.getByRole("button", { name: /^(Delete|Keep)$/ }).count(),
        ).toBe(0);
        expect(await dialog.count()).toBe(0);
        await expect(kept).toContainText(reply.body);
      } finally {
        release();
      }
      // Reopen the original thread link as the person who wrote the reply.
      // This checks the persisted thread independently of the optimistic UI.
      await page.goto(link);
      const thread = page.locator(`[data-thread="${t.id}"]`);
      await expect(thread.locator(`[data-comment="${cid}"]`)).toContainText(
        "Comment deleted",
      );
      await expect(thread).not.toContainText("Can we move the launch?");
      await expect(
        thread.locator(`[data-comment="${reply.id}"]`),
      ).toContainText(reply.body);
    } finally {
      await author.close();
    }
  });
}
