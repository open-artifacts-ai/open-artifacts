// Fixture for page-readers-lint.test.ts: every unit here reads page-linked
// data with no guard in the statement, and must be reported.
declare const env: {
  DB: { prepare(s: string): { bind(...a: unknown[]): { all(): unknown } } };
  FILES: { get(k: string): unknown };
};
declare const db: any;
declare const artifactAsks: unknown, artifacts: any;
declare const levelSql: (...a: unknown[]) => unknown;
declare function pageCanQuery(...a: unknown[]): {
  sql: string;
  params: unknown[];
};
declare function pageCanSql(...a: unknown[]): unknown;
declare function authorizedPage<A extends string>(
  p: Authorized<A>,
  a: A,
): string;
declare const authorizedFor: unique symbol;
type Authorized<A extends string> = {
  artifact: { id: string };
  readonly [authorizedFor]: { action: A; pageId: string };
};
declare const runtimeStub: (e: unknown, id: string) => any;
declare const doc: { markdown(): unknown };

// An inbox read of a page's words with no check (enrichEvents' old ask loop).
export function rawInbox(id: string) {
  return env.DB.prepare(
    "select excerpt, title from inbox_items where user_id = ?1",
  ).bind(id);
}
// listListens' old form: the page's current title, selected by id alone.
export function listensTitle(id: string) {
  return env.DB.prepare("select id, title from artifacts where id = ?1").bind(
    id,
  );
}
// A drizzle read of the asks table.
export function drizzleAsks() {
  return db.select().from(artifactAsks);
}
// artifacts.title in a select.
export function drizzleTitle() {
  return db.select({ t: artifacts.title }).from(artifacts);
}
// A thread read from the runtime stub, outside any wrapper.
export function threadRead(id: string) {
  return runtimeStub(env, id).commentsList("all");
}
// The doc room and R2.
export function roomRead() {
  return doc.markdown();
}
export function fileRead(k: string) {
  return env.FILES.get(k);
}

// A wildcard read of artifacts: no protected column is spelled, all are released.
export function wildcardRaw(id: string) {
  return env.DB.prepare("select * from artifacts where id = ?1").bind(id);
}
export function wildcardAlias(id: string) {
  return env.DB.prepare(
    "select a.*, s.name from artifacts a join spaces s on s.id = a.space_id where a.id = ?1",
  ).bind(id);
}
// drizzle's whole-row read.
export function wildcardDrizzle() {
  return db.select().from(artifacts);
}
// A guard that is only projected excludes no row: raw, with a protected column.
export function projectedRaw(id: string) {
  const g = pageCanQuery(env, null, "a.id", "view");
  return env.DB.prepare(
    `select a.title, ${g.sql} as ok from artifacts a where a.id = ?`,
  ).bind(...g.params, id);
}
// ... and drizzle.
export function projectedDrizzle(c: unknown) {
  return db.select({ lv: levelSql(c) }).from(artifactAsks);
}
// A redaction that wraps only one of two protected columns.
export function halfRedacted(id: string) {
  const g = pageCanQuery(env, null, "a.id", "view");
  return env.DB.prepare(
    `select case when ${g.sql} then a.title end as title, a.description from artifacts a where a.id = ?`,
  ).bind(...g.params, id);
}
// A function that takes a proof but reads another page than the proof names.
export function proofOtherPage(
  env2: typeof env,
  _access: Authorized<"comments.read">,
  otherId: string,
) {
  return runtimeStub(env2, otherId).commentsList("all");
}

// A guard in a LEFT join's ON keeps the left row: the private title comes back.
export function leftJoinGuard(id: string) {
  const g = pageCanQuery(env, null, "a.id", "view");
  return env.DB.prepare(
    `select a.title from held_requests r left join artifacts a on a.id = r.artifact_id and ${g.sql} where r.id = ?`,
  ).bind(...g.params, id);
}
// ... and drizzle's.
export function leftJoinGuardDrizzle(c: unknown) {
  return db
    .select({ t: artifacts.title })
    .from(artifactAsks)
    .leftJoin(artifacts, pageCanSql(c, "k.artifact_id", "view"));
}
// A guard under OR removes nothing.
export function orGuard(id: string) {
  const g = pageCanQuery(env, null, "m.artifact_id", "view");
  return env.DB.prepare(
    `select m.text from chat_messages m where m.id = ? or ${g.sql}`,
  ).bind(id, ...g.params);
}
// The title is redacted; the comment text beside it is released.
export function redactsOnlyTitle(id: string) {
  const g = pageCanQuery(env, null, "a.id", "view");
  return env.DB.prepare(
    `select case when ${g.sql} then a.title end as title, m.text from artifacts a join chat_messages m on m.artifact_id = a.id where a.id = ?`,
  ).bind(...g.params, id);
}
// A store read on access.artifact.id, not the id the proof was minted for.
export function storeOnAccessId(
  env2: typeof env,
  access: Authorized<"comments.read">,
) {
  return runtimeStub(env2, access.artifact.id).commentsList("all");
}
// A store read on a page id minted for another action.
export function storeWrongAction(
  env2: typeof env,
  access: Authorized<"comments.read">,
) {
  const page = authorizedPage(access as never, "view");
  return runtimeStub(env2, page).commentsList("all");
}
// A key built from something other than the authorized page id.
export function keyFromElsewhere(
  env2: typeof env,
  access: Authorized<"thumbnail.read">,
  key: string,
) {
  const page = authorizedPage(access, "thumbnail.read");
  return env2.FILES.get(`thumbs/${page}/${key}.webp`);
}
// Shapes the scan cannot classify, each with a guard in its WHERE and no marker.
export function cteRead(id: string) {
  const g = pageCanQuery(env, null, "a.id", "view");
  return env.DB.prepare(
    `with t as (select id from artifacts) select a.title from artifacts a join t on t.id = a.id where a.id = ? and ${g.sql}`,
  ).bind(id, ...g.params);
}
export function unionRead(id: string) {
  const g = pageCanQuery(env, null, "a.id", "view");
  return env.DB.prepare(
    `select a.title from artifacts a where a.id = ? and ${g.sql} union select title from artifacts`,
  ).bind(id, ...g.params);
}
export function fromSubquery(id: string) {
  const g = pageCanQuery(env, null, "a.id", "view");
  return env.DB.prepare(
    `select s.title from (select a.id, a.title from artifacts a) s join artifacts a on a.id = s.id where a.id = ? and ${g.sql}`,
  ).bind(id, ...g.params);
}
export function dynamicFragment(id: string, extra: string) {
  const g = pageCanQuery(env, null, "a.id", "view");
  return env.DB.prepare(
    `select a.title from artifacts a where a.id = ? and ${g.sql} ${extra}`,
  ).bind(id, ...g.params);
}
