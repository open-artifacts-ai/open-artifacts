import {
  AI_TOOL_SEARCH_FLAG,
  AI_WORKSPACE_READS_FLAG,
  HOSTED_AI_FLAG,
  type Member,
  newId,
  type RuntimeFlags,
} from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { callerOf, capOfCaller } from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { audit, userActor } from "../services/audit.js";
import {
  appIdOf,
  getGithubAppStatus,
  githubAppSelfHostOnly,
  githubReadsConfigured,
} from "../services/github-app.js";

export function githubGrantEligible(
  env: Env,
  user: Member,
  flags: RuntimeFlags,
) {
  return (
    githubAppSelfHostOnly(env) &&
    flags[HOSTED_AI_FLAG] &&
    flags[AI_TOOL_SEARCH_FLAG] &&
    flags[AI_WORKSPACE_READS_FLAG] &&
    canConnect(user) &&
    orgCan(user, "github.read", { cap: capOfCaller(callerOf(user)) })
  );
}

async function current(env: Env, id: string) {
  return stmt(
    env.DB,
    "select revision,app_id as appId from assistant_github_grants where owner=?1",
  )
    .bind(id)
    .first<{ revision: string; appId: string | null }>();
}

async function hasRepositories(env: Env, user: Member) {
  return !!(await stmt(
    env.DB,
    `select 1 from github_repos r
    where r.suspended_at is null and r.installation_id is not null
      and (r.visibility='public' or exists (select 1 from github_repo_access a
        where a.repo=r.repo and a.user_id=?1)) limit 1`,
  )
    .bind(user.id)
    .first());
}

// A repository name or a connected app's installation id is never disclosed
// to the settings switch. Revocation remains possible if the app disconnects.
export async function githubGrantSettings(env: Env, user: Member) {
  const flags = await runtimeFlags(env, user, undefined, { allowStale: false });
  if (!githubGrantEligible(env, user, flags))
    throw new ApiError("not_found", "Not found");
  const [grant, app] = await Promise.all([
    current(env, user.id),
    getGithubAppStatus(env),
  ]);
  const available =
    app.readReady &&
    (!grant?.appId || grant.appId === appIdOf(env)) &&
    (await hasRepositories(env, user));
  return {
    enabled: !!grant?.appId,
    available,
    revision: grant?.revision ?? null,
  };
}

export async function changeGithubGrant(
  env: Env,
  user: Member,
  input: { enabled: boolean; revision: string | null },
) {
  const state = await githubGrantSettings(env, user);
  const conflict = () =>
    new ApiError(
      "conflict",
      "Check the current status before changing access.",
    );
  if (state.revision !== input.revision || (input.enabled && !state.available))
    throw conflict();
  // Keep the disabled revision as a tombstone. A delayed enable from another
  // tab must never undo a revocation, including revoke and then re-enable.
  const next = newId();
  const appId = input.enabled ? appIdOf(env) : null;
  const [change] = await env.DB.batch([
    stmt(
      env.DB,
      `insert into assistant_github_grants (owner,revision,app_id,updated_at)
    select ?1,?2,?3,?4 where exists(select 1 from users where id=?1 and status='active' and erased_at is null and erase_claimed_at is null)
      and (?5 is null or exists(select 1 from assistant_github_grants where owner=?1 and revision=?5))
    on conflict(owner) do update set revision=excluded.revision,app_id=excluded.app_id,updated_at=excluded.updated_at
    where assistant_github_grants.revision=?5 returning revision`,
    ).bind(user.id, next, appId, Date.now(), input.revision),
    audit(
      env,
      "github.grant",
      { type: "agent_grant", id: `assistant:${user.id}` },
      userActor(user.id),
      {
        detail: { label: "Assistant", githubReads: input.enabled },
        when: { sql: "changes() > 0", args: [] },
      },
    ),
  ]);
  if (!change?.results.length) throw conflict();
  return githubGrantSettings(env, user);
}

// Never lend a model the interactive session behind a synchronous request.
// A new opt-in has a new revision, even when it targets the same app.
export async function assistantGithubRevision(
  env: Env,
  user: Member,
  flags: RuntimeFlags,
) {
  if (!githubGrantEligible(env, user, flags) || !githubReadsConfigured(env))
    return null;
  const grant = await current(env, user.id);
  if (!grant?.appId || grant.appId !== appIdOf(env)) return null;
  return (await getGithubAppStatus(env)).readReady &&
    (await hasRepositories(env, user))
    ? grant.revision
    : null;
}
