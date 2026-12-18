import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TabBarSnapshot } from "../../src/main/tab-manager.ts";
import { DesktopApp } from "../../src/renderer/DesktopApp.tsx";
import { DesktopShell } from "../../src/renderer/DesktopShell.tsx";
import { detectNativeChrome } from "../../src/renderer/native-chrome.ts";

const ELECTRON_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) @oa/desktop/0.0.0 Chrome/156.0.0.0 Electron/45.6.1 Safari/537.36";
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";

const TABS: TabBarSnapshot = {
  homeTab: {
    id: "tab_home",
    url: "https://acme.open-artifacts.app/",
    title: "Home",
    zone: "server",
    pinned: true,
    dirty: false,
  },
  visibleTabs: [],
  overflowTabs: [],
  activeTabId: "tab_home",
  dirtyTabIds: [],
};

describe("native window chrome detection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.removeAttribute("data-native-chrome");
  });

  it("reports the macOS Electron window, and nothing in a browser or on Windows", () => {
    const ua = vi.spyOn(navigator, "userAgent", "get");

    ua.mockReturnValue(ELECTRON_UA);
    expect(detectNativeChrome("mac")).toBe("mac");
    expect(detectNativeChrome("win")).toBeNull();

    ua.mockReturnValue(BROWSER_UA);
    expect(detectNativeChrome("mac")).toBeNull();
  });

  it("marks the document while the system draws the window buttons and clears the mark otherwise", () => {
    const { rerender } = render(
      <DesktopShell
        os="mac"
        theme="light"
        screen="signin"
        tabSnapshot={TABS}
        nativeChrome="mac"
      />,
    );
    expect(document.documentElement.getAttribute("data-native-chrome")).toBe(
      "mac",
    );

    rerender(
      <DesktopShell
        os="mac"
        theme="light"
        screen="signin"
        tabSnapshot={TABS}
      />,
    );
    expect(document.documentElement.hasAttribute("data-native-chrome")).toBe(
      false,
    );
  });

  it("marks the document from the app entry inside the macOS Electron window only", () => {
    const ua = vi.spyOn(navigator, "userAgent", "get");

    ua.mockReturnValue(ELECTRON_UA);
    const inElectron = render(<DesktopApp />);
    expect(document.documentElement.getAttribute("data-native-chrome")).toBe(
      "mac",
    );
    inElectron.unmount();

    ua.mockReturnValue(BROWSER_UA);
    render(<DesktopApp />);
    expect(document.documentElement.hasAttribute("data-native-chrome")).toBe(
      false,
    );
  });
});
