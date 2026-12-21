import {
  HOSTED_AI_IDENTITY_ID,
  HOSTED_AI_IDENTITY_KIND,
  type InboxItem,
} from "@oa/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import { CREDIT_MEMBER } from "../ai/member-credits.js";
import { artifacts, inboxItems, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import { listFilterSql } from "./authz-sql.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { pageDb } from "./db.js";
import {
  callerShareOn,
  commentsReadableSql,
  readableSql,
  sameUserSql,
} from "./guard.js";
import { VISIBLE_INBOX_THREAD_SQL } from "./inbox-threads.js";

// Only look up the caller's own visible page of results. Digest, author
// record and internal Inbox keys never leave this module.
export async function readContinuationUpdates(
  env: Env,
  who: Extract<RequestCaller, { kind: "user" }>,
  epoch: number,
  ids: string[],
) {
  requestCallerOf(who);
  const rows = await pageDb(env)
    .select({ id: inboxItems.id, key: inboxItems.key })
    .from(inboxItems)
    .innerJoin(artifacts, eq(artifacts.id, inboxItems.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        sql`${inboxItems.id} in (select value from json_each(${JSON.stringify(ids)}))`,
        eq(inboxItems.userId, who.user.id),
        eq(inboxItems.kind, "reply"),
        sql`json_extract(${inboxItems.actor}, '$.ref') = ${who.user.id}
        and json_extract(${inboxItems.actor}, '$.agent.hosted') = 1
        and json_extract(${inboxItems.actor}, '$.agent.identity.identityId') = ${HOSTED_AI_IDENTITY_ID}
        and json_extract(${inboxItems.actor}, '$.agent.identity.kind') = ${HOSTED_AI_IDENTITY_KIND}`,
        sql`exists (select 1 from users where id=${who.user.id} and session_epoch=${epoch} and ${sql.raw(CREDIT_MEMBER)})`,
        sameUserSql(who),
        readableSql(who),
        commentsReadableSql(who),
        listFilterSql(who, "all"),
        eq(artifacts.comments, 1),
        isNull(artifacts.deletedAt),
        sql.raw(VISIBLE_INBOX_THREAD_SQL),
      ),
    );
  const out = new Map<string, NonNullable<InboxItem["assistantLimit"]>>();
  for (const row of rows) {
    const match =
      /^assistant-limit:(answer|comment|version|pr_opened|pr_merged):([a-z_]+):[a-f0-9]{64}$/.exec(
        row.key,
      );
    if (!match) continue;
    const source = match[1] === "answer" ? "answer" : "watch";
    const reason = match[2];
    switch (reason) {
      case "empty":
      case "partial":
      case "reserved":
      case "workspace":
      case "prepaid":
        out.set(row.id, { recipientId: who.user.id, source, reason });
        break;
      default:
        out.set(row.id, { recipientId: who.user.id, source });
    }
  }
  return out;
}
