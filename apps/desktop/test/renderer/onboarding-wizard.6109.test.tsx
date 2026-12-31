import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChromeDesktopApi } from "../../src/preload/chrome-bridge.ts";
import {
  type BackgroundMemoryScanApi,
  connectedMemoryHarnessesOf,
  OnboardingConnectView,
  runBackgroundMemoryImport,
} from "../../src/renderer/components/OnboardingConnectView.tsx";
import { DesktopApp } from "../../src/renderer/DesktopApp.tsx";
import type { ConnectorItemState } from "../../src/renderer/types.ts";

const disconnectedConnectors: ConnectorItemState[] = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    configPath: null,
    detected: true,
    status: "installed",
  },
  {
    id: "codex",
    displayName: "Codex",
    configPath: null,
    detected: true,
    status: "installed",
  },
  {
    id: "cursor",
    displayName: "Cursor",
    configPath: null,
    detected: true,
    status: "installed",
  },
];

const mixedConnectors: ConnectorItemState[] = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    configPath: null,
    detected: true,
    status: "connected",
    localVerified: true,
  },
  {
    id: "codex",
    displayName: "Codex",
    configPath: null,
    detected: true,
    status: "installed",
  },
  {
    id: "cursor",
    displayName: "Cursor",
    configPath: null,
    detected: true,
    status: "installed",
  },
];

function makeMemoryScanMock(): BackgroundMemoryScanApi {
  return {
    detect: vi.fn().mockResolvedValue({
      ok: true,
      sinceDays: 90,
      matchedApps: 2,
      totalSessions: 5,
      sources: [
        {
          harness: "claude-code",
          displayName: "Claude Code",
          sessions: 3,
          status: "ok",
          core: true,
        },
        {
          harness: "codex",
          displayName: "Codex",
          sessions: 2,
          status: "ok",
          core: true,
        },
      ],
    }),
    run: vi.fn().mockResolvedValue({
      ok: true,
      scanId: "scan_6109_1",
      sinceDays: 90,
      transcriptsOnly: true,
      items: [
        {
          id: "sig_1",
          title: "Workflow preference",
          sourceLabel: "Claude Code",
          quote: "Prefer concise specs",
          masked: false,
          signalIndices: [0, 1],
          excerptCount: 2,
          serializedBytes: 120,
        },
      ],
      baseEnvelopeBytes: 64,
      totalSignals: 2,
      serializedBytes: 184,
      maxBytes: 65536,
      maxSignals: 50,
      redactionCount: 1,
      scannedSessions: 3,
      truncatedCount: 0,
      harnesses: [],
    }),
    cancel: vi.fn().mockResolvedValue({ ok: true }),
    submit: vi.fn().mockResolvedValue({
      ok: true,
      receiptId: "rec_1",
      pending: 2,
      stagedCount: 2,
      skippedCount: 0,
      replayed: false,
    }),
    checkReceipt: vi.fn().mockResolvedValue({ ok: false }),
    getReceipt: vi.fn().mockResolvedValue({ ok: true, receipt: null }),
    clearReceipt: vi.fn().mockResolvedValue({ ok: true }),
  };
}

