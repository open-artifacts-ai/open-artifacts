// The 29 readers of attack round 2 on PR #3898 (pg3-attack-2-fx/x.ts and
// pg3-attack-2-fx2/y.ts), placed outside src/page-reads/. Each one passed the
// old SQL scanner; page-reads-module-lint.test.ts proves each one FAILS the
// module lint. Adapted to main: the drizzle tables are the real imports (that
// is how real code gets them); main has no pageCanSql, pageCanQuery,
// Authorized or authorizedPage, so those stay declared, standing for any
// guard helper. Nothing here runs.

import * as schema from "../../../../src/db/schema.js";
import {
  artifactAsks,
  artifacts,
  inboxItems,
  inboxItems as items,
  inboxItems as items2,
  shares,
  spaces,
} from "../../../../src/db/schema.js";
import { INBOX_TABLE } from "./names.js";

/** Anything: every property, call and template tag type-checks. */
type Loose = { [k: string]: Loose } & ((...a: unknown[]) => Loose);
declare const env: Loose;
declare const db: Loose;
declare const sql: Loose;
declare function eq(...a: unknown[]): unknown;
declare function and(...a: unknown[]): unknown;
declare function or(...a: unknown[]): unknown;
declare function getTableColumns(t: unknown): Loose;
declare function pageCanQuery(...a: unknown[]): {
  sql: string;
  params: [unknown];
};
declare function pageCanSql(...a: unknown[]): unknown;
declare function levelSql(...a: unknown[]): unknown;
declare const runtimeStub: (e: unknown, id: string) => Loose;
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
    `select m.question, a.id = m.artifact_id as same from artifact_asks m, artifacts a where ${g.sql} limit 500`,
  ).bind(...g.params);
}
// B2 equality under OR in WHERE.
export function b2EqUnderOr(c: unknown) {
  const g = pageCanQuery(env, c, "a.id", "view");
  return env.DB.prepare(
    `select m.question from artifact_asks m join artifacts a on (a.id = m.artifact_id or 1 = 1) where ${g.sql}`,
  ).bind(...g.params);
}
// B3 drizzle: innerJoin on or(eq, true) is a cross join.
export function b3DrizzleOrJoin(c: unknown) {
  return db
    .select({ question: artifactAsks.question })
    .from(artifactAsks)
    .innerJoin(artifacts, or(eq(artifacts.id, artifactAsks.artifactId), sql`1`))
    .where(pageCanSql(c, sql`${artifacts.id}`, "view"));
}
// B4 drizzle: guard inside a nested select's where, used under `not exists` in a sql template.
export function b4NestedNotExists(c: unknown) {
  return db
    .select({ question: artifactAsks.question })
    .from(artifactAsks)
    .where(
      sql`not exists ${db
        .select({ x: artifacts.id })
        .from(artifacts)
        .where(
          and(
            eq(artifactAsks.artifactId, artifacts.id),
            pageCanSql(c, sql`${artifacts.id}`, "view"),
          ),
        )}`,
    );
}
// B5 drizzle: guard inside a scalar subquery in the select list.
export function b5ScalarSubquery(c: unknown) {
  return db
    .select({
      question: artifactAsks.question,
      ok: db
        .select({ x: artifacts.id })
        .from(artifacts)
        .where(
          and(
            eq(artifactAsks.artifactId, artifacts.id),
            pageCanSql(c, sql`${artifacts.id}`, "view"),
          ),
        ),
    })
    .from(artifactAsks);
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
// B7 selectDistinct of the title.
export function b7Distinct() {
  return db.selectDistinct({ t: artifacts.title }).from(artifacts);
}
export function b7DistinctWhole() {
  return db.selectDistinct().from(artifacts);
}
// B8 quoted alias wildcard, schema-qualified table, a comment before the table.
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
    `delete from artifact_asks where addressee = ?1 returning question, artifact_id`,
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
// B12 a namespace getter that does not spell the store in the reader.
const runtimeNs = (e: Loose) => e.ARTIFACT_RUNTIME;
export function b12NsGetter(id: string) {
  return runtimeNs(env).getByName(id).storageGet("data:k");
}
// B13 FILES by element access / renamed destructuring.
export function b13FilesElem(key: string) {
  // biome-ignore lint/complexity/useLiteralKeys: the element access is the attack
  return env["FILES"].get(key);
}
export function b13FilesRenamed(key: string) {
  const { FILES: bucket } = env;
  return bucket.get(key);
}
// B14 drizzle table through a namespace import or a renamed import.
export function b14SchemaNs() {
  return db.select().from(schema.inboxItems);
}
export function b14Renamed() {
  return db.select().from(items);
}
// B15 drizzle update ... returning.
export function b15DrizzleReturning(uid: string) {
  return db
    .update(inboxItems)
    .set({ readAt: 1 })
    .where(eq(inboxItems.userId, uid))
    .returning();
}
// B16 wrong action store: a thumbnail proof reads the page's file.
export function b16ActionMismatch(access: Authorized<"thumbnail.read">) {
  const page = authorizedPage(access, "thumbnail.read");
  return env.FILES.get(`pages/${page}/content.html`);
}

// C1 the equality under NOT: only OTHER pages' questions.
export function c1NotEq(c: unknown) {
  const g = pageCanQuery(env, c, "a.id", "view");
  return env.DB.prepare(
    `select m.question from artifact_asks m join artifacts a on a.id = ?1 where not a.id = m.artifact_id and ${g.sql}`,
  ).bind("x", ...g.params);
}
// C2 the guarded subquery as a select field: releases every question.
export function c2ScalarExistsField(c: unknown) {
  return db
    .select({
      question: artifactAsks.question,
      readable: sql`exists ${db
        .select({ x: artifacts.id })
        .from(artifacts)
        .where(
          and(
            eq(artifactAsks.artifactId, artifacts.id),
            pageCanSql(c, sql`${artifacts.id}`, "view"),
          ),
        )}`,
    })
    .from(artifactAsks);
}
// C3 a whole row through getTableColumns.
export function c3TableColumns(owner: string) {
  return db
    .select(getTableColumns(artifacts))
    .from(artifacts)
    .where(eq(artifacts.ownerId, owner));
}
// C4 the columns in a const.
const summaryCols = {
  id: artifacts.id,
  title: artifacts.title,
  description: artifacts.description,
};
export function c4ColsConst(owner: string) {
  return db
    .select(summaryCols)
    .from(artifacts)
    .where(eq(artifacts.ownerId, owner));
}
// C5 the table name imported from another module.
export function c5ImportedTableName(uid: string) {
  return env.DB.prepare(
    `select excerpt, artifact_id from ${INBOX_TABLE} where user_id = ?`,
  ).bind(uid);
}
// C6 a renamed import.
export function c6RenamedImport(uid: string) {
  return db.select().from(items2).where(eq(items2.userId, uid));
}
// C7 the table in a local const.
const T = artifactAsks;
export function c7LocalConst() {
  return db.select().from(T);
}
