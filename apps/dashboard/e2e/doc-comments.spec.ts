// #1100: comments on a doc. (a) Page-level comments work with no frame
// bridge and no pins: the list opens, a new comment with an @-mention posts,
// an ask's pick posts. (b) "Comment" on a selection puts it in the
// whole-page composer as a Markdown quote, then a blank line, then the
// cursor. Light at 1280 with axe (the multi-line quote and the touch chip
// are unit tests: test/selection-comment.test.tsx). Writes PNGs to SHOTS_DIR
// when set.
import type { ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import {
  expect,
  type Page,
  type Request,
  type Response,
  test,
} from "@playwright/test";
import { startRoom, stopRoom } from "./room";

const LANDING = "Cd5fGhJkLm6nPqRs";
const DIR = process.env.SHOTS_DIR;
const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js", {
  paths: [new URL("../../../packages/ui", import.meta.url).pathname],
});

let room: ChildProcess | undefined;
let errors: string[] = [];
test.beforeEach(({ page }) => {
  errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
});
test.afterEach(async () => {
  await stopRoom(room);
  expect(errors).toEqual([]);
});

const shot = async (
  page: Page,
  info: { outputPath(n: string): string },
  name: string,
) => {
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        (x) =>
          x.playState !== "running" ||
          x.effect?.getComputedTiming().iterations === Infinity,
      ),
  );
  await page.screenshot({
    path: DIR ? `${DIR}/${name}` : info.outputPath(name),
  });
};
async function axe(page: Page) {
  // A just-posted comment's tint fades in: measuring mid-way reads blended
  // colours.
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        (x) =>
          x.playState !== "running" ||
          x.effect?.getComputedTiming().iterations === Infinity,
      ),
  );
  await page.addScriptTag({ path: AXE });
  const v: string[] = await page.evaluate(async () => {
    // @ts-expect-error injected
    const r = await axe.run(document, {
      resultTypes: ["violations"],
      // Not the doc's: every artifact's thread header reads "Whole page" but
      // is named "Show in page: comment" (reported to the lead).
      rules: { "label-content-name-mismatch": { enabled: false } },
    });
    return r.violations
      .filter(
        (x: { impact: string }) =>
          x.impact === "serious" || x.impact === "critical",
      )
      .map(
        (x: { id: string; nodes: { html: string }[] }) =>
          `${x.id}: ${x.nodes.map((n) => n.html.slice(0, 160)).join(" | ")}`,
      );
  });
  expect(v).toEqual([]);
}

type PendingPresentation = { opacity: string; busy: string | null };
type PendingWindow = Window & {
  pendingCommentPresentation?: {
    samples: PendingPresentation[];
    observer: MutationObserver;
  };
};

/** Observe the ordinary optimistic render without delaying its response. */
async function watchPendingComments(page: Page) {
  await page.evaluate(() => {
    const samples: PendingPresentation[] = [];
    const observer = new MutationObserver(() => {
      for (const row of document.querySelectorAll(
        "[data-comment][data-sending]",
      )) {
        samples.push({
          opacity: getComputedStyle(row).opacity,
          busy: row.getAttribute("aria-busy"),
        });
      }
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
    });
    (window as PendingWindow).pendingCommentPresentation = {
      samples,
      observer,
    };
  });
}

/** A sent request is not a committed card; wait for the server's real ID. */
async function committedComment(page: Page, response: Response) {
  expect(response.status()).toBe(201);
  const thread = (await response.json()) as { comments: { id: string }[] };
  const comment = thread.comments[0];
  expect(comment).toBeDefined();
  const row = page.locator(`[data-comment="${comment.id}"]`);
  await expect(row).toBeVisible();
  await expect(row).not.toHaveAttribute("data-sending");
  await expect(row).not.toHaveAttribute("aria-busy", "true");
  await expect(row).toHaveCSS("opacity", "1");
  const samples = await page.evaluate(() => {
    const observation = (window as PendingWindow).pendingCommentPresentation;
    observation?.observer.disconnect();
    return observation?.samples ?? [];
  });
  // Pending rows retain the approved dimmed appearance as well as busy semantics.
  expect(samples.length).toBeGreaterThan(0);
  expect(
    samples.every(
      (sample) => sample.opacity === "0.6" && sample.busy === "true",
    ),
  ).toBe(true);
}

