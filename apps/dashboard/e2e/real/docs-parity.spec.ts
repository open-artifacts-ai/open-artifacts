import { artifactFrame, expect, publishViaApi, test } from "./fixtures";
import { mcpWithToken } from "./mcp-client";

for (const width of [1280, 1024, 390])
  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`${width} ${colorScheme}`, () => {
      test.use({
        viewport: { width, height: 844 },
        hasTouch: width === 390,
        colorScheme,
      });
      test("Live Docs and Markdown selection parity", async ({
        page,
        member,
      }) => {
        const out = process.env.DOC_PARITY_SHOTS;
        const agent = await mcpWithToken(member.pat, "Planner");
        try {
          for (const format of ["doc", "markdown"] as const) {
            const { id } = await publishViaApi(member.pat, {
              format,
              title: "Release notes",
              comments: true,
              content:
                "# Editorial review\n\nCheck the release window before publishing.\n\nConfirm the delivery date with the team.\n\nReview the introduction together.\n",
            });
            for (const exact of ["release window", "delivery date"]) {
              const result = await agent.call("add_comment", {
                id,
                body: "The team needs a day to prepare.",
                anchor: { kind: "text", exact, prefix: "", suffix: "" },
                ...(exact === "delivery date"
                  ? {
                      ask: {
                        question: "When should we publish?",
                        options: [
                          { id: "thu", label: "Thursday" },
                          { id: "fri", label: "Friday" },
                        ],
                        to: [{ key: "me" }],
                      },
                    }
                  : {}),
              });
              expect(result.ok, result.text).toBe(true);
            }
            const shot = async (state: string) => {
              if (out)
                await page.screenshot({
                  path: `${out}/${width}-${colorScheme}-${format}-${state}.jpg`,
                  quality: 85,
                  animations: "disabled",
                });
            };
            await page.goto("/a/" + id);
            const doc = format === "doc";
            const text = (
              doc
                ? page.locator(".ProseMirror")
                : artifactFrame(page).locator("body")
            )
              .getByText("Review the introduction together.", { exact: true })
              .first();
            await expect(text).toBeVisible();
            if (doc) {
              const askMark = page.locator(".oa-doc-anchor-ask");
              const chip = page.locator(".oa-doc-ask-chip");
              await expect(askMark).toBeVisible();
              await expect(chip).toBeVisible();
              const commentsSurface = page
                .getByRole("tabpanel", { name: /^Comments/ })
                .or(page.getByRole("complementary", { name: "Comments" }))
                .or(page.getByRole("dialog", { name: "Comments" }));
              await expect(commentsSurface).toHaveCount(0);

              // #6174: clicking an inline Ask highlight opens the Comments sidebar directly
              // to that Ask thread and never renders a floating .oa-doc-ask-popover.
              await askMark.click();
              await expect(page.locator(".oa-doc-ask-popover")).toHaveCount(0);
              await expect(
                page.getByRole("dialog", { name: "Inline ask" }),
              ).toHaveCount(0);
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
              await shot("ask");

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
              await closeComments();

              // Clicking the inline Ask chip also opens the Comments sidebar directly.
              await chip.click();
              await expect(page.locator(".oa-doc-ask-popover")).toHaveCount(0);
              await expect(
                page.getByRole("dialog", { name: "Inline ask" }),
              ).toHaveCount(0);
              await expect(commentsSurface).toBeVisible();
              await expect(commentsSurface).toContainText(
                "When should we publish?",
              );
              await closeComments();
            }
            await shot("highlights");
            await text.evaluate((el) => {
              const r = document.createRange();
              r.selectNodeContents(el);
              window.getSelection()?.removeAllRanges();
              window.getSelection()?.addRange(r);
            });
            const touch = page
              .getByRole("button", { name: "Comment on selection" })
              .last();
            const button = width === 390 ? touch : page.locator(".oa-doc-pill");
            if (doc || width === 390) await expect(button).toBeVisible();
            else
              await text.evaluate(
                () =>
                  new Promise<void>((resolve) =>
                    requestAnimationFrame(() =>
                      requestAnimationFrame(() => resolve()),
                    ),
                  ),
              );
            await shot("selection");
            // The runtime button lives inside a closed shadow root.
            if (!doc && width !== 390) {
              const rect = await text.evaluate((el) =>
                window
                  .getSelection()
                  ?.getRangeAt(0)
                  .getBoundingClientRect()
                  .toJSON(),
              );
              const frame = await page
                .locator("iframe.oa-vframe")
                .boundingBox();
              if (!frame || !rect) throw new Error("Missing range");
              await page.mouse.click(
                frame.x + rect.x + rect.width / 2,
                frame.y + (rect.y < 96 ? rect.bottom + 27 : rect.y - 27),
              );
            } else if (width === 390) {
              await expect(page.locator(".oa-doc-pill")).toHaveCount(0);
              await button.tap();
            } else await button.click();
            const box = page
              .getByRole("textbox", { name: "Add a comment" })
              .last();
            await expect(box).toBeVisible();
            await shot("empty");
            await box.fill("Check the wording before the release. ".repeat(20));
            await shot("long");
            if (out) {
              await page.route(
                "**/comments",
                async (route) => {
                  if (route.request().method() === "POST")
                    await route.fulfill({
                      status: 400,
                      json: {
                        error: {
                          code: "invalid_anchor",
                          message: "The quoted text changed. Select it again.",
                        },
                      },
                    });
                  else await route.continue();
                },
                { times: 1 },
              );
              await page
                .getByRole("button", { name: "Comment", exact: true })
                .last()
                .click();
              await expect(page.getByRole("alert").last()).toBeVisible();
              await shot("error");
            }
            const saved = page.waitForResponse(
              (r) =>
                r.request().method() === "POST" &&
                r.url().endsWith("/comments"),
            );
            await page
              .getByRole("button", { name: "Comment", exact: true })
              .last()
              .click();
            const res = await saved;
            expect(res.status(), await res.text()).toBe(201);
            if (doc) expect((await res.json()).anchor.yjs).toBeDefined();
            if (out) {
              const result = await agent.call("add_comment", {
                id,
                body: "This passage was removed.",
                anchor: {
                  kind: "text",
                  exact: "Old text from a previous outline.",
                  prefix: "",
                  suffix: "",
                },
              });
              expect(result.ok, result.text).toBe(true);
              const { threadId } = result.data as { threadId: string };
              await page.goto(`/a/${id}?thread=${threadId}`);
              await expect(
                page.getByText("On earlier text").first(),
              ).toBeVisible();
              await page
                .getByText("On earlier text")
                .first()
                .scrollIntoViewIfNeeded();
              await shot("orphan");
            }
          }
        } finally {
          await agent.close();
        }
      });
    });
  }
