// #2512 S4: what a member muted from browser notifications. A mute stops push
// only: a muted agent's or page's items (asks and updates) stay in the For you
// list. Only ids the caller can see are stored: a page they can read, an
// agent that is on an item they have had, and (#2921) their own agent in a
// thread or their own connection (`g:<grantId>`). At most MUTES_MAX; a person
// in a browser only (the route).
import type {
  InboxMute,
  InboxMuteBody,
  InboxMuteKind,
  InboxMutes,
  Member,
} from "@oa/shared";
import { and, inArray, isNull } from "drizzle-orm";
import {
  accessCtx,
  accessLevel,
  callerOf,
  listFilterSql,
} from "../auth/authz.js";
import { evalCan } from "../auth/dafny-policy/runtime.js";
import { getDb } from "../db/client.js";
import { artifacts } from "../db/schema.js";
import { stmt } from "../db/stmt.js";
import { takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { sealedArtifactIds } from "../page-reads/index.js";

export const MUTES_MAX = 200;
/** Mute changes one member may make per day. */
export const MUTE_WRITES_PER_DAY = 200;

/**
 * The member's mutes. A page's title shows only while the member can still
 * read it (and it isn't deleted); otherwise the name is empty, so a mute never
 * keeps a title they lost access to. An agent's name is the one it had on an
 * item they received.
 */
export async function listMutes(
  env: Env,
  user: Member,
  opts?: { excludeMemory?: boolean },
): Promise<InboxMutes> {
  const { results } = await stmt(
    env.DB,
    `select kind, target_id, name from inbox_mutes
      where user_id = ?1 order by created_at, target_id`,
  )
    .bind(user.id)
    .all<{ kind: "agent" | "page"; target_id: string; name: string | null }>();
  const rawPages = results
    .filter((r) => r.kind === "page")
    .map((r) => r.target_id);
  const sealed =
    opts?.excludeMemory && rawPages.length > 0
      ? await sealedArtifactIds(env, rawPages)
      : null;
  const visible = sealed
    ? results.filter((r) => r.kind !== "page" || !sealed.has(r.target_id))
    : results;
  const titles = new Map<string, string>();
  const pages = visible
    .filter((r) => r.kind === "page")
    .map((r) => r.target_id);
  const caller = callerOf(user);
  for (let i = 0; i < pages.length; i += 90) {
    const rows = await getDb(env)
      .select({ id: artifacts.id, title: artifacts.title })
      .from(artifacts)
      .where(
        and(
          inArray(artifacts.id, pages.slice(i, i + 90)),
          isNull(artifacts.deletedAt),
          listFilterSql(caller, "all"),
        ),
      );
    for (const r of rows) titles.set(r.id, r.title);
  }
  return {
    items: visible.map((r) => ({
      kind: r.kind,
      id: r.target_id,
      name:
        r.kind === "page" ? (titles.get(r.target_id) ?? "") : (r.name ?? ""),
    })),
  };
}

/** The agent's name from an item on a page where the member still has live comments.read and comments enabled, or null. */
async function agentNameOn(
  env: Env,
  user: Member,
  identityId: string,
): Promise<string | null> {
  const path = "$.agent.identity.identityId";
  const { results } = await stmt(
    env.DB,
    `select artifact_id as artifactId, name from (
       select artifact_id, json_extract(asker, '$.agent.name') as name from artifact_asks
        where addressee = ?1 and json_extract(asker, ?3) = ?2
       union
       select artifact_id, json_extract(actor, '$.agent.name') as name from inbox_items
        where user_id = ?1 and json_extract(actor, ?3) = ?2
     )`,
  )
    .bind(user.id, identityId, path)
    .all<{ artifactId: string; name: string | null }>();
  if (results.length === 0) return null;
  const caller = callerOf(user);
  const checked = new Map<string, boolean>();
  for (const row of results) {
    let ok = checked.get(row.artifactId);
    if (ok === undefined) {
      const access = await accessLevel(env, caller, row.artifactId);
      ok =
        access !== null &&
        access.artifact.comments === 1 &&
        evalCan(access.level, "comments.read", accessCtx(caller, access));
      checked.set(row.artifactId, ok);
    }
    if (ok) return row.name ?? "";
  }
  return null;
}

/** What a mute body names, resolved: the stored target and its name. Throws 404 for anything the caller can't see or doesn't own. */
async function muteTarget(
  env: Env,
  user: Member,
  body: InboxMuteBody,
): Promise<{ kind: InboxMuteKind; id: string; name: string | null }> {
  if ("grantId" in body) {
    // #2921: one of the caller's own connections. Stored as its via key (`g:<grantId>`), which every comment through it carries.
    const { ownGrantClient } = await import("../mcp/oauth.js");
    const g = await ownGrantClient(env, user.id, body.grantId);
    if (!g) throw new ApiError("not_found", "Not found");
    return {
      kind: "agent",
      id: `g:${body.grantId}`,
      name: g.label ?? g.clientName,
    };
  }
  if ("agentKey" in body) {
    // #2921, #4201: one of the caller's own agents in a thread they can read (requires comments.read & comments on).
    const caller = callerOf(user);
    const access = await accessLevel(env, caller, body.artifactId);
    if (
      !access ||
      access.artifact.comments !== 1 ||
      !evalCan(access.level, "comments.read", accessCtx(caller, access))
    )
      throw new ApiError("not_found", "Not found");
    const { ownThreadAgentIdentity } = await import("./comments.js");
    const a = await ownThreadAgentIdentity(
      env,
      body.artifactId,
      body.threadId,
      body.agentKey,
      user.id,
    );
    if (!a) throw new ApiError("not_found", "Not found");
    return { kind: "agent", id: a.identityId, name: a.name };
  }
  if (body.kind === "page") {
    if (!(await accessLevel(env, callerOf(user), body.id)))
      throw new ApiError("not_found", "Not found");
    return { kind: "page", id: body.id, name: null };
  }
  const name = await agentNameOn(env, user, body.id);
  if (name === null) throw new ApiError("not_found", "Not found");
  return { kind: "agent", id: body.id, name };
}

/**
 * Mutes a page or an agent, and answers what was muted (its id is what an
 * unmute takes). 404 for an id the caller can't see. Muting what is already
 * muted is a no-op. 409 mutes_full past MUTES_MAX.
 */
export async function addMute(
  env: Env,
  user: Member,
  body: InboxMuteBody,
): Promise<InboxMute> {
  const t = await muteTarget(env, user, body);
  const day = new Date().toISOString().slice(0, 10);
  if (
    (await takeAll(env, [[`prefs:m:${user.id}`, MUTE_WRITES_PER_DAY, day]])) !==
    -1
  )
    throw new ApiError(
      "rate_limited",
      "Too many changes today. Try again tomorrow.",
    );
  // One statement: the cap and the insert can't be split by a second request.
  const r = await stmt(
    env.DB,
    `insert into inbox_mutes (user_id, kind, target_id, name, created_at)
     select ?1, ?2, ?3, ?4, ?5
      where (select count(*) from inbox_mutes where user_id = ?1) < ?6
         or exists (select 1 from inbox_mutes where user_id = ?1 and kind = ?2 and target_id = ?3)
     on conflict (user_id, kind, target_id) do nothing`,
  )
    .bind(user.id, t.kind, t.id, t.name, Date.now(), MUTES_MAX)
    .run();
  if ((r.meta.changes ?? 0) === 0) {
    const had = await stmt(
      env.DB,
      "select 1 as x from inbox_mutes where user_id = ?1 and kind = ?2 and target_id = ?3",
    )
      .bind(user.id, t.kind, t.id)
      .first();
    if (!had)
      throw new ApiError("mutes_full", "Too many mutes. Unmute one first.");
  }
  const page =
    t.kind === "page"
      ? (await listMutes(env, user)).items.find(
          (m) => m.kind === "page" && m.id === t.id,
        )
      : undefined;
  return { kind: t.kind, id: t.id, name: page?.name ?? t.name ?? "" };
}

/** #2921: unmutes what a body names (a thread agent), resolved as addMute does; 404 when it isn't the caller's. */
export async function removeMuteBy(
  env: Env,
  user: Member,
  body: InboxMuteBody,
): Promise<void> {
  const t = await muteTarget(env, user, body);
  await removeMute(env, user.id, t.kind, t.id);
}

export async function removeMute(
  env: Env,
  userId: string,
  kind: string,
  id: string,
): Promise<void> {
  await stmt(
    env.DB,
    "delete from inbox_mutes where user_id = ?1 and kind = ?2 and target_id = ?3",
  )
    .bind(userId, kind, id)
    .run();
}

/** Whether the member muted this agent or this page (the push drain skips them). */
export async function mutedSet(
  env: Env,
  userId: string,
): Promise<{ agents: Set<string>; pages: Set<string> }> {
  const { results } = await stmt(
    env.DB,
    "select kind, target_id from inbox_mutes where user_id = ?1",
  )
    .bind(userId)
    .all<{ kind: string; target_id: string }>();
  const out = { agents: new Set<string>(), pages: new Set<string>() };
  for (const r of results)
    (r.kind === "agent" ? out.agents : out.pages).add(r.target_id);
  return out;
}
