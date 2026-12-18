import { createHandlers } from "@oa/shared/mocks";
import { expect, type Page, test } from "@playwright/test";
import { getResponse } from "msw";
import { startRoom, stopRoom } from "./room";

const pref = "oa.desktop.autoOpen";
const artifactId = "Cd5fGhJkLm6nPqRs";
const viewer = `/a/${artifactId}`;
const flags = "flags=desktop.app,viewer.top_nav_v2,folders.enabled";
const enabled = `${viewer}?mock=foryou&${flags}&q=a%26b#focus`;
const ios =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";

// P56 subscribes to workspace state even in a viewer without a sidebar.
function installDesktopBridge() {
  if (window !== window.top) return;
  Object.defineProperty(window, "oaDesktop", {
    value: {
      isDesktop: true,
      getDesktopSidebarState: async () => ({
        folders: [],
        liveAgentCount: 0,
        connectedAppCount: 0,
      }),
      subscribeDesktopSidebarState: () => () => {},
    },
  });
  window.dispatchEvent(new Event("oa-desktop-ready"));
}

async function capture(
  page: Page,
  opts: { auto?: boolean; native?: boolean } = {},
) {
  if (opts.native) await page.addInitScript(installDesktopBridge);
  await page.addInitScript(
    ({ pref, opts }) => {
      if (window !== window.top) return;
      if (opts.auto && localStorage.getItem(pref) === null)
        localStorage.setItem(pref, "true");
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (this.protocol === "open-artifacts:") {
          const attempts = JSON.parse(
            sessionStorage.getItem("launches") ?? "[]",
          );
          sessionStorage.setItem(
            "launches",
            JSON.stringify([...attempts, this.href]),
          );
        } else click.call(this);
      };
    },
    { pref, opts },
  );
}
const launches = (page: Page) =>
  page.evaluate(() => JSON.parse(sessionStorage.getItem("launches") ?? "[]"));
const link = (page: Page) =>
  `open-artifacts://open?url=${encodeURIComponent(page.url())}`;
const openApp = (page: Page) =>
  page.getByRole("button", { name: "Open in app", exact: true });
const stay = (page: Page) =>
  page.getByRole("button", { name: "Continue in browser" });
const toggle = (page: Page) =>
  page.getByRole("switch", { name: /Always open Open Artifacts/ });
async function noOverflow(page: Page) {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    ),
  ).toBe(0);
}

async function checkLegacyHeader(page: Page, folderName: string) {
  const bar = page.locator(".oa-vt");
  const rename = bar.locator("[data-rename-title]");
  const folder = bar.getByRole("button", {
    name: `Folder: ${folderName}`,
    exact: true,
  });
  await expect(folder).toHaveCSS("width", "38px");
  await expect(rename).toBeVisible();
  await expect(openApp(page)).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  expect(
    await rename.evaluate((el) => el.getBoundingClientRect().width),
  ).toBeGreaterThanOrEqual(80);
  const controls = bar.locator(
    "button:visible, a:visible, [data-for-you-bell] :visible",
  );
  const edges = await controls.evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect().right),
  );
  expect(Math.max(...edges)).toBeLessThanOrEqual(390);
}

for (const variant of ["flag off", "Desktop", "signed out"]) {
  test(`does not launch or show a control when ${variant}`, async ({
    page,
  }) => {
    await capture(page, { auto: true, native: variant === "Desktop" });
    const url =
      variant === "flag off"
        ? `${viewer}?flags=viewer.top_nav_v2`
        : variant === "signed out"
          ? `/a/Fg8jKmNpQr9sTuVw?mock=signed-out&${flags}`
          : enabled;
    await page.goto(url);
    if (variant === "signed out")
      await expect(
        page.getByRole("link", { name: "Log in" }).first(),
      ).toBeVisible();
    else await expect(page.locator("[data-topnav-bar2]")).toBeVisible();
    await expect(openApp(page)).toHaveCount(0);
    expect(await launches(page)).toEqual([]);
  });
}

