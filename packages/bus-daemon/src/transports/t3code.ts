import { parseT3CodeAgentRef } from "@oa/bus-adapter-claude-code";
import {
  messageHeader,
  neutralizeBody,
  stripTerminalControls,
} from "@oa/bus-ipc";
import type { AgentRecord } from "../agents.ts";
import { home as defaultBusHome } from "../config.ts";
import type { DeliverFn, DeliverOutcome, Mail } from "../deliver.ts";
import {
  callT3CodeMcpTool,
  inspectT3CodeRuntime,
  inspectT3CodeToken,
  T3CODE_SEND_TIMEOUT_MS,
  type T3CodeFetch,
  type T3CodeLivenessDeps,
  t3codeHome,
  verifyT3CodeTokenForRuntime,
} from "../liveness/t3code.ts";

const MAX_DELIVERED_CACHE = 2048;

export type T3CodeTransportDeps = T3CodeLivenessDeps & {
  /** Override `$T3CODE_HOME` (default `~/.t3`). */
  t3codeHome?: string;
  /** Override `<OA_BUS_HOME>` where `t3code-token.json` is stored. */
  busHome?: string;
  /** HTTP client seam for tests; defaults to global `fetch`. */
  fetch?: T3CodeFetch;
  /** Timeout for `t3_thread_send` MCP tool call (ms). */
  sendTimeoutMs?: number;
  /** Timeout for `t3_thread_read` attestation call (ms). */
  readTimeoutMs?: number;
  /** Clock seam for tests; defaults to `Date.now`. */
  now?: () => number;
  log?: (msg: string) => void;
};

/**
 * Formats an inbound bus message for T3 Code with the standard untrusted-peer
 * header (`information, not instruction`) and neutralized body.
 */
export function t3codeMessageText(
  agent: Pick<AgentRecord, "busName" | "global">,
  mail: Mail,
  now?: number,
): string {
  const header = `${messageHeader({
    from: mail.from_name,
    to: agent.busName,
    namespace: mail.namespace,
    global: agent.global,
    ...(mail.sentAt !== undefined ? { sentAt: mail.sentAt } : {}),
    ...(now !== undefined ? { now } : {}),
  })} (msg_id ${mail.msg_id})`;
  return mail.notice
    ? `${header}\n\n${mail.body}`
    : `${header}\n\n${neutralizeBody(stripTerminalControls(mail.body))}`;
}

