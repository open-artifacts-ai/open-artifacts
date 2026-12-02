/**
 * Awaits every background promise a test handed the app through
 * `waitUntil`, then throws the first rejection. `Promise.all` rejects on the
 * first failure and leaves the others unhandled, which the workers pool
 * reports as an "uncaught exception ... thrown after a test ended" and fails
 * a run in which every test passed (#2700).
 */
export async function drainAll(promises: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(promises);
  const failed = results.find(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  if (failed) throw failed.reason;
}
