/**
 * The work a test hands the app through `waitUntil`, collected so the test
 * can wait for it and report a failure.
 *
 * Two windows matter, and both are about *when* a rejection is seen:
 *
 * - Registration to drain. A job can reject while the test is still awaiting
 *   the request that registered it. `waitUntil` has no one to tell, so this
 *   attaches the handler at registration: the rejection is observed at once
 *   and kept for `drain()`.
 * - First failure to the rest. `Promise.all` rejects as soon as one job
 *   fails, while the other registered jobs are still running; the test then
 *   ends and their work keeps going, logging and failing past the file's end
 *   ("uncaught exception ... thrown after a test ended", #2700). `drain()`
 *   settles every registered job before it reports the failure.
 *
 * `drain()` reports the first failing job in registration order, so the same
 * failure names the same job every run.
 */
export type BackgroundWork = {
  /** Pass as `waitUntil`/`passThroughOnException`, e.g. spread into a ctx. */
  ctx: {
    waitUntil: (p: Promise<unknown>) => void;
    passThroughOnException: () => void;
  };
  /** The jobs registered so far, in order (tests assert on the count). */
  jobs: readonly Promise<unknown>[];
  /** Waits for every registered job, then throws the first failure, if any. */
  drain: () => Promise<void>;
};

export function backgroundWork(): BackgroundWork {
  const jobs: Promise<unknown>[] = [];
  /** Registration index of each failed job, with its reason. */
  const failures: { at: number; reason: unknown }[] = [];
  return {
    ctx: {
      waitUntil: (p: Promise<unknown>) => {
        const at = jobs.length;
        jobs.push(p);
        p.catch((reason: unknown) => failures.push({ at, reason }));
      },
      passThroughOnException() {},
    },
    jobs,
    drain: async () => {
      await Promise.allSettled(jobs);
      failures.sort((a, b) => a.at - b.at);
      const first = failures[0];
      if (first) throw first.reason;
    },
  };
}
