import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChromeDesktopApi } from "../../src/preload/chrome-bridge.ts";
import {
  InstanceDialog,
  InstanceSwitcherPopover,
  type InstanceUiSummary,
  validateInstanceAddress,
} from "../../src/renderer/components/InstancesUi.tsx";
import { Titlebar } from "../../src/renderer/components/Titlebar.tsx";
import { TrayPopover } from "../../src/renderer/components/TrayPopover.tsx";
import { DesktopApp } from "../../src/renderer/DesktopApp.tsx";

const INST_HQ: InstanceUiSummary = {
  instanceId: "inst_hq",
  origin: "https://hq.open-artifacts.app",
  host: "hq.open-artifacts.app",
  label: "HQ",
  status: "connected",
  isActive: true,
  folderCount: 1,
  pendingChangesCount: 0,
  connectorIds: ["claude-code"],
  duplicateLabel: false,
};

const INST_PERSONAL: InstanceUiSummary = {
  instanceId: "inst_personal",
  origin: "https://artifacts.example.org",
  host: "artifacts.example.org",
  label: "Personal",
  status: "connected",
  isActive: false,
  folderCount: 1,
  pendingChangesCount: 0,
  connectorIds: [],
  duplicateLabel: false,
};

const INST_DUP_LABEL: InstanceUiSummary = {
  instanceId: "inst_dup",
  origin: "https://personal-eu.example.org",
  host: "personal-eu.example.org",
  label: "Personal",
  status: "paused",
  isActive: false,
  folderCount: 1,
  pendingChangesCount: 2,
  connectorIds: [],
  duplicateLabel: true,
};

