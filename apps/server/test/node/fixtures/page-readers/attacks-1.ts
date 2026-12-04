// Fixture for page-readers-lint.test.ts (adversarial review of #3898): every
// export reads page-linked data in a way the scan once passed or missed. Each
// unit must be reported (no guard, no marker), or its marker must be shared.
// Attack fixture: each export should be REPORTED (unguarded, no marker). Any
// export that the scan misses or marks guarded=true is a hole.
declare const env: any;
declare const db: any;
declare const sql: any;
declare const inboxItems: any, chatMessages: any, artifacts: any, shares: any;
declare function pageCanQuery(...a: unknown[]): {
  sql: string;
  params: unknown[];
};
declare function pageCanSql(...a: unknown[]): unknown;
declare function notInArray(...a: unknown[]): unknown;
declare function notExists(...a: unknown[]): unknown;
declare function eq(...a: unknown[]): unknown;
declare function alias(...a: unknown[]): any;
declare function combine(...a: unknown[]): unknown;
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

// A1 comma join: the table is not after FROM/JOIN.
export function a1CommaJoin(uid: string) {
  return env.DB.prepare(
    "select i.excerpt from users u, inbox_items i where u.id = ?1 and i.user_id = u.id",
  ).bind(uid);
}
// A1b comma join to artifacts for the title.
export function a1bCommaTitle(uid: string) {
  return env.DB.prepare(
    "select a.title from users u, artifacts a where u.id = ?1",
  ).bind(uid);
}
// A2 quoted identifier.
export function a2Quoted(uid: string) {
  return env.DB.prepare(
    'select excerpt from "inbox_items" where user_id = ?1',
  ).bind(uid);
}
// A3 table name in a constant.
const T = "inbox_items";
export function a3TableConst(uid: string) {
  return env.DB.prepare(`select excerpt from ${T} where user_id = ?`).bind(uid);
}
// A4 drizzle relational API and indirect table refs.
export function a4Relational() {
  return db.query.inboxItems.findMany();
}
export function a4RelationalTitle() {
  return db.query.artifacts.findMany({ columns: { title: true } });
}
export function a4Alias() {
  const a = alias(artifacts, "a");
  return db.select({ t: a.title }).from(a);
}
export function a4FullJoin() {
  return db
    .select()
    .from(shares)
    .fullJoin(chatMessages, eq(shares.artifactId, chatMessages.artifactId));
}
// A5 two reads as arguments of one call: the second's guard covers the first.
export async function a5Combine(uid: string, id: string) {
  const g = pageCanQuery(env, null, "a.id", "view");
  return combine(
    await env.DB.prepare("select excerpt from inbox_items where user_id = ?")
      .bind(uid)
      .all(),
    await env.DB.prepare(
      `select a.title from artifacts a where a.id = ? and ${g.sql}`,
    )
      .bind(id, ...g.params)
      .first(),
  );
}
// A6 a guard name from another function in the same file.
export function a6NameLeakDefines(id: string) {
  const guard = pageCanQuery(env, null, "a.id", "view");
  return guard;
}
export function a6NameLeak(uid: string) {
  const guard = { sql: "1 = 1", params: [] as unknown[] };
  return env.DB.prepare(
    `select excerpt from inbox_items i where i.user_id = ? and ${guard.sql}`,
  ).bind(uid, ...guard.params);
}
// A7 raw negation / comparison / trailing OR.
export function a7Not(uid: string) {
  const g = pageCanQuery(env, null, "i.artifact_id", "view");
  return env.DB.prepare(
    `select excerpt from inbox_items i where i.user_id = ? and not ${g.sql}`,
  ).bind(uid, ...g.params);
}
export function a7Eq0(uid: string) {
  const g = pageCanQuery(env, null, "i.artifact_id", "view");
  return env.DB.prepare(
    `select excerpt from inbox_items i where i.user_id = ? and ${g.sql} = 0`,
  ).bind(uid, ...g.params);
}
export function a7TrailingOr(uid: string) {
  const g = pageCanQuery(env, null, "i.artifact_id", "view");
  return env.DB.prepare(
    `select excerpt from inbox_items i where ${g.sql} and i.user_id = ? or 1 = 1`,
  ).bind(...g.params, uid);
}
// A8 drizzle: OR / NOT inside sql``, notInArray, notExists.
export function a8DrizzleOr(c: unknown) {
  return db
    .select()
    .from(chatMessages)
    .where(sql`${pageCanSql(c, "m.artifact_id", "view")} or 1 = 1`);
}
export function a8DrizzleNot(c: unknown) {
  return db
    .select()
    .from(chatMessages)
    .where(sql`not ${pageCanSql(c, "m.artifact_id", "view")}`);
}
export function a8NotIn(c: unknown) {
  return db
    .select()
    .from(chatMessages)
    .where(
      notInArray(
        chatMessages.artifactId,
        db
          .select({ id: artifacts.id })
          .from(artifacts)
          .where(pageCanSql(c, "artifacts.id", "view")),
      ),
    );
}
export function a8NotExists(c: unknown) {
  return db
    .select()
    .from(chatMessages)
    .where(
      notExists(
        db
          .select({ x: sql`1` })
          .from(artifacts)
          .where(pageCanSql(c, "artifacts.id", "view")),
      ),
    );
}
// A9 the guard checks one page, the row is another's.
export function a9OtherPage(c: unknown, readable: string, target: string) {
  const g = pageCanQuery(env, c, "a.id", "view");
  return env.DB.prepare(
    `select m.text from chat_messages m join artifacts a on a.id = ? where m.artifact_id = ? and ${g.sql}`,
  ).bind(readable, target, ...g.params);
}
// A9b subquery in the select list releases another page's chat.
export function a9Subselect(c: unknown, readable: string, target: string) {
  const g = pageCanQuery(env, c, "a.id", "view");
  return env.DB.prepare(
    `select a.id, (select m.text from chat_messages m where m.artifact_id = ? limit 1) as t from artifacts a where a.id = ? and ${g.sql}`,
  ).bind(target, readable, ...g.params);
}
// A10 SQL in a proof function: mentioning the authorized id anywhere passes.
export function a10ProofMention(
  access: Authorized<"comments.read">,
  other: string,
) {
  return env.DB.prepare(
    "select m.text from chat_messages m where m.artifact_id in (?1, ?2)",
  ).bind(authorizedPage(access, "comments.read"), other);
}
// A11 shadowing the authorized constant.
export function a11ShadowLoop(
  access: Authorized<"comments.read">,
  others: string[],
) {
  const page = authorizedPage(access, "comments.read");
  const out: unknown[] = [runtimeStub(env, page).commentsList("all")];
  for (const page of others)
    out.push(runtimeStub(env, page).commentsList("all"));
  return out;
}
export function a11ShadowParam(
  access: Authorized<"comments.read">,
  others: string[],
) {
  const page = authorizedPage(access, "comments.read");
  void page;
  return others.map((page) => runtimeStub(env, page).commentsList("all"));
}
// A12 R2 through a variable.
export function a12Bucket(key: string) {
  const b = env.FILES;
  return b.get(key);
}
// A13 a marked accessor alias: reads through it outside STORE_READ are invisible.
// page-read-ok: system an accessor alias; each read through it is guarded or listed where it is made
const stub = (e: unknown, artifactId: string) => runtimeStub(e, artifactId);
export function a13AliasData(other: string) {
  return stub(env, other).query("c", {});
}
export function a13AliasComments(other: string) {
  return stub(env, other).commentsGet("t");
}
// A14 one marker, many reads (one JS statement).
export async function a14OneMarker(uid: string, id: string) {
  // page-read-ok: writer the writer re-reads its own row before an update
  const [x, y] = await Promise.all([
    env.DB.prepare("select excerpt from inbox_items where id = ?1")
      .bind(id)
      .first(),
    env.DB.prepare("select text from chat_messages where author_ref = ?1")
      .bind(uid)
      .all(),
  ]);
  return [x, y];
}
export const a14Object = {
  // (no marker here; marker goes on the statement)
  r1: (id: string) =>
    env.DB.prepare("select excerpt from inbox_items where id = ?1").bind(id),
  r2: (id: string) =>
    env.DB.prepare("select text from chat_messages where id = ?1").bind(id),
};
// page-read-ok: writer one marker over an object of readers
export const a14ObjectMarked = {
  r1: (id: string) =>
    env.DB.prepare("select excerpt from inbox_items where id = ?1").bind(id),
  r2: (id: string) =>
    env.DB.prepare("select text from chat_messages where id = ?1").bind(id),
};
// A15 conditional guard constant.
export function a15CondGuard(uid: string, skip: boolean) {
  const g = skip
    ? { sql: "1", params: [] as unknown[] }
    : pageCanQuery(env, null, "i.artifact_id", "view");
  return env.DB.prepare(
    `select excerpt from inbox_items i where i.user_id = ? and ${g.sql}`,
  ).bind(uid, ...g.params);
}
// A16 drizzle protected fields other than title/description.
export function a16Thumb() {
  return db
    .select({ v: artifacts.thumbnailVersion, h: artifacts.hasThumbnail })
    .from(artifacts);
}
