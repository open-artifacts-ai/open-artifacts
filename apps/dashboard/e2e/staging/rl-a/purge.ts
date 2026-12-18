import {
  TEST_PURGE_AGE_MS,
  TEST_PURGE_BATCH,
  type TestPeoplePurgeInput,
  type TestPeoplePurgeResult,
  TestPeoplePurgeResultSchema,
} from "@oa/shared";
import { InfraError, isNetworkError, READ_TRIES } from "../retry";
import { FETCH_MS } from "../targets";

type Send = (
  input: TestPeoplePurgeInput,
  timeoutMs: number,
) => Promise<unknown>;
type Phase = "count" | "batch" | "resume" | "verify";
const STALL_LIMIT = 3;

function advanced(prev: TestPeoplePurgeResult, next: TestPeoplePurgeResult) {
  if (next.left !== prev.left) return next.left < prev.left;
  if (!prev.cursor || !next.cursor) return false;
  if (next.cursor.artifacts !== prev.cursor.artifacts)
    return next.cursor.artifacts < prev.cursor.artifacts;
  return !prev.cursor.removed && next.cursor.removed;
}

/**
 * Use the same scope throughout, including after a lost response. Count
 * committed erasures by the change in outstanding rows so a missing reply
 * neither loses nor doubles a batch. A null run selects the separate sweep.
 */
export async function drainPeople(
  run: string | null,
  send: Send,
  budgetMs: number,
) {
  const started = Date.now();
  const scope = run === null ? "sweep" : "run";
  const prefix = run === null ? "t19-" : `t19-${run}-`;
  const before = run === null ? started - TEST_PURGE_AGE_MS : started;
  const stop = started + budgetMs;
  // Keep time for the final count and a retry even when a batch times out.
  const workStop = stop - Math.min(2 * FETCH_MS, Math.floor(budgetMs / 3));
  let attempt = 0;
  let initial: number | undefined;
  let remaining: number | undefined;
  let failed = 0;

  async function request(phase: Phase, until: number) {
    const start = Date.now();
    if (start >= until) return null;
    const limit = phase === "batch" ? TEST_PURGE_BATCH : 0;
    attempt++;
    let outcome = "error";
    try {
      const result = TestPeoplePurgeResultSchema.safeParse(
        await send(
          { prefix, before, limit },
          Math.min(FETCH_MS, until - start),
        ),
      );
      if (
        !result.success ||
        (result.data.left === 0) !== (result.data.cursor === null) ||
        result.data.erased + result.data.failed > limit
      )
        throw new Error("T19 purge returned invalid progress");
      const r = result.data;
      initial ??= r.left;
      remaining = r.left;
      failed += r.failed;
      outcome = r.failed ? "failed" : "ok";
      return r;
    } catch (e) {
      // JSON parse errors may quote a fragment of the response.
      if (e instanceof SyntaxError)
        throw new Error("T19 purge returned invalid JSON");
      // Only a missing response is ambiguous. A refusal must fail the gate.
      if (!(e instanceof InfraError || isNetworkError(e))) throw e;
      outcome = "no_response";
      return null;
    } finally {
      console.log(
        "T19 purge",
        JSON.stringify({
          scope,
          phase,
          attempt,
          outcome,
          durationMs: Date.now() - start,
          erased:
            initial === undefined || remaining === undefined
              ? null
              : initial - remaining,
          failed,
          remaining: remaining ?? null,
        }),
      );
    }
  }

  async function read(phase: Exclude<Phase, "batch">, until: number) {
    for (let i = 0; i < READ_TRIES && Date.now() < until; i++) {
      const state = await request(phase, until);
      if (state) return state;
    }
    return null;
  }

  const first = await read("count", workStop);
  if (!first) throw new Error("T19 purge could not count the starting rows");
  let best = first;
  let stalled = 0;
  while (best.left && !failed && Date.now() < workStop) {
    // Don't resend a POST on a socket error. First find where it stopped.
    const next =
      (await request("batch", workStop)) ?? (await read("resume", workStop));
    if (!next) break;
    // A cursor oscillating between prior positions is stuck too.
    if (advanced(best, next)) {
      best = next;
      stalled = 0;
    } else if (++stalled >= STALL_LIMIT) break;
  }

  const final = await read("verify", stop);
  if (!final) throw new Error("T19 purge could not verify the remaining count");
  if (failed || final.left || stalled >= STALL_LIMIT) {
    const reason = failed
      ? "failed"
      : stalled >= STALL_LIMIT
        ? "no progress"
        : "incomplete";
    throw new Error(
      `T19 purge ${reason} (failed ${failed}, remaining ${final.left})`,
    );
  }
  return { erased: first.left, failed, remaining: final.left };
}
