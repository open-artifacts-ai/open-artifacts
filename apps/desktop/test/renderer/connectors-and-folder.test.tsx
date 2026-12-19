import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConnectorsPanel } from "../../src/renderer/components/ConnectorsPanel.tsx";
import { SyncedFolderPanel } from "../../src/renderer/components/SyncedFolderPanel.tsx";
import type {
  ConnectorItemState,
  SyncedFolderState,
} from "../../src/renderer/types.ts";

describe("ConnectorsPanel (Variation A v4)", () => {
  const connectors = [
    {
      id: "claude-desktop",
      displayName: "Claude Desktop",
      configPath:
        "~/Library/Application Support/Claude/claude_desktop_config.json",
      detected: true,
      status: "restart_needed",
      note: "Quit and reopen Claude Desktop to finish setup.",
    },
    {
      id: "cursor",
      displayName: "Cursor",
      configPath: "~/.cursor/mcp.json",
      detected: true,
      status: "failed",
      note: "Could not update ~/.cursor/mcp.json (file is read-only).",
      manualSnippet: '{"mcpServers":{"open-artifacts":{}}}',
    },
    {
      id: "vscode",
      displayName: "VS Code",
      configPath: "~/Library/Application Support/Code/User/mcp.json",
      detected: true,
      status: "update_available",
    },
    {
      id: "codex",
      displayName: "codex",
      configPath: null,
      detected: false,
      status: "not_installed",
    },
    {
      id: "antigravity",
      displayName: "Antigravity",
      configPath: null,
      detected: false,
      status: "not_installed",
    },
  ] as const satisfies readonly ConnectorItemState[];
  const [claudeDesktop, cursor, vscode] = connectors;

  it.each(["light", "dark"] as const)(
    "keeps one switch on for a Memory-only failure and retries setup in place (%s)",
    (theme) => {
      const onConnect = vi.fn();
      const onDisconnect = vi.fn();
      const panel = (memoryFailed: boolean, localVerified = true) => (
        <ConnectorsPanel
          connectors={[
            {
              ...cursor,
              note: undefined,
              error: memoryFailed ? "Memory didn’t connect." : undefined,
              status: localVerified ? "connected" : "failed",
              memoryFailed,
              localVerified,
            },
          ]}
          theme={theme}
          onConnect={onConnect}
          onDisconnect={onDisconnect}
          onRedetect={vi.fn()}
        />
      );
      const { rerender } = render(panel(true));
      const toggle = screen.getByRole("switch", { name: "Toggle Cursor" });
      expect(screen.getAllByRole("switch")).toHaveLength(1);
      expect(toggle).toHaveAttribute("aria-checked", "true");
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.getByRole("alert").textContent).toBe(
        "App connected. Memory didn’t connect.",
      );
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(onConnect).toHaveBeenCalledWith("cursor");
      expect(onDisconnect).not.toHaveBeenCalled();
      fireEvent.click(toggle);
      expect(onDisconnect).toHaveBeenCalledWith("cursor");
      rerender(panel(false));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
      rerender(panel(true, false));
      expect(
        screen.queryByText("App connected. Memory didn’t connect."),
      ).toBeNull();
    },
  );

  it("shows manual restart guidance and Re-check instead of Reopen Claude when restart is unsupported", () => {
    const onRestartApp = vi.fn();
    const onRedetect = vi.fn();
    render(
      <ConnectorsPanel
        connectors={[
          {
            ...claudeDesktop,
            localVerified: true,
            canRestart: false,
          },
        ]}
        os="win"
        theme="light"
        onConnect={vi.fn()}
        onRestartApp={onRestartApp}
        onRedetect={onRedetect}
      />,
    );
    expect(screen.queryByRole("button", { name: "Reopen Claude" })).toBeNull();
    expect(
      screen.getByText(
        "Quit and reopen Claude Desktop so its new tools appear.",
      ),
    ).toBeVisible();
    const row = screen
      .getByText("Quit and reopen Claude Desktop so its new tools appear.")
      .closest(".oa-row-bar");
    expect(row).not.toBeNull();
    fireEvent.click(
      within(row as HTMLElement).getByRole("button", { name: "Re-check" }),
    );
    expect(onRedetect).toHaveBeenCalledOnce();
    expect(onRestartApp).not.toHaveBeenCalled();
  });

  it("keeps local actions alongside web-only link setup without another sign-in", async () => {
    const onCopy = vi.fn().mockResolvedValue(undefined),
      onDisconnect = vi.fn(),
      onRestartApp = vi.fn(),
      onConnect = vi.fn();
    render(
      <ConnectorsPanel
        connectors={[
          ...connectors,
          {
            id: "chatgpt",
            displayName: "ChatGPT",
            configPath: null,
            detected: false,
            status: "remote_only",
          },
        ]}
        mcpUrl="https://team.example/mcp"
        theme="dark"
        onCopy={onCopy}
        onRestartApp={onRestartApp}
        onDisconnect={onDisconnect}
        onConnect={onConnect}
        onRedetect={vi.fn()}
      />,
    );
    expect(screen.getAllByRole("switch")).toHaveLength(3);
    expect(screen.getByText("Connect your AI apps")).toBeVisible();
    expect(screen.queryByText(/sign in to/i)).toBeNull();
    expect(screen.getByText("Web apps")).toBeVisible();
    expect(screen.getByText("3 AI apps detected")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not update ~/.cursor/mcp.json (file is read-only).",
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onConnect).toHaveBeenCalledWith("cursor");
    fireEvent.click(screen.getByRole("button", { name: "Reopen Claude" }));
    expect(onRestartApp).toHaveBeenCalledWith("claude-desktop");
    fireEvent.click(
      screen.getByRole("switch", { name: "Toggle Claude Desktop" }),
    );
    expect(onDisconnect).toHaveBeenCalledWith("claude-desktop");
    fireEvent.click(
      screen.getByRole("button", { name: "Copy connection link" }),
    );
    expect(onCopy).toHaveBeenCalledWith("chatgpt");
    expect(await screen.findByText("Copied to clipboard")).toBeVisible();
  });

  it("requires a real proof receipt for full-delivery apps and omits TryItNow for publish-only apps", async () => {
    const onConnect = vi.fn().mockResolvedValue(true);
    const claudeCode: ConnectorItemState = {
      id: "claude-code",
      displayName: "Claude Code",
      detected: true,
      status: "connected",
      localVerified: true,
      configPath: "~/.claude.json",
    };
    const { rerender } = render(
      <ConnectorsPanel
        connectors={[
          { ...claudeDesktop, status: "connected", localVerified: true },
          { ...cursor, status: "connected", localVerified: true },
        ]}
        theme="light"
        onConnect={onConnect}
        onRedetect={vi.fn()}
      />,
    );
    expect(screen.queryByText(/Prove publish/)).toBeNull();
    expect(screen.queryByText("Copy test prompt")).toBeNull();

    function panel(proof?: ConnectorItemState["proof"]) {
      return (
        <ConnectorsPanel
          connectors={[
            {
              ...claudeDesktop,
              status: proof ? "connected" : "installed",
              localVerified: !!proof,
            },
            {
              ...claudeCode,
              proof,
            },
          ]}
          theme="light"
          onConnect={onConnect}
          onRedetect={vi.fn()}
        />
      );
    }
    rerender(panel());
    await act(async () => {
      fireEvent.click(screen.getByText("Copy test prompt"));
    });
    expect(onConnect).toHaveBeenCalledWith("claude-code", "prove");
    expect(screen.queryByText(/comment reached/)).toBeNull();
    rerender(panel({ delivered: false }));
    expect(
      screen.getByText(/Paste the copied prompt into Claude Code/),
    ).toBeVisible();
    rerender(panel({ artifactId: "abc", delivered: false }));
    expect(screen.getByText(/Published from Claude Code/)).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByText("Open artifact"));
    });
    expect(onConnect).toHaveBeenCalledWith("claude-code", "open-proof");
    expect(screen.queryByText(/comment reached/)).toBeNull();
    rerender(panel({ artifactId: "abc", delivered: true }));
    expect(screen.getByText(/your comment reached Claude Code/)).toBeVisible();
    expect(screen.getByText("2 of 2 connected")).toBeVisible();
  });

  it("shows failed test diagnostics on that row only and offers safe retry", () => {
    const onConnect = vi.fn();
    render(
      <ConnectorsPanel
        theme="light"
        connectors={[
          {
            ...cursor,
            status: "settings_added",
            error: "MCP test failed. The workspace returned HTTP 403.",
          },
          { ...vscode, status: "installed" },
        ]}
        onConnect={onConnect}
        onRedetect={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "MCP test failed. The workspace returned HTTP 403.",
    );
    fireEvent.click(screen.getByRole("switch", { name: "Toggle VS Code" }));
    expect(onConnect).toHaveBeenCalledWith("vscode");
    fireEvent.click(screen.getByText("Try again"));
    expect(onConnect).toHaveBeenCalledWith("cursor");
    expect(screen.queryByText(/Prove publish/)).toBeNull();
  });

  it("collapses identical workspace-level errors across multiple apps into one shared alert", () => {
    const onRedetect = vi.fn();
    const shared =
      "This workspace needs an update before Desktop can connect AI apps automatically.";
    render(
      <ConnectorsPanel
        theme="light"
        connectors={[
          { ...cursor, status: "settings_added", error: shared },
          { ...vscode, status: "settings_added", error: shared },
        ]}
        onConnect={vi.fn()}
        onRedetect={onRedetect}
      />,
    );
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent(shared);
    fireEvent.click(within(alerts[0] as HTMLElement).getByText("Re-check"));
    expect(onRedetect).toHaveBeenCalledTimes(1);
  });
});

