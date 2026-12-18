// #5062. Only the authenticated user's own bus may subscribe. Keep this
// separate from page follows: no page roster entry and no edit/comment mail.
import { FOLLOW_LIMIT, type Member, viewerPath } from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import {
  type Access,
  accessCtx,
  accessLevel,
  type Caller,
  callerOf,
  capOfCaller,
  checkListSpace,
} from "../auth/authz.js";
import { can } from "../auth/policy.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { folderLevel, pageFolderRefs } from "./folders.js";

export const ERASE_ASK_FOLLOWS_SQL =
  "delete from ask_follows where user_id = ?1";
export const ASK_FOLLOW_COUNT =
  "(select count(*) from ask_follows where user_id = ?1)";

/** In the same batch as the guarded trash write. A restore must not
 * resubscribe a page. An unsuccessful write cannot drop its subscriptions. */
export function trashDecisionFollows(
  env: Env,
  page: Pick<Access["artifact"], "id" | "ownerId" | "spaceId">,
  deletedAt: number,
) {
  return stmt(
    env.DB,
    `delete from ask_follows where artifact_id = ?1
    and exists (select 1 from artifacts where id = ?1 and deleted_at = ?2
      and owner_id is ?3 and space_id is ?4)`,
  ).bind(page.id, deletedAt, page.ownerId, page.spaceId);
}

const missing = () => new ApiError("not_found", "Not found");
type Scope = "artifact" | "folder" | "space";
type Target = { scope: Scope; id: string };
type Row = {
  artifact: string | null;
  folder: string | null;
  space: string | null;
  createdAt: number;
};

function entry(env: Env, r: Row) {
  const [artifactId, path] = r.artifact
    ? [`artifact:${r.artifact}`, viewerPath(r.artifact)]
    : r.folder
      ? [`folder:${r.folder}`, `/f/${r.folder}`]
      : [`space:${r.space}`, `/?space=${r.space}`];
  return {
    artifactId,
    url: appOrigin(env) + path,
    createdAt: r.createdAt,
    followedAt: new Date(r.createdAt).toISOString(),
  };
}

const flagsFor = (env: Env, caller: Caller) =>
  runtimeFlags(env, flagUserOf(caller), undefined, { allowStale: false });
export async function decisionSubscriptionsEnabled(env: Env, user: Member) {
  const caller = callerOf(user);
  return (
    canConnect(user) &&
    capOfCaller(caller) === null &&
    (await flagsFor(env, caller))["asks.decision_subscriptions"]
  );
}

const columns =
  "artifact_id as artifact, folder_id as folder, space_id as space, created_at as createdAt";
const scopeMatch = "artifact_id is ?3 and folder_id is ?4 and space_id is ?5";
const match = `user_id = ?1 and subscriber = ?2 and ${scopeMatch}`;
const keys = (userId: string, subscriber: string, { scope, id }: Target) =>
  [
    userId,
    subscriber,
    scope === "artifact" ? id : null,
    scope === "folder" ? id : null,
    scope === "space" ? id : null,
  ] as const;