test("manual, retry after four visible seconds, Escape, preference and immediate continue", async ({
  page,
}) => {
  await capture(page);
  await page.clock.install();
  await page.goto(enabled);
  await openApp(page).click();
  const url = link(page);
  expect(await launches(page)).toEqual([url]);
  await expect(stay(page)).toBeFocused();
  await expect(toggle(page)).not.toBeChecked();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      value: true,
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.fastForward(5000);
  await expect(page.getByText("Opening in Open Artifacts...")).toBeVisible();
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.fastForward(4000);
  await expect(page.getByText("Still here?")).toBeVisible();
  expect(await launches(page)).toEqual([url]);
  await page.getByText("Try opening again").click();
  await expect(page.getByText("Opening in Open Artifacts...")).toBeVisible();
  expect(await launches(page)).toEqual([url, url]);
  await toggle(page).click();
  await page.keyboard.press("Escape");
  await expect(openApp(page)).toBeFocused();
  expect(await launches(page)).toEqual([url, url]);
  await page.reload();
  await expect(stay(page)).toBeVisible();
  expect(await launches(page)).toEqual([url, url, url]);
  await stay(page).click();
  await expect(openApp(page)).toBeVisible();
  expect(await launches(page)).toHaveLength(3);
  expect(await page.evaluate((key) => localStorage.getItem(key), pref)).toBe(
    "true",
  );
});

test("Settings persists across reload and preview launches once on SPA navigation, with a way to turn it off", async ({
  page,
}) => {
  await capture(page);
  await page.goto(`/settings/profile?${flags}`);
  await page.getByRole("link", { name: "Preferences" }).click();
  await toggle(page).click();
  await page.goto(`/settings/preferences?${flags}`);
  await expect(toggle(page)).toBeChecked();
  expect(await launches(page)).toEqual([]);
  await page.getByText("Preview next link").click();
  await expect(stay(page)).toBeVisible();
  expect(await launches(page)).toEqual([link(page)]);
  await page.getByText("Turn off auto-open").click();
  await expect(openApp(page)).toBeVisible();
  await page.goto(`/inbox?${flags}`);
  await expect(openApp(page)).toBeVisible();
  expect(await launches(page)).toHaveLength(1);
});

for (const path of [
  "/folders/FldQ4Launch00001",
  "/f/FldQ4Launch00001",
  "/@maya/forecast",
  "/inbox",
]) {
  test(`auto-open preserves ${path}`, async ({ page }) => {
    await capture(page, { auto: true });
    await page.goto(`${path}?${flags}#destination`);
    await expect(stay(page)).toBeVisible();
    expect(await launches(page)).toEqual([link(page)]);
    await noOverflow(page);
    if (!path.startsWith("/@")) {
      await stay(page).click();
      await expect(openApp(page)).toBeVisible();
      if (path !== "/inbox")
        await expect(
          page.getByRole("heading", { name: "Q4 Launch" }),
        ).toBeVisible();
      expect(await launches(page)).toHaveLength(1);
    }
  });
}

