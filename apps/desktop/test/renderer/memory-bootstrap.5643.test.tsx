import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChromeDesktopApi } from "../../src/preload/chrome-bridge.ts";
import { MemoryBootstrapView } from "../../src/renderer/components/MemoryBootstrapView.tsx";
import { OnboardingConnectView } from "../../src/renderer/components/OnboardingConnectView.tsx";
import { SettingsView } from "../../src/renderer/components/SettingsView.tsx";
import { DesktopShell } from "../../src/renderer/DesktopShell.tsx";
import type { ConnectorItemState } from "../../src/renderer/types.ts";

const SAMPLE_CONNECTORS: ConnectorItemState[] = [
  {
    id: "claude-desktop",
    displayName: "Claude Desktop",
    configPath:
      "~/Library/Application Support/Claude/claude_desktop_config.json",
    detected: true,
    status: "installed",
  },
];

const EMPTY_TAB_SNAPSHOT = {
  homeTab: {
    id: "home",
    url: "https://atlas.open-artifacts.app/",
    title: "Home",
    zone: "server" as const,
    pinned: true,
    dirty: false,
  },
  visibleTabs: [],
  overflowTabs: [],
  activeTabId: "home",
  dirtyTabIds: [],
};

function makeMockMemoryScan(
  overrides: Partial<NonNullable<ChromeDesktopApi["memoryScan"]>> = {},
): NonNullable<ChromeDesktopApi["memoryScan"]> {
  return {
    detect: vi.fn(async (sinceDays = 90) => ({
      ok: true,
      sinceDays,
      matchedApps: 4,
      totalSessions: sinceDays === 30 ? 32 : 88,
      sources: [
        {
          harness: "claude-code",
          displayName: "Claude Code",
          sessions: sinceDays === 30 ? 15 : 42,
          status: "read",
          core: true,
        },
        {
          harness: "codex",
          displayName: "Codex",
          sessions: sinceDays === 30 ? 9 : 27,
          status: "read",
          core: true,
        },
        {
          harness: "antigravity",
          displayName: "Antigravity",
          sessions: sinceDays === 30 ? 5 : 13,
          status: "read",
          core: true,
        },
        {
          harness: "opencode",
          displayName: "OpenCode",
          sessions: sinceDays === 30 ? 3 : 6,
          status: "read",
          core: true,
        },
        {
          harness: "cursor",
          displayName: "Cursor",
          sessions: 0,
          status: "missing",
          core: true,
        },
        {
          harness: "gemini-cli",
          displayName: "Gemini CLI",
          sessions: 0,
          status: "missing",
          core: true,
        },
      ],
    })),
    run: vi.fn(async () => ({
      ok: true,
      scanId: "scan_preview_1",
      sinceDays: 90,
      transcriptsOnly: true,
      baseEnvelopeBytes: 256,
      totalSignals: 4,
      serializedBytes: 8400,
      maxBytes: 65536,
      maxSignals: 200,
      redactionCount: 1,
      scannedSessions: 88,
      truncatedCount: 0,
      harnesses: [
        {
          harness: "claude-code",
          displayName: "Claude Code",
          sessions: 42,
          files: 42,
        },
        { harness: "codex", displayName: "Codex", sessions: 27, files: 27 },
      ],
      items: [
        {
          id: "sig-0",
          title: "Write shorter release notes",
          sourceLabel: "Claude Code · 3 sessions",
          quote:
            "Please lead with what changed for the user and keep each note to one sentence.\n\nAudience and access\n\nCheck who gets the change before publishing.",
          masked: false,
          signalIndices: [0, 1],
          excerptCount: 2,
          serializedBytes: 4200,
        },
        {
          id: "sig-2",
          title: "Reuse Atlas colors",
          sourceLabel: "Codex · 2 sessions",
          quote:
            "Use the Atlas tokens here. Please remove [REDACTED:email] from examples.",
          project: "atlas",
          masked: true,
          signalIndices: [2],
          excerptCount: 1,
          serializedBytes: 1800,
        },
      ],
    })),
    cancel: vi.fn(async () => ({ ok: true })),
    submit: vi.fn(async ({ receiptId }) => ({
      ok: true,
      receiptId: receiptId ?? "rec_1108",
      pending: 5,
      stagedCount: 5,
      skippedCount: 0,
      replayed: false,
    })),
    checkReceipt: vi.fn(async (receiptId) => ({
      ok: true,
      receiptId,
      status: "completed",
      pending: 3,
    })),
    getReceipt: vi.fn(async () => null),
    clearReceipt: vi.fn(async () => ({ ok: true })),
    ...overrides,
  };
}

