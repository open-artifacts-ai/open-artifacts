import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_OPEN,
  appLink,
  destination,
  handoffPlatform,
  readAutoOpen,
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
const label = /Always open Open Artifacts links/;

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(AUTO_OPEN);
});

describe("web handoff (#4656)", () => {
  it.each([
    "/a/board/v/3",
    "/inbox",
    "/folders/board",
    "/f/board",
    "/@maya/forecast",
    "/%40maya/forecast",
  ])("preserves the full address of %s on both workspace types", (path) => {
    for (const host of ["docs.acme.example", "acme.open-artifacts.app"]) {
      const url = new URL(
        `https://${host}${path}?q=a%26b&thread=abc#hello%20there`,
      );
      expect(appLink(url)).toBe(
        `open-artifacts://open?url=${encodeURIComponent(url.href)}`,
      );
      expect(handoffPlatform(host, host.endsWith(".app"), desktop)).toBe(
        "desktop",
      );
    }
  });
  it.each([
    "/",
    "/a/",
    "/inboxish",
    "/@maya",
    "/agents",
    "/settings/profile",
    "/auth/desktop/callback",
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
  it("keeps the last confirmed value after a failed save and clears the error on retry", async () => {
    server.use(...createHandlers({ flags: { "desktop.app": true } }));
    mount("/settings/preferences");
    const toggle = await screen.findByRole("switch", { name: label });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(readAutoOpen()).toBe(true);
    vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new Error("quota");
    });
    fireEvent.click(toggle);
    expect(screen.getByText(/Couldn’t save this preference/)).toBeVisible();
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(readAutoOpen()).toBe(true);
    fireEvent.click(toggle);
    expect(screen.queryByText(/Couldn’t save/)).toBeNull();
    expect(readAutoOpen()).toBe(false);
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
});
