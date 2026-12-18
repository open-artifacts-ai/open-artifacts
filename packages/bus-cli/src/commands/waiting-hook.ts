import { daemonSocketPath } from "@oa/bus-adapter-claude-code";
import { daemonSetWaiting } from "@oa/bus-ipc";
import {
  AgentRefSchema,
  type AgentWaitingInput,
  type PermissionWaitLabel,
} from "@oa/bus-protocol";
import type { Ctx } from "../context.ts";
import { readStdin } from "./agy-hello.ts";

/** Overall timeout for telling the local daemon about a permission wait. */
const DAEMON_WAIT_MS = 2000;

const COMMAND_TOOLS = new Set([
  "bash",
  "execute_command",
  "run_command",
  "shell",
  "terminal",
]);

const EDIT_TOOLS = new Set([
  "edit",
  "write",
  "notebookedit",
  "multiedit",
  "edit_file",
  "write_file",
  "str_replace",
]);

const CLEAR_EVENTS = new Set([
  "PostToolUse",
  "PostToolUseFailure",
  "UserPromptSubmit",
  "Stop",
]);

/**
 * #3363: maps a harness tool name to the closed `PERMISSION_WAIT_LABELS` enum.
 * Never returns free text, command lines, paths, or arguments.
 */
export function permissionLabelForTool(toolName: unknown): PermissionWaitLabel {
  if (typeof toolName !== "string") return "other";
  const normalized = toolName.trim().toLowerCase();
  if (!normalized) return "other";
  if (COMMAND_TOOLS.has(normalized)) return "run a command";
  if (EDIT_TOOLS.has(normalized)) return "edit a file";
  return "use a tool";
}

export type WaitingHookSignal = {
  agentRef: string;
  waiting: AgentWaitingInput | null;
};

/**
 * #3363: parses a Claude Code hook stdin payload into a daemon `set_waiting`
 * signal, or `undefined` when the event is irrelevant or malformed.
 *
 * Reads ONLY `session_id`, `hook_event_name`, `notification_type`, and
 * `tool_name`. Never reads or forwards `tool_input`, `message`, `command`,
 * `file_path`, or any prompt contents.
 */
export function parseClaudeWaitingHook(
  text: string,
): WaitingHookSignal | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return undefined;
  const obj = raw as Record<string, unknown>;
  const ref = AgentRefSchema.safeParse(obj.session_id);
  if (!ref.success) return undefined;

  const event = obj.hook_event_name;
  if (typeof event !== "string") return undefined;

  // Classifier denials and failed stops are neither human prompts nor
  // evidence of approval. Leave any outstanding wait alone and emit nothing.
  if (event === "PermissionDenied" || event === "StopFailure") return undefined;

  if (event === "PermissionRequest") {
    return {
      agentRef: ref.data,
      waiting: {
        kind: "permission",
        label: permissionLabelForTool(obj.tool_name),
      },
    };
  }
  if (event === "Notification") {
    if (obj.notification_type !== "permission_prompt") return undefined;
    const label =
      typeof obj.tool_name === "string" && obj.tool_name.trim()
        ? permissionLabelForTool(obj.tool_name)
        : undefined;
    return {
      agentRef: ref.data,
      waiting: {
        kind: "permission",
        ...(label === undefined ? {} : { label }),
      },
    };
  }
  if (CLEAR_EVENTS.has(event)) {
    return { agentRef: ref.data, waiting: null };
  }
  return undefined;
}

export type WaitingHookDeps = {
  stdin: () => Promise<string>;
  send: (agentRef: string, waiting: AgentWaitingInput | null) => Promise<void>;
};

/**
 * `oa-bus waiting-hook`: Claude Code hook handler for #3363.
 * Always fails open (exits 0, writes nothing) so a down daemon or bad payload
 * never blocks Claude Code.
 */
export async function waitingHook(
  ctx: Ctx,
  deps?: Partial<WaitingHookDeps>,
): Promise<number> {
  const stdin = deps?.stdin ?? readStdin;
  const send =
    deps?.send ??
    (async (agentRef: string, waiting: AgentWaitingInput | null) => {
      await daemonSetWaiting({
        path: daemonSocketPath(ctx.home),
        agentRef,
        waiting,
        timeoutMs: DAEMON_WAIT_MS,
      });
    });

  let text: string;
  try {
    text = await stdin();
  } catch {
    return 0;
  }
  const signal = parseClaudeWaitingHook(text);
  if (!signal) return 0;
  try {
    await send(signal.agentRef, signal.waiting);
  } catch {
    // Fail open: a down daemon or older daemon never interrupts Claude Code.
  }
  return 0;
}
