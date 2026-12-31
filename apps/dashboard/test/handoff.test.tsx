import { createHandlers } from "@oa/shared/mocks";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_FALLBACK_MS,
  AUTO_OPEN,
  appLink,
  clearPostLoginHandoff,
  clearWebStay,
  destination,
  handoffPlatform,
  hasWebBypass,
  isManualButtonDestination,
  markPostLoginHandoff,
  markWebStay,
  POST_LOGIN_HANDOFF,
  readAutoOpen,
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
    markPostLoginHandoff();
    expect(readWebStay()).toBe(false);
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

  it("cancels the 4-second fallback when Desktop takes focus via blur", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    localStorage.setItem(AUTO_OPEN, "true");
    const launches = stubDesktopLaunches();
    vi.useFakeTimers({ shouldAdvanceTime: true });

    mount("/a/Cd5fGhJkLm6nPqRs");
    await screen.findByRole("button", { name: "Continue in browser" });
    expect(launches).toHaveLength(1);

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
    expect(launches).toHaveLength(1);
  });

  it("cancels the 4-second fallback when the tab hides via visibilitychange", async () => {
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

  it("triggers post-login auto-handoff to Desktop after /sign-in even if the tab previously chose stay-in-browser", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    localStorage.setItem(AUTO_OPEN, "true");
    markWebStay();
    expect(readWebStay()).toBe(true);

    // Visiting /sign-in marks post-login return intent and clears stale web-stay suppression.
    mount("/sign-in?next=%2Fa%2FCd5fGhJkLm6nPqRs");
    await act(async () => {});
    cleanup();

    const launches = stubDesktopLaunches();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // After OAuth / email-code sign-in lands on Library (/) or target link:
    mount("/");
    await screen.findByRole("button", { name: "Continue in browser" });
    expect(launches).toEqual([
      `open-artifacts://open?url=${encodeURIComponent(window.location.href)}`,
    ]);

    // Clean 4-second fallback if Desktop doesn't answer.
    await act(async () => {
      vi.advanceTimersByTime(AUTO_FALLBACK_MS);
    });
    expect(
      screen.queryByRole("button", { name: "Continue in browser" }),
    ).toBeNull();
    expect(readWebStay()).toBe(true);
  });
});
