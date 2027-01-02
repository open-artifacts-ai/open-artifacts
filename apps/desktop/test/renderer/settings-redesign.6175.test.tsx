import { render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChromeDesktopApi } from "../../src/preload/chrome-bridge.ts";
import {
  SettingsView,
  toRedesignDesktopSection,
  useSettingsPortal,
} from "../../src/renderer/components/SettingsView.tsx";

function mockBridge(): ChromeDesktopApi {
  return {
    app: {
      settings: vi.fn().mockResolvedValue({
        tray: true,
        login: false,
        themePreference: "system",
        bin: "/usr/local/bin",
        packaged: true,
        system: "macOS",
        version: "1.9.4",
      }),
      checkUpdates: vi.fn().mockResolvedValue(undefined),
      restartToUpdate: vi.fn().mockResolvedValue(undefined),
      status: vi.fn(),
    },
    connectors: {
      detect: vi.fn(),
      connect: vi.fn(),
      updateAll: vi.fn(),
      copy: vi.fn().mockResolvedValue(undefined),
    },
    folders: {
      pickAndAdd: vi.fn(),
      list: vi.fn(),
      remove: vi.fn(),
    },
  } as unknown as ChromeDesktopApi;
}

describe("Desktop SettingsView #6175 4-item consolidation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("renders App & Updates page heading, helper status inside Startup & tray, no duplicate Appearance picker, and hides inner tabs when hideSectionTabs is true", async () => {
    render(
      <SettingsView
        os="mac"
        theme="light"
        origin="https://hq.open-artifacts.app"
        offline={false}
        section="app-updates"
        hideSectionTabs
        select={vi.fn()}
        apps={<div>Apps content</div>}
        onHelper={vi.fn()}
        localSync
        folders={[]}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onPickFolder={vi.fn()}
        bridge={mockBridge()}
        switching={false}
        waiting={false}
        onSwitch={vi.fn()}
        onCancel={vi.fn()}
        onStart={vi.fn()}
        onExit={vi.fn()}
        onSignOut={vi.fn()}
      />,
    );

    expect(
      screen.queryByRole("navigation", { name: "Desktop sections" }),
    ).toBeNull();
    expect(
      screen.getByRole("heading", { level: 1, name: "App & Updates" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Appearance" })).toBeNull();
    expect(
      screen.getByRole("heading", { name: "Startup & tray" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Local helper status")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Review status" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Show logs" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Updates" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Tools & setup" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Version 1.9.4")).toBeInTheDocument();
  });

  it("renders Workspaces section cleanly and keeps legacy 6-tab bar when hideSectionTabs is false", () => {
    render(
      <SettingsView
        os="mac"
        theme="light"
        origin="https://hq.open-artifacts.app"
        offline={false}
        section="workspaces"
        select={vi.fn()}
        apps={<div>Apps content</div>}
        onHelper={vi.fn()}
        localSync
        folders={[]}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onPickFolder={vi.fn()}
        bridge={mockBridge()}
        switching={false}
        waiting={false}
        onSwitch={vi.fn()}
        onCancel={vi.fn()}
        onStart={vi.fn()}
        onExit={vi.fn()}
        onSignOut={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("navigation", { name: "Desktop sections" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Workspaces" }),
    ).toBeInTheDocument();
    expect(screen.getByText("hq.open-artifacts.app")).toBeInTheDocument();
  });

  it("normalizes legacy localStorage sections cleanly for redesigned Desktop sidebar", () => {
    localStorage.setItem("oa.desktop.section", "startup");
    expect(toRedesignDesktopSection(undefined, true)).toBe("app-updates");
    expect(toRedesignDesktopSection("instances", true)).toBe("workspaces");
    expect(toRedesignDesktopSection("folders", false)).toBe("apps");
    expect(toRedesignDesktopSection("folders", true)).toBe("folders");
  });

  it("synchronizes portal redesign mode and active section on native open, section switch, and reopen", async () => {
    const child = document.implementation.createHTMLDocument("");
    const close = vi.fn();
    vi.spyOn(window, "open").mockImplementation(
      () => ({ document: child, close }) as unknown as Window,
    );
    const prevLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...prevLocation, protocol: "app:" },
    });

    const onRedesign = vi.fn();
    let mode: true | { ok: true; redesign: boolean } = {
      ok: true,
      redesign: true,
    };
    const settings = vi.fn(async (action: string) =>
      action === "desktop" ? mode : true,
    ) as unknown as ChromeDesktopApi["app"]["settings"];

    try {
      const { result, rerender } = renderHook(
        ({
          enabled,
          section,
        }: {
          enabled: boolean;
          section: "apps" | "app-updates";
        }) =>
          useSettingsPortal(settings, enabled, "light", {
            section,
            onRedesign,
          }),
        { initialProps: { enabled: true, section: "apps" } },
      );

      await waitFor(() => expect(result.current).toBe(child.body));
      expect(settings).toHaveBeenCalledWith("desktop", "apps");
      expect(onRedesign).toHaveBeenLastCalledWith(true);

      // Switching section while docked syncs the dashboard sidebar & breadcrumb.
      rerender({ enabled: true, section: "app-updates" });
      await waitFor(() =>
        expect(settings).toHaveBeenCalledWith("desktop", "app-updates"),
      );

      // Closing resets redesign mode; reopening against a legacy dashboard keeps hideSectionTabs off.
      mode = true;
      rerender({ enabled: false, section: "apps" });
      expect(onRedesign).toHaveBeenLastCalledWith(false);

      rerender({ enabled: true, section: "apps" });
      await waitFor(() => expect(result.current).toBe(child.body));
      expect(onRedesign).toHaveBeenLastCalledWith(false);
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: prevLocation,
      });
    }
  });
});
