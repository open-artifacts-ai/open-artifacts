import type { ListenEntry, ListensList } from "@oa/shared";
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { roleRankSql } from "../auth/authz.js";
import {
  agentListens,
  artifacts,
  shares,
  spaces,
  users,
} from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { personName } from "../services/users.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { pageDb } from "./db.js";
import { callerShareOn, readableSql } from "./guard.js";

/**
 * The caller's live "listens to" entries (not removed, not ended), newest
 * first (#2577). Own rows: keyed on owner_id = the caller. Each entry names
 * its page and its space only while the caller may read that page and holds a
 * role in that space RIGHT NOW, decided in the statement that returns the
 * name; otherwise the field is null and the entry stays, as for a deleted page
 * (rule 11 for the page, rule 10 for the space name). Before this module the
 * title and the space name were read by id with no check (#3892).
 */
export async function listensFor(
  env: Env,
  who: RequestCaller,
  now = Date.now(),
): Promise<ListensList> {
  requestCallerOf(who);
  if (who.kind !== "user") throw new ApiError("unauthorized", "Login required");
  const db = pageDb(env);
  const rows = await db
    .select({
      id: agentListens.id,
      scope: agentListens.scope,
      artifactId: agentListens.artifactId,
      spaceId: agentListens.spaceId,
      until: agentListens.until,
      createdAt: agentListens.createdAt,
      member: {
        id: users.id,
        name: users.name,
        displayName: users.displayName,
        email: users.email,
      },
      // The title only where the guard holds, in this statement.
      title: sql<
        string | null
      >`case when ${readableSql(who)} then ${artifacts.title} end`,
    })
    .from(agentListens)
    .innerJoin(users, eq(users.id, agentListens.memberId))
    .leftJoin(artifacts, eq(artifacts.id, agentListens.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        eq(agentListens.ownerId, who.user.id),
        isNull(agentListens.removedAt),
        gt(agentListens.until, now),
      ),
    )
    .orderBy(desc(agentListens.createdAt), agentListens.id)
    .limit(500);
  const spaceIds = [
    ...new Set(rows.flatMap((r) => (r.spaceId ? [r.spaceId] : []))),
  ];
  const names = new Map<string, string>();
  for (let i = 0; i < spaceIds.length; i += 50) {
    // Rule 10: a space's name only to someone with a role in it now. Its own
    // statement, with `spaces` as the outer table roleRankSql reads.
    const named = await db
      .select({ id: spaces.id, name: spaces.name })
      .from(spaces)
      .where(
        and(
          inArray(spaces.id, spaceIds.slice(i, i + 50)),
          eq(spaces.kind, "shared"),
          isNull(spaces.deletedAt),
          sql`${roleRankSql(who, sql`${spaces.id}`)} > 0`,
        ),
      );
    for (const s of named) names.set(s.id, s.name);
  }
  const entries: ListenEntry[] = rows.map((r) => {
    const space = r.spaceId ? names.get(r.spaceId) : undefined;
    return {
      id: r.id,
      member: { id: r.member.id, name: personName(r.member) },
      scope: r.scope as ListenEntry["scope"],
      artifact:
        r.artifactId && r.title !== null
          ? { id: r.artifactId, title: r.title }
          : null,
      space:
        r.spaceId && space !== undefined
          ? { id: r.spaceId, name: space }
          : null,
      until: r.until,
      createdAt: r.createdAt,
    };
  });
  return { entries };
}
