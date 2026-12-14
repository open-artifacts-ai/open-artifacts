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
  return {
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
}
