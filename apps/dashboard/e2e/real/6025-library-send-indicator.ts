// #6025: Real-server verification (both self-hosted and HOSTED=1) for the
// Library @Assistant pending/working indicator, Stop, and timeout -> Retry escape hatch.
// Run with OA_E2E_FLAG_OVERRIDES=agents.hosted_ai=true,ai.library_thread=true.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  R,
} from "@oa/shared";
import { expect, test } from "./fixtures";

const VIEWPORTS = [
  { label: "desktop-1280", width: 1280, height: 800 },
  { label: "mobile-390", width: 390, height: 844 },
] as const;

const emptyThread = (): LibraryThread => ({
  status: "idle",
  entries: [],
  hasEarlier: false,
  summarized: false,
  draft: null,
  steps: [],
  pending: [],
  unread: false,
  empty: true,
});

test("Library @Assistant pending/working indicator, Stop, and timeout Retry across desktop & 390px, light & dark", async ({
  page,
  member: _member,
}) => {
  const overrides = (process.env.OA_E2E_FLAG_OVERRIDES ?? "").split(",");
  test.skip(
    !overrides.includes(`${HOSTED_AI_FLAG}=true`) ||
      !overrides.includes(`${LIBRARY_THREAD_FLAG}=true`),
    "Requires agents.hosted_ai=true,ai.library_thread=true on the local fixture",
  );

  const me = await (await page.request.get(R.me)).json();
  const isHosted = process.env.OA_E2E_HOSTED === "1";
  expect(!!me.instance.hosted).toBe(isHosted);
  expect(me.flags[HOSTED_AI_FLAG]).toBe(true);
  expect(me.flags[LIBRARY_THREAD_FLAG]).toBe(true);

  const install = isHosted ? "hosted" : "self-hosted";
  const shotsDir = process.env.OA_SHOTS_6025_DIR;
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });

  // Local Miniflare has no live remote AI binding; expose availability and drive
  // deterministic send states on the real built dashboard & real authenticated session.
  let currentThread: LibraryThread = emptyThread();
  let mode: "hang" | "answer" = "hang";

  await page.route(`**${R.aiLibrary}`, (route) =>
    route.fulfill({
      json: { available: true, docs: true, slides: true },
    }),
  );
  await page.route(`**${R.assistantThread}`, (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: currentThread });
    }
    return route.continue();
  });
  await page.route(`**${R.assistantThreadMessages}`, (route) => {
    if (mode === "answer") {
      const now = new Date().toISOString();
      currentThread = {
        status: "answered",
        entries: [
          {
            id: "realEntry6025001",
            seq: 1,
            role: "user",
            body: "Summarize the launch checklist",
            status: "answered",
            createdAt: now,
          },
          {
            id: "realReply6025002",
            seq: 2,
            role: "assistant",
            replyTo: 1,
            body: "All release checks are complete.",
            saveable: true,
            createdAt: now,
          },
        ],
        hasEarlier: false,
        summarized: false,
        draft: null,
        steps: [],
        pending: [],
        unread: false,
        empty: false,
      };
      return route.fulfill({
        status: 202,
        json: { id: "realEntry6025001", status: "delivered" },
      });
    }
    // Keep POST pending until client aborts via Stop or timeout.
    return new Promise<void>(() => {});
  });

  await page.clock.install();

  for (const vp of VIEWPORTS) {
    for (const scheme of ["light", "dark"] as const) {
      currentThread = emptyThread();
      mode = "hang";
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
      const input = panel.getByLabel("Message @Assistant");
      await input.fill("Summarize the launch checklist");
      await panel.getByRole("button", { name: /^Send/ }).click();

      // 1. Pending/working state immediately visible before server responds.
      await expect(
        panel.getByText("Summarize the launch checklist"),
      ).toBeVisible();
      await expect(panel.getByRole("status")).toContainText("Working on it…");
      await expect(panel.locator(".oa-lib-steps .oa-lib-spin")).toBeVisible();
      const stopBtn = panel.getByRole("button", { name: "Stop" });
      await expect(stopBtn).toBeVisible();
      if (shotsDir) {
        await page.screenshot({
          path: join(shotsDir, `${install}-${vp.label}-${scheme}-working.png`),
          animations: "disabled",
        });
      }

      // 2. Stop aborts cleanly and shows Stopped + Try again.
      await stopBtn.click();
      await expect(
        panel.getByText("Stopped. Nothing was saved."),
      ).toBeVisible();
      await expect(
        panel.getByRole("button", { name: "Try again" }),
      ).toBeVisible();
      if (shotsDir) {
        await page.screenshot({
          path: join(shotsDir, `${install}-${vp.label}-${scheme}-stopped.png`),
          animations: "disabled",
        });
      }

      // 3. Try again + fast-forward past 20s timeout -> stuck/error state with Retry.
      await panel.getByRole("button", { name: "Try again" }).click();
      await expect(panel.getByRole("status")).toContainText("Working on it…");
      await page.clock.fastForward(21_000);
      const alert = panel.getByRole("alert");
      await expect(alert).toBeVisible();
      await expect(alert).toContainText("Taking too long to send");
      await expect(alert).toBeInViewport({ ratio: 1 });
      const retryBtn = alert.getByRole("button", { name: "Retry" });
      await expect(retryBtn).toBeInViewport({ ratio: 1 });
      if (shotsDir) {
        await page.screenshot({
          path: join(
            shotsDir,
            `${install}-${vp.label}-${scheme}-timeout-retry.png`,
          ),
          animations: "disabled",
        });
      }

      // 4. Retry succeeds cleanly.
      mode = "answer";
      await retryBtn.click();
      await expect(
        panel.getByText("All release checks are complete."),
      ).toBeVisible();
      await expect(panel.getByRole("alert")).toHaveCount(0);
    }
  }
});
