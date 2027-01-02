import {
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChromeDesktopApi } from "../../src/preload/chrome-bridge.ts";
import { ConnectorsPanel } from "../../src/renderer/components/ConnectorsPanel.tsx";
import {
  InstancesSettingsSection,
  type InstanceUiFolder,
  type InstanceUiSummary,
} from "../../src/renderer/components/InstancesUi.tsx";
import {
  SettingsView,
  toRedesignDesktopSection,
  useSettingsPortal,
} from "../../src/renderer/components/SettingsView.tsx";
import type { ConnectorItemState } from "../../src/renderer/types.ts";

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
      pause: vi.fn().mockResolvedValue(undefined),
      resume: vi.fn().mockResolvedValue(undefined),
      locate: vi.fn().mockResolvedValue(undefined),
    },
    instances: {
      list: vi.fn(),
      add: vi.fn(),
      switch: vi.fn(),
      openWindow: vi.fn(),
      signOut: vi.fn(),
      remove: vi.fn(),
      getConnectorGrants: vi.fn(),
      setConnectorGrants: vi.fn(),
      listFolders: vi.fn(),
      pickAndAddFolder: vi.fn(),
      removeFolder: vi.fn(),
      pauseFolder: vi.fn().mockResolvedValue({ ok: true }),
      resumeFolder: vi.fn().mockResolvedValue({ ok: true }),
      retryFolder: vi.fn().mockResolvedValue({ ok: true }),
    },
  } as unknown as ChromeDesktopApi;
}

const SAMPLE_INSTANCES: readonly InstanceUiSummary[] = [
  {
    instanceId: "inst-hq",
    origin: "https://hq.open-artifacts.app",
    host: "hq.open-artifacts.app",
    label: "Open Artifacts HQ",
    status: "connected",
    isActive: true,
    folderCount: 2,
    pendingChangesCount: 0,
    connectorIds: ["claude-code", "codex"],
    duplicateLabel: false,
  },
  {
    instanceId: "inst-self",
    origin: "https://artifacts.leourbina.com",
    host: "artifacts.leourbina.com",
    label: "Self-Hosted Lab",
    status: "connected",
    isActive: false,
    folderCount: 1,
    pendingChangesCount: 0,
    connectorIds: ["claude-code"],
    duplicateLabel: false,
  },
  {
    instanceId: "inst-paused",
    origin: "https://staging.open-artifacts.app",
    host: "staging.open-artifacts.app",
    label: "Staging Sandbox",
    status: "paused",
    isActive: false,
    folderCount: 0,
    pendingChangesCount: 0,
    connectorIds: [],
    duplicateLabel: false,
  },
];

const SAMPLE_CONNECTORS: readonly ConnectorItemState[] = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    configPath: "/Users/leo/.claude.json",
    detected: true,
    configured: true,
    localVerified: true,
    status: "connected",
  },
  {
    id: "cursor",
    displayName: "Cursor",
    configPath: "/Users/leo/.cursor/mcp.json",
    detected: true,
    status: "installed",
  },
  {
    id: "codex",
    displayName: "Codex CLI",
    configPath: "/Users/leo/.codex/config.toml",
    detected: true,
    configured: true,
    localVerified: true,
    status: "connected",
  },
];

const SAMPLE_MULTI_FOLDERS: readonly InstanceUiFolder[] = [
  {
    folderId: "mf-1",
    instanceId: "inst-hq",
    instanceOrigin: "https://hq.open-artifacts.app",
    instanceHost: "hq.open-artifacts.app",
    remoteFolderId: "rf-1",
    rootPath: "/Users/leo/Documents/Design Specs",
    displayName: "Design Specs",
    paused: false,
    status: "synced",
    pendingCount: 0,
  },
  {
    folderId: "mf-2",
    instanceId: "inst-self",
    instanceOrigin: "https://artifacts.leourbina.com",
    instanceHost: "artifacts.leourbina.com",
    remoteFolderId: "rf-2",
    rootPath: "/Users/leo/Desktop/Runbooks",
    displayName: "Runbooks",
    paused: true,
    status: "paused",
    pendingCount: 0,
  },
  {
    folderId: "mf-3",
    instanceId: "inst-hq",
    instanceOrigin: "https://hq.open-artifacts.app",
    instanceHost: "hq.open-artifacts.app",
    remoteFolderId: "rf-3",
    rootPath: "/Users/leo/Desktop/Broken",
    displayName: "Broken",
    paused: false,
    status: "error",
    pendingCount: 1,
  },
];

