// Fixture for page-readers-lint.test.ts (adversarial review round 3 of #3898,
// second reader): see attacks-4.ts.

// Any name imported from a module that is not the schema: a table name the scan cannot read.
import { newId as INBOX_TABLE } from "@oa/shared";
import {
  artifacts,
  chatMessages,
  inboxItems as items2,
} from "../../../../src/db/schema.js";

declare const env: any;
declare const db: any;
declare const sql: any;
declare function eq(...a: unknown[]): unknown;
declare function and(...a: unknown[]): unknown;
declare function getTableColumns(t: unknown): any;
declare function pageCanQuery(...a: unknown[]): {
  sql: string;
  params: unknown[];
};
declare function pageCanSql(...a: unknown[]): unknown;

export function c1NotEq(c: unknown) {
  const g = pageCanQuery(env, c, "a.id", "view");
  return env.DB.prepare(
    `select m.text from chat_messages m join artifacts a on a.id = ?1 where not a.id = m.artifact_id and ${g.sql}`,
  ).bind("x", ...g.params);
}
export function c2ScalarExistsField(c: unknown) {
  const sub = 1;
  return db
    .select({
      text: chatMessages.text,
      readable: sql`exists ${db
        .select({ x: artifacts.id })
        .from(artifacts)
        .where(
          and(
            eq(chatMessages.artifactId, artifacts.id),
            pageCanSql(c, sql`${artifacts.id}`, "view"),
          ),
        )}`,
    })
    .from(chatMessages);
}
export function c3TableColumns(owner: string) {
  return db
    .select(getTableColumns(artifacts))
    .from(artifacts)
    .where(eq(artifacts.ownerId, owner));
}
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
export function c5ImportedTableName(uid: string) {
  return env.DB.prepare(
    `select excerpt, artifact_id from ${INBOX_TABLE} where user_id = ?`,
  ).bind(uid);
}
export function c6RenamedImport(uid: string) {
  return db.select().from(items2).where(eq(items2.userId, uid));
}
const T = chatMessages;
export function c7LocalConst() {
  return db.select().from(T);
}
