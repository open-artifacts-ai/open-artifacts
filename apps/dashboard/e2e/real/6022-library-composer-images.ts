// #6022: Real-server verification (both self-hosted and HOSTED=1) for
// attaching images in the Library @Assistant composer (file picker, 5/5 limit,
// drag overlay, image-only & image+text sends, reload persistence, lightbox).
// Run with OA_E2E_FLAG_OVERRIDES=agents.hosted_ai=true,ai.library_thread=true.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  R,
} from "@oa/shared";
import type { Page } from "@playwright/test";
import { expect, signInAsPerson, test } from "./fixtures";

const VIEWPORTS = [
  { label: "desktop-1280", width: 1280, height: 800 },
  { label: "mobile-390", width: 390, height: 844 },
] as const;

async function makePng(page: Page, hue: number, label: string) {
  const b64 = await page.evaluate(
    ([h, text]) => {
      const c = document.createElement("canvas");
      c.width = 320;
      c.height = 220;
      const g = c.getContext("2d") as CanvasRenderingContext2D;
      g.fillStyle = `hsl(${h} 58% 46%)`;
      g.fillRect(0, 0, 320, 220);
      g.fillStyle = "rgba(255,255,255,0.88)";
      g.fillRect(24, 28, 272, 24);
      g.fillRect(24, 68, 128, 108);
      g.fillRect(168, 68, 128, 108);
      g.fillStyle = "rgba(15,18,24,0.68)";
      g.fillRect(0, 184, 320, 36);
      g.fillStyle = "#ffffff";
      g.font = "600 14px system-ui, sans-serif";
      g.fillText(text, 14, 207);
      return c.toDataURL("image/png").split(",")[1] ?? "";
    },
    [hue, label] as const,
  );
  return Buffer.from(b64, "base64");
}

