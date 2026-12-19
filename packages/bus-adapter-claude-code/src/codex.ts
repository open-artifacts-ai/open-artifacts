import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ADAPTER_CAPS,
  BRIEF_RULES,
  CLIENT_VERSION,
  CODEX_REFUSALS,
  CodexReadTool,
  type DaemonClient,
  Hello,
  habitsOff,
  SESSION_CHECK,
  SPAWNED_SOURCES,
} from "@oa/bus-ipc";
import { busHome } from "./session.ts";
import { detectT3CodeThread, t3codeHello } from "./t3code.ts";
import { registerBusTools } from "./tools.ts";

/** Codex sets this on every tools/call, next to `threadId` and `callId`; the model does not control it. */
export const TURN_META = "x-codex-turn-metadata";

/** The omp copy (pi/assets/oa-bus.ts), for Codex. */
export const SUBAGENT_REFUSAL =
  "oa-bus: a subagent is not on the bus; only the main Codex thread can use Open Artifacts bus";

export { RESTART_REFUSAL } from "./connect.ts";

const NO_IDENTITY = `Codex did not send a valid thread identity. ${SESSION_CHECK}`;

export type CodexCall = {
  threadId: string;
  callId: string;
  /** A hint only: the daemon decides from Codex's own state. */
  threadSource?: string;
  /** A hint only: the daemon takes the cwd from the rollout. */
  cwd?: string;
  /**
   * Code mode (C27): the outer `exec` call's item id, which the daemon finds
   * in the rollout; the call id there is a fresh `exec-<uuid>` it never has.
   */
  itemId?: string;
  /** The turn the call was made in. */
  turnId?: string;
};

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v ? v : undefined;

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/**
 * The thread's directory. The turn metadata Codex 0.165 sends has no `cwd`
 * key, only `workspaces` keyed by root, so one root is the cwd; several are
 * ambiguous. A `cwd` string wins if a later Codex sends one. A woken turn
 * may carry no `workspaces` at all (C26j).
 */
function cwdOf(turn: Record<string, unknown>): string | undefined {
  const cwd = str(turn.cwd);
  if (cwd) return cwd.startsWith("/") ? cwd : undefined;
  const roots = Object.keys(record(turn.workspaces) ?? {});
  return roots.length === 1 && roots[0]?.startsWith("/") ? roots[0] : undefined;
}

/**
 * Who is calling, from a tools/call's `_meta`, or the refusal to give. The
 * thread id must agree in both places Codex writes it. A thread Codex spawned
 * (a subagent) is refused, as omp does. With no `thread_source` the daemon
 * decides from Codex's state db or rollout.
 */
export function codexCall(meta: unknown): CodexCall | { refuse: string } {
  const m = record(meta);
  let turn: unknown = m?.[TURN_META];
  // Header-shaped: some builds may send it as JSON text.
  if (typeof turn === "string")
    try {
      turn = JSON.parse(turn);
    } catch {
      turn = undefined;
    }
  const t = record(turn);
  const threadId = str(m?.threadId);
  const callId = str(m?.callId);
  if (!m || !t || !threadId || !callId) return { refuse: NO_IDENTITY };
  if (t.thread_id !== undefined && t.thread_id !== threadId)
    return { refuse: NO_IDENTITY };
  const source = str(t.thread_source);
  if (source && SPAWNED_SOURCES.has(source))
    return { refuse: SUBAGENT_REFUSAL };
  const cwd = cwdOf(t);
  const itemId = str(m.itemId);
  const turnId = str(t.turn_id);
  return {
    threadId,
    callId,
    ...(source ? { threadSource: source } : {}),
    ...(cwd ? { cwd } : {}),
    ...(itemId ? { itemId } : {}),
    ...(turnId ? { turnId } : {}),
  };
}

/**
 * The hello for one call: the daemon re-proves the thread and this call id
 * each time. Undefined when a fact cannot go on the wire.
 */
export function codexHello(
  call: CodexCall,
  pid: number,
  ppid: number,
  /** The capabilities this connection lists; the adapter's four when omitted. */
  caps: string[] = [
    ADAPTER_CAPS.mailbox,
    ADAPTER_CAPS.pending,
    ADAPTER_CAPS.follow,
    ADAPTER_CAPS.reach,
  ],
): Hello | undefined {
  const hello = Hello.safeParse({
    v: 1,
    id: "hello",
    type: "hello",
    kind: "codex",
    client_version: CLIENT_VERSION,
    agent_ref: call.threadId,
    pid,
    ...(call.cwd ? { cwd: call.cwd } : {}),
    proposed_name: "codex",
    caps,
    codex: {
      thread_id: call.threadId,
      call_id: call.callId,
      ppid,
      ...(call.threadSource ? { thread_source: call.threadSource } : {}),
      ...(call.itemId ? { item_id: call.itemId } : {}),
      ...(call.turnId ? { turn_id: call.turnId } : {}),
    },
  });
  return hello.success ? hello.data : undefined;
}

export type CodexDeps = {
  connect: (hello: Hello) => Promise<DaemonClient>;
  pid?: number;
  ppid?: number;
  busHome?: string;
  env?: () => Record<string, string | undefined>;
  cwd?: () => string;
};

/**
 * The claude-code TOOLS for Codex. Codex gives its MCP server no session env,
 * so nothing is said to the daemon until a tools/call brings `_meta`; then one
 * connection per call, closed after it. One process serves one thread: a
 * call from another thread is refused, never re-identified.
 */
export function codexServer(deps: CodexDeps): Server {
  const pid = deps.pid ?? process.pid;
  const ppid = deps.ppid ?? process.ppid;
  let thread: string | undefined;
  // #3043: pass BRIEF_RULES as initialize instructions unless opted out,
  // matching Claude Code's main.ts (harmless on Codex versions that ignore it).
  const rules = habitsOff(deps.busHome ?? busHome()) ? null : BRIEF_RULES;
  const server = new Server(
    { name: "oa_bus", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      ...(rules === null
        ? {}
        : { instructions: `${rules}\n${CODEX_REFUSALS.oneExec}` }),
    },
  );
  registerBusTools(
    server,
    async (meta, name) => {
      const env = (deps.env ?? (() => process.env))();
      const t3 = detectT3CodeThread(env);
      const call = codexCall(meta);
      if ("refuse" in call) return call.refuse;
      let hello: Hello | undefined;
      if (t3) {
        const cwd = call.cwd ?? (deps.cwd ?? (() => process.cwd()))();
        hello = t3codeHello({
          threadId: t3.threadId,
          pid,
          cwd,
          provider: "codex",
          codex: {
            thread_id: call.threadId,
            call_id: call.callId,
            ppid,
            ...(call.threadSource ? { thread_source: call.threadSource } : {}),
            ...(call.itemId ? { item_id: call.itemId } : {}),
            ...(call.turnId ? { turn_id: call.turnId } : {}),
          },
        });
      } else {
        hello = codexHello(call, pid, ppid);
      }
      if (!hello) return NO_IDENTITY;
      if (hello.codex && call.itemId && call.callId.startsWith("exec-")) {
        const read = CodexReadTool.safeParse(name);
        if (read.success) hello.codex.read_tool = read.data;
      }
      // Pinned only by a call whose hello is valid: a bad first call claims nothing.
      thread ??= call.threadId;
      if (call.threadId !== thread)
        return `This bus server belongs to another Codex thread. ${SESSION_CHECK}`;
      return deps.connect(hello);
    },
    () => deps.busHome,
  );
  return server;
}
