// #6174: clicking an inline Ask highlight or chip in a collaborative Doc opens
// the Comments sidebar/sheet directly to that Ask thread instead of rendering a
// floating .oa-doc-ask-popover overlay (desktop & 390px, light & dark, hosted &
// self-hosted).
import { R } from "@oa/shared";
import { expect, publishViaApi, test } from "./fixtures";
import { mcpWithToken } from "./mcp-client";

const hosted = process.env.OA_E2E_HOSTED === "1";

for (const width of [1280, 390] as const) {
  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`#6174 ${width}px ${colorScheme}`, () => {
      test.use({
        viewport: { width, height: 844 },
        hasTouch: width === 390,
        colorScheme,
      });

      test("clicking an inline Ask highlight or chip opens Comments sidebar with zero floating ask popover", async ({
        page,
        member,
      }, info) => {
        const meRes = await page.request.get(R.me);
        expect(meRes.ok()).toBe(true);
        const me = (await meRes.json()) as { instance?: { hosted?: boolean } };
        expect(Boolean(me.instance?.hosted)).toBe(hosted);

        const agent = await mcpWithToken(member.pat, "Planner");
        try {
          const { id } = await publishViaApi(member.pat, {
            format: "doc",
            title: "Release schedule",
            comments: true,
            content:
              "# Release schedule\n\nCheck the release window before publishing.\n\nConfirm the delivery date with the team.\n",
          });

          const regular = await agent.call("add_comment", {
            id,
            body: "Window looks good.",
            anchor: {
              kind: "text",
              exact: "release window",
              prefix: "",
              suffix: "",
            },
          });
          expect(regular.ok, regular.text).toBe(true);

          const ask = await agent.call("add_comment", {
            id,
            body: "The team needs a day to prepare.",
            anchor: {
              kind: "text",
              exact: "delivery date",
              prefix: "",
              suffix: "",
            },
            ask: {
              question: "When should we publish?",
              options: [
                { id: "thu", label: "Thursday" },
                { id: "fri", label: "Friday" },
              ],
              to: [{ key: "me" }],
            },
          });
          expect(ask.ok, ask.text).toBe(true);

          await page.goto(`/a/${id}`);
          await expect(page.locator(".ProseMirror")).toContainText(
            "Release schedule",
          );

          const regularHighlight = page.locator(
            ".oa-doc-anchor:not(.oa-doc-anchor-ask)",
          );
          const askHighlight = page.locator(".oa-doc-anchor-ask");
          const askChip = page.locator(".oa-doc-ask-chip");
          await expect(regularHighlight).toBeVisible();
          await expect(regularHighlight).toHaveText("release window");
          await expect(askHighlight).toBeVisible();
          await expect(askHighlight).toHaveText("delivery date");
          await expect(askChip).toBeVisible();

          const commentsSurface = page
            .getByRole("tabpanel", { name: /^Comments/ })
            .or(page.getByRole("complementary", { name: "Comments" }))
            .or(page.getByRole("dialog", { name: "Comments" }));
          await expect(commentsSurface).toHaveCount(0);

          const expectNoFloatingPopover = async () => {
            await expect(page.locator(".oa-doc-ask-popover")).toHaveCount(0);
            await expect(
              page.getByRole("dialog", { name: "Inline ask" }),
            ).toHaveCount(0);
          };

          const expectAskActive = async () => {
            await expectNoFloatingPopover();
            await expect(commentsSurface).toBeVisible();
            await expect(
              commentsSurface.getByRole("button", {
                name: "Show in page: delivery date",
                pressed: true,
              }),
            ).toBeVisible();
            await expect(commentsSurface).toContainText(
              "The team needs a day to prepare.",
            );
            await expect(commentsSurface).toContainText(
              "When should we publish?",
            );
            await expect(
              commentsSurface.getByRole("button", { name: /Thursday/ }),
            ).toBeVisible();
          };

          const closeComments = async () => {
            const closeBtn = page
              .getByRole("button", { name: "Close panel" })
              .or(page.getByRole("button", { name: "Close comments" }));
            if ((await closeBtn.count()) > 0) {
              await closeBtn.first().click();
            } else {
              await page.getByRole("button", { name: /^Comments/ }).click();
            }
            await expect(commentsSurface).toHaveCount(0);
          };

          // 1. Open Comments via the regular "release window" highlight first.
          await regularHighlight.click();
          await expect(commentsSurface).toBeVisible();
          await expect(
            commentsSurface.getByRole("button", {
              name: "Show in page: release window",
              pressed: true,
            }),
          ).toBeVisible();
          await expect(commentsSurface).toContainText("Window looks good.");

          if (width === 1280) {
            // 2a. Desktop: while Comments is ALREADY OPEN on "release window",
            // clicking the inline Ask highlight switches directly to the Ask thread.
            await askHighlight.click();
            await expectAskActive();
            await page.screenshot({
              path: info.outputPath(
                `doc-ask-sidebar-${hosted ? "hosted" : "selfhosted"}-${width}-${colorScheme}-switch.png`,
              ),
              animations: "disabled",
            });

            // Switch back to "release window", then click the amber Ask chip while open.
            await regularHighlight.click();
            await expect(
              commentsSurface.getByRole("button", {
                name: "Show in page: release window",
                pressed: true,
              }),
            ).toBeVisible();
            await askChip.click();
            await expectAskActive();
          } else {
            // 2b. Phone (390px): preserve existing #3048/#3053 modal sheet backdrop
            // behavior, dismiss via the backdrop, then open the Ask via highlight & chip.
            const backdrop = page.locator("[data-sheet-backdrop]");
            await expect(backdrop).toBeVisible();
            await backdrop.click({ position: { x: 16, y: 16 } });
            await expect(commentsSurface).toHaveCount(0);
          }

          // 3. Closed-panel click on inline Ask highlight opens Comments directly to the Ask.
          if ((await commentsSurface.count()) > 0) await closeComments();
          await askHighlight.click();
          await expectAskActive();
          await page.screenshot({
            path: info.outputPath(
              `doc-ask-sidebar-${hosted ? "hosted" : "selfhosted"}-${width}-${colorScheme}.png`,
            ),
            animations: "disabled",
          });

          // 4. Closed-panel click on amber Ask chip also opens Comments directly to the Ask.
          await closeComments();
          await askChip.click();
          await expectAskActive();

          // 5. Answering the Ask inside the Comments sidebar continues to work and persists.
          const answered = page.waitForResponse(
            (r) =>
              r.request().method() !== "GET" && /\/comments\//.test(r.url()),
          );
          await commentsSurface
            .getByRole("button", { name: /Thursday/ })
            .click();
          const sendNow = commentsSurface.getByRole("button", {
            name: "Send now",
          });
          await expect(sendNow).toBeVisible();
          await sendNow.click();
          expect((await answered).ok()).toBe(true);
          await expect(
            commentsSurface.getByRole("button", { name: "Change" }),
          ).toBeVisible();

          // 6. After reload, verify the saved answer persists (Comments restores open
          // via URL/state; only click the toggle if collapsed).
          await page.reload();
          await expect(page.locator(".ProseMirror")).toContainText(
            "Release schedule",
          );
          const commentsToggle = page.getByRole("button", {
            name: /^Comments/,
          });
          if (
            (await commentsSurface.count()) === 0 &&
            (await commentsToggle.getAttribute("aria-expanded")) === "false"
          ) {
            await commentsToggle.click();
          }
          await expect(commentsSurface).toBeVisible();
          await expect(commentsSurface).toContainText("Thursday");
          await expect(
            commentsSurface.getByRole("button", { name: "Change" }),
          ).toBeVisible();
        } finally {
          await agent.close();
        }
      });
    });
  }
}
