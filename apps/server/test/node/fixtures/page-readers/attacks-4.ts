// Fixture for page-readers-lint.test.ts (adversarial review round 3 of #3898:
// the lint scanner and the type system). Every export reads page-linked data
// in a way the scan once passed or missed; each unit must be reported (no
// guard, no marker). Not compiled: the scan reads the syntax only.
declare const env: any;
declare const db: any;
declare const artifacts: any,
  chatMessages: any,
  inboxItems: any,
  artifactAsks: any,
  spaces: any,
  shares: any;
declare const sql: any;
declare function eq(...a: unknown[]): unknown;
declare function and(...a: unknown[]): unknown;
declare function or(...a: unknown[]): unknown;
declare function exists(...a: unknown[]): unknown;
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

// B1 equality in the select list ties the cross-joined page; the guard filters a, not m.
export function b1EqInSelect(c: unknown) {
  const g = pageCanQuery(env, c, "a.id", "view");
  return env.DB.prepare(
    `select m.text, a.id = m.artifact_id as same from chat_messages m, artifacts a where ${g.sql} limit 500`,
  ).bind(...g.params);
}
// B2 equality under OR in WHERE.
export function b2EqUnderOr(c: unknown) {
  const g = pageCanQuery(env, c, "a.id", "view");
  return env.DB.prepare(
    `select m.text from chat_messages m join artifacts a on (a.id = m.artifact_id or 1 = 1) where ${g.sql}`,
  ).bind(...g.params);
}
// B3 drizzle: innerJoin on or(eq, true) is a cross join.
export function b3DrizzleOrJoin(c: unknown) {
  return db
    .select({ text: chatMessages.text })
    .from(chatMessages)
    .innerJoin(artifacts, or(eq(artifacts.id, chatMessages.artifactId), sql`1`))
    .where(pageCanSql(c, sql`${artifacts.id}`, "view"));
}
// B4 drizzle: guard inside a nested select's where, used under `not exists` in a sql template.
export function b4NestedNotExists(c: unknown) {
  return db
    .select({ text: chatMessages.text })
    .from(chatMessages)
    .where(
      sql`not exists ${db
        .select({ x: artifacts.id })
        .from(artifacts)
        .where(
          and(
            eq(chatMessages.artifactId, artifacts.id),
            pageCanSql(c, sql`${artifacts.id}`, "view"),
          ),
        )}`,
    );
}
// B5 drizzle: guard inside a scalar subquery in the select list.
export function b5ScalarSubquery(c: unknown) {
  return db
    .select({
      text: chatMessages.text,
      ok: db
        .select({ x: artifacts.id })
        .from(artifacts)
        .where(
          and(
            eq(chatMessages.artifactId, artifacts.id),
            pageCanSql(c, sql`${artifacts.id}`, "view"),
          ),
        ),
    })
    .from(chatMessages);
}
// B6 levelSql with shares joined for anyone (no email): any share lifts the level.
export function b6LevelAnyShare(c: unknown) {
  return db
    .select({ t: artifacts.title })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, eq(shares.artifactId, artifacts.id))
    .where(sql`${levelSql(c)} is not null`);
}
// B7 selectDistinct of the title: no hit at all.
export function b7Distinct() {
  return db.selectDistinct({ t: artifacts.title }).from(artifacts);
}
export function b7DistinctWhole() {
  return db.selectDistinct().from(artifacts);
}
// B8 quoted alias wildcard, schema-qualified table.
export function b8QuotedStar(id: string) {
  return env.DB.prepare(
    `select "a".* from artifacts "a" where "a".owner_id = ?`,
  ).bind(id);
}
export function b8MainQualified(id: string) {
  return env.DB.prepare(
    `select i.excerpt, i.artifact_id from main.inbox_items i where i.user_id = ?`,
  ).bind(id);
}
export function b8CommentBeforeTable(id: string) {
  return env.DB.prepare(
    `select i.excerpt from/**/inbox_items i where i.user_id = ?`,
  ).bind(id);
}
// B9 update/delete ... returning page words.
export function b9UpdateReturning(id: string) {
  return env.DB.prepare(
    `update inbox_items set read_at = ?2 where user_id = ?1 returning excerpt, artifact_id`,
  ).bind(id, 1);
}
export function b9DeleteReturning(id: string) {
  return env.DB.prepare(
    `delete from chat_messages where author_ref = ?1 returning text, artifact_id`,
  ).bind(id);
}
// B10 concatenated literal split before the table.
export function b10Concat(id: string) {
  return env.DB.prepare(
    "select i.excerpt from " + "inbox_items i where i.user_id = ?",
  ).bind(id);
}
// B11 stub alias with the id in another position.
const stubOf = (e: unknown, _label: string, id: string) => runtimeStub(e, id);
export function b11AliasArgOrder(
  access: Authorized<"comments.read">,
  other: string,
) {
  const page = authorizedPage(access, "comments.read");
  return stubOf(env, page, other).commentsList("all");
}
// B12 a namespace getter: getByName on a page namespace in a function that does not spell its name.
const runtimeNs = (e: any) => e.ARTIFACT_RUNTIME;
export function b12NsGetter(id: string) {
  return runtimeNs(env).getByName(id).storageGet("data:k");
}
// B13 FILES by element access / renamed destructuring.
export function b13FilesElem(key: string) {
  return env["FILES"].get(key);
}
export function b13FilesRenamed(key: string) {
  const { FILES: bucket } = env;
  return bucket.get(key);
}
// B14 drizzle table through a namespace import (a renamed import is c6 in attacks-5.ts).
declare const schema: any;
export function b14SchemaNs() {
  return db.select().from(schema.inboxItems);
}
// B15 drizzle update/delete returning.
export function b15DrizzleReturning(uid: string) {
  return db
    .update(inboxItems)
    .set({ readAt: 1 })
    .where(eq(inboxItems.userId, uid))
    .returning();
}
// F6 a marked accessor alias covers its definition only: a call through it that
// hands back stored words is a read of its own (a writer, the subscribe feed).
// page-read-ok: system an accessor alias; each read through it is guarded or listed where it is made
const stubW = (e: unknown, id: string) => runtimeStub(e, id);
export function f6AliasWriter(id: string) {
  return stubW(env, id).commentsRecord({ threadId: "t", commentId: "c" });
}
export function f6AliasFetch(id: string) {
  return stubW(env, id).fetch("https://runtime.invalid/subscribe");
}
