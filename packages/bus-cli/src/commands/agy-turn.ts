// #4179: `oa-bus agy-turn`, the agy plugin's turn hook. PreInvocation tells the
// daemon the conversation's turn is going, Stop that it ended. The daemon
// ignores a conversation it does not hold (a subagent). Always exits 0 with the
// answer agy's contract wants, so a down or older daemon never touches a turn.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { daemonSocketPath } from "@oa/bus-adapter-claude-code";
import { daemonSetTurn } from "@oa/bus-ipc";
import { AgentRefSchema, type TurnState } from "@oa/bus-protocol";
import { type Ctx, say } from "../context.ts";
import { readStdin } from "./agy-hello.ts";

const DAEMON_TURN_MS = 2000;
const CONVERSATION = /^[a-z0-9_-]{1,128}$/;

export type AgyTurnDeps = {
  stdin: () => Promise<string>;
  send: (agentRef: string, state: TurnState) => Promise<boolean>;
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
    if (ref.success && state && CONVERSATION.test(ref.data)) {
      const marker = join(ctx.home, "antigravity", `turn.${ref.data}`);
      // Removed first: a Stop that cannot reach the daemon still re-arms.
      if (stop) rmSync(marker, { force: true });
      if ((await send(ref.data, state)) && !stop) {
        mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
        writeFileSync(marker, "", { mode: 0o600 });
      }
    }
  } catch {}
  say(ctx, stop ? '{"decision":""}' : "{}");
  return 0;
}
