import {
  AI_ASSISTANT_WATCHES_FLAG,
  HOSTED_AI_FLAG,
  ListQuerySchema,
  MICRO_USD_PER_AI_CREDIT,
} from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { billingOn } from "../billing/plan.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import {
  authorizePage,
  type RequestCaller,
  watchTask,
  watchTasks,
} from "../page-reads/index.js";
import { list } from "../services/artifacts.js";
import { canAccessGithubRepo, getGithubRepo } from "../services/github.js";
import {
  endWatch,
  insertWatch,
  ownerWatches,
  type Watch,
  type WatchInput,
} from "./watch-store.js";

type Owner = RequestCaller & { kind: "user" };
type Target = Pick<
  WatchInput,
  "destination" | "thread" | "request" | "event" | "source"
>;

export async function watchEnabled(env: Env, who: RequestCaller) {
  if (!billingOn(env) || who.kind !== "user" || !canConnect(who.user))
    return false;
  const flags = await runtimeFlags(env, who.user, undefined, {
    allowStale: false,
  });
  return flags[HOSTED_AI_FLAG] && flags[AI_ASSISTANT_WATCHES_FLAG];
}

// Use the same live checks to open the form, save, run and release a result.
// A repository grant never implies permission to publish to the task's audience.
export async function watchContext(env: Env, who: Owner, target: Target) {
  const task = await watchTask(env, who, target);
  if (!task) return null;
  const { event, source } = target;
  if (event === "pr_opened" || event === "pr_merged") {
    if (!task.personal) return null;
    const repo = await getGithubRepo(env, source);
    if (
      !repo ||
      repo.repo !== source ||
      !(await canAccessGithubRepo(env, who.user, repo))
    )
      return null;
    return { task, title: repo.repo };
  }
  if (source !== task.destination && !task.personal) return null;
  try {
    const proof = await authorizePage(
      env,
      who,
      source,
      event === "comment" ? "comments.read" : "view",
    );
    if (proof.sealed || (event === "comment" && proof.artifact.comments !== 1))
      return null;
    return { task, title: proof.artifact.title };
  } catch (e) {
    if (
      e instanceof ApiError &&
      ["not_found", "forbidden", "comments_off"].includes(e.code)
    )
      return null;
    throw e;
  }
}

async function view(env: Env, who: Owner, row: Watch) {
  const context = await watchContext(env, who, row);
  if (!context && row.state === "watching") {
    const ended = await endWatch(env.DB, who.user.id, row.id, "access");
    row = ended ?? { ...row, state: "access" };
  }
  const { id, event, created, expires, cap, used, reserved, state } = row;
  return {
    id,
    operation: row.operation,
    event,
    created,
    expires,
    state,
    cap: cap / MICRO_USD_PER_AI_CREDIT,
    used: used / MICRO_USD_PER_AI_CREDIT,
    reserved: reserved / MICRO_USD_PER_AI_CREDIT,
    ...(context && state !== "access" && state !== "unavailable"
      ? {
          source: row.source,
          title: context.title,
          prompt: context.task.prompt.slice(0, 200),
        }
      : {}),
  };
}

export async function createWatch(env: Env, who: Owner, input: WatchInput) {
  if (!(await watchContext(env, who, input)))
    throw new ApiError("not_found", "Task or source unavailable.");
  const watch = await insertWatch(env.DB, who.user.id, input, Date.now());
  return view(env, who, watch);
}

export async function watchSettings(env: Env, who: Owner) {
  const [tasks, pages, repos, rows] = await Promise.all([
    watchTasks(env, who),
    list(env, who, ListQuerySchema.parse({ limit: 50 }), {
      excludeMemory: true,
      maxBytes: 50000,
    }),
    stmt(
      env.DB,
      `select repo from github_repos r where suspended_at is null and
   (visibility='public' or exists (select 1 from github_repo_access a where a.repo=r.repo and a.user_id=?))
   order by repo limit 100`,
    )
      .bind(who.user.id)
      .all<{ repo: string }>(),
    ownerWatches(env.DB, who.user.id, Date.now()),
  ]);
  const watches = [];
  for (const row of rows) watches.push(await view(env, who, row));
  return {
    tasks,
    pages: pages.items.map(({ id, title }) => ({ id, title })),
    repos: repos.results.map((r) => r.repo),
    watches,
  };
}
