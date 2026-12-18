import { describe, expect, it } from "vitest";
import {
  applyConnectorOutcomes,
  displayConfigPath,
  outcomeFromConnectError,
  outcomeFromConnectResult,
  outcomeFromRestartResult,
  reconcileRepairs,
} from "../../src/renderer/connector-outcomes.ts";
import type { ConnectorItemState } from "../../src/renderer/types.ts";

const claude = { id: "claude-desktop", displayName: "Claude Desktop" };
const cursor = { id: "cursor", displayName: "Cursor" };

function item(
  over: Partial<ConnectorItemState> & Pick<ConnectorItemState, "id">,
): ConnectorItemState {
  return {
    displayName: over.id,
    configPath: null,
    detected: true,
    status: "not_installed",
    ...over,
  };
}

describe("connector outcomes (what the last Connect or Restart click did)", () => {
  it("shortens a config path under the home folder", () => {
    expect(displayConfigPath("/Users/leo/.cursor/mcp.json")).toBe(
      "~/.cursor/mcp.json",
    );
    expect(displayConfigPath("/home/leo/.cursor/mcp.json")).toBe(
      "~/.cursor/mcp.json",
    );
    expect(displayConfigPath("C:\\Users\\Leo\\.cursor\\mcp.json")).toBe(
      "~\\.cursor\\mcp.json",
    );
    expect(displayConfigPath("/etc/mcp.json")).toBe("/etc/mcp.json");
  });

  it("remembers a restart-needed connect and forgets a plain connected one", () => {
    expect(
      outcomeFromConnectResult(
        { ok: true, id: "claude-desktop", status: "restart_needed" },
        claude,
      ),
    ).toEqual({
      status: "restart_needed",
      note: "Quit and reopen Claude Desktop to finish setup.",
    });
    expect(
      outcomeFromConnectResult(
        { ok: true, id: "cursor", status: "connected" },
        cursor,
      ),
    ).toBeNull();
    expect(
      outcomeFromConnectResult(
        { ok: false, id: "chatgpt", status: "remote_only", error: "x" },
        { id: "chatgpt", displayName: "ChatGPT" },
      ),
    ).toBeNull();
    expect(outcomeFromConnectResult(undefined, cursor)).toBeNull();
  });

  it("turns a failed connect into a plain sentence with the short path", () => {
    expect(
      outcomeFromConnectResult(
        {
          ok: false,
          id: "cursor",
          status: "failed",
          configPath: "/Users/leo/.cursor/mcp.json",
          error:
            "EACCES: permission denied, open '/Users/leo/.cursor/mcp.json'",
          manualSnippet: '{"mcpServers":{}}',
        },
        cursor,
      ),
    ).toEqual({
      status: "failed",
      note: "Could not write ~/.cursor/mcp.json (read-only).",
      manualSnippet: '{"mcpServers":{}}',
    });
    expect(
      outcomeFromConnectResult(
        {
          ok: false,
          id: "cursor",
          status: "failed",
          configPath: "/Users/leo/.cursor/mcp.json",
          error: "Unexpected token",
        },
        cursor,
      )?.note,
    ).toBe("Could not write ~/.cursor/mcp.json.");
    expect(
      outcomeFromConnectResult(
        { ok: false, id: "cursor", status: "failed", configPath: null },
        cursor,
      )?.note,
    ).toBe("Could not connect Cursor.");
    expect(outcomeFromConnectError(cursor)).toEqual({
      status: "failed",
      note: "Could not connect Cursor.",
    });
  });

  it("clears on a restart that worked and asks the person when it did not", () => {
    expect(
      outcomeFromRestartResult({ ok: true, id: "claude-desktop" }, claude),
    ).toBeNull();
    for (const raw of [
      { ok: false, id: "claude-desktop", reason: "quit_timeout" },
      null,
      "nope",
    ]) {
      expect(outcomeFromRestartResult(raw, claude)).toEqual({
        status: "restart_needed",
        note: "Couldn't restart automatically. Quit and reopen Claude Desktop to finish connecting.",
        restartFailed: true,
      });
    }
  });

  it("clears only stale repairs and ignores a late review of a valid file", () => {
    const rows = [
      item({ id: "cursor", status: "settings_added" }),
      item({ id: "vscode", status: "config_error" }),
      item({ id: "codex", status: "installed" }),
    ];
    const outcomes = {
      cursor: { status: "confirm" },
      vscode: { status: "confirm" },
      codex: { status: "connecting" },
    } as const;
    expect(reconcileRepairs(rows, outcomes)).toEqual({
      vscode: outcomes.vscode,
      codex: outcomes.codex,
    });
    expect(
      applyConnectorOutcomes(rows, outcomes).map((row) => row.status),
    ).toEqual(["settings_added", "confirm", "connecting"]);
  });

  it("lays outcomes over the detected list only while they still hold", () => {
    const outcomes = {
      "claude-desktop": {
        status: "restart_needed",
        note: "restart note",
      },
      cursor: { status: "failed", note: "failed note", manualSnippet: "{}" },
      vscode: { status: "restart_needed", note: "stale" },
      codex: { status: "failed", note: "stale" },
      antigravity: { status: "failed", note: "not detected" },
    } as const;

    const shown = applyConnectorOutcomes(
      [
        item({ id: "claude-desktop", status: "connected" }),
        item({ id: "cursor", status: "not_installed" }),
        // The config went away again: no longer "restart needed".
        item({ id: "vscode", status: "not_installed" }),
        // Fixed by hand since: connected wins over an old failure.
        item({ id: "codex", status: "connected" }),
        item({ id: "antigravity", detected: false }),
        item({ id: "antigravity", status: "connected" }),
      ],
      outcomes,
    );

    expect(shown.map((c) => [c.id, c.status, c.note])).toEqual([
      ["claude-desktop", "connected", undefined],
      ["cursor", "failed", "failed note"],
      ["vscode", "not_installed", undefined],
      ["codex", "connected", undefined],
      ["antigravity", "not_installed", undefined],
      ["antigravity", "connected", undefined],
    ]);
    expect(shown[1]?.manualSnippet).toBe("{}");
  });
});
