import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_FALLBACK_MS,
  AUTO_OPEN,
  appLink,
  clearPostLoginHandoff,
  clearWebStay,
  destination,
  handoffPlatform,
  hasPostLoginHandoff,
  hasWebBypass,
  isManualButtonDestination,
  markPostLoginHandoff,
  markWebStay,
  matchesPostLoginHandoff,
  POST_LOGIN_HANDOFF,
  readAutoOpen,
  readPostLoginHandoff,
  readWebStay,
  WEB_STAY_SESSION,
  writeAutoOpen,
} from "../src/handoff/browser";
import { installHarness, mount, server } from "./harness";

installHarness();

const desktop = {
  userAgent: "Mozilla/5.0 (Macintosh) Version/18.0 Safari/605.1.15",
  platform: "MacIntel",
  maxTouchPoints: 0,
};
const phone = {
  userAgent: "Mozilla/5.0 (iPhone) Version/18.0 Mobile/15E148 Safari/604.1",
  platform: "iPhone",
  maxTouchPoints: 5,
};
const label = /Always open links in Desktop app/;

function installDesktopBridge() {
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
    configurable: true,
  });
}

function stubDesktopLaunches() {
  const urls: string[] = [];
  const origClick = HTMLAnchorElement.prototype.click;
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    if (this.protocol === "open-artifacts:") {
      urls.push(this.href);
      return;
    }
    return origClick.call(this);
  });
  return urls;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.removeItem(AUTO_OPEN);
  sessionStorage.removeItem(WEB_STAY_SESSION);
  sessionStorage.removeItem(POST_LOGIN_HANDOFF);
  Reflect.deleteProperty(window, "oaDesktop");
  Reflect.deleteProperty(document, "hidden");
});

