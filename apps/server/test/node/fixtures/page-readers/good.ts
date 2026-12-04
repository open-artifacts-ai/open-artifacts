// Fixture for page-readers-lint.test.ts: readers that carry the guard, and
// must not be reported.
declare const env: {
  DB: { prepare(s: string): { bind(...a: unknown[]): { all(): unknown } } };
  FILES: { get(k: string): unknown };
};
declare const db: any;
declare const artifactAsks: any, artifacts: any, spaces: any, shares: any;
declare const eq: (...a: unknown[]) => unknown;
declare const and: (...a: unknown[]) => unknown;
declare const or: (...a: unknown[]) => unknown;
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
    .where(pageCanSql(c, sql`${artifactAsks.artifactId}`, "view"));
}
export function guardedLevel(c: unknown, email: string) {
  return db
    .select({ lv: levelSql(c) })
    .from(artifactAsks)
    .innerJoin(artifacts, eq(artifacts.id, artifactAsks.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(
      shares,
      and(eq(shares.artifactId, artifacts.id), eq(shares.email, email)),
    )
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
    .innerJoin(
      artifactAsks,
      and(
        eq(artifactAsks.artifactId, artifacts.id),
        pageCanSql(c, sql`${artifactAsks.artifactId}`, "view"),
      ),
    );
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

// A helper whose returned expression is `and(<guard>, ...)` carries the guard
// to where it is called; the read joins the page it checks.
const forMe = (c: unknown) => and(levelSql(c), eq(artifactAsks, 1));
export function guardedHelper(c: unknown, email: string) {
  return db
    .select()
    .from(artifactAsks)
    .innerJoin(artifacts, eq(artifacts.id, artifactAsks.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(
      shares,
      and(eq(shares.artifactId, artifacts.id), eq(shares.email, email)),
    )
    .where(and(forMe(c), eq(artifactAsks, 2)));
}
// The guard checks the page the row joins (a.id = m.artifact_id).
export function guardedOtherAlias(c: unknown) {
  const g = pageCanQuery(env, c, "a.id", "view");
  return env.DB.prepare(
    `select m.text from chat_messages m join artifacts a on a.id = m.artifact_id where m.id = ? and ${g.sql}`,
  ).bind("x", ...g.params);
}
// An IN subquery tied to the row's page column.
export function guardedInSubquery(c: unknown) {
  const g = pageCanQuery(env, c, "x.id", "view");
  return env.DB.prepare(
    `select i.excerpt from inbox_items i where i.artifact_id in (select x.id from artifacts x where ${g.sql})`,
  ).bind(...g.params);
}
