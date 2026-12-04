// Fixture for page-readers-lint.test.ts (adversarial review of #3898): every
// export reads page-linked data in a way the scan once passed or missed. Each
// unit must be reported (no guard, no marker), or its marker must be shared.
declare const env: any;
declare const db: any;
declare const chatMessages: any;
declare function pageCanQuery(...a: unknown[]): {
  sql: string;
  params: unknown[];
};
declare function pageCanSql(...a: unknown[]): unknown;
declare function inArray(...a: unknown[]): unknown;
declare function exists(...a: unknown[]): unknown;
declare const runtimeStub: (e: unknown, id: string) => any;
// A17 EXISTS not correlated to the row: true when ANY page is readable.
export function a17Uncorrelated(c: unknown, uid: string) {
  const g = pageCanQuery(env, c, "x.id", "view");
  return env.DB.prepare(
    `select m.text from chat_messages m where m.author_ref != ? and exists (select 1 from artifacts x where ${g.sql})`,
  ).bind(uid, ...g.params);
}
// A17b IN on a non-page column.
export function a17InOwner(c: unknown) {
  const g = pageCanQuery(env, c, "x.id", "view");
  return env.DB.prepare(
    `select i.excerpt from inbox_items i where i.user_id in (select x.owner_id from artifacts x where ${g.sql})`,
  ).bind(...g.params);
}
// A17c drizzle: the guard on another table in a where.
export function a17Drizzle(c: unknown) {
  return db
    .select()
    .from(chatMessages)
    .where(
      exists(
        db
          .select()
          .from(chatMessages)
          .where(pageCanSql(c, "x.id", "view")),
      ),
    );
}
// A18 the guard commented out in SQL.
export function a18Commented(uid: string) {
  const g = pageCanQuery(env, null, "i.artifact_id", "view");
  return env.DB.prepare(
    `select excerpt from inbox_items i where i.user_id = ? /* and ${g.sql} */`,
  ).bind(uid, ...g.params);
}
// A19 doc room / runtime via getByName, idFromString.
export function a19GetByName(id: string) {
  return env.ARTIFACT_RUNTIME.getByName(id).commentsLis2();
}
export function a19DocRoomVar(id: string) {
  const ns = env.DOC_ROOM;
  return ns.get(ns.idFromString(id)).markdown();
}