describe("web handoff (#4656, #6092)", () => {
  it.each([
    "/",
    "/mine",
    "/shared",
    "/team",
    "/a/board/v/3",
    "/a/board?thread=thr_42",
    "/inbox",
    "/folders/board",
    "/f/board",
    "/@maya/forecast",
    "/%40maya/forecast",
  ])("preserves the full address of %s on both workspace types", (path) => {
    for (const host of ["docs.acme.example", "acme.open-artifacts.app"]) {
      const sep = path.includes("?") ? "&" : "?";
      const url = new URL(
        `https://${host}${path}${sep}q=a%26b&thread=abc#hello%20there`,
      );
      expect(appLink(url)).toBe(
        `open-artifacts://open?url=${encodeURIComponent(url.href)}`,
      );
      expect(handoffPlatform(host, host.endsWith(".app"), desktop)).toBe(
        "desktop",
      );
    }
  });

  it("keeps the manual Open in app button off library roots (zero new chrome)", () => {
    expect(destination("/")).toBe("library");
    expect(destination("/mine")).toBe("library");
    expect(destination("/shared")).toBe("library");
    expect(destination("/team")).toBe("library");
    expect(isManualButtonDestination("library")).toBe(false);
    expect(isManualButtonDestination("artifact")).toBe(true);
    expect(isManualButtonDestination("slug")).toBe(true);
    expect(isManualButtonDestination("folder")).toBe(true);
    expect(isManualButtonDestination("inbox")).toBe(true);
  });

  it.each([
    "/a/",
    "/inboxish",
    "/@maya",
    "/agents",
    "/settings/profile",
    "/auth/desktop/callback",
    "/mine/nested",
  ])("does not launch from %s", (path) => {
    expect(destination(path)).toBeNull();
  });

  it("only sends HTTPS workspace URLs without credentials, except dev loopback", () => {
    for (const value of [
      "https://user:pw@example.com/inbox",
      "http://example.com/inbox",
      "file:///inbox",
      "http://localhost.example.com/inbox",
    ]) {
      expect(appLink(new URL(value), true)).toBeNull();
    }
    const local = new URL("http://localhost:5199/inbox");
    expect(appLink(local)).toBeNull();
    expect(appLink(local, true)).toBeTruthy();
  });

  it("detects ?web=1 bypass and manages stay / post-login session flags", () => {
    expect(hasWebBypass("?web=1")).toBe(true);
    expect(hasWebBypass("?thread=abc&web=1")).toBe(true);
    expect(hasWebBypass("?web=0")).toBe(false);
    expect(hasWebBypass("")).toBe(false);

    markWebStay();
    expect(readWebStay()).toBe(true);
    expect(writeAutoOpen(true)).toBe(true);
    expect(readWebStay()).toBe(false);

    markWebStay();
    markPostLoginHandoff("/shared");
    // Arming post-login handoff must NOT delete the tab's stay choice prematurely
    // and only matches the exact intended destination.
    expect(readWebStay()).toBe(true);
    expect(hasPostLoginHandoff()).toBe(true);
    expect(readPostLoginHandoff()).toBe("/shared");
    expect(matchesPostLoginHandoff("/shared", "")).toBe(true);
    expect(matchesPostLoginHandoff("/a/Cd5fGhJkLm6nPqRs", "")).toBe(false);
    clearPostLoginHandoff();
    clearWebStay();
  });

  it("only offers manual iOS handoff on self-hosted Safari, independently of width", () => {
    const host = "docs.acme.example";
    expect(handoffPlatform(host, false, phone)).toBe("ios");
    expect(
      handoffPlatform(host, false, { ...desktop, maxTouchPoints: 5 }),
    ).toBe("ios");
    expect(handoffPlatform("acme.open-artifacts.app", false, phone)).toBeNull();
    expect(handoffPlatform(host, true, phone)).toBeNull();
    for (const userAgent of [
      "iPhone CriOS/5 Mobile Safari/604",
      "Android",
      "Electron/33.0",
      "iPad AppleWebKit/600",
    ]) {
      expect(
        handoffPlatform(host, false, { ...desktop, userAgent }),
      ).toBeNull();
    }
  });

  it("ignores malformed and inaccessible storage", () => {
    localStorage.setItem(AUTO_OPEN, "yes");
    expect(readAutoOpen()).toBe(false);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readAutoOpen()).toBe(false);
  });

  it("renders DoR v4 Preferences in hosted mode, persists optimistically, and rolls back on storage failure", async () => {
    server.use(
      ...createHandlers({ flags: { "desktop.app": true }, hosted: true }),
    );
    mount("/settings/preferences");
    const toggle = await screen.findByRole("switch", { name: label });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByText(
        "Choose how Open Artifacts links behave in this browser.",
      ),
    ).toBeVisible();
    expect(screen.getByText("Hosted workspace")).toBeVisible();
    expect(screen.queryByText(/Custom self-hosted origin/)).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(readAutoOpen()).toBe(true);
    expect(
      screen.getByText("Auto-open enabled for this browser."),
    ).toBeVisible();

    vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new Error("quota");
    });
    fireEvent.click(toggle);
    expect(screen.getByText(/Couldn’t save this preference/)).toBeVisible();
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(readAutoOpen()).toBe(true);

    fireEvent.click(toggle);
    expect(screen.queryByText(/Couldn’t save/)).toBeNull();
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(readAutoOpen()).toBe(false);
    expect(
      screen.getByText("Auto-open turned off for this browser."),
    ).toBeVisible();
  });

  it("renders self-hosted custom origin verification details in Preferences", async () => {
    server.use(
      ...createHandlers({ flags: { "desktop.app": true }, hosted: false }),
    );
    mount("/settings/preferences");
    await screen.findByRole("switch", { name: label });
    expect(screen.getByText("Self-hosted custom origin")).toBeVisible();
    expect(
      screen.getByText(/Custom self-hosted origin verified before handoff:/),
    ).toBeVisible();
  });

  it("suppresses the tab and direct route when the flag is off, even with a stored preference", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": false } }));
    localStorage.setItem(AUTO_OPEN, "true");
    mount("/settings/preferences");
    expect(await screen.findByText("Page not found")).toBeVisible();
    expect(screen.queryByRole("switch", { name: label })).toBeNull();
    expect(screen.queryByRole("link", { name: "Preferences" })).toBeNull();
    expect(readAutoOpen()).toBe(true);
  });

  it("suppresses Preferences inside the Desktop app (window.oaDesktop)", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    installDesktopBridge();
    mount("/settings/preferences");
    expect(await screen.findByText("Page not found")).toBeVisible();
    expect(screen.queryByRole("switch", { name: label })).toBeNull();
  });

  it("suppresses Preferences on mobile browsers", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36",
    );
    mount("/settings/preferences");
    expect(await screen.findByText("Page not found")).toBeVisible();
    expect(screen.queryByRole("switch", { name: label })).toBeNull();
  });

  it.each(["/a/Cd5fGhJkLm6nPqRs?thread=thr_1", "/f/FldQ4Launch00001", "/"])(
    "auto-launches on %s, falls back cleanly to browser after 4s, and prevents loops",
    async (path) => {
      server.use(...createHandlers({ flags: { "desktop.app": true } }));
      localStorage.setItem(AUTO_OPEN, "true");
      const launches = stubDesktopLaunches();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      mount(path);
      await screen.findByRole("button", { name: "Continue in browser" });
      expect(launches).toHaveLength(1);
      expect(launches[0]).toBe(
        `open-artifacts://open?url=${encodeURIComponent(window.location.href)}`,
      );

      // After 4s in the foreground without Desktop taking focus, fall back cleanly.
      await act(async () => {
        vi.advanceTimersByTime(AUTO_FALLBACK_MS);
      });
      expect(
        screen.queryByRole("button", { name: "Continue in browser" }),
      ).toBeNull();
      expect(readWebStay()).toBe(true);
      cleanup();

      // Re-mounting the same URL in the same tab does not loop.
      mount(path);
      await act(async () => {
        vi.advanceTimersByTime(500);
      });
      expect(launches).toHaveLength(1);
    },
  );

  it("pauses fallback on blur and resumes cleanly when focus returns, recording stay so reload does not loop", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    localStorage.setItem(AUTO_OPEN, "true");
    const launches = stubDesktopLaunches();
    vi.useFakeTimers({ shouldAdvanceTime: true });

    mount("/a/Cd5fGhJkLm6nPqRs");
    await screen.findByRole("button", { name: "Continue in browser" });
    expect(launches).toHaveLength(1);

    // Desktop or OS protocol prompt steals focus: fallback pauses while blurred.
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    await act(async () => {
      vi.advanceTimersByTime(AUTO_FALLBACK_MS * 2);
    });
    expect(
      screen.getByRole("button", { name: "Continue in browser" }),
    ).toBeVisible();
    expect(readWebStay()).toBe(false);

    // Focus returns (e.g. user canceled the OS prompt): fallback resumes and completes.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      vi.advanceTimersByTime(AUTO_FALLBACK_MS + 1_000);
    });
    expect(
      screen.queryByRole("button", { name: "Continue in browser" }),
    ).toBeNull();
    expect(readWebStay()).toBe(true);
    expect(launches).toHaveLength(1);

    // Reloading in the same tab stays in the browser without re-launching.
    cleanup();
    mount("/a/Cd5fGhJkLm6nPqRs");
    await screen.findByRole("button", { name: "Open in app" });
    expect(launches).toHaveLength(1);
  });

  it("pauses fallback while tab is hidden and resumes when visible again", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    localStorage.setItem(AUTO_OPEN, "true");
    const launches = stubDesktopLaunches();
    vi.useFakeTimers({ shouldAdvanceTime: true });

    mount("/f/FldQ4Launch00001");
    await screen.findByRole("button", { name: "Continue in browser" });
    expect(launches).toHaveLength(1);

    act(() => {
      Object.defineProperty(document, "hidden", {
        value: true,
        configurable: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      vi.advanceTimersByTime(AUTO_FALLBACK_MS * 2);
    });
    expect(
      screen.getByRole("button", { name: "Continue in browser" }),
    ).toBeVisible();
    expect(readWebStay()).toBe(false);

    act(() => {
      Reflect.deleteProperty(document, "hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      vi.advanceTimersByTime(AUTO_FALLBACK_MS + 1_000);
    });
    expect(
      screen.queryByRole("button", { name: "Continue in browser" }),
    ).toBeNull();
    expect(readWebStay()).toBe(true);
  });

  it("keeps the pre-PR manual dialog switch copy untouched outside Preferences", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    stubDesktopLaunches();
    const origShowModal = HTMLDialogElement.prototype.showModal;
    const origClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function () {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function () {
      this.removeAttribute("open");
    };
    try {
      mount("/a/Cd5fGhJkLm6nPqRs");
      const btn = await screen.findByRole("button", { name: "Open in app" });
      fireEvent.click(btn);
      expect(
        screen.getByRole("switch", {
          name: /Always open Open Artifacts links in the Desktop app/,
        }),
      ).toBeVisible();
      cleanup();
    } finally {
      HTMLDialogElement.prototype.showModal = origShowModal;
      HTMLDialogElement.prototype.close = origClose;
    }
  });

  it("skips automatic handoff when ?web=1 is set", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    localStorage.setItem(AUTO_OPEN, "true");
    const launches = stubDesktopLaunches();

    mount("/a/Cd5fGhJkLm6nPqRs?web=1");
    await screen.findByRole("button", { name: "Open in app" });
    expect(launches).toEqual([]);
  });

  it("skips automatic handoff when disabled", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    localStorage.setItem(AUTO_OPEN, "false");
    const launches = stubDesktopLaunches();

    mount("/a/Cd5fGhJkLm6nPqRs");
    await screen.findByRole("button", { name: "Open in app" });
    expect(launches).toEqual([]);
  });

  it("skips automatic handoff and manual chrome inside Desktop", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    localStorage.setItem(AUTO_OPEN, "true");
    installDesktopBridge();
    const launches = stubDesktopLaunches();

    mount("/a/Cd5fGhJkLm6nPqRs");
    await screen.findAllByRole("heading", { level: 1 });
    expect(launches).toEqual([]);
    expect(screen.queryByRole("button", { name: "Open in app" })).toBeNull();
  });

  it("does NOT clear Continue in browser when visiting /sign-in and returning without authenticating", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    localStorage.setItem(AUTO_OPEN, "true");
    markWebStay();

    // Visiting /sign-in without authenticating leaves stay choice intact and does not arm handoff.
    mount("/sign-in?next=%2Fa%2FCd5fGhJkLm6nPqRs");
    await act(async () => {});
    expect(readWebStay()).toBe(true);
    expect(hasPostLoginHandoff()).toBe(false);
    cleanup();

    const launches = stubDesktopLaunches();
    mount("/a/Cd5fGhJkLm6nPqRs");
    await screen.findByRole("button", { name: "Open in app" });
    expect(launches).toEqual([]);
    expect(readWebStay()).toBe(true);
  });

  it("does NOT arm post-login handoff on Ctrl/Cmd/middle-click of Google OAuth and ignores unrelated destinations", async () => {
    server.use(
      http.get("*/auth/providers", () =>
        HttpResponse.json({
          mode: "direct",
          hosted: true,
          providers: [
            {
              id: "google",
              start: "/auth/login/google",
              domains: ["example.com"],
            },
          ],
        }),
      ),
      ...createHandlers({ flags: { "desktop.app": true } }),
    );
    localStorage.setItem(AUTO_OPEN, "true");
    markWebStay();

    mount("/sign-in?next=%2Fshared");
    const googleLink = await screen.findByRole("link", {
      name: "Continue with Google",
    });
    // Modified / non-primary clicks (Ctrl-click, Cmd-click, middle-click) never arm the current tab.
    fireEvent.click(googleLink, { ctrlKey: true });
    expect(hasPostLoginHandoff()).toBe(false);
    fireEvent.click(googleLink, { metaKey: true });
    expect(hasPostLoginHandoff()).toBe(false);
    fireEvent.click(googleLink, { button: 1 });
    expect(hasPostLoginHandoff()).toBe(false);
    cleanup();

    const launches = stubDesktopLaunches();
    mount("/a/Cd5fGhJkLm6nPqRs");
    await screen.findByRole("button", { name: "Open in app" });
    expect(launches).toEqual([]);
    expect(readWebStay()).toBe(true);
  });

  it("ignores a same-tab OAuth marker when returning to an unrelated destination and honors it on the matching destination", async () => {
    server.use(
      http.get("*/auth/providers", () =>
        HttpResponse.json({
          mode: "direct",
          hosted: true,
          providers: [
            {
              id: "google",
              start: "/auth/login/google",
              domains: ["example.com"],
            },
          ],
        }),
      ),
      ...createHandlers({ flags: { "desktop.app": true } }),
    );
    localStorage.setItem(AUTO_OPEN, "true");
    markWebStay();

    // Plain same-tab click arms post-login handoff specifically for /shared.
    mount("/sign-in?next=%2Fshared");
    const googleLink = await screen.findByRole("link", {
      name: "Continue with Google",
    });
    fireEvent.click(googleLink, { button: 0 });
    expect(readPostLoginHandoff()).toBe("/shared");
    cleanup();

    // Returning to an unrelated artifact does NOT consume the override or relaunch it.
    const launches = stubDesktopLaunches();
    mount("/a/Cd5fGhJkLm6nPqRs");
    await screen.findByRole("button", { name: "Open in app" });
    expect(launches).toEqual([]);
    expect(readWebStay()).toBe(true);
    expect(hasPostLoginHandoff()).toBe(false);
    cleanup();

    // Landing on the matching destination (/shared) after login hands off cleanly.
    markPostLoginHandoff("/shared");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mount("/shared");
    await screen.findByRole("button", { name: "Continue in browser" });
    expect(launches).toHaveLength(1);
    await act(async () => {
      vi.advanceTimersByTime(AUTO_FALLBACK_MS);
    });
    expect(
      screen.queryByRole("button", { name: "Continue in browser" }),
    ).toBeNull();
    expect(readWebStay()).toBe(true);
  });

  it("clears a stale post-login marker on non-handoff routes (/settings) so a later visit to the target stays in browser", async () => {
    server.use(
      http.get("*/auth/providers", () =>
        HttpResponse.json({
          mode: "direct",
          hosted: true,
          providers: [
            {
              id: "google",
              start: "/auth/login/google",
              domains: ["example.com"],
            },
          ],
        }),
      ),
      ...createHandlers({ flags: { "desktop.app": true } }),
    );
    localStorage.setItem(AUTO_OPEN, "true");
    markWebStay();

    // Arm Google login for /shared, then abandon and land on a non-handoff route (/settings/profile).
    mount("/sign-in?next=%2Fshared");
    const googleLink = await screen.findByRole("link", {
      name: "Continue with Google",
    });
    fireEvent.click(googleLink, { button: 0 });
    expect(readPostLoginHandoff()).toBe("/shared");
    cleanup();

    mount("/settings/profile");
    await screen.findByRole("heading", { name: "Settings" });
    await waitFor(() => expect(hasPostLoginHandoff()).toBe(false));
    expect(readWebStay()).toBe(true);
    cleanup();

    // A later ordinary visit to /shared must stay in the browser with zero Desktop launch.
    const launches = stubDesktopLaunches();
    mount("/shared");
    await screen.findByRole("heading", { name: "Library" });
    expect(launches).toEqual([]);
    expect(readWebStay()).toBe(true);
  });

  it("clears a stale post-login marker on bfcache pageshow restore on /settings/profile and /shared without touching stay-in-browser", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    localStorage.setItem(AUTO_OPEN, "true");
    markWebStay();

    const dispatchPageShow = (persisted: boolean) => {
      const event = new Event("pageshow");
      Object.defineProperty(event, "persisted", { value: persisted });
      window.dispatchEvent(event);
    };

    // Case 1: non-handoff route (/settings/profile) restored from bfcache.
    mount("/settings/profile");
    await screen.findByRole("heading", { name: "Settings" });
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Preferences" })).toBeVisible(),
    );

    // Simulate a stale marker left behind when returning via bfcache (no remount).
    markPostLoginHandoff("/shared");
    dispatchPageShow(false);
    expect(readPostLoginHandoff()).toBe("/shared");
    dispatchPageShow(true);
    expect(hasPostLoginHandoff()).toBe(false);
    expect(readWebStay()).toBe(true);
    cleanup();

    // Case 2: handoff route (/shared) restored from bfcache while staying in browser.
    const launches = stubDesktopLaunches();
    mount("/shared");
    await screen.findByRole("heading", { name: "Library" });
    expect(launches).toEqual([]);

    markPostLoginHandoff("/shared");
    dispatchPageShow(true);
    expect(hasPostLoginHandoff()).toBe(false);
    expect(readWebStay()).toBe(true);
    cleanup();

    // A later fresh visit to /shared still honors Continue in browser.
    mount("/shared");
    await screen.findByRole("heading", { name: "Library" });
    expect(launches).toEqual([]);
    expect(readWebStay()).toBe(true);
  });

  it("arms post-login auto-handoff only after confirmed email-code authentication", async () => {
    server.use(
      http.get("*/auth/providers", () =>
        HttpResponse.json({
          mode: "direct",
          hosted: true,
          providers: [{ id: "email", domainCodes: true, guests: true }],
        }),
      ),
      http.post("*/auth/code/request", () =>
        HttpResponse.json({
          maskedEmail: "a***@example.com",
          expiresIn: 600,
          resendAfter: 30,
          codeLength: 8,
        }),
      ),
      http.post("*/auth/code/verify", () =>
        HttpResponse.json({
          next: "/",
          user: fixtures.members[1],
          readOnly: false,
        }),
      ),
      ...createHandlers({ flags: { "desktop.app": true } }),
    );
    localStorage.setItem(AUTO_OPEN, "true");
    markWebStay();
    const origLocation = window.location;
    const assign = vi.fn();
    vi.stubGlobal("location", {
      href: origLocation.href,
      origin: origLocation.origin,
      protocol: origLocation.protocol,
      host: origLocation.host,
      hostname: origLocation.hostname,
      pathname: origLocation.pathname,
      search: origLocation.search,
      hash: origLocation.hash,
      assign,
    });

    try {
      mount("/sign-in?next=%2F");
      const emailInput = await screen.findByRole("textbox", { name: "Email" });
      fireEvent.change(emailInput, { target: { value: "ada@example.com" } });
      fireEvent.click(screen.getByRole("button", { name: "Email me a code" }));

      const codeInput = await screen.findByRole("textbox", { name: "Code" });
      // Before verification succeeds, stay choice is still intact and post-login handoff is NOT armed.
      expect(hasPostLoginHandoff()).toBe(false);
      expect(readWebStay()).toBe(true);

      fireEvent.change(codeInput, { target: { value: "12345678" } });
      fireEvent.click(screen.getByRole("button", { name: "Log in" }));
      await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
      expect(hasPostLoginHandoff()).toBe(true);
      cleanup();
    } finally {
      vi.stubGlobal("location", origLocation);
    }

    const launches = stubDesktopLaunches();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // After confirmed sign-in lands on Library (/), auto-handoff fires with 4s fallback.
    mount("/");
    await screen.findByRole("button", { name: "Continue in browser" });
    expect(launches).toEqual([
      `open-artifacts://open?url=${encodeURIComponent(window.location.href)}`,
    ]);

    await act(async () => {
      vi.advanceTimersByTime(AUTO_FALLBACK_MS);
    });
    expect(
      screen.queryByRole("button", { name: "Continue in browser" }),
    ).toBeNull();
    expect(readWebStay()).toBe(true);
  });
});
