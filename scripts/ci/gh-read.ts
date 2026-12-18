// One budget per invocation, shared by every read and any consistency backoff.
// Writes (especially enqueuePullRequest) must never go through the retry loop.
import { spawnSync } from "node:child_process";
import { jitter, RETRY_MS, TOTAL_WAIT_CAP_MS } from "./provider-read.ts";

export { RETRY_MS, TOTAL_WAIT_CAP_MS } from "./provider-read.ts";

export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = (
  cmd: string,
  args: string[],
  timeout?: number,
) => ExecResult;
export type Wait = (ms: number) => void;

export class Undecided extends Error {}

export const execWith =
  (token?: string): Exec =>
  (cmd, args, timeout) => {
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      timeout,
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

// gh does not always return a nonzero exit for a partial GraphQL response.
// Discard the entire snapshot if even one field failed. Rate limits without
// response headers are deferred to the next event.
export function ghReadFailure(r: ExecResult, graphql: boolean) {
  const execution =
    /something went wrong while executing your query|internal server error|query timed out/i;
  const permanent =
    /rate limit|forbidden|permission|unauthorized|validation|not accessible|HTTP (?:40[0134]|422|429)\b/i;
  if (graphql && r.stdout.trim().startsWith("{")) {
    let errors: unknown;
    try {
      errors = JSON.parse(r.stdout).errors;
    } catch {
      return { retry: false, detail: "invalid GraphQL JSON" };
    }
    if (errors !== undefined && (!Array.isArray(errors) || errors.length)) {
      const retry =
        !permanent.test(r.stderr) &&
        Array.isArray(errors) &&
        errors.every((e) => {
          const type = e?.type ?? e?.extensions?.code;
          return (
            !permanent.test(e?.message) &&
            (type
              ? ["INTERNAL", "INTERNAL_SERVER_ERROR", "TIMEOUT"].includes(type)
              : execution.test(e?.message))
          );
        });
      return { retry, detail: "incomplete GraphQL response" };
    }
  }
  if (r.code === 0 && !(graphql && /\bGraphQL:|^gh: /im.test(r.stderr))) return;
  const detail = r.stderr.trim() || `exit ${r.code}`;
  const retry =
    !permanent.test(detail) &&
    (execution.test(detail) ||
      /\bHTTP (?:408|50[0234])\b|\b(?:ECONNRESET|ETIMEDOUT)\b|connection reset|i\/o timeout|TLS handshake timeout|context deadline exceeded|unexpected EOF/i.test(
        detail,
      ));
  return { retry, detail };
}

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
    const deadline = Date.now() + TOTAL_WAIT_CAP_MS;
    for (let i = 0; ; i++) {
      const timeout = Math.min(10_000, deadline - Date.now());
      if (timeout <= 0)
        throw new Undecided(`could not read ${path} before deadline`);
      const r = exec("gh", args, timeout);
      const failure = ghReadFailure(
        r,
        args[1] === "graphql" || args[0] === "issue",
      );
      if (Date.now() >= deadline)
        throw new Undecided(`could not read ${path} before deadline`);
      if (!failure) return r.stdout;
      const ms = i < RETRY_MS.length ? jitter(RETRY_MS[i]) : 0;
      if (!failure.retry || !ms || Date.now() + ms >= deadline || !pause(ms))
        throw new Undecided(
          `could not read ${path} after ${i + 1} tries: ${failure.detail}`,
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
