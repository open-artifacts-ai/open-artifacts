// Vectorize IDs are global even for get/delete by ID. The 12-byte hosted
// install ID plus ":" leaves 51 bytes for logical IDs (word IDs use 45).
export function tenantIndex(index: Vectorize, installId: string): Vectorize {
  const prefix = `${installId}:`;
  const id = (key: string) => prefix + key;
  function scoped(v: VectorizeVector) {
    return {
      ...v,
      id: id(v.id),
      namespace: installId,
      metadata: { ...v.metadata, installId },
    };
  }
  function options(q?: VectorizeQueryOptions) {
    return { ...q, namespace: installId, filter: { ...q?.filter, installId } };
  }
  function relative<T extends VectorizeMatch | VectorizeVector>(v: T): T {
    if (
      !v.id.startsWith(prefix) ||
      (v.namespace !== undefined && v.namespace !== installId) ||
      (v.metadata?.installId !== undefined &&
        v.metadata.installId !== installId)
    )
      throw new Error("Foreign workspace vector");
    return { ...v, id: v.id.slice(prefix.length) };
  }
  const matches = ({ matches, count }: VectorizeMatches) => ({
    matches: matches.map(relative),
    count,
  });
  const scopedIndex: Vectorize = {
    async describe() {
      throw new Error("Shared index statistics unavailable");
    },
    insert: (vs) => index.insert(vs.map(scoped)),
    upsert: (vs) => index.upsert(vs.map(scoped)),
    deleteByIds: (ids) => index.deleteByIds(ids.map(id)),
    getByIds: async (ids) => (await index.getByIds(ids.map(id))).map(relative),
    query: async (v, q) => matches(await index.query(v, options(q))),
    queryById: async (key, q) =>
      matches(await index.queryById(id(key), options(q))),
  };
  scopes.set(scopedIndex, { prefix, base: index });
  return scopedIndex;
}
// Only the trusted wrapper knows the physical prefix. Keep describe() off
// the tenant surface, including during erasure of an entire installation.
const scopes = new WeakMap<Vectorize, { prefix: string; base: Vectorize }>();

export function physicalVectorId(index: Vectorize, id: string) {
  return (scopes.get(index)?.prefix ?? "") + id;
}

/** Vectorize acknowledges asynchronous mutations. UUIDs are opaque. An
 * exact receipt, or a watermark strictly beyond acceptance, proves progress.
 * The Workers types currently declare both ISO dates and UUIDs as numbers. */
export async function processedMutations(index: Vectorize) {
  const info = await (scopes.get(index)?.base ?? index).describe();
  const stamp: unknown = info.processedUpToDatetime;
  const time = typeof stamp === "number" ? stamp : Date.parse(String(stamp));
  const done = (receipt: string, accepted: number | null) =>
    String(info.processedUpToMutation) === receipt ||
    (accepted !== null && Number.isFinite(time) && time > accepted);
  return {
    // Record after acceptance, even when Vectorize is ahead of this Worker.
    settleAfter: () =>
      Math.max(Date.now(), Number.isFinite(time) ? time : 0) + 60_000,
    done,
    // A receipt whose settlement margin has passed without the index watermark
    // advancing can stall forever on an idle index when a later mutation
    // overwrote processedUpToMutation within the 60s window.
    stalled: (receipt: string, accepted: number | null, now = Date.now()) =>
      accepted !== null && now > accepted && !done(receipt, accepted),
  };
}