test.describe("self-hosted Safari", () => {
  test.use({
    userAgent: ios,
    hasTouch: true,
    viewport: { width: 390, height: 844 },
  });
  test("landscape keeps the manual pill and never launches automatically", async ({
    page,
  }) => {
    await capture(page, { auto: true });
    await page.setViewportSize({ width: 932, height: 430 });
    await page.goto(enabled);
    await expect(openApp(page)).toHaveCSS("height", "30px");
    await noOverflow(page);
    expect(await launches(page)).toEqual([]);
    await openApp(page).tap();
    await expect(stay(page)).toBeVisible();
    await expect(toggle(page)).toHaveCount(0);
    expect(await launches(page)).toEqual([link(page)]);
  });
  for (const theme of ["light", "dark"] as const) {
    for (const doc of [true, false]) {
      test(`legacy header at 390px with ${doc ? "live Doc" : "long folder and bell"}, ${theme}`, async ({
        page,
      }, info) => {
        await page.emulateMedia({ colorScheme: theme });
        await capture(page);
        const folder = doc
          ? "Q4 Launch"
          : "International launch planning and finance";
        if (!doc) {
          await page.addInitScript(
            ({ artifactId, folder }) => {
              const original = window.fetch.bind(window);
              window.fetch = async (...args) => {
                const res = await original(...args);
                const input = args[0];
                const url = new URL(
                  input instanceof Request ? input.url : input,
                  location.href,
                );
                if (
                  url.pathname !== `/api/v1/artifacts/${artifactId}` ||
                  !res.ok
                )
                  return res;
                const artifact = await res.json();
                artifact.folder.name = folder;
                return Response.json(artifact);
              };
            },
            { artifactId, folder },
          );
        }
        const room = doc ? await startRoom(info, page, []) : undefined;
        try {
          await page.goto(
            `${viewer}?mock=${doc ? "doc" : "foryou"}&flags=desktop.app,viewer.top_nav_v2=false,folders.enabled,docs.suggesting_and_ask_bar`,
          );
          if (doc) {
            await expect(page.locator(".ProseMirror")).toBeVisible();
            const mode = page.getByRole("button", {
              name: "Document mode: Editing",
            });
            await expect(mode).toBeVisible();
            await expect(
              page.locator(".oa-vt").getByRole("button", { name: /^Comments/ }),
            ).toBeVisible();
            expect(
              await mode.evaluate((el) => el.getBoundingClientRect().top),
            ).toBeGreaterThanOrEqual(
              await openApp(page).evaluate(
                (el) => el.getBoundingClientRect().bottom,
              ),
            );
          } else
            await expect(
              page.locator("[data-for-you-bell]:visible"),
            ).toBeVisible();
          await checkLegacyHeader(page, folder);
          await noOverflow(page);
          if (process.env.OA_HANDOFF_SHOTS)
            await page.locator(".oa-vt").screenshot({
              path: `${process.env.OA_HANDOFF_SHOTS}/${theme}-${doc ? "doc" : "longfolder"}.png`,
              animations: "disabled",
            });
          await page.locator("[data-rename-title]").tap();
          await expect(page.locator(".oa-vt-input")).toBeFocused();
        } finally {
          await stopRoom(room);
        }
      });
    }
    for (const v2 of [true, false]) {
      test(`manual only at 390px, ${theme}, v2 ${v2}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme });
        await capture(page, { auto: true });
        await page.goto(
          v2
            ? enabled
            : enabled.replace("viewer.top_nav_v2", "viewer.top_nav_v2=0"),
        );
        await expect(openApp(page)).toBeVisible();
        await expect(openApp(page)).toHaveCSS("height", "30px");
        await expect(page.locator("[data-for-you-bell]:visible")).toBeVisible();
        if (!v2) await checkLegacyHeader(page, "Q4 Launch");
        expect(await launches(page)).toEqual([]);
        await noOverflow(page);
        await openApp(page).tap();
        await expect(stay(page)).toBeVisible();
        await expect(toggle(page)).toHaveCount(0);
        expect(await launches(page)).toEqual([link(page)]);
        await noOverflow(page);
        await stay(page).tap();
        await expect(openApp(page)).toBeVisible();
      });
    }
  }
});

test("failed storage write leaves auto-open enabled and Continue still works", async ({
  page,
}) => {
  await capture(page, { auto: true });
  await page.addInitScript(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "oa.desktop.autoOpen" && value === "false")
        throw new DOMException("Blocked", "QuotaExceededError");
      return write.call(this, key, value);
    };
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(enabled);
  await page.getByText("Turn off auto-open").click();
  await expect(page.getByRole("alert")).toHaveText(
    /Couldn’t save this preference/,
  );
  await expect(toggle(page)).toBeChecked();
  await noOverflow(page);
  await stay(page).click();
  await expect(openApp(page)).toBeVisible();
  expect(await launches(page)).toHaveLength(1);
});

test("a bridge arriving before session resolution suppresses both auto-open and the action", async ({
  page,
}) => {
  await capture(page, { auto: true });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const me = page.waitForRequest("**/api/v1/me");
  const handlers = createHandlers({ flags: { "desktop.app": true } });
  await page.route("**/auth/providers", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    if (new URL(req.url()).pathname === "/api/v1/me") await gate;
    const response = await getResponse(
      handlers,
      new Request(req.url(), {
        method: req.method(),
        headers: { Authorization: "Bearer mock" },
        body: req.postData() ?? undefined,
      }),
    );
    await route.fulfill({
      status: response?.status ?? 404,
      contentType: response?.headers.get("content-type") ?? "application/json",
      body: (await response?.text()) ?? "",
    });
  });
  await page.goto(`${viewer}?mock=off`);
  await me;
  await expect(page.locator(".oa-viewer").getByLabel("Loading")).toBeVisible();
  await expect(openApp(page)).toHaveCount(0);
  expect(await launches(page)).toEqual([]);
  await page.evaluate(installDesktopBridge);
  release();
  await expect(
    page.getByRole("heading", { name: "Landing page" }).first(),
  ).toBeVisible();
  await expect(openApp(page)).toHaveCount(0);
  expect(await launches(page)).toEqual([]);
});
