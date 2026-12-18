import { and, eq, gt, inArray, lte, or, sql } from "drizzle-orm";
import { canReadAgentNames } from "../auth/authz.js";
import { artifactAsks, artifacts, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { pageDb } from "./db.js";
import {
  callerNow,
  callerShareOn,
  commentsReadableSql,
  sameUserSql,
} from "./guard.js";
import { notSealedPageSql } from "./sealed.js";

/** Only identities leave the index. The home thread supplies the current viewer's card. */
export async function listAskCandidates(
  env: Env,
  caller: RequestCaller,
  filters: {
    person: string;
    agent?: string;
    page?: string;
    seen: string[];
    before: string;
    after?: string;
    offset: number;
    pins: string[];
  },
) {
  requestCallerOf(caller);
  if (filters.agent && !canReadAgentNames(caller)) return [];
  const a = artifactAsks;
  return pageDb(env)
    .selectDistinct({
      homeArtifactId: a.artifactId,
      threadId: a.threadId,
      commentId: a.commentId,
      askedAt: a.askedAt,
    })
    .from(a)
    .innerJoin(artifacts, eq(artifacts.id, a.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(caller))
    .where(
      and(
        commentsReadableSql(caller),
        notSealedPageSql(),
        eq(artifacts.comments, 1),
        eq(a.held, 0),
        or(sql`${a.askedAt} is null`, lte(a.askedAt, filters.before)),
        filters.after ? gt(a.askedAt, filters.after) : undefined,
        or(
          eq(a.open, 1),
          and(
            eq(a.answered, 1),
            sql`${a.commentId} in (select value from json_each(${JSON.stringify(filters.seen)}))`,
          ),
        ),
        filters.person === "*" ? undefined : eq(a.addressee, filters.person),
        filters.page ? eq(a.artifactId, filters.page) : undefined,
        filters.agent
          ? sql`json_extract(${a.asker}, '$.agent.name') = ${filters.agent}`
          : undefined,
      ),
    )
    .orderBy(
      sql`coalesce((select key from json_each(${JSON.stringify(filters.pins)}) where value=${a.commentId}), 999)`,
      a.askedAt,
      a.artifactId,
      a.commentId,
    )
    .offset(filters.offset)
    .limit(11);
}

/** Recheck both the displayed page and every home in the returned batch after the DO reads. */
export async function readableAskHomes(
  env: Env,
  caller: RequestCaller,
  ids: string[],
) {
  requestCallerOf(caller);
  const who = await callerNow(env, caller);
  if (!who || (canReadAgentNames(caller) && !canReadAgentNames(who)))
    return new Set<string>();
  const rows = await pageDb(env)
    .select({ id: artifacts.id })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        inArray(artifacts.id, ids),
        commentsReadableSql(who),
        sameUserSql(who),
        eq(artifacts.comments, 1),
      ),
    );
  return new Set(rows.map((r) => r.id));
}
