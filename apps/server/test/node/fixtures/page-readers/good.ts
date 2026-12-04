// Fixture for page-readers-lint.test.ts: readers that carry the guard, and
// must not be reported.
declare const env: {
  DB: { prepare(s: string): { bind(...a: unknown[]): { all(): unknown } } };
  FILES: { get(k: string): unknown };
};
declare const db: any;
declare const artifactAsks: unknown, artifacts: any;
declare const sql: (s: TemplateStringsArray, ...a: unknown[]) => unknown;
declare function pageCanQuery(...a: unknown[]): {
  sql: string;
  params: unknown[];
};
declare function pageCanSql(...a: unknown[]): unknown;
declare function levelSql(...a: unknown[]): unknown;
declare const runtimeStub: (e: unknown, id: string) => any;
declare const authorizedFor: unique symbol;
type Authorized<A extends string> = {
  artifact: { id: string };
  readonly [authorizedFor]: { action: A; pageId: string };
};
declare function authorizedPage<A extends string>(
  p: Authorized<A>,
  a: A,
): string;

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
  return db
    .select({ lv: levelSql(c) })
    .from(artifactAsks)
    .where(sql`${levelSql(c)} is not null`);
}
export function guardedWildcard(id: string) {
  const g = pageCanQuery(env, null, "a.id", "view");
  return env.DB.prepare(
    `select a.* from artifacts a where a.id = ? and ${g.sql}`,
  ).bind(id, ...g.params);
}
export function guardedJoin(c: unknown) {
  return db
    .select()
    .from(artifacts)
    .innerJoin(artifactAsks, pageCanSql(c, "k.artifact_id", "view"));
}
export function redacted(id: string) {
  const g = pageCanQuery(env, null, "a.id", "view");
  return env.DB.prepare(
    `select case when ${g.sql} then a.id end as id, case when ${g.sql} then a.title end as title, u.name from artifacts a join users u on u.id = a.owner_id where a.id = ?`,
  ).bind(...g.params, ...g.params, id);
}
export function guardedExists(id: string) {
  const g = pageCanQuery(env, null, "m.artifact_id", "view");
  return env.DB.prepare(
    `select m.text from chat_messages m where m.id = ? and exists (select 1 from artifacts x where x.id = m.artifact_id and ${g.sql})`,
  ).bind(id, ...g.params);
}
export function guardedInnerJoin(id: string) {
  const g = pageCanQuery(env, null, "m.artifact_id", "view");
  return env.DB.prepare(
    `select m.text from chat_messages m inner join users u on u.id = m.author_ref and ${g.sql} where m.id = ?`,
  ).bind(...g.params, id);
}
export function placeholderList(ids: string[]) {
  const g = pageCanQuery(env, null, "a.id", "view");
  return env.DB.prepare(
    `select a.title from artifacts a where a.id in (${ids.map(() => "?").join(",")}) and ${g.sql}`,
  ).bind(...ids, ...g.params);
}
export function wrapperRead(
  env2: typeof env,
  access: Authorized<"comments.read">,
) {
  return runtimeStub(
    env2,
    authorizedPage(access, "comments.read"),
  ).commentsList("all");
}
export function wrapperKey(
  env2: typeof env,
  access: Authorized<"thumbnail.read">,
) {
  const page = authorizedPage(access, "thumbnail.read");
  return env2.FILES.get(`thumbs/${page}.webp`);
}
export function wrapperDerived(
  env2: typeof env,
  access: Authorized<"comments.read">,
) {
  const page = authorizedPage(access, "comments.read");
  return runtimeStub(env2, page).commentsList("all");
}
