// #6217: Visual & interactive Playwright verification of inline connector
// Connect / Reconnect recovery prompts in LibraryThreadAssistant (desktop + 390px,
// light + dark, self-hosted + hosted) alongside the existing page-thread prompt.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";

const FLAG_ON =
  "flags=agents.hosted_ai,ai.library_thread,ai.connectors,slides.enabled";
const INSTALLS = [
  ["self-hosted", ""],
  ["hosted", "&hosted=team"],
] as const;
const shotsDir = process.env.OA_6217_SHOTS_DIR;

const pill = (page: Page) =>
  page.getByRole("button", { name: /^Open Assistant/ }).first();
const dialog = (page: Page) => page.getByRole("dialog");

async function setTheme(page: Page, theme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: theme });
  await page.evaluate((t) => {
    document.documentElement.setAttribute("data-theme", t);
  }, theme);
}

async function maybeShot(page: Page, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(shotsDir, `${name}.png`),
    animations: "disabled",
  });
}

for (const [install, q] of INSTALLS) {
  test.describe(`Library inline connector reconnect prompt (${install})`, () => {
    test("renders expired Reconnect and unconnected Connect prompts across 1280px and 390px light/dark and posts OAuth start", async ({
      page,
    }) => {
      for (const [vpName, viewport] of [
        ["1280", { width: 1280, height: 820 }],
        ["390", { width: 390, height: 800 }],
      ] as const) {
        await page.setViewportSize(viewport);
        for (const theme of ["light", "dark"] as const) {
          await page.goto(`/?${FLAG_ON}${q}&thread=connector-reconnect`);
          await setTheme(page, theme);
          await pill(page).click();
          const panel = dialog(page);
          await expect(panel).toBeVisible();

          const reconnectBtn = panel.getByRole("button", {
            name: "Reconnect Gmail",
          });
          const connectBtn = panel.getByRole("button", {
            name: "Connect Sentry",
          });
          const longName =
            "Acme Enterprise Production Operations Analytics & Incident Management Connectors";
          const longBtn = panel.getByRole("button", {
            name: `Reconnect ${longName}`,
          });
          const openLink = panel.getByRole("link", {
            name: "Open Connectors",
          });

          await expect(reconnectBtn).toBeVisible();
          await expect(connectBtn).toBeVisible();
          await expect(longBtn).toBeVisible();
          await expect(openLink).toBeVisible();

          // Button height stays under the 36px mobile guardrail and 80-char names truncate inside the panel width.
          const box = await reconnectBtn.boundingBox();
          expect(box?.height).toBeLessThan(36);
          const longBox = await longBtn.boundingBox();
          const panelBox = await panel.boundingBox();
          expect(longBox?.height).toBeLessThan(36);
          expect(longBox?.width ?? 0).toBeLessThanOrEqual(
            (panelBox?.width ?? 0) - 20,
          );
          const truncated = await longBtn.locator("span").evaluate((el) => ({
            overflow: getComputedStyle(el).overflow,
            textOverflow: getComputedStyle(el).textOverflow,
            scrollW: el.scrollWidth,
            clientW: el.clientWidth,
          }));
          expect(truncated.overflow).toBe("hidden");
          expect(truncated.textOverflow).toBe("ellipsis");
          if (vpName === "390") {
            expect(truncated.scrollW).toBeGreaterThan(truncated.clientW);
          }

          await maybeShot(page, `${install}-library-${vpName}-${theme}`);
        }
      }

      // Click Reconnect Gmail and verify exact OAuth start POST payload.
      await page.addInitScript(() => {
        const origFetch = window.fetch.bind(window);
        (
          window as unknown as { __oa6217OauthPosts?: unknown[] }
        ).__oa6217OauthPosts = [];
        window.fetch = async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.includes("/api/v1/ai/connectors/oauth/start")) {
            const raw =
              typeof init?.body === "string"
                ? init.body
                : input instanceof Request
                  ? await input.clone().text()
                  : "{}";
            (
              window as unknown as { __oa6217OauthPosts: unknown[] }
            ).__oa6217OauthPosts.push(JSON.parse(raw || "{}"));
            return new Response(
              JSON.stringify({
                error: { code: "internal", message: "test intercept" },
              }),
              {
                status: 500,
                headers: { "content-type": "application/json" },
              },
            );
          }
          return origFetch(input, init);
        };
      });

      await page.setViewportSize({ width: 1280, height: 820 });
      await page.goto(`/?${FLAG_ON}${q}&thread=connector-reconnect`);
      await setTheme(page, "light");
      await pill(page).click();
      const panel = dialog(page);
      await panel.getByRole("button", { name: "Reconnect Gmail" }).click();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { __oa6217OauthPosts?: unknown[] })
                .__oa6217OauthPosts?.length ?? 0,
          ),
        )
        .toBeGreaterThanOrEqual(1);
      const posts = await page.evaluate(
        () =>
          (
            window as unknown as {
              __oa6217OauthPosts: Array<Record<string, unknown>>;
            }
          ).__oa6217OauthPosts,
      );
      expect(posts[0]).toMatchObject({
        connectorId: "conn-gmail-6217",
      });
      expect(String(posts[0].returnTo)).toMatch(/^\//);
    });
  });
}

test("page-thread ConnectorRecovery baseline shots match Library prompt styling (1280px and 390px, light/dark)", async ({
  page,
}) => {
  const pageId = "Cd5fGhJkLm6nPqRs";
  await page.addInitScript((id) => {
    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const res = await origFetch(input, init);
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      if (
        res.ok &&
        method.toUpperCase() === "GET" &&
        url.includes(`/api/v1/artifacts/${id}/comments`)
      ) {
        const data = (await res.clone().json()) as {
          threads?: Array<{
            comments?: Array<Record<string, unknown>>;
          }>;
        };
        const firstComment = data.threads?.[0]?.comments?.[0];
        if (firstComment) {
          firstComment.body =
            "Your Gmail connection expired. Click Reconnect Gmail below and try again.";
          firstComment.author = {
            ...((firstComment.author as Record<string, unknown>) ?? {}),
            kind: "agent",
            name: "Assistant",
            hosted: true,
          };
          firstComment.connectorPrompt = {
            kind: "expired",
            connectorName: "Gmail",
            connectorId: "conn-gmail-6217",
            presetId: "gmail",
          };
        }
        return new Response(JSON.stringify(data), {
          status: res.status,
          headers: res.headers,
        });
      }
      return res;
    };
  }, pageId);

  for (const [vpName, viewport] of [
    ["1280", { width: 1280, height: 820 }],
    ["390", { width: 390, height: 800 }],
  ] as const) {
    await page.setViewportSize(viewport);
    for (const theme of ["light", "dark"] as const) {
      await page.goto(`/a/${pageId}?${FLAG_ON}`);
      await setTheme(page, theme);
      await page.getByRole("button", { name: /^Comments/ }).click();
      const reconnectBtn = page.getByRole("button", {
        name: "Reconnect Gmail",
      });
      await expect(reconnectBtn).toBeVisible();
      await maybeShot(page, `page-thread-${vpName}-${theme}`);
    }
  }
});