function makeDesktopBridge(opts: {
  signedIn?: boolean;
  wizardOnboarding?: boolean;
  wizardResumeStep4?: boolean;
  contextBootstrapEnabled?: boolean;
  connectors?: ConnectorItemState[];
}) {
  let stateListener: ((payload: unknown) => void) | null = null;
  const bridge: ChromeDesktopApi = {
    auth: {
      status: vi.fn().mockResolvedValue({
        signedIn: opts.signedIn ?? true,
        instanceOrigin: "https://acme.open-artifacts.app",
      }),
      startSignIn: vi.fn().mockResolvedValue({
        ok: true,
        instanceOrigin: "https://acme.open-artifacts.app",
      }),
      cancelSignIn: vi.fn().mockResolvedValue({ ok: true }),
      signOut: vi.fn().mockResolvedValue({ ok: true }),
      reopenBrowser: vi.fn().mockResolvedValue({ ok: true }),
    },
    tabs: {
      list: vi.fn().mockResolvedValue({
        homeTab: {
          id: "home",
          url: "https://acme.open-artifacts.app/",
          title: "Library",
          pinned: true,
          dirty: false,
          zone: "server",
          canGoBack: false,
          canGoForward: false,
        },
        visibleTabs: [],
        overflowTabs: [],
        activeTabId: "home",
        dirtyTabIds: [],
      }),
      open: vi.fn().mockResolvedValue({ ok: true }),
      activate: vi.fn().mockResolvedValue({ ok: true }),
      close: vi.fn().mockResolvedValue({ ok: true }),
      reopenClosed: vi.fn().mockResolvedValue({ ok: true }),
      navigate: vi.fn().mockResolvedValue({ ok: true }),
      reload: vi.fn().mockResolvedValue({ ok: true }),
    },
    connectors: {
      detect: vi.fn().mockResolvedValue(opts.connectors ?? mixedConnectors),
      connect: vi.fn().mockResolvedValue({ ok: true }),
      disconnect: vi.fn().mockResolvedValue({ ok: true }),
      restart: vi.fn().mockResolvedValue({ ok: true }),
      copy: vi.fn().mockResolvedValue({ ok: true }),
      download: vi.fn().mockResolvedValue({ ok: true }),
    },
    folders: {
      list: vi.fn().mockResolvedValue([]),
      pickAndAdd: vi.fn().mockResolvedValue({}),
      remove: vi.fn().mockResolvedValue({ ok: true }),
      pause: vi.fn().mockResolvedValue({ ok: true }),
      resume: vi.fn().mockResolvedValue({ ok: true }),
      retry: vi.fn().mockResolvedValue({ ok: true }),
      openLocal: vi.fn().mockResolvedValue({ ok: true }),
      resolveDelete: vi.fn().mockResolvedValue({ ok: true }),
      resolveConflict: vi.fn().mockResolvedValue({ ok: true }),
      resolveAttach: vi.fn().mockResolvedValue({ ok: true }),
      thumbnail: vi.fn().mockResolvedValue(null),
    },
    bus: {
      status: vi.fn().mockResolvedValue({ state: "running" }),
      action: vi.fn().mockResolvedValue({ ok: true }),
    },
    app: {
      status: vi.fn().mockResolvedValue({
        offline: false,
        localSyncEnabled: false,
        desktopFirstOnboarding: false,
        wizardOnboarding: opts.wizardOnboarding ?? false,
        wizardResumeStep4: opts.wizardResumeStep4 ?? false,
        contextBootstrapEnabled: opts.contextBootstrapEnabled ?? true,
        memoryDistillEnabled: true,
        workspaceHosted: true,
        busStatus: { state: "running" },
      }),
      quit: vi.fn().mockResolvedValue({ ok: true }),
      checkUpdates: vi.fn().mockResolvedValue({ status: "idle" }),
      restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
      setViewVisible: vi.fn().mockResolvedValue({ ok: true }),
      openExternal: vi.fn().mockResolvedValue({ ok: true }),
      readCachedDoc: vi.fn().mockResolvedValue(null),
      getSettings: vi.fn().mockResolvedValue({}),
      setSetting: vi.fn().mockResolvedValue({ ok: true }),
    },
    instances: {
      list: vi.fn().mockResolvedValue({
        activeId: "inst_1",
        instances: [
          {
            id: "inst_1",
            origin: "https://acme.open-artifacts.app",
            label: "Acme",
            signedIn: true,
          },
        ],
      }),
      add: vi.fn().mockResolvedValue({ ok: true }),
      switch: vi.fn().mockResolvedValue({ ok: true }),
      openWindow: vi.fn().mockResolvedValue({ ok: true }),
      signOut: vi.fn().mockResolvedValue({ ok: true }),
      remove: vi.fn().mockResolvedValue({ ok: true }),
      getConnectorGrants: vi.fn().mockResolvedValue([]),
      setConnectorGrants: vi.fn().mockResolvedValue({ ok: true }),
      listFolders: vi.fn().mockResolvedValue([]),
      pickAndAddFolder: vi.fn().mockResolvedValue({ ok: true }),
      removeFolder: vi.fn().mockResolvedValue({ ok: true }),
      pauseFolder: vi.fn().mockResolvedValue({ ok: true }),
      resumeFolder: vi.fn().mockResolvedValue({ ok: true }),
      retryFolder: vi.fn().mockResolvedValue({ ok: true }),
    },
    memoryScan: makeMemoryScanMock(),
    events: {
      onQuitGuard: vi.fn().mockReturnValue(() => {}),
      onStateChanged: vi.fn((listener: (payload: unknown) => void) => {
        stateListener = listener;
        return () => {
          stateListener = null;
        };
      }),
    },
  } as unknown as ChromeDesktopApi;

  return {
    bridge,
    emitStateChanged: (payload: unknown) => stateListener?.(payload),
  };
}

