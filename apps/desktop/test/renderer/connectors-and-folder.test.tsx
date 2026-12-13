import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConnectorsPanel } from "../../src/renderer/components/ConnectorsPanel.tsx";
import { SyncedFolderPanel } from "../../src/renderer/components/SyncedFolderPanel.tsx";
import type {
  ConnectorItemState,
  SyncedFolderState,
} from "../../src/renderer/types.ts";

describe("ConnectorsPanel (Primary DoR v6 Screen 6 + Companion DoR v2 #2a)", () => {
  const connectors: ConnectorItemState[] = [
    {
      id: "claude-desktop",
      displayName: "Claude Desktop & Code",
      configPath:
        "~/Library/Application Support/Claude/claude_desktop_config.json",
      detected: true,
      status: "restart_needed",
      note: "Connected. Restart Claude Desktop once for Open Artifacts tools to appear.",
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
      id: "pi",
      displayName: "pi",
      configPath: null,
      detected: false,
      status: "not_installed",
    },
    {
      id: "opencode",
      displayName: "OpenCode",
      configPath: null,
      detected: false,
      status: "not_installed",
    },
  ];

  it("renders restart-needed & setup-failed ResultNotes, manual snippet copy, retry failed, and Not detected accordion", () => {
    const onConnect = vi.fn();
    const onRedetect = vi.fn();
    const onRetryAllFailed = vi.fn();
    const onCopySnippet = vi.fn();
    const onRestartApp = vi.fn();
    const onOpenDocs = vi.fn();

    render(
      <ConnectorsPanel
        theme="light"
        connectors={connectors}
        onConnect={onConnect}
        onRedetect={onRedetect}
        onRetryAllFailed={onRetryAllFailed}
        onCopyManualSnippet={onCopySnippet}
        onRestartApp={onRestartApp}
        onAddProjectFolder={vi.fn()}
        onCopyMcpConfig={vi.fn()}
        onOpenDocs={onOpenDocs}
      />,
    );

    expect(screen.getByText("Agents & Connections")).toBeInTheDocument();
    expect(screen.getByText("Restart needed")).toBeInTheDocument();
    expect(
      screen.getByText(
        /Restart Claude Desktop once for Open Artifacts tools to appear/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Setup failed")).toBeInTheDocument();
    const errorCode = screen.getByRole("alert").querySelector("code");
    expect(errorCode?.textContent).toBe("~/.cursor/mcp.json");
    expect(
      screen.getByText(/Not detected \(2\) · pi, OpenCode/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Restart Claude" }));
    expect(onRestartApp).toHaveBeenCalledWith("claude-desktop");

    fireEvent.click(
      screen.getByRole("button", { name: "Copy config manually" }),
    );
    expect(onCopySnippet).toHaveBeenCalledWith(
      "cursor",
      '{"mcpServers":{"open-artifacts":{}}}',
    );

    fireEvent.click(screen.getByRole("button", { name: "Retry failed (1)" }));
    expect(onRetryAllFailed).toHaveBeenCalledTimes(1);

    // Overflow `···` opens a real role="menu" with connector actions and closes on Escape.
    fireEvent.click(
      screen.getByRole("button", {
        name: "More options for Claude Desktop & Code",
      }),
    );
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "View setup docs" }));
    expect(onOpenDocs).toHaveBeenCalledWith("claude-desktop");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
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
      screen.getByText(
        "3 files skipped for safety (your other 14 files are synced)",
      ),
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
