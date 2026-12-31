import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  type BackgroundMemoryScanApi,
  OnboardingConnectView,
  runBackgroundMemoryImport,
} from "../../src/renderer/components/OnboardingConnectView.tsx";
import type { ConnectorItemState } from "../../src/renderer/types.ts";

const sampleConnectors: ConnectorItemState[] = [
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
      scannedSessions: 5,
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

describe("OnboardingConnectView #6109 Screen 4 Desktop Wizard", () => {
  it("keeps Variation A v4 unchanged when wizardV1 is false", () => {
    render(
      <OnboardingConnectView
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={sampleConnectors}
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

  it("reuses pixel-for-pixel ConnectorSetup and triggers background memory-scan:run -> submit when opted in", async () => {
    const onConnect = vi.fn();
    const onWizardStep = vi.fn();
    const memoryScan = makeMemoryScanMock();

    render(
      <OnboardingConnectView
        wizardV1
        contextBootstrapEnabled
        memoryScan={memoryScan}
        onWizardStep={onWizardStep}
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={sampleConnectors}
        onConnect={onConnect}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    // 5-step progress strip + real ConnectorSetup body & switches
    expect(
      document.querySelector("[data-onboarding-wizard-desktop-s4]"),
    ).not.toBeNull();
    expect(screen.getByText("Step 4 of 5")).toBeVisible();
    expect(document.querySelector(".oa-setup.oa-onboard-body")).not.toBeNull();
    expect(
      screen.getByRole("switch", { name: "Toggle Claude Code" }),
    ).toBeVisible();

    // Toggling a connector still invokes the real ConnectorSetup onConnect handler
    fireEvent.click(screen.getByRole("switch", { name: "Toggle Claude Code" }));
    expect(onConnect).toHaveBeenCalledWith("claude-code");

    // Background memory opt-in is checked by default
    const checkbox = screen.getByRole("checkbox");
    expect(checkbox).toBeChecked();

    // Continue triggers non-blocking memory-scan detect -> run -> submit and advances to Step 5
    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));
    expect(onWizardStep).toHaveBeenCalledWith(5, {
      bgMemoryOptIn: true,
      skipped: undefined,
    });

    await waitFor(() => {
      expect(memoryScan.detect).toHaveBeenCalledWith(90);
      expect(memoryScan.run).toHaveBeenCalledWith({
        harnesses: ["claude-code", "codex"],
        sinceDays: 90,
        transcriptsOnly: true,
      });
      expect(memoryScan.submit).toHaveBeenCalledWith({
        scanId: "scan_6109_1",
        keptSignalIndices: [0, 1],
      });
    });
  });

  it("does not run background memory scan when unchecked or skipped, and Back returns to Step 3", () => {
    const onWizardStep = vi.fn();
    const memoryScan = makeMemoryScanMock();

    render(
      <OnboardingConnectView
        wizardV1
        contextBootstrapEnabled
        memoryScan={memoryScan}
        onWizardStep={onWizardStep}
        os="mac"
        theme="light"
        workspaceHost="hq.open-artifacts.app"
        mcpUrl="https://hq.open-artifacts.app/mcp"
        connectors={sampleConnectors}
        onConnect={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    // Back returns to Step 3 without memory scan
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onWizardStep).toHaveBeenCalledWith(3, {
      bgMemoryOptIn: false,
      skipped: undefined,
    });
    expect(memoryScan.detect).not.toHaveBeenCalled();

    // Skip advances to Step 5 with skipped: true and no memory scan
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(onWizardStep).toHaveBeenCalledWith(5, {
      bgMemoryOptIn: false,
      skipped: true,
    });
    expect(memoryScan.detect).not.toHaveBeenCalled();

    // Unchecking opt-in and clicking Continue advances without memory scan
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Continue →" }));
    expect(onWizardStep).toHaveBeenCalledWith(5, {
      bgMemoryOptIn: false,
      skipped: undefined,
    });
    expect(memoryScan.detect).not.toHaveBeenCalled();
  });

  it("runBackgroundMemoryImport fails gracefully without throwing on scan errors", async () => {
    const memoryScan = makeMemoryScanMock();
    (memoryScan.detect as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("boom"),
    );
    await expect(runBackgroundMemoryImport(memoryScan)).resolves.toEqual({
      submitted: false,
      stagedCount: 0,
    });
  });
});