const open = async (
  page: Page,
  info: Parameters<typeof startRoom>[0],
  query: string,
) => {
  room = await startRoom(info, page, []);
  await page.goto(`/a/${LANDING}?mock=doc${query}`);
  // The room has synced the doc's text.
  await expect(page.locator(".ProseMirror")).toContainText("We ship");
};
const composer = (page: Page) =>
  page.getByRole("textbox", { name: "Comment on the whole page" });

test("rollout off keeps selection-to-note and existing document editing", async ({
  page,
}, info) => {
  await open(page, info, "&flags=docs.enabled=false");
  const prose = page.locator(".ProseMirror");
  await expect(prose).toHaveAttribute("contenteditable", "true");
  await select(page, "We ship", "We ship", [16, 28]);
  await page
    .locator(".oa-doc-selcomment")
    .getByRole("button", { name: "Comment" })
    .click();
  await expect(composer(page)).toHaveValue("> landing page\n\n");
  await expect(
    page.locator(".oa-doc-anchor, .oa-doc-agent-edit, .oa-doc-ask-popover"),
  ).toHaveCount(0);
});

/** Selects from the start of block `from` to the end of block `to` (or part of one). */
const select = (
  page: Page,
  from: string,
  to: string,
  part?: [number, number],
) =>
  page.evaluate(
    ({ from, to, part }) => {
      const blocks = [
        ...document.querySelectorAll<HTMLElement>(".ProseMirror > *"),
      ];
      // includes: a checklist's text starts with its boxes' hidden labels.
      const a = blocks.find((b) => b.textContent?.includes(from));
      const b = blocks.find((x) => x.textContent?.includes(to));
      if (!a || !b) throw new Error("no block");
      const r = document.createRange();
      if (part) {
        const t = document.createTreeWalker(a, NodeFilter.SHOW_TEXT).nextNode();
        if (!t) throw new Error("no text");
        r.setStart(t, part[0]);
        r.setEnd(t, part[1]);
      } else {
        r.setStart(a, 0);
        r.setEnd(b, b.childNodes.length);
      }
      const s = getSelection();
      s?.removeAllRanges();
      s?.addRange(r);
    },
    { from, to, part },
  );

// One theme and one size: the flow is the same at every one (#2711).
const scheme = "light";
const width = 1280;
test.describe(`${scheme} ${width}`, () => {
  test.use({ colorScheme: scheme, viewport: { width, height: 900 } });

  test(
    "(a) page-level comments: post with an @-mention, pick an ask, no pins",
    { tag: "@smoke" },
    async ({ page }, info) => {
      await open(page, info, "&asks=1");
      // The list opens from the title bar (a column, or a sheet on a phone).
      await page.getByRole("button", { name: /^Comments/ }).click();
      const box = composer(page);
      await expect(box).toBeVisible();
      // A doc has no pins.
      await expect(page.getByRole("button", { name: /^Pin/ })).toHaveCount(0);
      await watchPendingComments(page);
      const committed = page.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          r.url().endsWith(`/api/v1/artifacts/${LANDING}/comments`),
      );
      const posted = page.waitForRequest(
        (r: Request) =>
          r.method() === "POST" &&
          r.url().endsWith(`/api/v1/artifacts/${LANDING}/comments`),
      );
      await box.click();
      await page.keyboard.type("Please check this @Cla");
      await page.getByRole("option", { name: /Claude Code/ }).click();
      await page.keyboard.type("thanks");
      await page.getByRole("button", { name: "Comment", exact: true }).click();
      const body = (await posted).postDataJSON();
      expect(body).toMatchObject({
        anchor: { kind: "note" },
        mentions: [{ key: "agent:claude-code" }],
      });
      expect(body.body).toContain("@Claude Code");
      await committedComment(page, await committed);
      await expect(page.getByText(/Please check this/).first()).toBeVisible();
      // An ask for me: pick B.
      const picked = page.waitForRequest(
        (r: Request) => r.method() !== "GET" && /\/comments\//.test(r.url()),
      );
      await page.getByRole("button", { name: /Compact hero/ }).click();
      await picked;
      await expect(page.getByRole("button", { name: "Change" })).toBeVisible();
      await shot(page, info, `doc-comments-${scheme}-${width}.png`);
      await axe(page);
    },
  );

  test("(b) Comment on a selection: live text anchor with Yjs RelativePosition (#2535)", async ({
    page,
  }, info) => {
    await open(page, info, "");
    // Part of one line: "landing page".
    await select(page, "We ship", "We ship", [16, 28]);
    const button = page.locator(".oa-doc-selcomment").getByRole("button", {
      name: "Comment",
    });
    await expect(button).toBeVisible();
    await shot(page, info, `doc-comment-selection-${scheme}-${width}.png`);
    await button.click();
    // Draft anchor highlights inline in the doc.
    await expect(page.locator(".oa-doc-anchor-draft")).toContainText(
      "landing page",
    );
    const box = page.getByRole("textbox", { name: "Add a comment" });
    await expect(box).toBeVisible();
    await box.fill("Is this the right name?");
    await shot(page, info, `doc-comment-quoted-${scheme}-${width}.png`);
    await watchPendingComments(page);
    const committed = page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        r.url().endsWith(`/api/v1/artifacts/${LANDING}/comments`),
    );
    const posted = page.waitForRequest(
      (r: Request) =>
        r.method() === "POST" &&
        r.url().endsWith(`/api/v1/artifacts/${LANDING}/comments`),
    );
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    const payload = (await posted).postDataJSON();
    expect(payload).toMatchObject({
      anchor: {
        kind: "text",
        exact: "landing page",
        yjs: {
          from: expect.any(String),
          to: expect.any(String),
        },
      },
      body: "Is this the right name?",
    });
    await committedComment(page, await committed);
    await axe(page);
  });
});

