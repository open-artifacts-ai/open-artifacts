import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChromeDesktopApi } from "../../src/preload/chrome-bridge.ts";
import { SettingsView } from "../../src/renderer/components/SettingsView.tsx";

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
  it("renders Startup & tray, Updates, and Advanced together in app-updates and hides inner tabs when hideSectionTabs is true", async () => {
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
      screen.getByRole("heading", { name: "Startup & tray" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Updates" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Advanced" }),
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
});