function makeMultiBridge(overrides: Partial<ChromeDesktopApi> = {}) {
  const snapshot = {
    activeInstanceId: INST_HQ.instanceId,
    instances: [INST_HQ, INST_PERSONAL, INST_DUP_LABEL],
    connectorGrants: { "claude-code": [INST_HQ.instanceId] },
  };
  const foldersByInstance: Record<string, unknown[]> = {
    [INST_HQ.instanceId]: [
      {
        folderId: "fld_hq",
        instanceId: INST_HQ.instanceId,
        instanceOrigin: INST_HQ.origin,
        remoteFolderId: "rem_1",
        rootPath: "/Users/leo/Documents/Release notes",
        displayName: "Release notes",
        paused: false,
        status: "synced",
        pendingCount: 0,
      },
    ],
    [INST_PERSONAL.instanceId]: [
      {
        folderId: "fld_personal",
        instanceId: INST_PERSONAL.instanceId,
        instanceOrigin: INST_PERSONAL.origin,
        remoteFolderId: "rem_2",
        rootPath: "/Users/leo/Documents/Notes",
        displayName: "Notes",
        paused: false,
        status: "error",
        pendingCount: 1,
      },
    ],
    [INST_DUP_LABEL.instanceId]: [
      {
        folderId: "fld_dup",
        instanceId: INST_DUP_LABEL.instanceId,
        instanceOrigin: INST_DUP_LABEL.origin,
        remoteFolderId: "rem_3",
        rootPath: "/Users/leo/Documents/Brand",
        displayName: "Brand",
        paused: true,
        status: "paused",
        pendingCount: 0,
      },
    ],
  };

  const instancesApi = {
    list: vi.fn().mockResolvedValue(snapshot),
    add: vi.fn().mockResolvedValue({
      ok: true,
      instance: {
        instanceId: "inst_new",
        origin: "https://team.example.com",
        host: "team.example.com",
      },
      snapshot: {
        ...snapshot,
        activeInstanceId: "inst_new",
        instances: [
          ...snapshot.instances,
          {
            instanceId: "inst_new",
            origin: "https://team.example.com",
            host: "team.example.com",
            label: "Team",
            status: "needs_signin",
            isActive: true,
            folderCount: 0,
            pendingChangesCount: 0,
            connectorIds: [],
            duplicateLabel: false,
          },
        ],
      },
    }),
    switch: vi.fn().mockResolvedValue({
      ...snapshot,
      activeInstanceId: INST_PERSONAL.instanceId,
      instances: snapshot.instances.map((i) => ({
        ...i,
        isActive: i.instanceId === INST_PERSONAL.instanceId,
      })),
    }),
    openWindow: vi.fn().mockResolvedValue({ ok: true }),
    signOut: vi.fn().mockResolvedValue({ ok: true, snapshot }),
    remove: vi.fn().mockResolvedValue({
      ok: true,
      remainingCount: 2,
      requiresSignIn: false,
      snapshot: {
        ...snapshot,
        instances: [INST_PERSONAL, INST_DUP_LABEL],
        activeInstanceId: INST_PERSONAL.instanceId,
      },
    }),
    getConnectorGrants: vi.fn().mockResolvedValue([INST_HQ.instanceId]),
    setConnectorGrants: vi.fn().mockResolvedValue({
      ok: true,
      connectorId: "claude-code",
      grants: [INST_HQ.instanceId, INST_PERSONAL.instanceId],
      snapshot: {
        ...snapshot,
        connectorGrants: {
          "claude-code": [INST_HQ.instanceId, INST_PERSONAL.instanceId],
        },
      },
    }),
    listFolders: vi
      .fn()
      .mockImplementation((id: string) =>
        Promise.resolve(foldersByInstance[id] ?? []),
      ),
    pickAndAddFolder: vi.fn().mockResolvedValue({
      canceled: false,
      ok: false,
      code: "FOLDER_PATH_OVERLAP",
      existingOrigin: INST_HQ.origin,
      error: "Path overlaps",
    }),
    removeFolder: vi.fn().mockResolvedValue({ ok: true }),
    pauseFolder: vi.fn().mockResolvedValue({ ok: true }),
    resumeFolder: vi.fn().mockResolvedValue({ ok: true }),
    retryFolder: vi.fn().mockResolvedValue({ ok: true }),
  };

  const bridge: ChromeDesktopApi = {
    tabs: {
      list: vi.fn().mockResolvedValue({
        homeTab: {
          id: "tab_home",
          url: `${INST_HQ.origin}/`,
          title: "Home",
          zone: "server",
          pinned: true,
          dirty: false,
        },
        visibleTabs: [],
        overflowTabs: [],
        activeTabId: "tab_home",
        dirtyTabIds: [],
      }),
      open: vi.fn().mockResolvedValue({}),
      close: vi.fn().mockResolvedValue({}),
      activate: vi.fn().mockResolvedValue({}),
    },
    auth: {
      startSignIn: vi.fn().mockResolvedValue({ ok: true }),
      signOut: vi.fn().mockResolvedValue({ ok: true }),
      status: vi.fn().mockResolvedValue({
        signedIn: true,
        instanceOrigin: INST_HQ.origin,
      }),
    },
    connectors: {
      detect: vi.fn().mockResolvedValue([
        {
          id: "claude-code",
          displayName: "Claude Code",
          configPath: "/Users/leo/.claude.json",
          detected: true,
          status: "connected",
          localVerified: true,
        },
      ]),
      connect: vi.fn().mockResolvedValue({ ok: true }),
      updateAll: vi.fn().mockResolvedValue({ ok: true }),
    },
    folders: {
      pickAndAdd: vi.fn().mockResolvedValue({ canceled: true }),
      list: vi.fn().mockResolvedValue([]),
      remove: vi.fn().mockResolvedValue({ ok: true }),
    },
    app: {
      status: vi.fn().mockResolvedValue({
        localSyncEnabled: true,
        busStatus: { state: "running", hubConnected: true },
        offline: false,
      }),
      settings: vi.fn().mockResolvedValue({
        tray: true,
        login: true,
        bin: "/usr/local/bin",
        packaged: true,
        system: "macOS",
        version: "0.649.0",
      }),
      checkUpdates: vi.fn().mockResolvedValue({}),
      restartToUpdate: vi.fn().mockResolvedValue({}),
    },
    instances: instancesApi,
    ...overrides,
  };

  return { bridge, instancesApi };
}

