import {
  AI_ASSISTANT_WATCHES_FLAG,
  HOSTED_AI_FLAG,
  ListQuerySchema,
  MICRO_USD_PER_AI_CREDIT,
} from "@oa/shared";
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
import { isEligibleForHostedAi } from "./eligibility.js";
import {
  activeThreadWatches,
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
  if (
    !billingOn(env) ||
    who.kind !== "user" ||
    !isEligibleForHostedAi(env, who.user)
  )
    return false;
  const flags = await runtimeFlags(env, who.user, undefined, {
    allowStale: false,
  });
  return flags[HOSTED_AI_FLAG] && flags[AI_ASSISTANT_WATCHES_FLAG];
}

// Use the same live checks to open the form, save, run and release a result.
// A repository grant never implies permission to publish to the task's audience.
function contextReader(env: Env, who: Owner) {
  const tasks = new Map<string, ReturnType<typeof watchTask>>();
  const sources = new Map<string, ReturnType<typeof sourceTitle>>();
  return async (target: Target) => {
    const taskKey = JSON.stringify([
      target.destination,
      target.thread,
      target.request,
    ]);
    const pending = tasks.get(taskKey) ?? watchTask(env, who, target);
    tasks.set(taskKey, pending);
    const task = await pending;
    if (
      !task ||
      (!task.personal &&
        (target.event === "pr_opened" ||
          target.event === "pr_merged" ||
          target.source !== task.destination))
    )
      return null;
    const sourceKey = JSON.stringify([target.event, target.source]);
    const title = sources.get(sourceKey) ?? sourceTitle(env, who, target);
    sources.set(sourceKey, title);
    const label = await title;
    return label === null ? null : { task, title: label };
  };
}
// A new reader for every authorization phase. Only a single list response
// can share reads, never different callers, saves or scheduled runs.
export function watchContext(env: Env, who: Owner, target: Target) {
  return contextReader(env, who)(target);
}

async function sourceTitle(env: Env, who: Owner, target: Target) {
  const { event, source } = target;
  if (event === "pr_opened" || event === "pr_merged") {
    const repo = await getGithubRepo(env, source);
    if (
      !repo ||
      repo.repo !== source ||
      !(await canAccessGithubRepo(env, who.user, repo))
    )
      return null;
    return repo.repo;
  }
  try {
    const proof = await authorizePage(
      env,
      who,
      source,
      event === "comment" ? "comments.read" : "view",
    );
    if (proof.sealed || (event === "comment" && proof.artifact.comments !== 1))
      return null;
    return proof.artifact.title;
  } catch (e) {
    if (
      e instanceof ApiError &&
      ["not_found", "forbidden", "comments_off"].includes(e.code)
    )
      return null;
    throw e;
  }
}

async function view(
  env: Env,
  who: Owner,
  row: Watch,
  read = contextReader(env, who),
) {
  const context =
    row.state === "access" || row.state === "unavailable"
      ? null
      : await read(row);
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
    ...(context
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

export async function watchSettings(env: Env, who: Owner, operation?: string) {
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
    ownerWatches(env.DB, who.user.id, Date.now(), operation),
  ]);
  const read = contextReader(env, who);
  const watches = [];
  for (const row of rows) watches.push(await view(env, who, row, read));
  return {
    tasks,
    pages: pages.items.map(({ id, title }) => ({ id, title })),
    repos: repos.results.map((r) => r.repo),
    watches,
  };
}

// Scope model reads to the current private thread. Never return another
// task's prompt, activation key, permissions or credit ledger.
export async function threadWatches(
  env: Env,
  who: Owner,
  destination: string,
  thread: string,
) {
  if (!(await watchEnabled(env, who)))
    throw new ApiError("not_found", "Watches unavailable.");
  const rows = await activeThreadWatches(
    env.DB,
    who.user.id,
    destination,
    thread,
    Date.now(),
  );
  const read = contextReader(env, who);
  const result = [];
  for (const row of rows) {
    const context = await read(row);
    if (!context?.task.personal || row.expires <= Date.now()) continue;
    result.push({
      event: row.event,
      source: row.source,
      expires: new Date(row.expires).toISOString(),
      creditCap: row.cap / MICRO_USD_PER_AI_CREDIT,
    });
  }
  return result;
}
