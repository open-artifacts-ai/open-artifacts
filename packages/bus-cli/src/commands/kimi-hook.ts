import { type Proc, readProc } from "@oa/bus-adapter-claude-code";
import {
  type KimiHookDeps,
  kimiCodeHome,
  kimiPickupPath,
  kimiSessionPid,
  runKimiHook,
  takePickup,
} from "@oa/bus-adapter-claude-code/kimi-code";
import { BRIEF_RULES, habitsOff, winAncestorChain } from "@oa/bus-ipc";
import type { Ctx } from "../context.ts";
import { foreignStopHook } from "../steps/kimi-hooks.ts";
import { readStdin } from "./agy-hello.ts";

/** How far above the hook kimi can be: itself, a shell, a launcher. */
const DEPTH = 4;

/** The processes above this hook, nearest first. */
export function hookAncestors(
  from: number,
  platform: string = process.platform,
  proc: Proc = readProc,
): number[] {
  if (platform === "win32")
    return winAncestorChain(from, DEPTH).map((p) => p.pid);
  const out: number[] = [];
  for (let pid = from; out.length < DEPTH && pid > 1; ) {
    out.push(pid);
    pid = proc(pid)?.ppid ?? 0;
  }
  return out;
}

export type KimiHookIo = {
  stdin: () => Promise<string>;
  ancestors: () => number[];
  write: KimiHookDeps["write"];
};

const writeStdout = (text: string) =>
  new Promise<void>((done, failed) => {
    process.stdout.once("error", failed);
    process.stdout.write(text, (error) => (error ? failed(error) : done()));
  });

/**
 * `oa-bus hook kimi-code` (#5636). Always exits 0: a stopped daemon, a closed
 * adapter or a bad payload must never block or slow a Kimi Code session.
 */
export async function kimiHook(
  ctx: Ctx,
  io?: Partial<KimiHookIo>,
): Promise<number> {
  const deps = { home: ctx.userHome, busHome: ctx.home, env: ctx.env };
  try {
    await runKimiHook(await (io?.stdin ?? readStdin)(), {
      rules: () => (habitsOff(ctx.home) ? null : BRIEF_RULES),
      foreignStopHook: () => foreignStopHook(deps),
      take: async (session, write) => {
        const pid = kimiSessionPid(
          kimiCodeHome(ctx.env, ctx.userHome),
          session,
          (io?.ancestors ?? (() => hookAncestors(process.ppid)))(),
        );
        const path = pid === undefined ? null : kimiPickupPath(ctx.home, pid);
        if (path) await takePickup(path, write);
      },
      write: io?.write ?? writeStdout,
    });
  } catch {
    // Fail open. Mail that was not written stays queued.
  }
  return 0;
}