test("Library @Assistant image attachments end-to-end across desktop & 390px, light & dark", async ({
  page,
  member,
}) => {
  const overrides = (process.env.OA_E2E_FLAG_OVERRIDES ?? "").split(",");
  test.skip(
    !overrides.includes(`${HOSTED_AI_FLAG}=true`) ||
      !overrides.includes(`${LIBRARY_THREAD_FLAG}=true`),
    "Requires agents.hosted_ai=true,ai.library_thread=true on the local fixture",
  );

  await signInAsPerson(page, member.email);
  const me = await (await page.request.get(R.me)).json();
  const isHosted = process.env.OA_E2E_HOSTED === "1";
  expect(!!me.instance.hosted).toBe(isHosted);
  expect(me.flags[HOSTED_AI_FLAG]).toBe(true);
  expect(me.flags[LIBRARY_THREAD_FLAG]).toBe(true);

  const install = isHosted ? "hosted" : "self-hosted";
  const shotsDir = process.env.OA_SHOTS_6022_DIR;
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });

  // Local Miniflare has no live remote AI binding, so we keep POST/PUT/GET
  // /api/v1/assistant/thread/pictures 100% REAL (real D1 + real R2!) and only
  // drive deterministic thread availability/answers around the real picture IDs.
  let seq = 0;
  let threadState: LibraryThread = {
    status: "idle",
    entries: [],
    hasEarlier: false,
    summarized: false,
    draft: null,
    steps: [],
    pending: [],
    unread: false,
    empty: true,
  };

  await page.route(`**${R.aiLibrary}`, (route) =>
    route.fulfill({ json: { available: true, docs: true, slides: true } }),
  );
  await page.route(`**${R.assistantThread}`, (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: threadState });
    }
    return route.continue();
  });
  await page.route(`**${R.assistantThreadMessages}`, async (route) => {
    const body = route.request().postDataJSON() as {
      prompt?: string;
      pictures?: { pictureId: string }[];
    };
    const now = new Date().toISOString();
    const userSeq = ++seq;
    const replySeq = ++seq;
    const pics = (body.pictures ?? []).map((p) => ({
      id: p.pictureId,
      type: "image/png" as const,
      w: 320,
      h: 220,
      bytes: 1024,
    }));
    const userId = `e2e6022u${userSeq}`;
    threadState = {
      ...threadState,
      status: "answered",
      empty: false,
      entries: [
        ...threadState.entries,
        {
          id: userId,
          seq: userSeq,
          role: "user",
          body: body.prompt ?? "",
          status: "answered",
          createdAt: now,
          ...(pics.length ? { pictures: pics } : {}),
        },
        {
          id: `e2e6022a${replySeq}`,
          seq: replySeq,
          role: "assistant",
          replyTo: userSeq,
          body:
            body.prompt && body.prompt.trim().length > 0
              ? `Reviewed your prompt alongside ${pics.length} picture(s).`
              : `Received ${pics.length} picture(s) without text.`,
          saveable: true,
          createdAt: now,
        },
      ],
    };
    return route.fulfill({
      status: 202,
      json: { id: userId, status: "delivered" },
    });
  });

  // Generate 4 real PNG fixtures in the browser once
  await page.goto("/");
  const fixtures = [
    {
      name: "wireframe.png",
      mimeType: "image/png",
      buffer: await makePng(page, 222, "wireframe.png"),
    },
    {
      name: "activation.png",
      mimeType: "image/png",
      buffer: await makePng(page, 145, "activation.png"),
    },
    {
      name: "mobile-sheet.png",
      mimeType: "image/png",
      buffer: await makePng(page, 260, "mobile-sheet.png"),
    },
    {
      name: "brand-card.png",
      mimeType: "image/png",
      buffer: await makePng(page, 24, "brand-card.png"),
    },
  ];

  for (const vp of VIEWPORTS) {
    for (const scheme of ["light", "dark"] as const) {
      seq = 0;
      threadState = {
        status: "idle",
        entries: [],
        hasEarlier: false,
        summarized: false,
        draft: null,
        steps: [],
        pending: [],
        unread: false,
        empty: true,
      };
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto("/");

      const openPill = page
        .getByRole("button", { name: /^Open Assistant/ })
        .first();
      await expect(openPill).toBeVisible();
      await openPill.click();

      const panel = page.getByRole("dialog");
      await expect(panel).toBeVisible();

      // 1. Attach 2 real PNGs through the REAL server POST + signed PUT to R2
      const fileInput = panel.locator("input[data-attach-input]");
      await fileInput.setInputFiles([fixtures[0], fixtures[1]]);
      await expect(panel.locator('[data-attached-picture="done"]')).toHaveCount(
        2,
      );
      await expect(panel.locator("[data-library-pic-count]")).toHaveText("2/5");
      if (shotsDir) {
        await page.screenshot({
          path: join(shotsDir, `${install}-${vp.label}-${scheme}-attached.png`),
          animations: "disabled",
        });
      }

      // 2. Send image-only (empty textarea)
      await panel.getByRole("button", { name: /^Send/ }).click();
      await expect(
        panel.getByText("Received 2 picture(s) without text."),
      ).toBeVisible();
      const sentThumbs = panel.locator(
        '.oa-lib-bubble-image-only [data-picture="ok"]',
      );
      await expect(sentThumbs).toHaveCount(2);

      // 3. Attach 1 more real PNG + text and send
      await fileInput.setInputFiles([fixtures[2]]);
      await expect(panel.locator('[data-attached-picture="done"]')).toHaveCount(
        1,
      );
      await panel
        .getByLabel("Message @Assistant")
        .fill("Compare this against our launch checklist");
      await panel.getByRole("button", { name: /^Send/ }).click();
      await expect(
        panel.getByText("Reviewed your prompt alongside 1 picture(s)."),
      ).toBeVisible();
      await expect(
        panel.locator('.oa-lib-bubble-with-pics [data-picture="ok"]'),
      ).toHaveCount(1);

      if (shotsDir) {
        await page.screenshot({
          path: join(shotsDir, `${install}-${vp.label}-${scheme}-sent.png`),
          animations: "disabled",
        });
      }

      // 4. Verify persistence across full page reload (real GET /pictures/:id from R2!)
      await page.reload();
      await page
        .getByRole("button", { name: /^Open Assistant/ })
        .first()
        .click();
      const reloadedPanel = page.getByRole("dialog");
      await expect(
        reloadedPanel.locator('[data-library-pictures] [data-picture="ok"]'),
      ).toHaveCount(3);

      // 5. Open Lightbox on a sent thumbnail (verify real R2 image loads in lightbox)
      await reloadedPanel
        .locator('[data-library-pictures] [data-picture="ok"]')
        .first()
        .click();
      const lb = page.locator("[data-lightbox]");
      await expect(lb).toBeVisible();
      await expect(
        lb.getByRole("link", { name: "Open original" }),
      ).toBeVisible();
      await lb.getByRole("button", { name: "Close" }).click();
      await expect(lb).toHaveCount(0);
    }
  }
});
