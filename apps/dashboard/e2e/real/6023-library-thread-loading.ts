// #6023: Library @Assistant background loading, explicit loading skeleton,
// cached reload hydration, empty-confirmed state, and error + Retry recovery
// against the real server + local D1 (both self-hosted and HOSTED=1).
// Run with OA_E2E_FLAG_OVERRIDES=agents.hosted_ai=true,ai.library_thread=true.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AUTH, HOSTED_AI_FLAG, LIBRARY_THREAD_FLAG, R } from "@oa/shared";
import type { Page } from "@playwright/test";
import { APP, expect, freshEmail, test, withLocalD1 } from "./fixtures";

const flagOverrides = (process.env.OA_E2E_FLAG_OVERRIDES ?? "").split(",");
const threadFlagsOn =
  flagOverrides.includes(`${HOSTED_AI_FLAG}=true`) &&
  flagOverrides.includes(`${LIBRARY_THREAD_FLAG}=true`);
const mode = process.env.OA_E2E_HOSTED === "1" ? "hosted" : "self-hosted";
const shotsDir = process.env.OA_6023_SHOTS_DIR;

const pill = (page: Page) =>
  page.getByRole("button", { name: /^Open Assistant/ }).first();
const dialog = (page: Page) => page.getByRole("dialog");

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function seedThread(userId: string) {
  const now = Date.now();
  withLocalD1((db) => {
    db.prepare("delete from assistant_thread_sends where user_id = ?").run(
      userId,
    );
    db.prepare("delete from assistant_thread_messages where user_id = ?").run(
      userId,
    );
    db.prepare("delete from assistant_threads where user_id = ?").run(userId);
    db.prepare(
      "insert into assistant_threads (user_id, updated_at) values (?, ?)",
    ).run(userId, now);
    db.prepare(
      `insert into assistant_thread_messages
        (user_id, seq, id, author, body, status, meta_json, created_at)
       values (?, 1, 'e2eMsg6023User01', 'user', 'Where did we land on Q4 launch dates?', 'answered', null, ?)`,
    ).run(userId, now - 60_000);
    db.prepare(
      `insert into assistant_thread_messages
        (user_id, seq, id, author, body, status, meta_json, created_at)
       values (?, 2, 'e2eMsg6023Asst02', 'assistant', 'Launch is set for January 12 with shared folders and updated pricing.', null, ?, ?)`,
    ).run(userId, JSON.stringify({ replyTo: 1 }), now - 30_000);
  });
}

function clearThread(userId: string) {
  withLocalD1((db) => {
    db.prepare("delete from assistant_thread_sends where user_id = ?").run(
      userId,
    );
    db.prepare("delete from assistant_thread_messages where user_id = ?").run(
      userId,
    );
    db.prepare("delete from assistant_threads where user_id = ?").run(userId);
  });
}

async function maybeShot(page: Page, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({
    path: join(shotsDir, `${mode}-${name}.png`),
    animations: "disabled",
  });
}

test("never fetches /api/v1/assistant/thread when ai.library_thread is off", async ({
  page,
  member: _member,
}) => {
  test.skip(threadFlagsOn, "Only runs when ai.library_thread is off");
  let threadCalls = 0;
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === R.assistantThread) threadCalls += 1;
  });
  await page.goto("/");
  await expect(page.getByRole("heading").first()).toBeVisible();
  expect(threadCalls).toBe(0);
});

