import {
  IdSchema,
  isId,
  parseGithubRepoFullName,
  type RuntimeFlags,
} from "@oa/shared";
import { z } from "zod";
import { capOfCaller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin } from "../http/errors.js";
import {
  assistantPrivateRecordPage,
  authorizePage,
  mintHostedAiJobCaller,
  watchTask,
} from "../page-reads/index.js";
import { watchContext, watchEnabled } from "./watch-access.js";
import { activeThreadWatches, type WatchInput } from "./watch-store.js";

// Only a page or repository root. Never broaden a single PR, release feed,
// folder, or decision subscription to all events in its parent.
const ref = z.string().trim().min(1).max(2048);
export const watchSourceInput = z
  .strictObject({ target: ref.optional(), artifact: ref.optional() })
  .refine((p) => (p.target === undefined) !== (p.artifact === undefined));
export function watchSource(env: Env, raw: unknown) {
  const input = watchSourceInput.safeParse(raw).data;
  const value = input?.target ?? input?.artifact;
  if (
    !value ||
    /[?#\\\s\p{Cc}]/u.test(value) ||
    /(?:^|\/)\.{1,2}\//.test(value)
  )
    return;
  const prefix = appOrigin(env) + "/a/";
  const page = value.startsWith(prefix)
    ? value.slice(prefix.length).replace(/\/$/, "")
    : value;
  if (isId(page)) return { kind: "page" as const, source: page };
  const repo = parseGithubRepoFullName(
    value.replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, ""),
  );
  if (repo) return { kind: "repo" as const, source: repo };
}
export function watchReviewEnabled(flags: RuntimeFlags) {
  return (
    flags["agents.hosted_ai"] &&
    flags["ai.assistant_watches"] &&
    flags["ai.tool_search"] &&
    flags["ai.guarded_authoring"] &&
    flags["ai.workspace_reads"] &&
    flags["asks.system"]
  );
}
const taskRef = z.strictObject({
  destination: IdSchema,
  thread: IdSchema,
  request: IdSchema,
});
type Task = z.infer<typeof taskRef>;
type Event = WatchInput["event"];

// Called by a private review after the Assistant has replied. This never
// inserts, stops or expires a watch. Only the owner sees the snapshot.
// A later decision has to repeat these checks before any change.
export async function watchReview(
  env: Env,
  owner: string,
  epoch: number,
  task: Task,
  name: "follow" | "unfollow",
  raw: unknown,
) {
  const dest = taskRef.safeParse(task).data;
  const target = watchSource(env, raw);
  if (!dest || !target || (name !== "follow" && name !== "unfollow")) return;
  const actor = await mintHostedAiJobCaller(env, owner);
  if (
    !actor ||
    actor.sessionEpoch !== epoch ||
    actor.caller.kind !== "user" ||
    capOfCaller(actor.caller) !== null ||
    !(await watchEnabled(env, actor.caller))
  )
    return;
  const flags = await runtimeFlags(env, actor.user, undefined, {
    allowStale: false,
  });
  if (!watchReviewEnabled(flags)) return;
  const proof = await authorizePage(
    env,
    actor.caller,
    dest.destination,
    "view",
  ).catch((e: unknown) => {
    if (
      e instanceof ApiError &&
      ["not_found", "forbidden", "sealed_folder"].includes(e.code)
    )
      return;
    throw e;
  });
  if (
    !proof ||
    proof.artifact.folderId !== null ||
    proof.artifact.archived !== 0 ||
    !(await assistantPrivateRecordPage(env, proof))
  )
    return;
  const { source, kind } = target;
  const events: [Event, Event] =
    kind === "repo" ? ["pr_opened", "pr_merged"] : ["version", "comment"];
  if (name === "unfollow") {
    if (!(await watchTask(env, actor.caller, dest))?.personal) return;
    const active = await activeThreadWatches(
      env.DB,
      owner,
      dest.destination,
      dest.thread,
      Date.now(),
    );
    const matches = active.filter(
      (w) => w.source === source && events.includes(w.event),
    );
    const watch = matches[0];
    if (matches.length !== 1 || !watch) return;
    const context = await watchContext(env, actor.caller, watch);
    if (!context?.task.personal || watch.expires <= Date.now()) return;
    const { id, event, expires, cap, used, reserved, request } = watch;
    return {
      name,
      kind,
      source,
      title: context.title,
      task: dest,
      watch: {
        id,
        event,
        expires,
        capMicroUsd: cap,
        usedMicroUsd: used,
        reservedMicroUsd: reserved,
        request,
      },
    } as const;
  }
  // Comment access implies page access. If that first check fails,
  // re-authorize both the task and source for versions before offering them.
  const comments =
    kind === "page"
      ? await watchContext(env, actor.caller, {
          ...dest,
          source,
          event: "comment",
        })
      : null;
  const current =
    comments ??
    (await watchContext(env, actor.caller, {
      ...dest,
      source,
      event: events[0],
    }));
  if (!current?.task.personal) return;
  const choices: Event[] = kind === "page" && !comments ? [events[0]] : events;
  return {
    name,
    kind,
    source,
    title: current.title,
    task: dest,
    events: choices,
  } as const;
}
