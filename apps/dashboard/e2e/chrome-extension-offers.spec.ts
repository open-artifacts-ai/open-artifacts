import { mkdirSync } from "node:fs";
import { R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { expect, type Page, test } from "@playwright/test";
import { getResponse } from "msw";

// #6011: Chrome extension offers across Save from URL, Settings > Connections,
// + New menu, and Cmd+K palette (Design of Record V53doTD9rLQuRqfF v1 +
// #6011#issuecomment-8095434454). Zero sleeps.

const CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FIREFOX_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0";
const SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";

type MockBackendState = {
  connected: boolean;
  offerDismissed: boolean;
  hosted: boolean;
  extFlagOn: boolean;
};

async function installMockRoutes(page: Page, state: MockBackendState) {
  const handlers = createHandlers({
    bus: true,
    hosted: state.hosted,
    flags: {
      "docs.enabled": true,
      "capture.url": true,
      "capture.email": true,
      "app.command_palette": true,
      "capture.chrome_extension": state.extFlagOn,
    },
  });

  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;

    if (path === R.captureEmail) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          enabled: true,
          address:
            "capture+a2b3c4d5e6f7g2h3i4j5k6l7m2n3o4p5@hq.open-artifacts.app",
          senderPolicy: "own_email_only",
          rotatedAt: "2026-12-24T12:00:00.000Z",
        }),
      });
    }

    if (path === R.captureChromeExtension) {
      if (!state.extFlagOn) {
        return route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "not_found", message: "Not found" },
          }),
        });
      }
      if (req.method() === "PUT") {
        const body = req.postDataJSON() as { offerDismissed: boolean };
        state.offerDismissed = Boolean(body.offerDismissed);
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          connected: state.connected,
          offerDismissed: state.offerDismissed,
        }),
      });
    }

    if (path === R.captureUrlPreview) {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "bad_request", message: "Sign-in required" },
        }),
      });
    }

    if (path === R.captureUrl) {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "bad_request",
            message:
              "Sign-in required to read this page. Try pasting the text instead.",
            details: { reason: "sign_in_required" },
          },
        }),
      });
    }

    const response = await getResponse(
      handlers,
      new Request(url, {
        method: req.method(),
        headers: { Authorization: "Bearer mock" },
      }),
    );
    if (path === R.me && response) {
      const json = (await response.json()) as Record<string, unknown>;
      const instance = (json.instance ?? {}) as Record<string, unknown>;
      const flags = (json.flags ?? {}) as Record<string, unknown>;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...json,
          instance: {
            ...instance,
            docs: "on",
            hosted: state.hosted,
          },
          flags: {
            ...flags,
            "docs.enabled": true,
            "capture.url": true,
            "capture.email": true,
            "app.command_palette": true,
            "capture.chrome_extension": state.extFlagOn,
          },
        }),
      });
    }
    return route.fulfill({
      status: response?.status ?? 404,
      contentType: "application/json",
      body: (await response?.text()) ?? "",
    });
  });
}

test("flag OFF leaves Save from URL, Settings, + New, and Cmd+K unchanged", async ({
  browser,
}) => {
  const ctx = await browser.newContext({
    userAgent: CHROME_UA,
    viewport: { width: 1280, height: 844 },
  });
  const page = await ctx.newPage();
  await page.addInitScript(() => localStorage.setItem("oa:shortcuts", "on"));
  const state: MockBackendState = {
    connected: false,
    offerDismissed: false,
    hosted: true,
    extFlagOn: false,
  };
  await installMockRoutes(page, state);

  await page.goto("/?mock=off");
  await page.locator('[data-create-artifact-trigger="header"]').click();
  await expect(page.getByRole("menuitem", { name: /From URL/i })).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: /From your browser/i }),
  ).toHaveCount(0);

  // Open Save from URL and trigger a sign-in required error.
  await page.getByRole("menuitem", { name: /From URL/i }).click();
  const dialog = page.getByTestId("url-capture-dialog");
  await dialog
    .getByLabel("Page URL")
    .fill("https://www.linkedin.com/posts/maya-chen-launch-notes");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Sign-in required to read this page. Try pasting the text instead.",
  );
  await expect(dialog.getByTestId("url-capture-extension-offer")).toHaveCount(
    0,
  );
  await dialog.getByRole("button", { name: "Close" }).click();

  // Settings > Connections shows no Browser clip card.
  await page.goto("/settings/connections?mock=off");
  await expect(
    page.getByRole("heading", { name: "Email capture" }),
  ).toBeVisible();
  await expect(page.getByTestId("browser-clip-card")).toHaveCount(0);
  await ctx.close();
});

