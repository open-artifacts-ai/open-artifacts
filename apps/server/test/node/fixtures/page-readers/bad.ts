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