describe("Desktop SettingsView #6175 4-item consolidation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("renders App & Updates cards, live helper health status, main-process Copy diagnostics under a denied renderer clipboard, no duplicate Appearance picker, and hides inner tabs when hideSectionTabs is true", async () => {
    const deniedWrite = vi
      .fn()
      .mockRejectedValue(
        new DOMException("Write permission denied", "NotAllowedError"),
      );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: deniedWrite },
    });
    const bridge = mockBridge();

    const { rerender } = render(
      <SettingsView
        os="mac"
        theme="light"
        origin="https://hq.open-artifacts.app"
        offline={false}
        section="app-updates"
        hideSectionTabs
        helperState="running"
        select={vi.fn()}
        apps={<div>Apps content</div>}
        onHelper={vi.fn()}
        localSync
        folders={[]}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onPickFolder={vi.fn()}
        bridge={bridge}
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
      screen.getByRole("heading", { level: 2, name: "Startup & tray" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Local helper status")).toBeInTheDocument();
    expect(screen.getByText("Healthy")).toHaveAttribute(
      "data-desktop-helper-status",
      "running",
    );
    expect(
      screen.getByRole("button", { name: "Copy diagnostics" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Review status" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Show logs" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Updates" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Check for updates" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Tools & setup" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Install CLI tools" }),
    ).toBeInTheDocument();
    expect(
      (await screen.findAllByText(/Version 1\.9\.4/)).length,
    ).toBeGreaterThanOrEqual(1);

    // Must route through scoped main-process settings("diagnostics") IPC, never hitting denied renderer clipboard.
    fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    await waitFor(() =>
      expect(bridge.app.settings).toHaveBeenCalledWith("diagnostics"),
    );
    expect(deniedWrite).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(
      screen.getByText("Diagnostics copied to clipboard."),
    ).toBeInTheDocument();

    // Error from main-process diagnostics IPC must surface cleanly and reset Copied state.
    if (bridge.app.settings) {
      vi.mocked(bridge.app.settings).mockRejectedValueOnce(
        new Error("Clipboard unavailable"),
      );
    }
    fireEvent.click(screen.getByRole("button", { name: "Copied" }));
    expect(
      await screen.findByText("Could not copy diagnostics. Try again."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy diagnostics" }),
    ).toBeInTheDocument();

    // Unavailable helper status must explicitly render Unknown, never fake Healthy.
    rerender(
      <SettingsView
        os="mac"
        theme="light"
        origin="https://hq.open-artifacts.app"
        offline={false}
        section="app-updates"
        hideSectionTabs
        helperState={undefined}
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
    expect(screen.getByText("Unknown")).toHaveAttribute(
      "data-desktop-helper-status",
      "unknown",
    );

    rerender(
      <SettingsView
        os="mac"
        theme="light"
        origin="https://hq.open-artifacts.app"
        offline={false}
        section="app-updates"
        hideSectionTabs
        helperState="error"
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
    expect(screen.getByText("Needs attention")).toHaveAttribute(
      "data-desktop-helper-status",
      "error",
    );
  });

  it("renders redesigned Workspaces card with neutral tiles + Add workspace in header for multi-instance and preserves legacy Instances markup when redesigned is false", () => {
    const { container, rerender } = render(
      <InstancesSettingsSection
        instances={SAMPLE_INSTANCES}
        activeInstanceId="inst-hq"
        redesigned
        onSwitch={vi.fn()}
        onReconnect={vi.fn()}
        onManage={vi.fn()}
        onAdd={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("heading", { level: 1, name: "Workspaces" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Saved instances" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add workspace" })).toHaveClass(
      "oa-d-btn-primary",
    );
    expect(container.querySelectorAll(".oa-d-ws-tile")).toHaveLength(3);
    expect(container.querySelectorAll(".oa-d-ws-tile.current")).toHaveLength(1);
    expect(screen.getByText("Current")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Switch" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Reconnect" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Manage" })).toHaveLength(3);

    rerender(
      <InstancesSettingsSection
        instances={SAMPLE_INSTANCES}
        activeInstanceId="inst-hq"
        redesigned={false}
        onSwitch={vi.fn()}
        onReconnect={vi.fn()}
        onManage={vi.fn()}
        onAdd={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("heading", { level: 3, name: "Instances" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Add instance" }),
    ).toBeInTheDocument();
    expect(container.querySelectorAll(".oa-d-ws-tile")).toHaveLength(0);
  });

  it("renders redesigned Synced Folders Active sync pairs for multi-instance with destination folder + working Pause/Resume/Retry and preserves legacy layout when off", async () => {
    const onPauseMultiFolder = vi.fn().mockResolvedValue(undefined);
    const onResumeMultiFolder = vi.fn().mockResolvedValue(undefined);
    const onRetryMultiFolder = vi.fn();

    const { rerender } = render(
      <SettingsView
        os="mac"
        theme="light"
        origin="https://hq.open-artifacts.app"
        offline={false}
        section="folders"
        hideSectionTabs
        select={vi.fn()}
        apps={<div>Apps content</div>}
        onHelper={vi.fn()}
        localSync
        folders={[]}
        multiFolders={SAMPLE_MULTI_FOLDERS}
        onPauseMultiFolder={onPauseMultiFolder}
        onResumeMultiFolder={onResumeMultiFolder}
        onRetryMultiFolder={onRetryMultiFolder}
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
      screen.getByRole("heading", { level: 1, name: "Synced Folders" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Active sync pairs" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add folder" })).toHaveClass(
      "oa-d-btn-primary",
    );
    expect(
      screen.getByText(/hq\.open-artifacts\.app\/Design Specs/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/artifacts\.leourbina\.com\/Runbooks/),
    ).toBeInTheDocument();

    const pauseButtons = screen.getAllByRole("button", { name: "Pause" });
    expect(pauseButtons).toHaveLength(2);
    if (pauseButtons[0]) fireEvent.click(pauseButtons[0]);
    await waitFor(() =>
      expect(onPauseMultiFolder).toHaveBeenCalledWith("inst-hq", "mf-1"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() =>
      expect(onResumeMultiFolder).toHaveBeenCalledWith("inst-self", "mf-2"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryMultiFolder).toHaveBeenCalledWith("inst-hq", "mf-3");

    rerender(
      <SettingsView
        os="mac"
        theme="light"
        origin="https://hq.open-artifacts.app"
        offline={false}
        section="folders"
        hideSectionTabs={false}
        select={vi.fn()}
        apps={<div>Apps content</div>}
        onHelper={vi.fn()}
        localSync
        folders={[]}
        multiFolders={SAMPLE_MULTI_FOLDERS}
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
      screen.getByRole("heading", { level: 3, name: "Synced folders" }),
    ).toBeInTheDocument();
  });

  it("renders redesigned Desktop AI Apps with flat Local harnesses detected rows (configPath + status pill + Connect/Disconnect) and preserves legacy grouped switches when off", () => {
    const onConnect = vi.fn();
    const onDisconnect = vi.fn();
    const redesignedApps = (
      <ConnectorsPanel
        connectors={SAMPLE_CONNECTORS}
        mcpUrl="https://hq.open-artifacts.app/mcp"
        theme="light"
        os="mac"
        redesigned
        onConnect={onConnect}
        onDisconnect={onDisconnect}
        onRedetect={vi.fn()}
      />
    );
    const { rerender } = render(
      <SettingsView
        os="mac"
        theme="light"
        origin="https://hq.open-artifacts.app"
        offline={false}
        section="apps"
        hideSectionTabs
        select={vi.fn()}
        apps={redesignedApps}
        onHelper={vi.fn()}
        localSync
        folders={[]}
        contextBootstrapEnabled
        onImportMemories={vi.fn()}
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
      screen.getByRole("heading", { level: 1, name: "Desktop AI Apps" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: "Local harnesses detected",
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rescan" })).toBeInTheDocument();
    expect(screen.queryByText("Connect your AI apps")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByText("~/.claude.json")).toBeInTheDocument();
    expect(screen.getByText("~/.cursor/mcp.json")).toBeInTheDocument();
    expect(screen.getByText("~/.codex/config.toml")).toBeInTheDocument();
    expect(screen.getAllByText("Connected")).toHaveLength(2);
    expect(screen.getByText("Not connected")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Connect Cursor" }));
    expect(onConnect).toHaveBeenCalledWith("cursor");

    fireEvent.click(
      screen.getByRole("button", { name: "Disconnect Claude Code" }),
    );
    expect(onDisconnect).toHaveBeenCalledWith("claude-code");

    expect(
      screen.getByRole("heading", { level: 2, name: "Memory import" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Import memories" }),
    ).toBeInTheDocument();

    const legacyApps = (
      <ConnectorsPanel
        connectors={SAMPLE_CONNECTORS}
        mcpUrl="https://hq.open-artifacts.app/mcp"
        theme="light"
        os="mac"
        redesigned={false}
        onConnect={onConnect}
        onDisconnect={onDisconnect}
        onRedetect={vi.fn()}
      />
    );
    rerender(
      <SettingsView
        os="mac"
        theme="light"
        origin="https://hq.open-artifacts.app"
        offline={false}
        section="apps"
        hideSectionTabs={false}
        select={vi.fn()}
        apps={legacyApps}
        onHelper={vi.fn()}
        localSync
        folders={[]}
        contextBootstrapEnabled
        onImportMemories={vi.fn()}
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
    expect(screen.getByText("Connect your AI apps")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Re-check" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("switch")).toHaveLength(3);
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
