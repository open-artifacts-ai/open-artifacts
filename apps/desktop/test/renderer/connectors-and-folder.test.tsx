import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConnectorsPanel } from "../../src/renderer/components/ConnectorsPanel.tsx";
import { SyncedFolderPanel } from "../../src/renderer/components/SyncedFolderPanel.tsx";
import type {
  ConnectorItemState,
  SyncedFolderState,
} from "../../src/renderer/types.ts";

describe("ConnectorsPanel (Edge States v11)", () => {
  const connectors: ConnectorItemState[] = [
    {
      id: "claude-desktop",
      displayName: "Claude Desktop & Code",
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
  ];

  it("separates real local states from remote tools and copies JSON or a link", async () => {
    const copyConnector = vi.fn().mockResolvedValue(undefined);
    const mcpUrl = "https://team.example/mcp";
    const onDisconnect = vi.fn(),
      onConnect = vi.fn();
    const props = {
      theme: "dark" as const,
      mcpUrl,
      onCopy: copyConnector,
      onConnect,
      onDisconnect,
      onRedetect: vi.fn(),
    };
    const items: [
      ConnectorItemState,
      ConnectorItemState,
      ...ConnectorItemState[],
    ] = [
      {
        id: "cursor",
        displayName: "Cursor",
        detected: true,
        status: "installed",
        configPath: "/home/alice/.cursor/mcp.json",
      },
      {
        id: "codex",
        displayName: "Codex",
        detected: true,
        status: "connected",
        configPath: "~/.codex/config.toml",
      },
      {
        id: "vscode",
        displayName: "VS Code",
        detected: true,
        status: "needs_reconnect",
        configPath: null,
      },
      {
        id: "claude-code",
        displayName: "Claude Code",
        detected: true,
        status: "config_error",
        configPath: null,
      },
      {
        id: "chatgpt",
        displayName: "ChatGPT",
        detected: false,
        status: "remote_only",
        configPath: null,
      },
      {
        id: "gemini",
        displayName: "Gemini",
        detected: false,
        status: "remote_only",
        configPath: null,
      },
    ];
    const view = render(
      <ConnectorsPanel {...props} connectors={items} busState="restarting" />,
    );
    for (const text of [
      "Helper restarting…",
      "✓ Connected",
      "Not connected",
      "~/.cursor/mcp.json",
      "Needs attention",
      "Switch workspace",
      "Web & Remote MCP",
    ])
      expect(screen.getByText(text)).toBeVisible();
    expect(screen.queryByText(/Not detected|skills|Add project/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(onConnect.mock.calls).toEqual([["cursor"], ["vscode"]]);
    fireEvent.click(
      screen.getAllByRole("button", { name: "Disconnect" })[0] as HTMLElement,
    );
    expect(onDisconnect).toHaveBeenCalledWith("codex");
    fireEvent.click(
      screen.getAllByRole("button", {
        name: "Copy connection link",
      })[1] as HTMLElement,
    );
    expect(copyConnector).toHaveBeenCalledWith("gemini");
    fireEvent.click(screen.getByText(/Manual MCP/));
    fireEvent.click(screen.getByRole("button", { name: "Copy MCP config" }));
    expect(copyConnector).toHaveBeenLastCalledWith(undefined);
    expect(await screen.findByText("Copied to clipboard")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /Back to workspace/ }),
    ).toBeNull();
    view.rerender(
      <ConnectorsPanel
        {...props}
        busState="starting"
        connectors={[
          { ...items[0], status: "connecting" },
          { ...items[1], status: "disconnecting" },
        ]}
      />,
    );
    expect(screen.getByText("Helper starting…")).toBeVisible();
    expect(screen.getByText("Adding settings")).toBeVisible();
    expect(screen.getAllByText("Disconnecting…")).toHaveLength(2);
    expect(
      screen.queryByRole("button", { name: /^(Disco|Co)nnect$/ }),
    ).toBeNull();
    view.rerender(
      <ConnectorsPanel
        {...props}
        busState="error"
        connectors={[
          ...items,
          ...connectors.filter(
            (c) => c.id === "antigravity" || c.id === "claude-desktop",
          ),
        ].map((c) => ({
          ...c,
          detected: false,
          status: c.status === "remote_only" ? "remote_only" : "not_installed",
        }))}
      />,
    );
    expect(screen.getByText(/Helper offline/)).toBeVisible();
    expect(screen.getByText(/No desktop AI apps/)).toBeVisible();
    const summary = screen.getByText("Not detected (6)");
    expect(summary.closest("details")).not.toHaveAttribute("open");
    expect(screen.getByText("Download Cursor")).not.toBeVisible();
    expect(screen.getByText("Web & Remote MCP")).toBeVisible();
    expect(screen.getByText(/Manual MCP/)).toBeVisible();
    fireEvent.click(summary);
    expect(screen.getByText("Download Cursor")).toBeVisible();
  });

  it("renders restart-needed & setup-failed ResultNotes, manual snippet copy, retry failed, and Not detected accordion", () => {
    const onConnect = vi.fn();
    const onRedetect = vi.fn();
    const onRetryAllFailed = vi.fn();
    const onCopySnippet = vi.fn().mockResolvedValue(undefined);
    const onRestartApp = vi.fn();
    const onOpenDocs = vi.fn();

    render(
      <ConnectorsPanel
        theme="light"
        connectors={connectors}
        onConnect={onConnect}
        onRedetect={onRedetect}
        onCopy={onCopySnippet}
        onRetryAllFailed={onRetryAllFailed}
        onRestartApp={onRestartApp}
        onOpenDocs={onOpenDocs}
      />,
    );

    expect(screen.getByText("Connect your AI apps")).toBeInTheDocument();
    expect(screen.getByText("Settings added")).toBeInTheDocument();
    expect(
      screen.getByText(/Quit and reopen Claude Desktop & Code to finish setup/),
    ).toBeInTheDocument();
    expect(screen.getByText("Setup failed")).toBeInTheDocument();
    const errorCode = screen.getByRole("alert").querySelector("code");
    expect(errorCode?.textContent).toBe("~/.cursor/mcp.json");
    expect(
      screen.getByText(/Not detected \(2\) · codex, Antigravity/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    expect(onRestartApp).toHaveBeenCalledWith("claude-desktop");

    fireEvent.click(
      within(screen.getByRole("alert")).getByRole("button", {
        name: "Copy MCP config",
      }),
    );
    expect(onCopySnippet).toHaveBeenCalledWith("cursor");

    fireEvent.click(screen.getByRole("button", { name: "Retry failed (1)" }));
    expect(onRetryAllFailed).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Re-detect" }));
    expect(onRedetect).toHaveBeenCalledOnce();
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
            errorMessage: "Folder unavailable on this computer",
          }}
        />,
      );
      expect(screen.getByText(/Could not read/)).toBeVisible();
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