test("loads Library @Assistant thread in background with explicit loading, cached reload, empty-confirmed, and error + Retry states (#6023)", async ({
  page,
}) => {
  test.skip(
    !threadFlagsOn,
    "Requires OA_E2E_FLAG_OVERRIDES=agents.hosted_ai=true,ai.library_thread=true",
  );
  // Obtain an interactive dev session (?fresh=1) since /api/v1/assistant/thread
  // requires interactiveSession() (browser login, never PAT/non-interactive).
  const email = freshEmail("lib6023");
  const q = new URLSearchParams({
    email,
    role: "member",
    fresh: "1",
    next: "/",
  });
  const loginRes = await page.request.get(`${APP}${AUTH.devLogin}?${q}`, {
    maxRedirects: 0,
  });
  expect(loginRes.status(), await loginRes.text()).toBe(302);
  const nameRes = await page.request.patch(`${APP}${R.me}`, {
    headers: { "X-OA-Request": "1" },
    data: { displayName: "Ada Lovelace" },
  });
  expect(nameRes.status(), await nameRes.text()).toBe(200);
  const me = await (await page.request.get(R.me)).json();
  const userId: string = me.user.id;
  expect(!!me.instance.hosted).toBe(process.env.OA_E2E_HOSTED === "1");
  expect(me.flags[HOSTED_AI_FLAG]).toBe(true);
  expect(me.flags[LIBRARY_THREAD_FLAG]).toBe(true);

  // Local wrangler dev omits Workers AI binding; enable availability so the real
  // panel mounts while /api/v1/assistant/thread hits the real Worker + D1.
  await page.route(`**${R.aiLibrary}`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ available: true, docs: true, slides: true }),
    }),
  );

  let holdGate: ReturnType<typeof deferred> | null = null;
  let failLoad = false;
  await page.route(`**${R.assistantThread}`, async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    if (failLoad) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "ai_unavailable", message: "Temporarily unavailable" },
        }),
      });
      return;
    }
    if (holdGate) {
      const gate = holdGate;
      holdGate = null;
      await gate.promise;
    }
    await route.continue();
  });

  const matrix = [
    { label: "desktop-1280", viewport: { width: 1280, height: 800 } },
    { label: "mobile-390", viewport: { width: 390, height: 844 } },
  ] as const;

  for (const { label, viewport } of matrix) {
    for (const scheme of ["light", "dark"] as const) {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: scheme });

      // 1. Seed real D1 thread & clear browser cache -> loading state (never empty!).
      seedThread(userId);
      await page.goto("/");
      await page.evaluate(() => localStorage.clear());

      const loadGate = deferred();
      holdGate = loadGate;
      await page.reload();
      await pill(page).click();
      const panel = dialog(page);
      await expect(panel).toBeVisible();
      await expect(panel.getByText("Loading conversation…")).toBeVisible();
      await expect(panel.locator(".oa-lib-skel")).toBeVisible();
      await expect(panel.getByText("What changed recently?")).toHaveCount(0);
      const loadingBox = await panel.boundingBox();
      expect(loadingBox?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect(
        (loadingBox?.x ?? 0) + (loadingBox?.width ?? 9999),
      ).toBeLessThanOrEqual(viewport.width + 0.5);
      await maybeShot(page, `${label}-${scheme}-loading`);

      // 2. Release gate -> real D1 thread renders populated & writes cache.
      loadGate.resolve();
      await expect(
        panel.getByText("Where did we land on Q4 launch dates?"),
      ).toBeVisible();
      await expect(
        panel.getByText(
          "Launch is set for January 12 with shared folders and updated pricing.",
        ),
      ).toBeVisible();
      await expect(panel.getByText("Loading conversation…")).toHaveCount(0);
      await maybeShot(page, `${label}-${scheme}-populated`);

      // 3. Reload with cache warm while background refresh is held -> instant paint!
      const refreshGate = deferred();
      holdGate = refreshGate;
      await page.reload();
      await pill(page).click();
      await expect(
        panel.getByText("Where did we land on Q4 launch dates?"),
      ).toBeVisible();
      await expect(panel.getByText("Loading conversation…")).toHaveCount(0);
      await expect(panel.getByText("What changed recently?")).toHaveCount(0);
      refreshGate.resolve();
      await expect(
        panel.getByText(
          "Launch is set for January 12 with shared folders and updated pricing.",
        ),
      ).toBeVisible();

      // 4. Error + Retry state (never empty!) -> Retry recovers from real D1.
      await page.evaluate(() => localStorage.clear());
      failLoad = true;
      await page.reload();
      await pill(page).click();
      await expect(panel.getByRole("alert")).toContainText(
        "Couldn’t load your conversation. Nothing is lost.",
      );
      await expect(panel.getByText("What changed recently?")).toHaveCount(0);
      await maybeShot(page, `${label}-${scheme}-error`);
      failLoad = false;
      await panel.getByRole("button", { name: "Retry" }).click();
      await expect(
        panel.getByText("Where did we land on Q4 launch dates?"),
      ).toBeVisible();

      // 5. Empty-confirmed state: loading while in flight, suggestions only after server confirms empty.
      clearThread(userId);
      await page.evaluate(() => localStorage.clear());
      const emptyGate = deferred();
      holdGate = emptyGate;
      await page.reload();
      await pill(page).click();
      await expect(panel.getByText("Loading conversation…")).toBeVisible();
      await expect(panel.getByText("What changed recently?")).toHaveCount(0);
      emptyGate.resolve();
      await expect(panel.getByText("What changed recently?")).toBeVisible();
      await expect(panel.getByText("Loading conversation…")).toHaveCount(0);
      await maybeShot(page, `${label}-${scheme}-empty`);
    }
  }
});
