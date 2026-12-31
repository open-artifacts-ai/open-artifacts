import { createHandlers, fixtures } from "@oa/shared/mocks";
import { expect, type Page, test } from "@playwright/test";
import { getResponse } from "msw";

const pref = "oa.desktop.autoOpen";
const artifactId = "Cd5fGhJkLm6nPqRs";
const viewer = `/a/${artifactId}`;
const flags = "folders=1&flags=desktop.app";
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
const dialogToggle = (page: Page) =>
  page.getByRole("switch", {
    name: /Always open Open Artifacts links in the Desktop app/,
  });
const prefToggle = (page: Page) =>
  page.getByRole("switch", { name: /Always open links in Desktop app/ });
async function noOverflow(page: Page) {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    ),
  ).toBe(0);
}

for (const variant of ["flag off", "Desktop", "signed out"]) {
  test(`does not launch or show a control when ${variant}`, async ({
    page,
  }) => {
    await capture(page, { auto: true, native: variant === "Desktop" });
    const url =
      variant === "flag off"
        ? viewer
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
  await expect(dialogToggle(page)).not.toBeChecked();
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
  await dialogToggle(page).click();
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

test("Settings persists across reload, auto-opens on next link, and can be turned off", async ({
  page,
}) => {
  await capture(page);
  await page.goto(`/settings/profile?${flags}`);
  await page.getByRole("link", { name: "Preferences" }).click();
  await expect(
    page.getByText("Choose how Open Artifacts links behave in this browser."),
  ).toBeVisible();
  await prefToggle(page).click();
  await expect(
    page.getByText("Auto-open enabled for this browser."),
  ).toBeVisible();
  await page.goto(`/settings/preferences?${flags}`);
  await expect(prefToggle(page)).toBeChecked();
  expect(await launches(page)).toEqual([]);
  await page.getByRole("link", { name: "Inbox" }).click();
  await expect(stay(page)).toBeVisible();
  expect(await launches(page)).toEqual([link(page)]);
  await page.getByText("Turn off auto-open").click();
  await expect(openApp(page)).toBeVisible();
  await page.goto(`/inbox?${flags}`);
  await expect(openApp(page)).toBeVisible();
  expect(await launches(page)).toHaveLength(1);
});

test("auto-handoff falls back cleanly to browser after 4s and does not loop on reload", async ({
  page,
}) => {
  await capture(page, { auto: true });
  await page.clock.install();
  await page.goto(enabled);
  const url = link(page);
  await expect(stay(page)).toBeVisible();
  expect(await launches(page)).toEqual([url]);
  await page.clock.fastForward(4000);
  await expect(stay(page)).toHaveCount(0);
  await expect(openApp(page)).toBeVisible();
  await page.reload();
  await expect(openApp(page)).toBeVisible();
  expect(await launches(page)).toEqual([url]);
});

test("?web=1 bypasses automatic handoff while keeping manual Open in app", async ({
  page,
}) => {
  await capture(page, { auto: true });
  await page.goto(`${viewer}?mock=foryou&${flags}&web=1#focus`);
  await expect(openApp(page)).toBeVisible();
  expect(await launches(page)).toEqual([]);
});

test("auto-handoff resumes 4s fallback after blur -> focus and stays in browser on reload", async ({
  page,
}) => {
  await capture(page, { auto: true });
  await page.clock.install();
  await page.goto(enabled);
  const url = link(page);
  await expect(stay(page)).toBeVisible();
  expect(await launches(page)).toEqual([url]);

  // Simulate OS protocol prompt stealing focus, then user canceling and returning focus.
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.clock.fastForward(5000);
  await expect(stay(page)).toBeVisible();

  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.clock.fastForward(5000);
  await expect(stay(page)).toHaveCount(0);
  await expect(openApp(page)).toBeVisible();

  // Reloading does not loop.
  await page.reload();
  await expect(openApp(page)).toBeVisible();
  expect(await launches(page)).toEqual([url]);
});

test("abandoned /sign-in -> Back honors Continue in browser without re-launching", async ({
  page,
}) => {
  await capture(page, { auto: true });
  await page.goto(enabled);
  const firstUrl = link(page);
  await expect(stay(page)).toBeVisible();
  await stay(page).click();
  await expect(openApp(page)).toBeVisible();

  await page.goto(`/sign-in?next=${encodeURIComponent(enabled)}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.goBack();
  await expect(openApp(page)).toBeVisible();
  expect(await launches(page)).toEqual([firstUrl]);
});

test("Ctrl-clicking Google on /sign-in?next=/shared and going Back does not relaunch the artifact", async ({
  page,
}) => {
  await capture(page, { auto: true });
  await page.goto(enabled);
  const firstUrl = link(page);
  await expect(stay(page)).toBeVisible();
  await stay(page).click();
  await expect(openApp(page)).toBeVisible();

  await page.goto(
    `/sign-in?hosted=1&next=${encodeURIComponent(`/shared?${flags}`)}`,
  );
  const google = page.getByRole("link", { name: "Continue with Google" });
  await expect(google).toBeVisible();

  // Ctrl-click opens a separate tab without arming post-login handoff on this tab.
  const [popup] = await Promise.all([
    page.context().waitForEvent("page"),
    google.click({ modifiers: ["Control"] }),
  ]);
  await popup.close();

  await page.goBack();
  await expect(openApp(page)).toBeVisible();
  expect(await launches(page)).toEqual([firstUrl]);
});

test("cancelled same-tab OAuth click returning to an unrelated artifact does not relaunch, while matching target does", async ({
  page,
}) => {
  await capture(page, { auto: true });
  await page.clock.install();
  await page.goto(enabled);
  const firstUrl = link(page);
  await expect(stay(page)).toBeVisible();
  await stay(page).click();
  await expect(openApp(page)).toBeVisible();

  const targetPath = `/shared?${flags}`;
  await page.goto(`/sign-in?hosted=1&next=${encodeURIComponent(targetPath)}`);
  const google = page.getByRole("link", { name: "Continue with Google" });
  await expect(google).toBeVisible();

  // Intercept navigation to simulate a cancelled same-tab OAuth click, then go Back to the artifact.
  await page.evaluate(() => {
    const a = document.querySelector<HTMLAnchorElement>(
      'a[href*="/auth/login/google"]',
    );
    a?.addEventListener("click", (e) => e.preventDefault(), { once: false });
  });
  await google.click();
  // Explicitly arm for /shared to verify unrelated Back to artifact still does not consume it.
  await page.evaluate((target) => {
    sessionStorage.setItem("oa.desktop.postLogin", target);
  }, targetPath);

  await page.goBack();
  await expect(openApp(page)).toBeVisible();
  expect(await launches(page)).toEqual([firstUrl]);

  // Now verify landing on the matching destination (/shared) after login DOES hand off cleanly.
  await page.evaluate((target) => {
    sessionStorage.setItem("oa.desktop.postLogin", target);
  }, targetPath);
  await page.goto(targetPath);
  const sharedUrl = link(page);
  await expect(stay(page)).toBeVisible();
  expect(await launches(page)).toEqual([firstUrl, sharedUrl]);

  await page.clock.fastForward(4000);
  await expect(stay(page)).toHaveCount(0);
  await expect(openApp(page)).toHaveCount(0);
});

test("cancelled Google login -> Back to /settings clears stale marker so later visit to /shared stays in browser", async ({
  page,
}) => {
  await capture(page, { auto: true });
  await page.goto(enabled);
  const firstUrl = link(page);
  await expect(stay(page)).toBeVisible();
  await stay(page).click();
  await expect(openApp(page)).toBeVisible();

  const targetPath = `/shared?${flags}`;
  await page.goto(`/settings/profile?${flags}`);
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();

  await page.goto(`/sign-in?hosted=1&next=${encodeURIComponent(targetPath)}`);
  const google = page.getByRole("link", { name: "Continue with Google" });
  await expect(google).toBeVisible();

  // Simulate arming Google login for /shared, canceling, and going Back to /settings/profile.
  await page.evaluate((target) => {
    sessionStorage.setItem("oa.desktop.postLogin", target);
  }, targetPath);
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => sessionStorage.getItem("oa.desktop.postLogin")),
    )
    .toBeNull();

  // A later ordinary visit to /shared must honor Continue in browser with zero Desktop launch.
  await page.goto(targetPath);
  await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
  expect(await launches(page)).toEqual([firstUrl]);
});

test("bfcache pageshow restore on /settings/profile and /shared clears stale marker without clearing Continue in browser", async ({
  page,
}) => {
  await capture(page, { auto: true });
  await page.goto(enabled);
  const firstUrl = link(page);
  await expect(stay(page)).toBeVisible();
  await stay(page).click();
  await expect(openApp(page)).toBeVisible();

  const targetPath = `/shared?${flags}`;

  // 1. Settled /settings/profile restored from bfcache (no React remount).
  await page.goto(`/settings/profile?${flags}`);
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Preferences" })).toBeVisible();

  const afterSettingsRestore = await page.evaluate((target) => {
    sessionStorage.setItem("oa.desktop.postLogin", target);
    // Non-persisted pageshow must not interfere.
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: false }),
    );
    const afterNonPersisted = sessionStorage.getItem("oa.desktop.postLogin");
    // Persisted bfcache restore clears only the stale post-login marker.
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
    return {
      afterNonPersisted,
      afterPersisted: sessionStorage.getItem("oa.desktop.postLogin"),
      webStay: sessionStorage.getItem("oa.desktop.webStay"),
    };
  }, targetPath);
  expect(afterSettingsRestore.afterNonPersisted).toBe(targetPath);
  expect(afterSettingsRestore.afterPersisted).toBeNull();
  expect(afterSettingsRestore.webStay).toBe("1");

  // 2. Subsequent visit to /shared stays in browser and bfcache restore there also clears stale markers.
  await page.goto(targetPath);
  await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
  expect(await launches(page)).toEqual([firstUrl]);

  const afterSharedRestore = await page.evaluate((target) => {
    sessionStorage.setItem("oa.desktop.postLogin", target);
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
    return {
      afterPersisted: sessionStorage.getItem("oa.desktop.postLogin"),
      webStay: sessionStorage.getItem("oa.desktop.webStay"),
    };
  }, targetPath);
  expect(afterSharedRestore.afterPersisted).toBeNull();
  expect(afterSharedRestore.webStay).toBe("1");

  // Fresh visit to /shared after bfcache restore still honors Continue in browser.
  await page.goto(targetPath);
  await expect(page.getByRole("heading", { name: "Library" })).toBeVisible();
  expect(await launches(page)).toEqual([firstUrl]);
});

test("confirmed email-code sign-in completion triggers post-login auto-handoff with 4s fallback", async ({
  page,
}) => {
  await capture(page, { auto: true });
  await page.clock.install();

  await page.goto(enabled);
  const firstUrl = link(page);
  await expect(stay(page)).toBeVisible();
  await stay(page).click();
  await expect(openApp(page)).toBeVisible();

  await page.goto(
    `/sign-in?hosted=email-only&next=${encodeURIComponent(`/?${flags}`)}`,
  );
  await page.getByLabel("Email").fill(fixtures.members[0].email);
  await page.getByRole("button", { name: "Email me a code" }).click();
  await page.getByLabel("Code").fill("24681357");
  await page.getByRole("button", { name: "Log in" }).click();

  await page.waitForURL(`**/?${flags}`);
  const libraryUrl = link(page);
  await expect(stay(page)).toBeVisible();
  expect(await launches(page)).toEqual([firstUrl, libraryUrl]);

  // 4-second fallback lands back on Library without showing a new top-bar button.
  await page.clock.fastForward(4000);
  await expect(stay(page)).toHaveCount(0);
  await expect(openApp(page)).toHaveCount(0);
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
    await expect(dialogToggle(page)).toHaveCount(0);
    expect(await launches(page)).toEqual([link(page)]);
  });
  for (const theme of ["light", "dark"] as const) {
    test(`manual only at 390px, ${theme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme });
      await capture(page, { auto: true });
      await page.goto(enabled);
      await expect(openApp(page)).toBeVisible();
      await expect(openApp(page)).toHaveCSS("height", "30px");
      await expect(page.locator("[data-for-you-bell]:visible")).toBeVisible();
      expect(await launches(page)).toEqual([]);
      await noOverflow(page);
      await openApp(page).tap();
      await expect(stay(page)).toBeVisible();
      await expect(dialogToggle(page)).toHaveCount(0);
      expect(await launches(page)).toEqual([link(page)]);
      await noOverflow(page);
      await stay(page).tap();
      await expect(openApp(page)).toBeVisible();
    });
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
  await expect(dialogToggle(page)).toBeChecked();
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
