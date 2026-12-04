// Fixture for page-readers-lint.test.ts: every unit here reads page-linked
// data with no guard in the statement, and must be reported.
declare const env: {
  DB: { prepare(s: string): { bind(...a: unknown[]): { all(): unknown } } };
  FILES: { get(k: string): unknown };
};
declare const db: any;
declare const artifactAsks: unknown, artifacts: any;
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