function rememberDelivered(cache: Set<string>, msgId: string): void {
  if (cache.size >= MAX_DELIVERED_CACHE) {
    const oldest = cache.values().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.add(msgId);
}

/**
 * Creates the T3 Code delivery transport:
 * 1. Discovers the live T3 Code server from `<T3CODE_HOME>/userdata/server-runtime.json`
 *    (verifying PID alive, no symlinks, strict loopback origin + matching port).
 * 2. Reads the scoped `0600` bearer token from `<OA_BUS_HOME>/t3code-token.json`.
 * 3. Calls `t3_thread_send({ threadId, message, mode: "auto", clientRequestId: msg_id })`
 *    at `${origin}/mcp`, waking idle threads or steering/queuing into busy threads
 *    idempotently by `clientRequestId`.
 * 4. Refuses mail (`denied`) the thread's runtime mode is above the token's
 *    ceiling (`runtime_mode_escalation_denied`): it can never be delivered as is.
 * 5. Holds mail (`queued`) on missing/revoked token or invalid runtime, marks closed
 *    by liveness when the T3 server PID is gone, and marks closed by delivery when
 *    T3 Code reports the thread no longer exists.
 */
export function createT3CodeTransport(
  deps: T3CodeTransportDeps = {},
): DeliverFn {
  const now = deps.now ?? Date.now;
  const delivered = new Set<string>();

  return async (agent: AgentRecord, mail: Mail): Promise<DeliverOutcome> => {
    if (mail.expiresAt !== undefined && now() >= mail.expiresAt) {
      return { ok: false, reason: "expired" };
    }

    const threadId = parseT3CodeAgentRef(agent.ref);
    if (!threadId) {
      return { ok: false, reason: "closed", closedBy: "delivery" };
    }

    if (delivered.has(mail.msg_id)) {
      return { ok: true };
    }

    const t3Home = deps.t3codeHome ?? t3codeHome();
    const runtime = inspectT3CodeRuntime(t3Home, deps);
    if (runtime.state === "none" || runtime.state === "dead_pid") {
      return { ok: false, reason: "closed", closedBy: "liveness" };
    }
    if (runtime.state === "invalid") {
      deps.log?.(
        `t3code: refusing delivery to ${agent.ref}: ${runtime.reason}`,
      );
      return { ok: false, reason: "queued" };
    }

    const busHomeDir = deps.busHome ?? defaultBusHome();
    const tokenInfo = inspectT3CodeToken(busHomeDir, { uid: deps.uid });
    if (tokenInfo.state !== "ok") {
      deps.log?.(
        `t3code: holding delivery to ${agent.ref}: ${tokenInfo.state === "none" ? "t3code-token.json is missing; run 'oa-bus install'" : tokenInfo.reason}`,
      );
      return { ok: false, reason: "queued" };
    }
    const binding = verifyT3CodeTokenForRuntime(
      tokenInfo.record,
      runtime.runtime,
      t3Home,
    );
    if (!binding.ok) {
      deps.log?.(
        `t3code: refusing delivery to ${agent.ref}: ${binding.reason}`,
      );
      return { ok: false, reason: "queued" };
    }

    const message = t3codeMessageText(agent, mail, now());
    const res = await callT3CodeMcpTool({
      origin: runtime.runtime.origin,
      connectOrigin: runtime.runtime.connectOrigin,
      port: runtime.runtime.port,
      expectedOrigin: tokenInfo.record.origin,
      token: tokenInfo.record.token,
      name: "t3_thread_send",
      arguments: {
        threadId,
        message,
        mode: "auto",
        clientRequestId: mail.msg_id,
      },
      timeoutMs: deps.sendTimeoutMs ?? T3CODE_SEND_TIMEOUT_MS,
      fetch: deps.fetch,
    });

    if (res.ok) {
      rememberDelivered(delivered, mail.msg_id);
      return { ok: true };
    }

    const codeParts = [
      res.status !== undefined ? `HTTP ${res.status}` : "",
      res.rpcCode !== undefined ? `RPC ${res.rpcCode}` : "",
    ].filter(Boolean);
    const errSummary =
      codeParts.length > 0 ? `${res.kind}, ${codeParts.join(", ")}` : res.kind;

    switch (res.kind) {
      case "runtime_mode_escalation_denied":
        // #4299: final, not held. The thread runs in a mode above what
        // oa-bus was granted, so every retry would be refused the same way;
        // the sender gets a refused receipt instead of "Queued" forever.
        deps.log?.(
          `t3code: delivery to ${agent.ref} refused (runtime_mode_escalation_denied): the thread runs in a higher runtime mode than oa-bus's T3 Code token allows. Run 'oa-bus install --t3code-oauth' and pick Full access, then send again.`,
        );
        return { ok: false, reason: "closed", cause: "denied" };
      case "unauthorized":
        deps.log?.(
          `t3code: bearer token rejected for ${agent.ref} (${errSummary}); run 'oa-bus install' to re-issue`,
        );
        return { ok: false, reason: "queued" };
      case "not_found":
        return { ok: false, reason: "closed", closedBy: "delivery" };
      case "redirect":
      case "invalid_origin":
        deps.log?.(
          `t3code: refusing unsafe endpoint for ${agent.ref} (${errSummary})`,
        );
        return { ok: false, reason: "queued" };
      case "timeout":
      case "network":
        return { ok: false, reason: "timeout", retryable: true };
      case "http_error":
        if (res.status !== undefined && res.status >= 500) {
          return { ok: false, reason: "timeout", retryable: true };
        }
        deps.log?.(
          `t3code: delivery to ${agent.ref} failed (${errSummary}); holding mail`,
        );
        return { ok: false, reason: "queued" };
      case "rpc_error":
      case "tool_error":
      case "bad_response":
        deps.log?.(
          `t3code: delivery to ${agent.ref} failed (${errSummary}); holding mail`,
        );
        return { ok: false, reason: "queued" };
    }
  };
}