describe("SyncedFolderPanel (Companion DoR v2 #3)", () => {
  const baseFolder: SyncedFolderState = {
    id: "f_q4",
    name: "Q4 Board",
    localPath: "~/Documents/Q4 Board",
    syncedCount: 14,
    status: "synced",
    skippedFiles: [
      {
        path: ".env.local",
        reason: "Skipped for safety (contains secrets or system files)",
      },
      {
        path: "raw-export.csv (4.8 MB)",
        reason: "Exceeds 2 MB local sync cap",
      },
      {
        path: "../shared-link",
        reason: "Symlink points outside synced folder",
      },
    ],
  };

  it("waits for a completed scan with no files or skips before showing drop instructions", () => {
    const empty = { ...baseFolder, syncedCount: 0, skippedFiles: [] };
    const { rerender } = render(
      <SyncedFolderPanel os="win" folder={{ ...empty, status: "syncing" }} />,
    );
    expect(screen.getByText("Syncing")).toBeVisible();
    expect(screen.getByRole("button", { name: "New Doc here" })).toBeVisible();
    expect(screen.queryByText("This synced folder is empty")).toBeNull();
    expect(screen.queryByText(/to publish and keep it synced/)).toBeNull();

    rerender(<SyncedFolderPanel os="win" folder={empty} />);
    expect(screen.getByText("Synced")).toBeVisible();
    expect(screen.getByText("This synced folder is empty")).toBeVisible();
    expect(screen.getByText(/to publish and keep it synced/)).toBeVisible();

    rerender(
      <SyncedFolderPanel os="win" folder={{ ...baseFolder, syncedCount: 0 }} />,
    );
    expect(screen.getByText("3 files skipped")).toBeVisible();
    expect(screen.queryByText("This synced folder is empty")).toBeNull();
  });

  it("only calls a paused folder empty if a scan already confirmed it", () => {
    const paused: SyncedFolderState = {
      ...baseFolder,
      syncedCount: 0,
      skippedFiles: [],
      status: "paused",
      hasCompletedScan: false,
    };
    const { rerender } = render(<SyncedFolderPanel os="win" folder={paused} />);
    expect(screen.getByText("Sync paused")).toBeVisible();
    expect(screen.queryByText("This synced folder is empty")).toBeNull();
    rerender(
      <SyncedFolderPanel
        os="win"
        folder={{ ...paused, hasCompletedScan: true }}
      />,
    );
    expect(screen.getByText("This synced folder is empty")).toBeVisible();
  });

  it("keeps the complete long name and path in the empty panel and Stop syncing dialog", () => {
    const name = "Finance".repeat(25);
    const localPath = `C:UsersLeoDocuments\${name}`;
    const onConfirmUnlink = vi.fn();
    render(
      <SyncedFolderPanel
        os="win"
        folder={{
          ...baseFolder,
          name,
          localPath,
          syncedCount: 0,
          skippedFiles: [],
        }}
        onConfirmUnlink={onConfirmUnlink}
      />,
    );
    expect(screen.getByRole("heading", { name })).toBeVisible();
    expect(screen.getAllByText(localPath)).toHaveLength(2);
    const trigger = screen.getByRole("button", { name: "Stop syncing..." });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = within(
      screen.getByRole("dialog", { name: `Stop syncing "${name}"?` }),
    );
    expect(dialog.getByText(localPath)).toBeVisible();
    expect(dialog.getByRole("button", { name: "Stop syncing" })).toBeEnabled();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(trigger).toHaveFocus();
    expect(onConfirmUnlink).not.toHaveBeenCalled();
  });

  it("searches ten real file rows by kind and name, displays the last success and opens only the matching id", () => {
    const now = Date.now();
    const onOpenArtifact = vi.fn();
    const artifacts = Array.from({ length: 10 }, (_, i) => ({
      relPath: i === 4 ? "investor briefing.pdf" : `Report ${i}.md`,
      format: i === 4 ? ("pdf" as const) : ("doc" as const),
      version: 4,
      state: "synced" as const,
      syncedAt: now - 120000,
      artifactId: `art_${i}`,
    }));
    render(
      <SyncedFolderPanel
        os="mac"
        folder={{ ...baseFolder, artifacts, syncedCount: 10 }}
        onOpenArtifact={onOpenArtifact}
      />,
    );
    expect(screen.getAllByText("Synced 2m ago")).toHaveLength(9);
    expect(screen.getByText("v4 · 2m ago")).toBeVisible();
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "yjs doc" } });
    expect(screen.queryByText("investor briefing.pdf")).toBeNull();
    fireEvent.change(search, { target: { value: "  InVesTor " } });
    fireEvent.click(screen.getByRole("button", { name: /investor briefing/ }));
    expect(onOpenArtifact).toHaveBeenCalledWith("art_4");
    expect(screen.queryAllByText("Synced 2m ago")).toHaveLength(0);
  });

  it("uses the absolute deadline, never claims success during failure and separates admin and disk errors", () => {
    vi.useFakeTimers();
    try {
      const onRetryNow = vi.fn();
      const { rerender } = render(
        <SyncedFolderPanel
          os="mac"
          folder={{
            ...baseFolder,
            status: "error",
            nextRetryAt: Date.now() + 15000,
            serverUnreachable: { retryInSeconds: 15, queuedEdits: 2 },
          }}
          onRetryNow={onRetryNow}
        />,
      );
      act(() => vi.advanceTimersByTime(6000));
      expect(screen.getByText(/in 9s · 2 local edits/)).toBeVisible();
      expect(screen.queryByText(/your other/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Retry now" }));
      expect(onRetryNow).toHaveBeenCalledWith("f_q4");
      rerender(
        <SyncedFolderPanel
          os="mac"
          folder={{
            ...baseFolder,
            status: "error",
            syncedCount: 0,
            skippedFiles: [],
            errorMessage: "Folder unavailable on this computer",
          }}
        />,
      );
      expect(screen.getByText(/Could not read/)).toBeVisible();
      expect(screen.queryByText("This synced folder is empty")).toBeNull();
      expect(screen.queryByText("New Doc here")).toBeNull();
      expect(
        screen.queryByText(/your other|Could not reach server/),
      ).toBeNull();
      rerender(
        <SyncedFolderPanel
          os="mac"
          workspaceHost="studio.example"
          folder={{ ...baseFolder, syncOff: true }}
        />,
      );
      expect(
        screen.getByText("Local folder sync is turned off for studio.example"),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "New Doc here" }),
      ).toBeDisabled();
      expect(
        screen.queryByText(/Retry now|Could not reach server|your other/),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders skipped files, empty drop zone, paused + retry banners, and non-destructive unlink confirmation", () => {
    const onReveal = vi.fn();
    const onNewDoc = vi.fn();
    const onResume = vi.fn();
    const onRetry = vi.fn();
    const onConfirmUnlink = vi.fn();

    const { rerender } = render(
      <SyncedFolderPanel
        os="mac"
        folder={baseFolder}
        onReveal={onReveal}
        onNewDoc={onNewDoc}
        onResume={onResume}
        onRetryNow={onRetry}
        onConfirmUnlink={onConfirmUnlink}
      />,
    );

    expect(
      screen.getByText("3 files skipped (your other 14 files are synced)"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Edits merge automatically; other files keep Version History/,
      ),
    ).toBeVisible();
    expect(screen.getByText(".env.local")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Reveal in Finder" }));
    expect(onReveal).toHaveBeenCalledWith("f_q4");

    // Non-destructive Unlink confirmation dialog uses h2 (no h1->h3 skip), closes on Escape, and confirms unlink.
    fireEvent.click(screen.getByRole("button", { name: "Stop syncing..." }));
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: 'Stop syncing "Q4 Board"?',
      }),
    ).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      screen.queryByText('Stop syncing "Q4 Board"?'),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stop syncing..." }));
    expect(screen.getByText(/both stay untouched/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stop syncing" }));
    expect(onConfirmUnlink).toHaveBeenCalledWith("f_q4");

    // Unwired optional actions render disabled rather than clickable no-ops.
    rerender(<SyncedFolderPanel os="mac" folder={baseFolder} />);
    expect(
      screen.getByRole("button", { name: "Reveal in Finder" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Stop syncing..." }),
    ).toBeDisabled();

    // Empty folder drop zone on Windows shows "Show in Explorer".
    rerender(
      <SyncedFolderPanel
        os="win"
        folder={{
          ...baseFolder,
          syncedCount: 0,
          skippedFiles: [],
          localPath: "C:\\Users\\Leo\\Documents\\Q4 Board",
        }}
        onReveal={onReveal}
        onNewDoc={onNewDoc}
        onResume={onResume}
        onRetryNow={onRetry}
        onConfirmUnlink={onConfirmUnlink}
      />,
    );
    expect(screen.getByText("This synced folder is empty")).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: "Show in Explorer" }).length,
    ).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole("button", { name: "New Doc here" }));
    expect(onNewDoc).toHaveBeenCalledWith("f_q4");

    // Paused & unreachable server retry state.
    rerender(
      <SyncedFolderPanel
        os="mac"
        folder={{
          ...baseFolder,
          status: "paused",
          skippedFiles: [],
          serverUnreachable: { retryInSeconds: 15, queuedEdits: 2 },
        }}
        onReveal={onReveal}
        onNewDoc={onNewDoc}
        onResume={onResume}
        onRetryNow={onRetry}
        onConfirmUnlink={onConfirmUnlink}
      />,
    );
    expect(screen.getByText("Sync paused")).toBeInTheDocument();
    expect(
      screen.getByText(/Resume anytime and edits merge automatically/),
    ).toBeVisible();
    expect(screen.getByText("Could not reach server")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Resume sync" }));
    expect(onResume).toHaveBeenCalledWith("f_q4");
    fireEvent.click(screen.getByRole("button", { name: "Retry now" }));
    expect(onRetry).toHaveBeenCalledWith("f_q4");
  });
});