export async function followDecisions(
  env: Env,
  user: Member,
  subscriber: string,
  target: Target,
) {
  const caller = callerOf(user);
  const flags = await flagsFor(env, caller);
  if (
    !flags["asks.decision_subscriptions"] ||
    !canConnect(user) ||
    capOfCaller(caller) != null
  )
    throw missing();
  const { scope, id } = target;
  if (scope === "artifact") {
    const access = await accessLevel(env, caller, id);
    if (
      !access ||
      access.sealed ||
      access.artifact.comments !== 1 ||
      !can(access.level, "comments.read", accessCtx(caller, access))
    )
      throw missing();
  } else if (scope === "folder") {
    const folder =
      flags["folders.enabled"] && (await folderLevel(env, caller, id));
    if (!folder || folder.folder.kind === "sealed") throw missing();
  } else {
    try {
      await checkListSpace(env, caller, id);
    } catch (e) {
      if (e instanceof ApiError) throw missing();
      throw e;
    }
  }
  const args = keys(user.id, subscriber, target);
  // One serialized write across all three kinds, including concurrent follows.
  const row =
    (await stmt(
      env.DB,
      `insert into ask_follows
    (user_id,subscriber,artifact_id,folder_id,space_id,created_at)
    select ?1,?2,?3,?4,?5,?6 where (
      (select count(*) from follows where user_id = ?1)
      + (select count(*) from github_follows where user_id = ?1)
      + ${ASK_FOLLOW_COUNT}
    ) < ?7 on conflict do nothing returning ${columns}`,
    )
      .bind(...args, Date.now(), FOLLOW_LIMIT)
      .first<Row>()) ??
    (await stmt(env.DB, `select ${columns} from ask_follows where ${match}`)
      .bind(...args)
      .first<Row>());
  if (!row)
    throw new ApiError(
      "follow_limit",
      `At most ${FOLLOW_LIMIT} follows per member; unfollow one first`,
    );
  return entry(env, row);
}

/** An agent may always stop a subscription after losing access. */
export async function unfollowDecisions(
  env: Env,
  userId: string,
  subscriber: string,
  target: Target,
  personal?: string,
) {
  const result = await stmt(
    env.DB,
    `delete from ask_follows
    where user_id = ?1 and subscriber in (?2,?6) and ${scopeMatch}`,
  )
    .bind(...keys(userId, subscriber, target), personal ?? null)
    .run();
  return {
    removed: result.meta.changes > 0,
    artifactId: `${target.scope}:${target.id}`,
  };
}

export async function listDecisionFollows(
  env: Env,
  user: Member,
  subscriber: string,
  personal?: string,
) {
  if (!(await decisionSubscriptionsEnabled(env, user))) return [];
  const { results } = await stmt(
    env.DB,
    `select artifact_id as artifact, folder_id as folder, space_id as space, min(created_at) as createdAt
     from ask_follows where user_id = ? and subscriber in (?,?)
     group by artifact_id,folder_id,space_id limit ?`,
  )
    .bind(user.id, subscriber, personal ?? null, FOLLOW_LIMIT)
    .all<Row>();
  return results.map((r) => entry(env, r));
}

/** The hub supplies retained role and session IDs, never client-supplied names. */
export async function pruneDecisionFollows(
  env: Env,
  userId: string,
  known: string[],
) {
  const r = await stmt(
    env.DB,
    `delete from ask_follows where user_id = ? and subscriber not in (select value from json_each(?))`,
  )
    .bind(userId, JSON.stringify(known))
    .run();
  return r.meta.changes;
}

/** Never infer folder/space access from a direct share on a single page.
 * The current visible trail includes authorized ancestors only. */
export async function decisionFollowers(
  env: Env,
  caller: Caller,
  access: Access,
) {
  if (
    caller.kind !== "user" ||
    !canConnect(caller.user) ||
    capOfCaller(caller) != null ||
    access.sealed ||
    access.artifact.comments !== 1 ||
    !can(access.level, "comments.read", accessCtx(caller, access))
  )
    return [];
  const flags = await flagsFor(env, caller);
  if (!flags["asks.decision_subscriptions"]) return [];
  const page = access.artifact;
  const folders =
    flags["folders.enabled"] && page.folderId
      ? await pageFolderRefs(env, caller, page)
      : null;
  const space =
    page.spaceId === caller.user.id || access.spaceRank > 0
      ? page.spaceId
      : null;
  const { results } = await stmt(
    env.DB,
    `select distinct subscriber from ask_follows
    where user_id = ?1 and (artifact_id = ?2 or space_id = ?3 or folder_id in (select value from json_each(?4)))
    order by subscriber limit ?5`,
  )
    .bind(
      caller.user.id,
      page.id,
      space,
      JSON.stringify(folders?.trail.map((f) => f.id) ?? []),
      FOLLOW_LIMIT,
    )
    .all<{ subscriber: string }>();
  return results.map((r) => r.subscriber);
}
