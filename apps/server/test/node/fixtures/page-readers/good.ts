// Fixture for page-readers-lint.test.ts: readers that carry the guard, and
// must not be reported.
declare const env: {
  DB: { prepare(s: string): { bind(...a: unknown[]): { all(): unknown } } };
  FILES: { get(k: string): unknown };
};
declare const db: any;
declare const artifactAsks: unknown;
declare function pageCanQuery(...a: unknown[]): {
  sql: string;
  params: unknown[];
};
declare function pageCanSql(...a: unknown[]): unknown;
declare function levelSql(...a: unknown[]): unknown;
declare const runtimeStub: (e: unknown, id: string) => any;
type Authorized<A extends string> = { artifact: { id: string }; _a?: A };

export function guardedRaw(id: string) {
  const guard = pageCanQuery(env, null, "i.artifact_id", "view");
  return env.DB.prepare(
    `select i.excerpt from inbox_items i where i.user_id = ? and ${guard.sql}`,
  ).bind(id, ...guard.params);
}
export function guardedInline(c: unknown) {
  return env.DB.prepare(
    `select title from artifacts a where ${pageCanQuery(env, c, "a.id", "view").sql}`,
  );
}
export function guardedDrizzle(c: unknown) {
  return db
    .select()
    .from(artifactAsks)
    .where(pageCanSql(c, "k.artifact_id", "view"));
}
export function guardedLevel(c: unknown) {
  return db.select({ lv: levelSql(c) }).from(artifactAsks);
}
export function wrapperRead(
  env2: typeof env,
  access: Authorized<"comments.read">,
) {
  return runtimeStub(env2, access.artifact.id).commentsList("all");
}