describe("#5643 Desktop MemoryBootstrap UI (DoR v16 parity)", () => {
  it("flag-off fails closed: existing Onboarding, Settings, and DesktopShell render zero bootstrap UI and fire zero scan calls", () => {
    const memoryScan = makeMockMemoryScan();
    const { unmount } = render(
      <OnboardingConnectView
        os="mac"
        theme="light"
        workspaceHost="atlas.open-artifacts.app"
        mcpUrl="https://atlas.open-artifacts.app/mcp"
        connectors={SAMPLE_CONNECTORS}
        onConnect={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );
    expect(screen.queryByText(/Import memories/i)).toBeNull();
    expect(memoryScan.detect).not.toHaveBeenCalled();
    unmount();

    const { unmount: unmountSettings } = render(
      <SettingsView
        os="mac"
        theme="light"
        origin="https://atlas.open-artifacts.app"
        offline={false}
        section="apps"
        select={vi.fn()}
        apps={<div>Apps slot</div>}
        onHelper={vi.fn()}
        localSync={false}
        folders={[]}
        onRefresh={vi.fn(async () => {})}
        onPickFolder={vi.fn()}
        bridge={
          {
            app: {
              settings: vi.fn(async () => ({})),
              status: vi.fn(),
              checkUpdates: vi.fn(),
              restartToUpdate: vi.fn(),
            },
            connectors: {
              detect: vi.fn(),
              connect: vi.fn(),
              updateAll: vi.fn(),
            },
            folders: { pickAndAdd: vi.fn(), list: vi.fn(), remove: vi.fn() },
            tabs: {
              list: vi.fn(),
              open: vi.fn(),
              close: vi.fn(),
              activate: vi.fn(),
            },
            auth: { startSignIn: vi.fn(), signOut: vi.fn(), status: vi.fn() },
          } as unknown as ChromeDesktopApi
        }
        switching={false}
        waiting={false}
        onSwitch={vi.fn()}
        onCancel={vi.fn()}
        onStart={vi.fn()}
        onExit={vi.fn()}
        onSignOut={vi.fn()}
      />,
    );
    expect(screen.queryByText(/Import memories/i)).toBeNull();
    unmountSettings();

    // Even if screen="memory-bootstrap" is passed while flag is off, DesktopShell refuses to render it.
    render(
      <DesktopShell
        os="mac"
        theme="light"
        screen="memory-bootstrap"
        contextBootstrapEnabled={false}
        memoryScan={memoryScan}
        tabSnapshot={EMPTY_TAB_SNAPSHOT}
      />,
    );
    expect(screen.queryByText("Import memories from conversations")).toBeNull();
    expect(memoryScan.detect).not.toHaveBeenCalled();
  });

  it("executes the full DoR v16 flow: Scan -> redacted preview -> remove/undo -> Suggest memories -> Review suggestions", async () => {
    const memoryScan = makeMockMemoryScan();
    const onOpenMemoryReview = vi.fn();
    const onOpenWebImport = vi.fn();
    const onSkip = vi.fn();

    const { container } = render(
      <MemoryBootstrapView
        os="mac"
        theme="light"
        workspaceHost="atlas.open-artifacts.app"
        hosted={true}
        distillEnabled={true}
        memoryScan={memoryScan}
        busState="running"
        onSkip={onSkip}
        onOpenWebImport={onOpenWebImport}
        onOpenMemoryReview={onOpenMemoryReview}
        onOpenMemory={vi.fn()}
      />,
    );

    // Step 1: Matched apps with v16 shortened "Scan" CTA.
    await screen.findByText("4 apps matched");
    expect(
      screen.getByRole("heading", {
        name: "Import memories from conversations",
      }),
    ).toBeVisible();
    expect(screen.getByText("42 sessions")).toBeVisible();
    expect(
      screen.getByText(
        "88 sessions selected. Scanning and secret masking run on this device. Review excerpts before sending anything.",
      ),
    ).toBeVisible();
    expect(
      screen.getByText("Only your messages. Excludes personal instructions."),
    ).toBeVisible();

    // Toggle "Transcripts only" updates description cleanly.
    fireEvent.click(screen.getByLabelText("Transcripts only"));
    expect(
      screen.getByText("Includes personal instructions for selected apps."),
    ).toBeVisible();

    // Change history window re-detects.
    fireEvent.change(screen.getByLabelText("Conversation history"), {
      target: { value: "30" },
    });
    await screen.findByText("15 sessions");
    expect(memoryScan.detect).toHaveBeenLastCalledWith(30);

    // Exact DoR v16 primary CTA label: "Scan" (never "Scan conversations").
    const scanBtn = screen.getByRole("button", { name: "Scan" });
    expect(scanBtn).toBeEnabled();
    fireEvent.click(scanBtn);

    // Step 2: Private preview (v14 grouped multi-paragraph + v15 "Suggest memories" + hosted billing copy).
    await screen.findByRole("heading", {
      name: "Review what leaves this device",
    });
    expect(screen.getByText(/Uses your Assistant credits\./)).toBeVisible();
    expect(screen.getByText("2 selected · 0 excluded")).toBeVisible();
    expect(screen.getByText(/About \d+ \/ 64 KiB/)).toBeVisible();
    expect(
      screen.getByText(
        "Check for sensitive details before sending. You’ll review each suggestion before saving it.",
      ),
    ).toBeVisible();
    expect(screen.getByText(/2 excerpts sent together/)).toBeVisible();
    expect(screen.getByText(/Project atlas · Masked/)).toBeVisible();

    // Remove and undo removal.
    const removeButtons = screen.getAllByRole("button", { name: "Remove" });
    fireEvent.click(removeButtons[1] as HTMLButtonElement);
    expect(screen.getByText("1 selected · 1 excluded")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Undo removal" }));
    expect(screen.getByText("2 selected · 0 excluded")).toBeVisible();

    // Remove all shows empty guard and disables "Suggest memories".
    for (const btn of screen.getAllByRole("button", { name: "Remove" })) {
      fireEvent.click(btn);
    }
    expect(
      screen.getByText("Nothing selected. Nothing will be sent or charged."),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Suggest memories" }),
    ).toBeDisabled();

    // Restore one excerpt and submit.
    fireEvent.click(screen.getByRole("button", { name: "Undo removal" }));
    fireEvent.click(screen.getByRole("button", { name: "Suggest memories" }));

    // Step 3: Ready to review -> Review suggestions opens /memory/review.
    await screen.findByRole("heading", { name: "5 suggested memories" });
    expect(
      screen.getByText(
        "Nothing saved yet. Review the suggestions now or return from Memory or Inbox.",
      ),
    ).toBeVisible();
    expect(memoryScan.submit).toHaveBeenCalledTimes(1);
    expect(memoryScan.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        scanId: "scan_preview_1",
        keptSignalIndices: [2],
      }),
    );

    // Zero em dashes and zero infra vendor names anywhere in rendered UI.
    expect(container.textContent).not.toContain("—");
    expect(container.textContent).not.toMatch(/cloudflare|anthropic|openai/i);

    fireEvent.click(screen.getByRole("button", { name: "Review suggestions" }));
    expect(onOpenMemoryReview).toHaveBeenCalledTimes(1);
  });

  it("renders self-hosted usage copy when hosted=false, empty matched state, and receipt recovery on dropped upload", async () => {
    const emptyScan = makeMockMemoryScan({
      detect: vi.fn(async () => ({
        ok: true,
        sinceDays: 90,
        matchedApps: 0,
        totalSessions: 0,
        sources: [
          {
            harness: "claude-code",
            displayName: "Claude Code",
            sessions: 0,
            status: "missing",
            core: true,
          },
        ],
      })),
    });
    const onOpenWebImport = vi.fn();
    const { unmount } = render(
      <MemoryBootstrapView
        os="mac"
        theme="dark"
        workspaceHost="docs.acme.internal"
        hosted={false}
        distillEnabled={true}
        memoryScan={emptyScan}
        onSkip={vi.fn()}
        onOpenWebImport={onOpenWebImport}
        onOpenMemoryReview={vi.fn()}
        onOpenMemory={vi.fn()}
      />,
    );
    await screen.findByText("No local conversations found");
    expect(
      screen.getByText("Use a web app or a conversation export."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Web apps" }));
    expect(onOpenWebImport).toHaveBeenCalledTimes(1);
    unmount();

    // Self-hosted billing copy + receipt recovery when submit drops.
    const dropScan = makeMockMemoryScan({
      submit: vi.fn(async () => ({
        ok: false,
        code: "receipt_pending",
        receiptId: "rec_dropped_999",
        error:
          "Connection dropped after upload. Check the receipt status before sending again.",
      })),
    });
    render(
      <MemoryBootstrapView
        os="win"
        theme="dark"
        workspaceHost="docs.acme.internal"
        hosted={false}
        distillEnabled={true}
        memoryScan={dropScan}
        onSkip={vi.fn()}
        onOpenWebImport={vi.fn()}
        onOpenMemoryReview={vi.fn()}
        onOpenMemory={vi.fn()}
      />,
    );
    await screen.findByText("4 apps matched");
    fireEvent.click(screen.getByRole("button", { name: "Scan" }));
    await screen.findByRole("heading", {
      name: "Review what leaves this device",
    });
    expect(
      screen.getByText(/Subject to workspace usage limits\./),
    ).toBeVisible();
    expect(screen.queryByText(/Assistant credits/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Suggest memories" }));
    await screen.findByText("Check your import");
    expect(
      screen.getByText(/Receipt rec_dropped_999 · docs\.acme\.internal/),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Scan" })).toBeDisabled();

    // Checking status resolves receipt cleanly without resending.
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    await waitFor(() => {
      expect(dropScan.checkReceipt).toHaveBeenCalledWith("rec_dropped_999");
    });
    await screen.findByRole("heading", { name: "3 suggested memories" });
  });

  it("renders blocked redaction and processing unavailable states cleanly", async () => {
    const blockedScan = makeMockMemoryScan({
      run: vi.fn(async () => ({
        ok: false,
        code: "redaction_unverified",
        error: "Could not verify on-device redaction. Nothing was sent.",
      })),
    });
    const { container, unmount } = render(
      <MemoryBootstrapView
        os="mac"
        theme="light"
        workspaceHost="atlas.open-artifacts.app"
        hosted={true}
        distillEnabled={true}
        memoryScan={blockedScan}
        onSkip={vi.fn()}
        onOpenWebImport={vi.fn()}
        onOpenMemoryReview={vi.fn()}
        onOpenMemory={vi.fn()}
      />,
    );
    await screen.findByText("4 apps matched");
    fireEvent.click(screen.getByRole("button", { name: "Scan" }));
    await screen.findByText("Couldn’t verify redaction");
    expect(
      screen.getByText(
        "Nothing was sent. Try again when the issue is resolved.",
      ),
    ).toBeVisible();
    // DoR v16 parity: no alert/red-edge class on inner message boxes.
    expect(container.querySelector(".oa-mb-box.is-alert")).toBeNull();
    unmount();

    const limitedScan = makeMockMemoryScan();
    render(
      <MemoryBootstrapView
        os="mac"
        theme="light"
        workspaceHost="atlas.open-artifacts.app"
        hosted={true}
        distillEnabled={false}
        memoryScan={limitedScan}
        onSkip={vi.fn()}
        onOpenWebImport={vi.fn()}
        onOpenMemoryReview={vi.fn()}
        onOpenMemory={vi.fn()}
      />,
    );
    await screen.findByText("4 apps matched");
    fireEvent.click(screen.getByRole("button", { name: "Scan" }));
    await screen.findByRole("heading", {
      name: "Review what leaves this device",
    });
    fireEvent.click(screen.getByRole("button", { name: "Suggest memories" }));
    await screen.findByText("Processing unavailable");
    expect(limitedScan.submit).not.toHaveBeenCalled();
  });

  it("guards Stop waiting against late submit resolution, omits empty sources box while detecting, and shows over-budget hint", async () => {
    let resolveDetect!: (v: unknown) => void;
    let resolveSubmit!: (v: unknown) => void;
    const raceScan = makeMockMemoryScan({
      detect: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveDetect = resolve;
          }),
      ),
      submit: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveSubmit = resolve;
          }),
      ),
    });

    const { container, unmount } = render(
      <MemoryBootstrapView
        os="mac"
        theme="light"
        workspaceHost="atlas.open-artifacts.app"
        hosted={true}
        distillEnabled={true}
        memoryScan={raceScan}
        onSkip={vi.fn()}
        onOpenWebImport={vi.fn()}
        onOpenMemoryReview={vi.fn()}
        onOpenMemory={vi.fn()}
      />,
    );

    // While detecting with zero sources, do NOT render an empty bordered .oa-mb-sources box.
    expect(container.querySelector(".oa-mb-sources")).toBeNull();

    resolveDetect({
      ok: true,
      sinceDays: 90,
      matchedApps: 1,
      totalSessions: 4,
      sources: [
        {
          harness: "claude-code",
          displayName: "Claude Code",
          sessions: 4,
          status: "read",
          core: true,
        },
      ],
    });
    await screen.findByText("1 app matched");
    expect(container.querySelector(".oa-mb-sources")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Scan" }));
    await screen.findByRole("heading", {
      name: "Review what leaves this device",
    });
    fireEvent.click(screen.getByRole("button", { name: "Suggest memories" }));
    await screen.findByRole("heading", { name: "Creating suggestions" });

    // Click "Stop waiting" before submit settles.
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    const statusStrip = await screen.findByRole("status");
    expect(statusStrip).toHaveTextContent(
      "Stopped waiting. Already-sent excerpts cannot be recalled.",
    );

    // Late rejection/receipt_pending from the cancelled submit must NOT overwrite the neutral strip with role="alert".
    resolveSubmit({
      ok: false,
      code: "receipt_pending",
      receiptId: "rec_late_001",
      error: "Late network failure",
    });
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent(
        "Stopped waiting. Already-sent excerpts cannot be recalled.",
      );
    });
    unmount();

    // Over-budget preview disables "Suggest memories" and shows an inline budget hint.
    const overBudgetScan = makeMockMemoryScan({
      run: vi.fn(async () => ({
        ok: true,
        scanId: "scan_over",
        sinceDays: 90,
        transcriptsOnly: true,
        baseEnvelopeBytes: 60_000,
        totalSignals: 1,
        serializedBytes: 70_000,
        maxBytes: 65_536,
        maxSignals: 200,
        redactionCount: 0,
        scannedSessions: 5,
        truncatedCount: 0,
        harnesses: [
          {
            harness: "claude-code",
            displayName: "Claude Code",
            sessions: 5,
            files: 5,
          },
        ],
        items: [
          {
            id: "sig-0",
            title: "Oversized excerpt",
            sourceLabel: "Claude Code · 1 session",
            quote: "Oversized body",
            masked: false,
            signalIndices: [0],
            excerptCount: 1,
            serializedBytes: 10_000,
          },
        ],
      })),
    });
    render(
      <MemoryBootstrapView
        os="mac"
        theme="light"
        workspaceHost="atlas.open-artifacts.app"
        hosted={true}
        distillEnabled={true}
        memoryScan={overBudgetScan}
        onSkip={vi.fn()}
        onOpenWebImport={vi.fn()}
        onOpenMemoryReview={vi.fn()}
        onOpenMemory={vi.fn()}
      />,
    );
    await screen.findByText("4 apps matched");
    fireEvent.click(screen.getByRole("button", { name: "Scan" }));
    await screen.findByRole("heading", {
      name: "Review what leaves this device",
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Remove some excerpts to stay within 64 KiB and 200 signals.",
    );
    expect(
      screen.getByRole("button", { name: "Suggest memories" }),
    ).toBeDisabled();
  });
});