describe("OnboardingConnectView #6109 Screen 4 Desktop Wizard", () => {
  it("keeps Variation A v4 unchanged when wizardV1 is false", () => {
    render(
      <OnboardingConnectView
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={disconnectedConnectors}
        onConnect={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    expect(
      document.querySelector("[data-onboarding-wizard-desktop-s4]"),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Open Workspace →" }),
    ).toBeVisible();
  });

  it("advances immediately to Step 5 while background memory import runs strictly for connected sources", async () => {
    const onWizardStep = vi.fn();
    let resolveDetect!: (v: unknown) => void;
    const memoryScan = makeMemoryScanMock();
    (memoryScan.detect as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDetect = resolve;
        }),
    );

    // Case A: zero connected apps -> checkbox disabled, zero memoryScan calls, bgMemoryOptIn=false
    const { rerender } = render(
      <OnboardingConnectView
        wizardV1
        contextBootstrapEnabled
        memoryScan={memoryScan}
        onWizardStep={onWizardStep}
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={disconnectedConnectors}
        onConnect={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    expect(connectedMemoryHarnessesOf(disconnectedConnectors)).toEqual([]);
    const disabledCheckbox = screen.getByRole("checkbox");
    expect(disabledCheckbox).toBeDisabled();
    expect(disabledCheckbox).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));
    expect(memoryScan.detect).not.toHaveBeenCalled();
    expect(onWizardStep).toHaveBeenCalledWith(5, { bgMemoryOptIn: false });

    // Case B: only Claude Code is connected (Codex is disconnected) -> advances IMMEDIATELY before detect resolves, and scans ONLY ["claude-code"]
    onWizardStep.mockClear();
    rerender(
      <OnboardingConnectView
        wizardV1
        contextBootstrapEnabled
        memoryScan={memoryScan}
        onWizardStep={onWizardStep}
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={mixedConnectors}
        onConnect={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    expect(connectedMemoryHarnessesOf(mixedConnectors)).toEqual([
      "claude-code",
    ]);
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(document.querySelector(".oa-setup.oa-onboard-body")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));
    // Immediate advance to Step 5 BEFORE detect/run/submit complete (and never prematurely marking bgMemoryOptIn=true)
    expect(onWizardStep).toHaveBeenCalledTimes(1);
    expect(onWizardStep).toHaveBeenCalledWith(5, {});
    expect(memoryScan.detect).toHaveBeenCalledTimes(1);
    expect(memoryScan.run).not.toHaveBeenCalled();

    // Resolve background detect -> finishes run + submit strictly for connected claude-code only
    resolveDetect({
      ok: true,
      sinceDays: 90,
      matchedApps: 2,
      totalSessions: 5,
      sources: [
        {
          harness: "claude-code",
          displayName: "Claude Code",
          sessions: 3,
          status: "ok",
          core: true,
        },
        {
          harness: "codex",
          displayName: "Codex",
          sessions: 2,
          status: "ok",
          core: true,
        },
      ],
    });

    await waitFor(() => {
      expect(memoryScan.run).toHaveBeenCalledWith({
        harnesses: ["claude-code"],
        sinceDays: 90,
        transcriptsOnly: true,
      });
      expect(memoryScan.submit).toHaveBeenCalledWith({
        scanId: "scan_6109_1",
        keptSignalIndices: [0, 1],
        wizardBackgroundImport: true,
      });
    });
  });

  it("resets busy state on workspace switch and never lets workspace A's late detect cancel workspace B's in-flight run", async () => {
    const onWizardStep = vi.fn();
    let resolveFirstDetect!: (v: unknown) => void;
    let resolveSecondRun!: (v: unknown) => void;
    const memoryScan = makeMemoryScanMock();
    (memoryScan.detect as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstDetect = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        sinceDays: 90,
        matchedApps: 1,
        totalSessions: 3,
        sources: [
          {
            harness: "claude-code",
            displayName: "Claude Code",
            sessions: 3,
            status: "ok",
            core: true,
          },
        ],
      });
    (memoryScan.run as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecondRun = resolve;
        }),
    );

    const { rerender } = render(
      <OnboardingConnectView
        wizardV1
        contextBootstrapEnabled
        memoryScan={memoryScan}
        onWizardStep={onWizardStep}
        os="mac"
        theme="light"
        workspaceHost="ws-one.open-artifacts.app"
        mcpUrl="https://ws-one.open-artifacts.app/mcp"
        connectors={mixedConnectors}
        onConnect={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    // 1. Start workspace A (detect held)
    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));
    expect(
      document.querySelector('[data-wizard-memory-status="running"]'),
    ).not.toBeNull();
    expect(memoryScan.detect).toHaveBeenCalledTimes(1);

    // 2. Switch workspace prop mid-scan WITHOUT unmounting -> cancels ONCE at abort time and clears busy state
    rerender(
      <OnboardingConnectView
        wizardV1
        contextBootstrapEnabled
        memoryScan={memoryScan}
        onWizardStep={onWizardStep}
        os="mac"
        theme="light"
        workspaceHost="ws-two.open-artifacts.app"
        mcpUrl="https://ws-two.open-artifacts.app/mcp"
        connectors={mixedConnectors}
        onConnect={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    expect(memoryScan.cancel).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector('[data-wizard-memory-status="running"]'),
    ).toBeNull();

    // 3. Start workspace B -> B enters in-flight run
    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));
    await waitFor(() => {
      expect(memoryScan.detect).toHaveBeenCalledTimes(2);
      expect(memoryScan.run).toHaveBeenCalledTimes(1);
    });

    // 4. Resolve workspace A's stale detect WHILE workspace B's run is in flight -> MUST NOT call global cancel again!
    resolveFirstDetect({
      ok: true,
      sinceDays: 90,
      matchedApps: 1,
      totalSessions: 3,
      sources: [
        {
          harness: "claude-code",
          displayName: "Claude Code",
          sessions: 3,
          status: "ok",
          core: true,
        },
      ],
    });
    await Promise.resolve();
    expect(memoryScan.cancel).toHaveBeenCalledTimes(1);

    // 5. Resolve workspace B's run -> B completes submit cleanly (not cancelled)
    resolveSecondRun({
      ok: true,
      scanId: "scan_ws_two",
      sinceDays: 90,
      transcriptsOnly: true,
      items: [
        {
          id: "sig_b",
          title: "WS B preference",
          sourceLabel: "Claude Code",
          quote: "Keep specs short",
          masked: false,
          signalIndices: [0],
          excerptCount: 1,
          serializedBytes: 80,
        },
      ],
      baseEnvelopeBytes: 64,
      totalSignals: 1,
      serializedBytes: 144,
      maxBytes: 65536,
      maxSignals: 50,
      redactionCount: 0,
      scannedSessions: 3,
      truncatedCount: 0,
      harnesses: [],
    });

    await waitFor(() => {
      expect(memoryScan.submit).toHaveBeenCalledWith({
        scanId: "scan_ws_two",
        keptSignalIndices: [0],
        wizardBackgroundImport: true,
      });
      expect(
        document.querySelector('[data-wizard-memory-status="submitted"]'),
      ).not.toBeNull();
    });
    expect(memoryScan.cancel).toHaveBeenCalledTimes(1);
  });

  it("rechecks currently connected harnesses on Retry after failure so disconnected apps are never scanned", async () => {
    const onWizardStep = vi.fn();
    const memoryScan = makeMemoryScanMock();
    (memoryScan.submit as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      code: "processing_unavailable",
      error: "Memory processing unavailable right now.",
    });

    const bothConnected: ConnectorItemState[] = [
      {
        id: "claude-code",
        displayName: "Claude Code",
        configPath: null,
        detected: true,
        status: "connected",
        localVerified: true,
      },
      {
        id: "codex",
        displayName: "Codex",
        configPath: null,
        detected: true,
        status: "connected",
        localVerified: true,
      },
    ];
    const onlyCodexConnected: ConnectorItemState[] = [
      {
        id: "claude-code",
        displayName: "Claude Code",
        configPath: null,
        detected: true,
        status: "installed",
      },
      {
        id: "codex",
        displayName: "Codex",
        configPath: null,
        detected: true,
        status: "connected",
        localVerified: true,
      },
    ];

    const { rerender } = render(
      <OnboardingConnectView
        wizardV1
        contextBootstrapEnabled
        memoryScan={memoryScan}
        onWizardStep={onWizardStep}
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={bothConnected}
        onConnect={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));
    expect(onWizardStep).toHaveBeenCalledWith(5, {});

    await waitFor(() => {
      expect(
        screen.getByText("Memory processing unavailable right now."),
      ).toBeVisible();
    });
    expect(memoryScan.run).toHaveBeenLastCalledWith({
      harnesses: ["claude-code", "codex"],
      sinceDays: 90,
      transcriptsOnly: true,
    });

    // Disconnect Claude Code before clicking Retry -> Retry must only scan ["codex"]
    rerender(
      <OnboardingConnectView
        wizardV1
        contextBootstrapEnabled
        memoryScan={memoryScan}
        onWizardStep={onWizardStep}
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={onlyCodexConnected}
        onConnect={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(memoryScan.run).toHaveBeenLastCalledWith({
        harnesses: ["codex"],
        sinceDays: 90,
        transcriptsOnly: true,
      });
      expect(
        document.querySelector('[data-wizard-memory-status="submitted"]'),
      ).not.toBeNull();
    });
  });

  it("does not record opt-in when contextBootstrapEnabled is false or skipped", () => {
    const onWizardStep = vi.fn();
    const memoryScan = makeMemoryScanMock();

    render(
      <OnboardingConnectView
        wizardV1
        contextBootstrapEnabled={false}
        memoryScan={memoryScan}
        onWizardStep={onWizardStep}
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={mixedConnectors}
        onConnect={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    expect(document.querySelector("[data-wizard-bg-memory-optin]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));
    expect(memoryScan.detect).not.toHaveBeenCalled();
    expect(onWizardStep).toHaveBeenCalledWith(5, { bgMemoryOptIn: false });
  });

  it("runBackgroundMemoryImport honors AbortSignal cancellation without issuing extra global cancel IPC", async () => {
    const memoryScan = makeMemoryScanMock();
    const ac = new AbortController();
    ac.abort();
    await expect(
      runBackgroundMemoryImport(memoryScan, ["claude-code"], {
        signal: ac.signal,
      }),
    ).resolves.toEqual({ status: "cancelled" });
    expect(memoryScan.cancel).not.toHaveBeenCalled();
    expect(memoryScan.detect).not.toHaveBeenCalled();
  });
});

describe("DesktopApp #6109 wizard routing (bridge switch, fresh sign-in, returning user)", () => {
  it("switches from active workspace to native ConnectorSetup Step 4 when workspace bridge sends force onboarding", async () => {
    const { bridge, emitStateChanged } = makeDesktopBridge({
      signedIn: true,
      wizardOnboarding: true,
      wizardResumeStep4: false,
    });

    render(<DesktopApp bridge={bridge} />);

    // Initially stays in workspace (returning user or Step 1-3 in webview)
    await waitFor(() => {
      expect(bridge.app.status).toHaveBeenCalled();
    });
    expect(
      document.querySelector("[data-onboarding-wizard-desktop-s4]"),
    ).toBeNull();

    // Workspace calls window.oaDesktop.openOnboardingConnect() -> emits screen: onboarding, force: true
    emitStateChanged({
      screen: "onboarding",
      force: true,
      wizardOnboarding: true,
      wizardResumeStep4: true,
      contextBootstrapEnabled: true,
    });

    await waitFor(() => {
      expect(
        document.querySelector("[data-onboarding-wizard-desktop-s4]"),
      ).not.toBeNull();
    });
    expect(document.querySelector(".oa-setup.oa-onboard-body")).not.toBeNull();
  });

  it("routes fresh sign-in (Step 1) and returning users to workspace instead of trapping in Step 4", async () => {
    const { bridge } = makeDesktopBridge({
      signedIn: false,
      wizardOnboarding: true,
      wizardResumeStep4: false,
    });

    // After sign-in completes, auth.status reports signedIn: true
    (bridge.auth.status as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ signedIn: false })
      .mockResolvedValue({
        signedIn: true,
        instanceOrigin: "https://acme.open-artifacts.app",
      });

    render(<DesktopApp bridge={bridge} />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /^Sign in$/i }),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /^Sign in$/i }));

    const input = await screen.findByRole("textbox");
    fireEvent.change(input, {
      target: { value: "https://acme.open-artifacts.app" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));

    // Server says wizardResumeStep4=false (fresh Step 1 or returning user) -> lands in workspace, NOT Step 4!
    await waitFor(() => {
      expect(bridge.auth.startSignIn).toHaveBeenCalled();
      expect(document.querySelector(".oa-win")).not.toBeNull();
    });
    expect(
      document.querySelector("[data-onboarding-wizard-desktop-s4]"),
    ).toBeNull();
  });

  it("resumes directly at Step 4 ConnectorSetup on sign-in when server reports wizardResumeStep4=true", async () => {
    const { bridge } = makeDesktopBridge({
      signedIn: false,
      wizardOnboarding: true,
      wizardResumeStep4: true,
    });

    (bridge.auth.status as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ signedIn: false })
      .mockResolvedValue({
        signedIn: true,
        instanceOrigin: "https://acme.open-artifacts.app",
      });

    render(<DesktopApp bridge={bridge} />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /^Sign in$/i }),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /^Sign in$/i }));

    const input = await screen.findByRole("textbox");
    fireEvent.change(input, {
      target: { value: "https://acme.open-artifacts.app" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));

    await waitFor(() => {
      expect(
        document.querySelector("[data-onboarding-wizard-desktop-s4]"),
      ).not.toBeNull();
    });
    expect(document.querySelector(".oa-setup.oa-onboard-body")).not.toBeNull();
  });

  it("keeps background memory import alive after advancing to Step 5 and shows Retry recovery on workspace if submit fails", async () => {
    const { bridge, emitStateChanged } = makeDesktopBridge({
      signedIn: true,
      wizardOnboarding: true,
      wizardResumeStep4: false,
      contextBootstrapEnabled: true,
      connectors: mixedConnectors,
    });
    let resolveDetect!: (v: unknown) => void;
    const scan = bridge.memoryScan as BackgroundMemoryScanApi;
    (scan.detect as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDetect = resolve;
        }),
    );
    (scan.submit as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      code: "processing_unavailable",
      error: "Background memory import failed temporarily.",
    });

    render(<DesktopApp bridge={bridge} />);

    await waitFor(() => {
      expect(bridge.app.status).toHaveBeenCalled();
    });

    // Enter Desktop Step 4 via workspace bridge force event
    emitStateChanged({
      screen: "onboarding",
      force: true,
      wizardOnboarding: true,
      wizardResumeStep4: true,
      contextBootstrapEnabled: true,
    });

    await waitFor(() => {
      expect(
        document.querySelector("[data-onboarding-wizard-desktop-s4]"),
      ).not.toBeNull();
      expect(screen.getByRole("checkbox")).toBeChecked();
    });

    // Click Continue -> advances IMMEDIATELY to Step 5 (unmounting Screen 4) while detect is still pending
    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));
    expect(bridge.tabs.open).toHaveBeenCalledWith(
      "https://acme.open-artifacts.app/?wizardStep=5",
    );
    expect(scan.detect).toHaveBeenCalledTimes(1);
    expect(scan.cancel).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(
        document.querySelector("[data-onboarding-wizard-desktop-s4]"),
      ).toBeNull();
      expect(document.querySelector(".oa-win")).not.toBeNull();
    });

    // Background scan continues after Screen 4 unmounted and hits submit failure -> recovery dialog appears on workspace
    resolveDetect({
      ok: true,
      sinceDays: 90,
      matchedApps: 2,
      totalSessions: 5,
      sources: [
        {
          harness: "claude-code",
          displayName: "Claude Code",
          sessions: 3,
          status: "ok",
          core: true,
        },
        {
          harness: "codex",
          displayName: "Codex",
          sessions: 2,
          status: "ok",
          core: true,
        },
      ],
    });

    await waitFor(() => {
      expect(
        document.querySelector("[data-bg-memory-error-dialog]"),
      ).not.toBeNull();
      expect(
        screen.getByText("Background memory import failed temporarily."),
      ).toBeVisible();
    });
    expect(scan.run).toHaveBeenCalledWith({
      harnesses: ["claude-code"],
      sinceDays: 90,
      transcriptsOnly: true,
    });

    // Clicking Retry import restarts the scan in background and clears the recovery dialog on success
    fireEvent.click(screen.getByRole("button", { name: "Retry import" }));
    await waitFor(() => {
      expect(
        document.querySelector("[data-bg-memory-error-dialog]"),
      ).toBeNull();
      expect(scan.submit).toHaveBeenCalledTimes(2);
    });
  });
});
