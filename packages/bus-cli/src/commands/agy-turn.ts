// #4179: `oa-bus agy-turn`, the agy plugin's turn hook. PreInvocation tells the
// daemon the conversation's turn is going, Stop that it ended. The daemon
// ignores a conversation it does not hold (a subagent). Only the agy process that
// joined the conversation may speak for it: a #3520 split-brain copy, which
// agy-hello refused and so has no record, changes nothing. Always exits 0 with the
// answer agy's contract wants, so a down or older daemon never touches a turn.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  daemonSocketPath,
  findAgy,
  type Proc,
  procStartOf,
  readAgyConversation,
  readProc,
} from "@oa/bus-adapter-claude-code";
import { daemonSetTurn } from "@oa/bus-ipc";
import { AgentRefSchema, type TurnState } from "@oa/bus-protocol";
import { type Ctx, say } from "../context.ts";
import { readStdin } from "./agy-hello.ts";

const DAEMON_TURN_MS = 2000;
/** The ids the hook's shell reads a marker for. */
const CONVERSATION = /^[a-z0-9_-]{1,128}$/;

export type AgyTurnDeps = {
  stdin: () => Promise<string>;
  send: (agentRef: string, state: TurnState) => Promise<boolean>;
  ppid: number;
  proc: Proc;
  procStart: (pid: number) => string | null;
};

export async function agyTurn(
  ctx: Ctx,
  over: Partial<AgyTurnDeps> = {},
): Promise<number> {
  const send =
    over.send ??
    ((agentRef: string, state: TurnState) =>
      daemonSetTurn({
        path: daemonSocketPath(ctx.home),
        agentRef,
        state,
        timeoutMs: DAEMON_TURN_MS,
      }));
  let stop = false;
  try {
    const raw = JSON.parse(await (over.stdin ?? readStdin)()) as {
      hookEventName?: unknown;
      conversationId?: unknown;
    };
    stop = raw.hookEventName === "Stop";
    const ref = AgentRefSchema.safeParse(raw.conversationId);
    const state: TurnState | undefined = stop
      ? "idle"
      : raw.hookEventName === "PreInvocation"
        ? "working"
        : undefined;
    if (ref.success && state) {
      const agy = findAgy(over.ppid ?? process.ppid, over.proc ?? readProc);
      const started =
        agy === undefined ? null : (over.procStart ?? procStartOf)(agy);
      const owns =
        agy !== undefined &&
        started !== null &&
        readAgyConversation(ctx.home, agy, ref.data)?.procStart === started;
      if (owns) {
        const marker = CONVERSATION.test(ref.data)
          ? join(ctx.home, "antigravity", `${agy}.turn.${ref.data}`)
          : undefined;
        // Removed first: a Stop that cannot reach the daemon still re-arms.
        if (stop && marker) rmSync(marker, { force: true });
        if ((await send(ref.data, state)) && !stop && marker) {
          mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
          writeFileSync(marker, "", { mode: 0o600 });
        }
      }
    }
  } catch {}
  say(ctx, stop ? '{"decision":""}' : "{}");
  return 0;
}
