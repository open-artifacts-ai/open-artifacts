import type { ConnectorId } from "@oa/desktop-core";
import type { ConnectorFailureStage, OnboardingEvent } from "@oa/shared";

import type { ConnectConnectorResult } from "./connector-executor.ts";

export function desktopOs(platform: NodeJS.Platform) {
  switch (platform) {
    case "darwin":
      return "macos";
    case "win32":
      return "windows";
    case "linux":
      return "linux";
    default:
      return "unknown";
  }
}

type Attempt = Extract<
  OnboardingEvent,
  { event: "onboarding_connector_attempted" }
>;
const clients: Record<ConnectorId, Attempt["client"]> = {
  "claude-code": "claude_code",
  "claude-desktop": "claude_desktop",
  codex: "codex",
  cursor: "cursor",
  vscode: "vscode",
  opencode: "opencode",
  antigravity: "antigravity",
  windsurf: "windsurf",
  chatgpt: "other",
  gemini: "other",
};

// Keep retry state for this sign-in only. A successful setup resets it. Neither
// the config path, the workspace, nor any returned diagnostic is an input.
export function connectorAttempts(
  platform: NodeJS.Platform,
  send: (event: OnboardingEvent) => void,
) {
  const os = desktopOs(platform);
  const retry = new Set<ConnectorId>();
  return (id: ConnectorId) => {
    if (os === "unknown") return;
    const props = { os, client: clients[id], retried: retry.has(id) } as const;
    send({ event: "onboarding_connector_attempted", ...props });
    return (stage?: ConnectorFailureStage) => {
      if (stage) {
        retry.add(id);
        send({
          event: "onboarding_connector_failed",
          ...props,
          failure_stage: stage,
        });
      } else {
        retry.delete(id);
        send({ event: "onboarding_connector_succeeded", ...props });
      }
    };
  };
}

export function connectorFailure(
  result: ConnectConnectorResult,
): ConnectorFailureStage | undefined {
  // Use only the verifier's final, structured results after its local retry.
  // Timeout-like text from a helper cannot masquerade as a deadline.
  const { main, memory } = result.services ?? {};
  if (main && !main.ok) {
    if (main.stage === "config") return "config_write";
    return main.timedOut ? "mcp_timeout" : "mcp_error";
  }
  if (memory && !memory.ok)
    return memory.timedOut ? "memory_timeout" : "memory_error";
  if (!result.ok)
    return (
      result.failureStage ??
      (result.status === "remote_only" ? "other" : "config_write")
    );
  if (result.memoryFailed) return "memory_error";
  if (result.status === "restart_needed") return "restart_required";
  return result.status === "connected" ? undefined : "other";
}
