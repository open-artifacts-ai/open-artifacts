import { normalizeEmail } from "@oa/auth-core";
import type { CapReason, Member } from "@oa/shared";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { type Caller, callerOf } from "../auth/authz.js";
import { capsReads } from "../auth/policy.js";
import { artifacts, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { MemoryWriteGuard } from "../mcp/memory-auth.js";
import { getUser } from "../services/users.js";
import { levelSql } from "./authz-sql.js";
import { inheritedCommentAccessSql } from "./caps.js";
import { pageDb } from "./db.js";
import { mergedShareRoleSql } from "./grants.js";

// The access predicate, private to this module. levelSql reads the
// statement's own `artifacts`, `spaces` and `shares`; it is right only when
// `shares` is the CALLER's share (attack round 2, F3). So the predicate is
// never handed out: the module joins the tables itself (accessJoins) and puts
// `readableSql` in the same statement that returns the words.

/** The caller's email for the share join; null never matches a share. */
const emailOf = (c: Caller): string | null =>
  c.kind === "user" && c.user.email ? normalizeEmail(c.user.email) : null;

/** The share join condition: this page's share for this caller, or nothing. */
export const callerShareOn = (c: Caller): SQL => {
  const email = emailOf(c);
  return and(
    eq(shares.artifactId, artifacts.id),
    email ? eq(shares.email, email) : sql`0`,
  ) as SQL;
};

/**
 * 1 when `c` has a level on the joined `artifacts` row: decide() in SQL.
 * Use only in a statement that joins `spaces` on the page's space and `shares`
 * on callerShareOn(c).
 */
export const readableSql = (c: Caller): SQL => sql`${levelSql(c)} is not null`;

/**
 * #4201: 1 when `c` may read comments and asks on the joined `artifacts`
 * row (`can(level, "comments.read", ctx)` in SQL). Denies pure Viewer grants
 * (direct or folder `viewer` share without inherited space/team/public comment
 * access). Use only in a statement that joins `spaces` on the page's space and
 * `shares` on callerShareOn(c).
 */
export function commentsReadableSql(c: Caller): SQL {
  const level = levelSql(c);
  const email = emailOf(c);
  return sql`(${level} is not null and (${level} <> 'viewer' or coalesce(${mergedShareRoleSql(email)}, '') <> 'viewer' or ${inheritedCommentAccessSql(c)} = 1))`;
}

/** The tighter of two caps for reads: a cap that narrows reads always wins. */
const tighter = (
  was: CapReason | null,
  now: CapReason | null,
): CapReason | null => (capsReads(now) ? now : capsReads(was) ? was : now);

/**
 * Recomputes a Caller from a freshly loaded Member row, preserving any
 * narrower read cap already on `was` (e.g. a code session's guest cap).
 */
export function callerFromFresh(
  was: Caller,
  fresh: Member | null,
): Caller | null {
  if (was.kind !== "user") return was;
  if (!fresh) return null;
  const now = callerOf(fresh);
  if (now.kind !== "user") return null;
  return { ...now, cap: tighter(was.cap ?? null, now.cap ?? null) };
}

/**
 * The caller as they are NOW (rule 13): role, status and restriction from the
 * users row. The request's cap is kept only when it narrows reads more than
 * the row's (a code session's guest cap); a cap that does not narrow reads
 * (plan) never hides a restriction made since (attack round 2, runtime 1).
 * Null when the member is gone or no longer active.
 */
export async function callerNow(env: Env, was: Caller): Promise<Caller | null> {
  if (was.kind !== "user") return was;
  return callerFromFresh(was, await getUser(env, was.user.id));
}

const notFound = () => new ApiError("not_found", "Not found");

/**
 * The release check for content fetched from a store that can change (a
 * Durable Object, a replaceable R2 key): ONE statement of the predicate for
 * the caller as they are now, made AFTER the fetch and before anything is
 * returned. Refused: not_found, the same as a missing page (rule 11). It only
 * ever narrows what authorize() allowed.
 */
export async function recheck(
  env: Env,
  page: string,
  was: Caller,
  action: "view" | "comments.read" | "comments.enabled" = "view",
): Promise<void> {
  const who = await callerNow(env, was);
  if (!who) throw notFound();
  const predicate =
    action === "view"
      ? readableSql(who)
      : action === "comments.read"
        ? commentsReadableSql(who)
        : and(commentsReadableSql(who), eq(artifacts.comments, 1));
  const [row] = await pageDb(env)
    .select({ ok: sql<number>`1`.as("page_reads_recheck") })
    .from(artifacts)
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(and(eq(artifacts.id, page), predicate, sameUserSql(who)))
    .limit(1);
  if (!row) throw notFound();
}

/**
 * The users row is still what callerNow read: active, the same role, and no
 * restriction flag unless the caller is already capped for reads. So a
 * demotion, a restriction or a removal that lands between callerNow's read
 * and this statement is seen too: the predicate and the caller's state come
 * from one statement.
 */
export function sameUserSql(c: Caller): SQL {
  if (c.kind !== "user") return sql`1`;
  const flags = capsReads(c.cap)
    ? sql``
    : sql` and not (u.restricted_manual <> 0 or u.restricted_sync <> 0)`;
  return sql`exists (select 1 from users u where u.id = ${c.user.id}
    and u.status = 'active' and u.role = ${c.user.role}${flags})`;
}

/** Converts a positional `?`-bound SQL guard into a Drizzle SQL fragment. */
export function sqlFromGuard(guard: MemoryWriteGuard): SQL {
  const parts = guard.sql.split("?");
  if (parts.length - 1 !== guard.params.length) {
    throw new Error("memory guard placeholder mismatch");
  }
  const chunks: SQL[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]) chunks.push(sql.raw(parts[i] as string));
    if (i < guard.params.length) chunks.push(sql`${guard.params[i]}`);
  }
  return sql.join(chunks, sql``);
}