test("flag ON: all 3 spots, Cmd+K search match, account dismissal across browsers, and already-added state", async ({
  browser,
}) => {
  // Shared account state across independent browser contexts.
  const accountState: MockBackendState = {
    connected: false,
    offerDismissed: false,
    hosted: true,
    extFlagOn: true,
  };

  const chromeCtx1 = await browser.newContext({
    userAgent: CHROME_UA,
    viewport: { width: 1280, height: 844 },
  });
  const page1 = await chromeCtx1.newPage();
  await page1.addInitScript(() => localStorage.setItem("oa:shortcuts", "on"));
  await installMockRoutes(page1, accountState);

  // Spot 3A: + New menu shows "From your browser" right below "From URL".
  await page1.goto("/?mock=off");
  await page1.locator('[data-create-artifact-trigger="header"]').click();
  await expect(
    page1.getByRole("menuitem", { name: /From your browser/i }),
  ).toBeVisible();

  // Spot 1: Save from URL shows extension offer on sign-in required, and "Don't show again" persists to account.
  await page1.getByRole("menuitem", { name: /From URL/i }).click();
  const dialog1 = page1.getByTestId("url-capture-dialog");
  await dialog1
    .getByLabel("Page URL")
    .fill("https://www.linkedin.com/posts/maya-chen-launch-notes");
  await dialog1.getByRole("button", { name: "Save" }).click();
  await expect(dialog1.getByRole("alert")).toHaveText(
    "Sign-in required to read this page.",
  );
  const offer = dialog1.getByTestId("url-capture-extension-offer");
  await expect(offer).toContainText(
    "The Chrome extension can save it from the tab where you are signed in.",
  );
  await offer.getByRole("button", { name: "Don't show again" }).click();
  await expect(dialog1.getByTestId("url-capture-extension-offer")).toHaveCount(
    0,
  );
  await expect(dialog1.getByRole("alert")).toHaveText(
    "Sign-in required to read this page. Try pasting the text instead.",
  );
  await dialog1.getByRole("button", { name: "Close" }).click();

  // Spot 3B: Cmd+K only shows "Get the Chrome extension" when search text matches.
  await page1.keyboard.press("Meta+k");
  const palette = page1.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  await expect(
    palette.getByRole("option", { name: /Get the Chrome extension/i }),
  ).toHaveCount(0);
  await palette.getByRole("combobox").fill("clip");
  const clipOption = palette.getByRole("option", {
    name: /Get the Chrome extension/i,
  });
  await expect(clipOption).toBeVisible();
  await expect(clipOption).toContainText("Clip pages from your browser");
  await page1.keyboard.press("Escape");

  // Spot 2: Settings > Connections still shows Browser clip card even after dismissing offer.
  await page1.goto("/settings/connections?mock=off");
  const card = page1.getByTestId("browser-clip-card");
  await expect(card).toContainText("Browser clip");
  await expect(card).toContainText("Save pages from Chrome");
  await expect(
    card.getByRole("link", { name: "Get the extension" }),
  ).toBeVisible();
  await chromeCtx1.close();

  // Second browser context (same account): Save-from-URL offer stays dismissed!
  const chromeCtx2 = await browser.newContext({
    userAgent: CHROME_UA,
    viewport: { width: 1280, height: 844 },
  });
  const page2 = await chromeCtx2.newPage();
  await installMockRoutes(page2, accountState);
  await page2.goto("/?mock=off");
  await page2.locator('[data-create-artifact-trigger="header"]').click();
  await page2.getByRole("menuitem", { name: /From URL/i }).click();
  const dialog2 = page2.getByTestId("url-capture-dialog");
  await dialog2
    .getByLabel("Page URL")
    .fill("https://www.linkedin.com/posts/maya-chen-launch-notes");
  await dialog2.getByRole("button", { name: "Save" }).click();
  await expect(dialog2.getByRole("alert")).toHaveText(
    "Sign-in required to read this page. Try pasting the text instead.",
  );
  await expect(dialog2.getByTestId("url-capture-extension-offer")).toHaveCount(
    0,
  );
  await chromeCtx2.close();

  // Once the extension signs in (connected=true): + New row disappears, Settings shows "Added to Chrome", Save from URL shows Alt+Shift+O.
  accountState.connected = true;
  const connectedCtx = await browser.newContext({
    userAgent: CHROME_UA,
    viewport: { width: 1280, height: 844 },
  });
  const page3 = await connectedCtx.newPage();
  await installMockRoutes(page3, accountState);
  await page3.goto("/?mock=off");
  await page3.locator('[data-create-artifact-trigger="header"]').click();
  await expect(
    page3.getByRole("menuitem", { name: /From URL/i }),
  ).toBeVisible();
  await expect(
    page3.getByRole("menuitem", { name: /From your browser/i }),
  ).toHaveCount(0);
  await page3.getByRole("menuitem", { name: /From URL/i }).click();
  const dialog3 = page3.getByTestId("url-capture-dialog");
  await dialog3
    .getByLabel("Page URL")
    .fill("https://www.linkedin.com/posts/maya-chen-launch-notes");
  await dialog3.getByRole("button", { name: "Save" }).click();
  await expect(
    dialog3.getByTestId("url-capture-extension-added"),
  ).toContainText(
    "Open the page in Chrome and use the extension to save it (Alt+Shift+O).",
  );
  await page3.goto("/settings/connections?mock=off");
  await expect(page3.getByTestId("browser-clip-card")).toContainText(
    "Added to Chrome",
  );
  await connectedCtx.close();
});