describe("validateInstanceAddress", () => {
  it("validates canonical HTTPS origins and rejects duplicates and bad inputs", () => {
    expect(
      validateInstanceAddress("team.example.com", [INST_HQ.origin]),
    ).toEqual({
      ok: true,
      origin: "https://team.example.com",
      host: "team.example.com",
    });

    expect(
      validateInstanceAddress("https://hq.open-artifacts.app", [
        INST_HQ.origin,
      ]),
    ).toEqual({
      ok: false,
      error: "Already added. Select this instance in the switcher.",
    });

    for (const bad of [
      "",
      "http://team.example.com",
      "https://team.example.com/path",
      "https://team.example.com?a=1",
      "https://team.example.com#hash",
      "https://user:pass@team.example.com",
      "localhost",
    ]) {
      expect(validateInstanceAddress(bad, [])).toEqual({
        ok: false,
        error: "Enter an HTTPS host without a path.",
      });
    }

    expect(validateInstanceAddress("http://127.0.0.1:8787", [], true)).toEqual({
      ok: true,
      origin: "http://127.0.0.1:8787",
      host: "127.0.0.1:8787",
    });
  });
});

describe("InstanceSwitcherPopover & Titlebar integration (#4283)", () => {
  it("shows full hostnames including duplicate labels and restores focus on Escape", () => {
    const onClose = vi.fn();
    const triggerRef = { current: document.createElement("button") };
    document.body.appendChild(triggerRef.current);

    render(
      <InstanceSwitcherPopover
        open
        instances={[INST_HQ, INST_PERSONAL, INST_DUP_LABEL]}
        activeInstanceId={INST_HQ.instanceId}
        triggerRef={triggerRef}
        onSwitch={vi.fn()}
        onOpenWindow={vi.fn()}
        onAdd={vi.fn()}
        onManage={vi.fn()}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Switch instance" });
    expect(dialog).toHaveTextContent("hq.open-artifacts.app");
    expect(dialog).toHaveTextContent("artifacts.example.org");
    expect(dialog).toHaveTextContent("personal-eu.example.org");
    expect(
      screen.getByRole("button", {
        name: "Open personal-eu.example.org in new window",
      }),
    ).toBeVisible();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    triggerRef.current.remove();
  });

  it("blocks sign-out and removal when pending changes exist", () => {
    const onReconnect = vi.fn();
    const onConfirmRemove = vi.fn();
    render(
      <InstanceDialog
        mode="remove"
        target={INST_DUP_LABEL}
        instances={[INST_HQ, INST_DUP_LABEL]}
        activeInstanceId={INST_HQ.instanceId}
        onClose={vi.fn()}
        onAddSubmit={vi.fn()}
        onOpenSignOut={vi.fn()}
        onOpenRemove={vi.fn()}
        onSignIn={vi.fn()}
        onConfirmSignOut={vi.fn()}
        onConfirmRemove={onConfirmRemove}
        onReconnect={onReconnect}
        onPickFolderForInstance={vi.fn()}
        onSaveConnectorGrants={vi.fn()}
      />,
    );

    expect(screen.getByText("personal-eu.example.org")).toBeVisible();
    expect(
      screen.getByText(/Reconnect to sync pending edits before continuing/),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Remove instance" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(onReconnect).toHaveBeenCalledWith(INST_DUP_LABEL.instanceId);
    expect(onConfirmRemove).not.toHaveBeenCalled();
  });
});

describe("DesktopApp multi-instance flows (#4283)", () => {
  it("hydrates multi-instance switcher, switches optimistically, opens Quick Open with hosts, and manages folders/AI access", async () => {
    const { bridge, instancesApi } = makeMultiBridge();
    render(<DesktopApp bridge={bridge} />);

    const switcher = await screen.findByRole("button", {
      name: /Switch instance \(hq\.open-artifacts\.app\)/,
    });
    expect(switcher).toHaveTextContent("HQ");

    // Open switcher and switch to Personal
    fireEvent.click(switcher);
    fireEvent.click(screen.getByText("artifacts.example.org"));
    await waitFor(() =>
      expect(instancesApi.switch).toHaveBeenCalledWith(
        INST_PERSONAL.instanceId,
      ),
    );

    // Open Quick Open and confirm full hostnames appear for duplicate labels
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const palette = await screen.findByRole("dialog", { name: "Quick Open" });
    expect(palette).toHaveTextContent("hq.open-artifacts.app");
    expect(palette).toHaveTextContent("artifacts.example.org");
    expect(palette).toHaveTextContent("personal-eu.example.org");
    fireEvent.click(screen.getByText("Manage instances"));

    // Settings -> Instances screen
    expect(
      await screen.findByText(
        "Switch here or use the title bar. Other instances stay connected.",
      ),
    ).toBeVisible();

    // Settings -> Synced folders shows target host and Retry on error row
    fireEvent.click(screen.getByRole("button", { name: "Synced folders" }));
    expect(
      await screen.findByText(/hq\.open-artifacts\.app \/ Release notes/),
    ).toBeVisible();
    expect(
      screen.getByText(/artifacts\.example\.org \/ Notes · Error/),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(instancesApi.retryFolder).toHaveBeenCalledWith(
        INST_PERSONAL.instanceId,
        "fld_personal",
      ),
    );

    // Path overlap error stays inline and never redirects
    fireEvent.click(screen.getByRole("button", { name: "Choose folder" }));
    fireEvent.click(withinDialog("Set sync destination", "Choose folder"));
    expect(
      await screen.findAllByText(
        "Already synced to hq.open-artifacts.app. Choose another local path.",
      ),
    ).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // AI apps: new instance starts unchecked; failed save rolls back cleanly
    instancesApi.setConnectorGrants.mockResolvedValueOnce({
      ok: false,
      error: "Connector config is read-only.",
      grants: [INST_HQ.instanceId],
    });
    fireEvent.click(screen.getByRole("button", { name: "AI apps" }));
    fireEvent.click(await screen.findByRole("button", { name: "Configure" }));
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes[0]).toBeChecked();
    expect(checkboxes[1]).not.toBeChecked();
    expect(checkboxes[2]).toBeDisabled();

    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByRole("button", { name: "Save access" }));
    expect(
      await screen.findByText("Connector config is read-only."),
    ).toBeVisible();
    await waitFor(() => expect(checkboxes[1]).not.toBeChecked());
  });

  it("returns to Sign in when the last instance is removed", async () => {
    const { bridge, instancesApi } = makeMultiBridge();
    instancesApi.list.mockResolvedValueOnce({
      activeInstanceId: INST_HQ.instanceId,
      instances: [INST_HQ],
      connectorGrants: {},
    });
    instancesApi.remove.mockResolvedValueOnce({
      ok: true,
      remainingCount: 0,
      requiresSignIn: true,
      snapshot: {
        activeInstanceId: null,
        instances: [],
        connectorGrants: {},
      },
    });
    render(<DesktopApp bridge={bridge} />);
    const switcher = await screen.findByRole("button", {
      name: /Switch instance/,
    });
    fireEvent.click(switcher);
    fireEvent.click(screen.getByRole("button", { name: "Manage instances" }));
    fireEvent.click(await screen.findByRole("button", { name: "Manage" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove…" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove instance" }));
    await waitFor(() => expect(instancesApi.remove).toHaveBeenCalledOnce());
    expect(
      await screen.findByRole("heading", {
        name: /Sign in to your workspace/i,
      }),
    ).toBeVisible();
  });

  it("keeps single-instance mode hidden when instances bridge is absent", async () => {
    const { bridge } = makeMultiBridge({ instances: undefined });
    render(<DesktopApp bridge={bridge} />);
    await waitFor(() => expect(bridge.app.status).toHaveBeenCalled());
    expect(
      screen.queryByRole("button", { name: /Switch instance/ }),
    ).toBeNull();
  });

  it("preserves InstanceDialog input, folder destination, and checkbox state across background refreshes", () => {
    const noop = vi.fn();
    const baseProps = {
      target: null,
      instances: [INST_HQ, INST_PERSONAL],
      activeInstanceId: INST_HQ.instanceId,
      connector: { id: "claude-code" as const, displayName: "Claude Code" },
      connectorGrants: [INST_HQ.instanceId],
      onClose: noop,
      onAddSubmit: noop,
      onOpenSignOut: noop,
      onOpenRemove: noop,
      onSignIn: noop,
      onConfirmSignOut: noop,
      onConfirmRemove: noop,
      onReconnect: noop,
      onPickFolderForInstance: noop,
      onSaveConnectorGrants: noop,
    };

    // 1. Add dialog asks only for the address (no Label field) and preserves input across refreshes.
    const { rerender } = render(<InstanceDialog {...baseProps} mode="add" />);
    const addrInput = screen.getByLabelText("Instance address");
    expect(screen.queryByLabelText("Label (optional)")).toBeNull();
    fireEvent.change(addrInput, { target: { value: "team.example.com" } });
    rerender(
      <InstanceDialog
        {...baseProps}
        mode="add"
        instances={[{ ...INST_HQ }, { ...INST_PERSONAL }]}
      />,
    );
    expect(addrInput).toHaveValue("team.example.com");

    // 1b. Manage dialog has only Close, Remove, Sign out (no Open in new window button).
    rerender(<InstanceDialog {...baseProps} mode="manage" target={INST_HQ} />);
    expect(
      screen.queryByRole("button", { name: "Open in new window" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Remove…" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Sign out…" })).toBeVisible();

    // 2. Folder destination dialog preserves chosen destination across background refresh.
    rerender(<InstanceDialog {...baseProps} mode="folder" />);
    const select = screen.getByLabelText("Instance");
    fireEvent.change(select, { target: { value: INST_PERSONAL.instanceId } });
    rerender(
      <InstanceDialog
        {...baseProps}
        mode="folder"
        instances={[{ ...INST_HQ }, { ...INST_PERSONAL }]}
      />,
    );
    expect(select).toHaveValue(INST_PERSONAL.instanceId);

    // 3. AI apps dialog preserves toggled checkboxes across background refresh.
    rerender(<InstanceDialog {...baseProps} mode="apps" />);
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes[1]).not.toBeChecked();
    fireEvent.click(boxes[1]);
    expect(boxes[1]).toBeChecked();
    rerender(
      <InstanceDialog
        {...baseProps}
        mode="apps"
        instances={[{ ...INST_HQ }, { ...INST_PERSONAL }]}
        connectorGrants={[INST_HQ.instanceId]}
      />,
    );
    expect(boxes[1]).toBeChecked();
  });

  it("surfaces switch rollback and open-window errors visibly on workspace and hides webview", async () => {
    const setViewVisible = vi.fn().mockResolvedValue({ ok: true });
    const { bridge, instancesApi } = makeMultiBridge();
    const bridgeWithView: ChromeDesktopApi = {
      ...bridge,
      app: { ...bridge.app, setViewVisible },
    };
    instancesApi.switch.mockResolvedValueOnce({
      ok: false,
      error: "Session expired for artifacts.example.org.",
    });
    instancesApi.openWindow.mockResolvedValueOnce({
      ok: false,
      error: "Opening a separate window is unavailable.",
    });

    render(<DesktopApp bridge={bridgeWithView} />);
    const switcher = await screen.findByRole("button", {
      name: /Switch instance/,
    });

    // Switch failure on workspace shows visible alert and rolls back switcher label.
    fireEvent.click(switcher);
    fireEvent.click(screen.getByText("artifacts.example.org"));
    expect(
      await screen.findByText("Session expired for artifacts.example.org."),
    ).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Session expired for artifacts.example.org.",
    );
    expect(setViewVisible).toHaveBeenCalledWith(false, true);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(
      screen.queryByText("Session expired for artifacts.example.org."),
    ).toBeNull();

    // Open-window failure from switcher popover on workspace shows visible alert.
    fireEvent.click(switcher);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Open artifacts.example.org in new window",
      }),
    );
    expect(
      await screen.findByText("Opening a separate window is unavailable."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(
      screen.queryByText("Opening a separate window is unavailable."),
    ).toBeNull();
  });

  it("guards stale multiFolders responses against race conditions in refreshState", async () => {
    let resolveSlow!: (folders: unknown[]) => void;
    let stateChangedListener: ((payload: unknown) => void) | undefined;
    const { bridge, instancesApi } = makeMultiBridge({
      events: {
        onQuitGuard: () => () => {},
        onStateChanged: (fn) => {
          stateChangedListener = fn;
          return () => {};
        },
      },
    });
    let callNum = 0;
    instancesApi.listFolders.mockImplementation((id: string) => {
      callNum += 1;
      // First refresh's HQ folder list resolves slowly with stale folder name.
      if (callNum === 1 && id === INST_HQ.instanceId) {
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      }
      if (id === INST_HQ.instanceId) {
        return Promise.resolve([
          {
            folderId: "fld_fresh",
            instanceId: INST_HQ.instanceId,
            instanceOrigin: INST_HQ.origin,
            remoteFolderId: "rem_fresh",
            rootPath: "/Users/leo/Fresh",
            displayName: "Fresh Folder",
            paused: false,
            status: "synced",
            pendingCount: 0,
          },
        ]);
      }
      return Promise.resolve([]);
    });

    render(<DesktopApp bridge={bridge} />);
    await waitFor(() => expect(resolveSlow).toBeDefined());

    // Trigger a newer refresh before the first refresh finishes.
    stateChangedListener?.({});
    const switcher = await screen.findByRole("button", {
      name: /Switch instance/,
    });
    fireEvent.click(switcher);
    fireEvent.click(screen.getByRole("button", { name: "Manage instances" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Synced folders" }),
    );
    expect(await screen.findByText(/Fresh Folder/)).toBeVisible();

    // Now resolve the stale first request and confirm Fresh Folder is NOT overwritten.
    resolveSlow([
      {
        folderId: "fld_stale",
        instanceId: INST_HQ.instanceId,
        instanceOrigin: INST_HQ.origin,
        remoteFolderId: "rem_stale",
        rootPath: "/Users/leo/Stale",
        displayName: "Stale Folder",
        paused: false,
        status: "synced",
        pendingCount: 0,
      },
    ]);
    await waitFor(() => {
      expect(screen.getByText(/Fresh Folder/)).toBeVisible();
      expect(screen.queryByText(/Stale Folder/)).toBeNull();
    });
  });

  it("allows http://[::1] dev HTTP origins in DesktopApp Add Instance dialog", async () => {
    const ipv6Inst: InstanceUiSummary = {
      ...INST_HQ,
      origin: "http://[::1]:8787",
      host: "[::1]:8787",
      label: "Local IPv6",
    };
    const { bridge, instancesApi } = makeMultiBridge({
      auth: {
        startSignIn: vi.fn().mockResolvedValue({ ok: true }),
        signOut: vi.fn().mockResolvedValue({ ok: true }),
        status: vi.fn().mockResolvedValue({
          signedIn: true,
          instanceOrigin: "http://[::1]:8787",
        }),
      },
    });
    instancesApi.list.mockResolvedValue({
      activeInstanceId: ipv6Inst.instanceId,
      instances: [ipv6Inst],
      connectorGrants: {},
    });
    instancesApi.add.mockResolvedValue({
      ok: true,
      instance: {
        instanceId: "inst_ipv6_2",
        origin: "http://[::1]:9797",
        host: "[::1]:9797",
      },
      snapshot: {
        activeInstanceId: ipv6Inst.instanceId,
        instances: [ipv6Inst],
        connectorGrants: {},
      },
    });

    render(<DesktopApp bridge={bridge} />);
    const switcher = await screen.findByRole("button", {
      name: /Switch instance/,
    });
    fireEvent.click(switcher);
    fireEvent.click(screen.getByRole("button", { name: "Add instance" }));
    fireEvent.change(screen.getByLabelText("Instance address"), {
      target: { value: "http://[::1]:9797" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() =>
      expect(instancesApi.add).toHaveBeenCalledWith({
        origin: "http://[::1]:9797",
        setActive: false,
      }),
    );
  });

  it("keeps Settings -> Instances mounted when user opens Manage instances while an optimistic switch is in flight", async () => {
    let resolveSwitch!: (value: unknown) => void;
    const { bridge, instancesApi } = makeMultiBridge();
    instancesApi.switch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSwitch = resolve;
        }),
    );

    render(<DesktopApp bridge={bridge} />);
    const switcher = await screen.findByRole("button", {
      name: /Switch instance \(hq\.open-artifacts\.app\)/,
    });

    // Trigger optimistic switch to Personal (IPC stays pending).
    fireEvent.click(switcher);
    fireEvent.click(screen.getByText("artifacts.example.org"));
    await waitFor(() => expect(resolveSwitch).toBeDefined());

    // Immediately navigate to Settings -> Instances while the switch is in flight.
    fireEvent.click(
      screen.getByRole("button", {
        name: /Switch instance \(artifacts\.example\.org\)/,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Manage instances" }));
    const manageButtons = await screen.findAllByRole("button", {
      name: "Manage",
    });
    expect(manageButtons.length).toBeGreaterThan(0);

    // Resolving the earlier switch must NOT yank the user out of Settings -> Instances.
    resolveSwitch({
      activeInstanceId: INST_PERSONAL.instanceId,
      instances: [
        { ...INST_HQ, isActive: false },
        { ...INST_PERSONAL, isActive: true },
        INST_DUP_LABEL,
      ],
      connectorGrants: { "claude-code": [INST_HQ.instanceId] },
    });

    await waitFor(() => {
      expect(
        screen.getByText(
          "Switch here or use the title bar. Other instances stay connected.",
        ),
      ).toBeVisible();
    });
    // Clicking Manage still opens the Manage dialog cleanly (never detached).
    fireEvent.click(screen.getAllByRole("button", { name: "Manage" })[1]);
    expect(
      await screen.findByRole("dialog", { name: "Personal" }),
    ).toBeVisible();
  });
});

describe("TrayPopover multi-instance status (#4283)", () => {
  it("keeps Sign in visible when signed out and triggers open-workspace", () => {
    const onAction = vi.fn();
    render(
      <TrayPopover
        os="mac"
        trayState={{
          platform: "darwin",
          signedIn: false,
          syncStatus: "synced",
          pendingDecisions: 0,
          paused: false,
          folders: [],
        }}
        onAction={onAction}
      />,
    );
    expect(screen.getByText("Signed out")).toBeVisible();
    const signInBtn = screen.getByRole("button", { name: "Sign in" });
    expect(signInBtn).toBeVisible();
    fireEvent.click(signInBtn);
    expect(onAction).toHaveBeenCalledWith("open-workspace");
    expect(
      screen.getByRole("button", { name: /Quit Open Artifacts/ }),
    ).toBeVisible();
  });
  it("renders per-host helper and folder status rows and emits instance:<id>", () => {
    const onAction = vi.fn();
    render(
      <TrayPopover
        os="mac"
        trayState={{
          platform: "darwin",
          syncStatus: "synced",
          pendingDecisions: 0,
          paused: false,
          folders: [],
          instances: [
            {
              instanceId: "inst_hq",
              origin: "https://hq.open-artifacts.app",
              host: "hq.open-artifacts.app",
              label: "HQ",
              connectionStatus: "connected",
              helperStatus: "connected",
              folderCount: 1,
              syncedFolderCount: 1,
              pausedFolderCount: 0,
              pendingChangesCount: 0,
              isActive: true,
            },
            {
              instanceId: "inst_studio",
              origin: "https://studio.example.org",
              host: "studio.example.org",
              label: "Studio",
              connectionStatus: "paused",
              helperStatus: "offline",
              folderCount: 1,
              syncedFolderCount: 0,
              pausedFolderCount: 1,
              pendingChangesCount: 0,
              isActive: false,
            },
          ],
        }}
        onAction={onAction}
      />,
    );

    expect(screen.getByText("Desktop status")).toBeVisible();
    expect(screen.getByText("hq.open-artifacts.app")).toBeVisible();
    expect(
      screen.getByText(/Helper connected · 1 synced folder/),
    ).toBeVisible();
    expect(screen.getByText(/Helper offline · Sync paused/)).toBeVisible();

    fireEvent.click(screen.getByText("studio.example.org"));
    expect(onAction).toHaveBeenCalledWith("instance:inst_studio");
  });

  it("keeps Back to workspace clickable alongside #oa-instance-switch and Checking helper pill at narrow widths", () => {
    const onActivateTab = vi.fn();
    const onToggleInstanceMenu = vi.fn();
    render(
      <Titlebar
        os="mac"
        snapshot={{
          homeTab: {
            id: "tab_home",
            url: "http://localhost:8847/",
            title: "Workspace",
            zone: "server",
            pinned: true,
            dirty: false,
          },
          activeTabId: "tab_home",
          visibleTabs: [],
          overflowTabs: [],
          dirtyTabIds: [],
        }}
        suppressActiveTab
        offline={false}
        busState="offline"
        instances={[
          {
            instanceId: "inst_local",
            origin: "http://localhost:8847",
            host: "localhost:8847",
            label: "localhost:8847",
            status: "connected",
            isActive: true,
            folderCount: 1,
            pendingChangesCount: 0,
            connectorIds: [],
            duplicateLabel: false,
          },
        ]}
        activeInstanceId="inst_local"
        onActivateTab={onActivateTab}
        onCloseTab={vi.fn()}
        onToggleInstanceMenu={onToggleInstanceMenu}
        onWindowMinimize={vi.fn()}
        onWindowMaximize={vi.fn()}
        onWindowClose={vi.fn()}
      />,
    );

    const switchBtn = screen.getByRole("button", {
      name: "Switch instance (localhost:8847)",
    });
    const backBtn = screen.getByRole("button", { name: "Back to workspace" });
    const helperBtn = screen.getByRole("button", { name: "Checking helper" });
    expect(switchBtn).toBeVisible();
    expect(backBtn).toBeVisible();
    expect(helperBtn).toBeVisible();
    expect(backBtn.closest(".oa-tab-strip")).not.toBeNull();
    expect(backBtn.closest(".oa-tb-right")).toBeNull();
    expect(switchBtn.closest(".oa-tb-left")).toBe(
      backBtn.closest(".oa-tb-left"),
    );
    fireEvent.click(backBtn);
    expect(onActivateTab).toHaveBeenCalledWith("tab_home");

    // Verify instances.css allows #oa-instance-switch to shrink and clips .oa-tb-left at <=560px
    // so long host labels + Checking helper can never push .oa-tab-home under .oa-tb-right.
    const css = readFileSync(
      resolve(
        import.meta.dirname,
        "../../src/renderer/components/instances.css",
      ),
      "utf8",
    );
    expect(css).toMatch(
      /\.oa-inst-switch\s*\{[^}]*flex:\s*0\s+1\s+auto;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s,
    );
    expect(css).toMatch(
      /@media\s*\(max-width:\s*560px\)\s*\{[^@]*\.oa-titlebar\s+\.oa-tb-left\s*\{[^}]*overflow-x:\s*clip;/s,
    );
    expect(css).toMatch(
      /@media\s*\(max-width:\s*560px\)\s*\{[^@]*\.oa-titlebar\s+\.oa-tab-strip\s*\{[^}]*min-width:\s*46px;/s,
    );
    expect(css).toMatch(
      /@media\s*\(max-width:\s*560px\)\s*\{[^@]*\.oa-titlebar\[data-failed-tab\]\s+\.oa-inst-switch\s*\{[^}]*width:\s*28px;/s,
    );
    expect(css).toMatch(
      /\.oa-titlebar\[data-failed-tab\]\s+\.oa-inst-switch-label,\s*\.oa-titlebar\[data-failed-tab\]\s+\.oa-inst-switch\s+svg\s*\{\s*display:\s*none;\s*\}/s,
    );
  });
});

function withinDialog(dialogName: string, buttonName: string): HTMLElement {
  const dialog = screen.getByRole("dialog", { name: dialogName });
  const btn = Array.from(dialog.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === buttonName,
  );
  if (!btn) throw new Error(`Button ${buttonName} not found in ${dialogName}`);
  return btn;
}