// #6174: clicking an inline Ask highlight or chip in a Doc when Comments is
// closed opens the Comments sidebar/sheet directly to that Ask thread and
// never renders a floating .oa-doc-ask-popover (desktop & 390px, light & dark,
// hosted & self-hosted).
for (const hosted of [false, true] as const) {
  for (const width of [1280, 390] as const) {
    for (const colorScheme of ["light", "dark"] as const) {
      const mode = hosted ? "hosted" : "self-hosted";
      test.describe(`#6174 inline Ask click (${mode}, ${width}px, ${colorScheme})`, () => {
        test.use({
          colorScheme,
          viewport: { width, height: 844 },
          hasTouch: width === 390,
        });

        test("opens Comments sidebar directly to the Ask thread with zero floating ask popover", async ({
          page,
        }, info) => {
          // Anchor the mock Ask thread ("Which layout do we ship?") to "landing page"
          // in the live doc while keeping MSW's real answer mutation intact.
          await page.addInitScript((artifactId) => {
            const origFetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const res = await origFetch(input, init);
              const url =
                typeof input === "string"
                  ? input
                  : input instanceof URL
                    ? input.href
                    : input.url;
              const method = (
                init?.method ??
                (input instanceof Request ? input.method : "GET")
              ).toUpperCase();
              if (
                method === "GET" &&
                url.includes(`/api/v1/artifacts/${artifactId}/comments`)
              ) {
                const clone = res.clone();
                try {
                  const data = (await clone.json()) as {
                    threads?: Array<{
                      anchor?: Record<string, unknown>;
                      comments?: Array<{ ask?: { question?: string } }>;
                    }>;
                  };
                  const askTarget = data.threads?.find((t) =>
                    t.comments?.some(
                      (c) => c.ask?.question === "Which layout do we ship?",
                    ),
                  );
                  const regularTarget = data.threads?.find(
                    (t) => t !== askTarget && t.comments?.every((c) => !c.ask),
                  );
                  if (askTarget) {
                    askTarget.anchor = {
                      kind: "text",
                      version: 2,
                      exact: "landing page",
                      prefix: "",
                      suffix: "",
                    };
                  }
                  if (regularTarget) {
                    regularTarget.anchor = {
                      kind: "text",
                      version: 2,
                      exact: "rollout",
                      prefix: "",
                      suffix: "",
                    };
                  }
                  if (askTarget || regularTarget) {
                    return new Response(JSON.stringify(data), {
                      status: res.status,
                      statusText: res.statusText,
                      headers: res.headers,
                    });
                  }
                } catch {
                  // Fall through to original response if non-JSON.
                }
              }
              return res;
            };
          }, LANDING);

          await open(page, info, `&asks=1${hosted ? "&hosted=1" : ""}`);

          const regularHighlight = page.locator(
            ".oa-doc-anchor:not(.oa-doc-anchor-ask)",
          );
          const askHighlight = page.locator(".oa-doc-anchor-ask");
          const askChip = page.locator(".oa-doc-ask-chip");
          await expect(regularHighlight).toBeVisible();
          await expect(askHighlight).toBeVisible();
          await expect(askChip).toBeVisible();

          const commentsSurface = page
            .getByRole("tabpanel", { name: /^Comments/ })
            .or(page.getByRole("complementary", { name: "Comments" }))
            .or(page.getByRole("dialog", { name: "Comments" }));
          await expect(commentsSurface).toHaveCount(0);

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

          // Open regular comment highlight first, then verify open-thread switching
          // on desktop (or modal sheet backdrop dismissal parity on 390px phone).
          await regularHighlight.click();
          await expect(commentsSurface).toBeVisible();
          await expect(
            commentsSurface.getByRole("button", {
              name: "Show in page: rollout",
              pressed: true,
            }),
          ).toBeVisible();
          if (width === 1280) {
            await askHighlight.click();
            await expect(page.locator(".oa-doc-ask-popover")).toHaveCount(0);
            await expect(
              page.getByRole("dialog", { name: "Inline ask" }),
            ).toHaveCount(0);
            await expect(
              commentsSurface.getByRole("button", {
                name: "Show in page: landing page",
                pressed: true,
              }),
            ).toBeVisible();
            await regularHighlight.click();
            await expect(
              commentsSurface.getByRole("button", {
                name: "Show in page: rollout",
                pressed: true,
              }),
            ).toBeVisible();
            await askChip.click();
            await expect(page.locator(".oa-doc-ask-popover")).toHaveCount(0);
            await expect(
              commentsSurface.getByRole("button", {
                name: "Show in page: landing page",
                pressed: true,
              }),
            ).toBeVisible();
            await closeComments();
          } else {
            const backdrop = page.locator("[data-sheet-backdrop]");
            await expect(backdrop).toBeVisible();
            await backdrop.click({ position: { x: 16, y: 16 } });
            await expect(commentsSurface).toHaveCount(0);
          }

          // 1. Clicking the inline Ask highlight opens Comments directly to the Ask thread.
          await askHighlight.click();
          await expect(page.locator(".oa-doc-ask-popover")).toHaveCount(0);
          await expect(
            page.getByRole("dialog", { name: "Inline ask" }),
          ).toHaveCount(0);
          await expect(commentsSurface).toBeVisible();
          await expect(
            commentsSurface.getByRole("button", {
              name: "Show in page: landing page",
              pressed: true,
            }),
          ).toBeVisible();
          await expect(commentsSurface).toContainText(
            "Which layout do we ship?",
          );
          await expect(
            commentsSurface.getByRole("button", { name: /Compact hero/ }),
          ).toBeVisible();

          // 2. Immediately closing Comments and clicking the amber Ask chip MUST
          // reopen Comments without waiting (regression for #6174 / PR #6178 R2:
          // first-party Doc clicks must not hit the iframe bridge's 5/sec gate).
          await closeComments();
          await askChip.click();
          await expect(page.locator(".oa-doc-ask-popover")).toHaveCount(0);
          await expect(
            page.getByRole("dialog", { name: "Inline ask" }),
          ).toHaveCount(0);
          await expect(commentsSurface).toBeVisible();
          await expect(
            commentsSurface.getByRole("button", {
              name: "Show in page: landing page",
              pressed: true,
            }),
          ).toBeVisible();
          await expect(commentsSurface).toContainText(
            "Which layout do we ship?",
          );
          await shot(
            page,
            info,
            `doc-ask-sidebar-${mode}-${width}-${colorScheme}.png`,
          );

          // 3. Answering the Ask inside the Comments sidebar continues to work.
          await commentsSurface
            .getByRole("button", { name: /Compact hero/ })
            .click();
          await commentsSurface
            .getByRole("button", { name: "Send now" })
            .click();
          await expect(
            commentsSurface.getByRole("button", { name: "Change" }),
          ).toBeVisible();
        });
      });
    }
  }
}
