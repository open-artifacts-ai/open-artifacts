// One budget per safe read, including the response body and all backoff.
// Callers validate the complete result. A write must never enter this loop.
import { setTimeout as delay } from "node:timers/promises";

export type Clock = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

export type RetryPolicy = {
  retryMs: readonly number[];
  totalWaitCapMs: number;
  match?: (error: unknown) => boolean;
};

const TRANSIENT = new Set([408, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const NETWORK = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

export const RETRY_MS = [1000, 2000, 4000];
export const TOTAL_WAIT_CAP_MS = 30_000;
export const jitter = (ms: number, random = Math.random) =>
  Math.round(ms * (0.9 + random() * 0.2));

/** A complete but stale read, e.g. a deployment still propagating. */
export class PendingRead extends Error {}

export function httpError(res: Response, detail = "provider read") {
  return Object.assign(new Error(`${detail}: HTTP ${res.status}`), {
    status: res.status,
    headers: res.headers,
  });
}

function retryAfter(error: unknown, now: number): number | undefined {
  const e = error as {
    status?: number;
    headers?: Headers;
    name?: string;
    code?: string;
    cause?: { code?: string };
  };
  if (error instanceof PendingRead) return 0;
  if (e?.status !== undefined) {
    const h = e.headers;
    const limited =
      e.status === 429 ||
      (e.status === 403 && h?.get("x-ratelimit-remaining") === "0");
    if (!limited && !TRANSIENT.has(e.status)) return;
    const after = h?.get("retry-after");
    const reset = h?.get("x-ratelimit-reset");
    if (after || (limited && reset)) {
      const at = after
        ? /^\d+$/.test(after)
          ? now + Number(after) * 1000
          : Date.parse(after)
        : Number(reset) * 1000;
      return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
    }
    return limited ? undefined : 0;
  }
  if (
    e?.name === "TimeoutError" ||
    NETWORK.has(e?.code ?? e?.cause?.code ?? "")
  )
    return 0;
}

export async function readWithRetry<T>(
  read: (signal: AbortSignal, timeoutMs: number) => Promise<T>,
  clock: Clock = {},
  policy?: RetryPolicy,
): Promise<T> {
  const { now = Date.now, sleep = delay, random = Math.random } = clock;
  const start = now();
  const defaultDeadline = start + TOTAL_WAIT_CAP_MS;
  const policyDeadline =
    policy !== undefined ? start + policy.totalWaitCapMs : defaultDeadline;
  const maxDeadline = Math.max(defaultDeadline, policyDeadline);
  for (let attempt = 0; ; attempt++) {
    const timeout = Math.min(10_000, maxDeadline - now());
    if (timeout <= 0) throw new Error("provider read deadline expired");
    const signal = AbortSignal.timeout(timeout);
    try {
      const value = await read(signal, timeout);
      signal.throwIfAborted();
      if (now() >= maxDeadline)
        throw new Error("provider read deadline expired");
      return value;
    } catch (e) {
      const minimum = retryAfter(e, now());
      if (minimum === undefined) throw e;
      const usePolicy =
        policy !== undefined && (!policy.match || policy.match(e));
      const schedule = usePolicy ? policy.retryMs : RETRY_MS;
      const deadline = usePolicy ? policyDeadline : defaultDeadline;
      if (attempt >= schedule.length) throw e;
      const wait = Math.max(minimum, jitter(schedule[attempt], random));
      if (now() + wait >= deadline) throw e;
      await sleep(wait);
    }
  }
}
