/** All fixed reads settle before an owned reservation is released. */
export async function settledDirectoryReads<T extends readonly unknown[]>(
  reads: { [K in keyof T]: Promise<T[K]> },
): Promise<T> {
  const results = await Promise.allSettled(reads);
  const errors = results
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r) => r.reason);
  if (errors.length === 1) throw errors[0];
  if (errors.length)
    throw new AggregateError(errors, "directory_snapshot_failed");
  return results.map(
    (r) => (r as PromiseFulfilledResult<unknown>).value,
  ) as unknown as T;
}
