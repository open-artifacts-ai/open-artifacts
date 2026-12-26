// #6025: Library @Assistant persistent thread always shows an optimistic
// pending/working indicator on send, supports Stop via AbortController,
// and transitions hung/stalled sends to a clear stuck/error state with Retry.
import { expect, type Page, test } from "@playwright/test";

const FLAG_ON = "flags=agents.hosted_ai,ai.library_thread,slides.enabled";
const INSTALLS = [
  ["self-hosted", ""],
  ["hosted", "&hosted=solo"],
] as const;
const VIEWPORTS = [
  { label: "desktop-1280", width: 1280, height: 800, hasTouch: false },
  { label: "mobile-390", width: 390, height: 844, hasTouch: true },
] as const;

const pill = (page: Page) =>
  page.getByRole("button", { name: /^Open Assistant/ }).first();
const dialog = (page: Page) => page.getByRole("dialog");

for (const [install, q] of INSTALLS) {
  for (const vp of VIEWPORTS) {
    for (const scheme of ["light", "dark"] as const) {
      test(`pending indicator, Stop, and hung-send timeout -> Retry (${install}, ${vp.label}, ${scheme})`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.emulateMedia({ colorScheme: scheme });
        await page.clock.install();

        await page.goto(`/?${FLAG_ON}${q}`);
        await pill(page).click();
        const panel = dialog(page);
        await expect(panel).toBeVisible();

        // Intercept POST /messages after MSW initializes so we drive pending, Stop abort, and timeout deterministically.
        await page.evaluate(() => {
          const origFetch = window.fetch.bind(window);
          const win = window as unknown as {
            __oa6025Mode?: "hang" | "pass";
            __oa6025Posts?: number;
            __oa6025Aborts?: number;
          };
          win.__oa6025Mode = "hang";
          win.__oa6025Posts = 0;
          win.__oa6025Aborts = 0;
          window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.href
                  : input.url;
            const method = (
              init?.method ?? (input instanceof Request ? input.method : "GET")
            ).toUpperCase();
            if (
              method === "POST" &&
              url.includes("/api/v1/assistant/thread/messages")
            ) {
              win.__oa6025Posts = (win.__oa6025Posts ?? 0) + 1;
              if (win.__oa6025Mode === "hang") {
                return new Promise<Response>((_resolve, reject) => {
                  const sig = init?.signal;
                  if (sig?.aborted) {
                    win.__oa6025Aborts = (win.__oa6025Aborts ?? 0) + 1;
                    reject(new DOMException("Aborted", "AbortError"));
                    return;
                  }
                  sig?.addEventListener(
                    "abort",
                    () => {
                      win.__oa6025Aborts = (win.__oa6025Aborts ?? 0) + 1;
                      reject(new DOMException("Aborted", "AbortError"));
                    },
                    { once: true },
                  );
                });
              }
            }
            return origFetch(input, init);
          };
        });

        const input = panel.getByLabel("Message @Assistant");
        await input.fill("Compare launch reviews");
        await panel.getByRole("button", { name: /^Send/ }).click();

        // 1. Immediately renders optimistic bubble + explicit working indicator + Stop button.
        await expect(panel.getByText("Compare launch reviews")).toBeVisible();
        const status = panel.getByRole("status");
        await expect(status).toContainText("Working on it…");
        await expect(status.locator(".oa-lib-spin")).toBeVisible();
        const stopBtn = panel.getByRole("button", { name: "Stop" });
        await expect(stopBtn).toBeVisible();

        // 2. Clicking Stop aborts the in-flight send cleanly and offers Try again.
        await stopBtn.click();
        await expect(
          panel.getByText("Stopped. Nothing was saved."),
        ).toBeVisible();
        await expect(panel.getByRole("status")).toHaveCount(0);
        await expect(panel.getByRole("button", { name: "Stop" })).toHaveCount(
          0,
        );
        const abortsAfterStop = await page.evaluate(
          () =>
            (window as unknown as { __oa6025Aborts?: number }).__oa6025Aborts ??
            0,
        );
        expect(abortsAfterStop).toBe(1);

        // 3. Click Try again (still hung) -> working indicator returns -> fast-forward past 20s timeout.
        await panel.getByRole("button", { name: "Try again" }).click();
        await expect(panel.getByRole("status")).toContainText("Working on it…");

        await page.clock.fastForward(21_000);
        const alert = panel.getByRole("alert");
        await expect(alert).toBeVisible();
        await expect(alert).toContainText("Taking too long to send");
        await expect(alert).toBeInViewport({ ratio: 1 });
        const retryBtn = alert.getByRole("button", { name: "Retry" });
        await expect(retryBtn).toBeVisible();
        await expect(retryBtn).toBeInViewport({ ratio: 1 });
        await expect(panel.getByRole("status")).toHaveCount(0);

        const abortsAfterTimeout = await page.evaluate(
          () =>
            (window as unknown as { __oa6025Aborts?: number }).__oa6025Aborts ??
            0,
        );
        expect(abortsAfterTimeout).toBe(2);

        // 4. Unblock POST and click Retry -> completes with answer.
        await page.evaluate(() => {
          (
            window as unknown as { __oa6025Mode?: "hang" | "pass" }
          ).__oa6025Mode = "pass";
        });
        await retryBtn.click();
        await expect(
          panel.getByText("This is a sample answer for the mock."),
        ).toBeVisible();
        await expect(panel.getByRole("alert")).toHaveCount(0);
      });
    }
  }
}
