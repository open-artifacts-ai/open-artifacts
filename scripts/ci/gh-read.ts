// One budget per invocation, shared by every read and any consistency backoff.
// Writes (especially enqueuePullRequest) must never go through the retry loop.
import { spawnSync } from "node:child_process";

export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = (cmd: string, args: string[]) => ExecResult;
export type Wait = (ms: number) => void;

export const RETRY_MS = [1000, 2000, 4000];
export const TOTAL_WAIT_CAP_MS = 30_000;
export class Undecided extends Error {}

export const execWith =
  (token?: string): Exec =>
  (cmd, args) => {
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      // The full changelog and paginated responses can exceed Node's default.
      maxBuffer: 16 * 1024 * 1024,
      env: token ? { ...process.env, GH_TOKEN: token } : process.env,
    });
    return {
      code: r.status ?? 1,
      stdout: r.stdout ?? "",
      stderr: r.error?.message || r.stderr || "",
    };
  };

export type Read = (args: string[]) => string;
export function ghReads(
  exec: Exec,
  wait: Wait = (ms) =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
) {
  let spent = 0;
  function pause(ms: number): boolean {
    if (spent + ms > TOTAL_WAIT_CAP_MS) return false;
    spent += ms;
    wait(ms);
    return true;
  }
  const read: Read = (args) => {
    const path =
      args.find((s) => s.startsWith("repos/")) ?? args.slice(0, 2).join(" ");
    for (let i = 0; ; i++) {
      const r = exec("gh", args);
      if (r.code === 0) return r.stdout;
      if (i >= RETRY_MS.length || !pause(RETRY_MS[i]))
        throw new Undecided(
          `could not read ${path} after ${i + 1} tries: ${r.stderr.trim() || `exit ${r.code}`}`,
        );
    }
  };
  return { read, pause };
}

export function ghWrite(exec: Exec, args: string[]): string {
  const r = exec("gh", args);
  if (r.code !== 0)
    throw new Error(
      `gh ${args.slice(0, 2).join(" ")}: ${r.stderr.trim() || `exit ${r.code}`}`,
    );
  return r.stdout;
}