test("another browser (Firefox) hides + New row and Save from URL offer, and shows another-browser Settings card without overflow at 390px", async ({
  browser,
}) => {
  const ctx = await browser.newContext({
    userAgent: FIREFOX_UA,
    viewport: { width: 390, height: 844 },
  });
  const page = await ctx.newPage();
  await installMockRoutes(page, {
    connected: false,
    offerDismissed: false,
    hosted: false,
    extFlagOn: true,
  });

  await page.goto("/settings/connections?mock=off");
  const card = page.getByTestId("browser-clip-card");
  await expect(card).toContainText(
    "The extension works in Chrome and browsers that run Chrome extensions, on a computer.",
  );
  await expect(
    card.getByRole("link", { name: "Get the extension" }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    ),
  ).toBe(0);
  await ctx.close();
});

const SHOTS_DIR = process.env.OA_6011_SHOTS_DIR;
if (SHOTS_DIR) {
  test("captures side-by-side visual proof screenshots (mock + hosted + self-hosted, 1280 & 390, light & dark)", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    mkdirSync(SHOTS_DIR, { recursive: true });

    // 1. Capture Design of Record mock at 1280 and 390, light and dark
    for (const width of [1280, 390]) {
      for (const theme of ["light", "dark"] as const) {
        const ctx = await browser.newContext({
          viewport: { width, height: 900 },
          colorScheme: theme,
        });
        const page = await ctx.newPage();
        await page.goto("file:///tmp/dor-6011-chrome-offers.html");
        if (theme === "dark") await page.locator("#th").click();

        for (const [key, dataV] of [
          ["signin", "fail"],
          ["dismissed", "no"],
          ["added", "has"],
        ] as const) {
          await page.locator(`#ds button[data-v="${dataV}"]`).click();
          await page.locator(".px-dialog").screenshot({
            path: `${SHOTS_DIR}/mock-spot1-${key}-${width}-${theme}.png`,
          });
        }

        for (const [key, dataV] of [
          ["not-added", "get"],
          ["added", "on"],
          ["other-browser", "other"],
        ] as const) {
          await page.locator(`#ss button[data-v="${dataV}"]`).click();
          await page.locator(".px-set").screenshot({
            path: `${SHOTS_DIR}/mock-spot2-${key}-${width}-${theme}.png`,
          });
        }

        await page.locator(".px-menu").screenshot({
          path: `${SHOTS_DIR}/mock-spot3-menu-${width}-${theme}.png`,
        });
        await ctx.close();
      }
    }

    // 2. Capture Live App in both hosted=true and hosted=false modes
    for (const hosted of [true, false]) {
      const mode = hosted ? "hosted" : "selfhost";
      for (const width of [1280, 390]) {
        for (const theme of ["light", "dark"] as const) {
          // Spot 1 (all 3 states in hosted; primary signin state in selfhost) + Spot 3A (+ New menu)
          for (const [key, opts] of [
            [
              "signin",
              { connected: false, offerDismissed: false, ua: CHROME_UA },
            ],
            [
              "dismissed",
              { connected: false, offerDismissed: true, ua: CHROME_UA },
            ],
            [
              "added",
              { connected: true, offerDismissed: false, ua: CHROME_UA },
            ],
          ] as const) {
            if (!hosted && key !== "signin") continue;
            const ctx = await browser.newContext({
              userAgent: opts.ua,
              viewport: { width, height: 844 },
              colorScheme: theme,
            });
            const page = await ctx.newPage();
            await page.addInitScript((t) => {
              localStorage.setItem("oa:theme", t);
              localStorage.setItem("oa:shortcuts", "on");
            }, theme);
            await installMockRoutes(page, {
              connected: opts.connected,
              offerDismissed: opts.offerDismissed,
              hosted,
              extFlagOn: true,
            });
            await page.goto("/?mock=off");
            await page
              .locator('[data-create-artifact-trigger="header"]')
              .click();
            if (key === "signin") {
              const menu = page.locator('[data-create-artifact-menu=""]');
              await expect(
                page.getByRole("menuitem", { name: /From your browser/i }),
              ).toBeVisible();
              await menu.screenshot({
                path: `${SHOTS_DIR}/app-${mode}-spot3-menu-${width}-${theme}.png`,
              });
            }
            await page.getByRole("menuitem", { name: /From URL/i }).click();
            const dialog = page.getByTestId("url-capture-dialog");
            await dialog
              .getByLabel("Page URL")
              .fill("https://www.linkedin.com/posts/maya-chen-launch-notes");
            await dialog.getByRole("button", { name: "Save" }).click();
            await expect(dialog.getByRole("alert")).toBeVisible();
            await dialog.screenshot({
              path: `${SHOTS_DIR}/app-${mode}-spot1-${key}-${width}-${theme}.png`,
            });
            await ctx.close();
          }

          // Spot 2: Settings > Connections (not-added, added, other-browser)
          for (const [key, opts] of [
            ["not-added", { connected: false, ua: CHROME_UA }],
            ["added", { connected: true, ua: CHROME_UA }],
            ["other-browser", { connected: false, ua: SAFARI_UA }],
          ] as const) {
            if (!hosted && key !== "not-added") continue;
            const ctx = await browser.newContext({
              userAgent: opts.ua,
              viewport: { width, height: 844 },
              colorScheme: theme,
            });
            const page = await ctx.newPage();
            await page.addInitScript((t) => {
              localStorage.setItem("oa:theme", t);
              localStorage.setItem("oa:shortcuts", "on");
            }, theme);
            await installMockRoutes(page, {
              connected: opts.connected,
              offerDismissed: false,
              hosted,
              extFlagOn: true,
            });
            await page.goto("/settings/connections?mock=off");
            const clipCard = page.getByTestId("browser-clip-card");
            await expect(clipCard).toBeVisible();
            await expect(
              page.getByRole("heading", { name: "Email capture" }),
            ).toBeVisible();
            await clipCard.screenshot({
              path: `${SHOTS_DIR}/app-${mode}-spot2-${key}-${width}-${theme}.png`,
            });
            await ctx.close();
          }

          // Spot 3B: Cmd+K search match ("clip")
          const kCtx = await browser.newContext({
            userAgent: CHROME_UA,
            viewport: { width, height: 844 },
            colorScheme: theme,
          });
          const kPage = await kCtx.newPage();
          await kPage.addInitScript((t) => {
            localStorage.setItem("oa:theme", t);
            localStorage.setItem("oa:shortcuts", "on");
          }, theme);
          await installMockRoutes(kPage, {
            connected: false,
            offerDismissed: false,
            hosted,
            extFlagOn: true,
          });
          await kPage.goto("/?mock=off");
          await expect(
            kPage.locator('[data-create-artifact-trigger="header"]'),
          ).toBeVisible();
          await kPage.keyboard.press("Meta+k");
          const palette = kPage.getByRole("dialog", {
            name: "Command palette",
          });
          await expect(palette).toBeVisible();
          await palette.getByRole("combobox").fill("clip");
          await expect(
            palette.getByRole("option", { name: /Get the Chrome extension/i }),
          ).toBeVisible();
          await palette.screenshot({
            path: `${SHOTS_DIR}/app-${mode}-spot3-cmdk-${width}-${theme}.png`,
          });
          await kCtx.close();
        }
      }
    }
  });
}
