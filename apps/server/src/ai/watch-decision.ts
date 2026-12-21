import {
  type Member,
  MICRO_USD_PER_AI_CREDIT,
  newId,
  type SystemAsk,
  type SystemAskAnswerBody,
  WatchChoiceSchema,
} from "@oa/shared";
import type { z } from "zod";
import { capOfCaller } from "../auth/authz.js";
import { insertSystemAsks, type SystemRow } from "../db/system-asks.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { appOrigin } from "../http/errors.js";
import {
  assistantPrivateRecordPage,
  authorizePage,
  mintHostedAiJobCaller,
  watchCommitGuard,
  watchTask,
} from "../page-reads/index.js";
import {
  payloadOf,
  watchBinding,
  type watchPayload,
} from "../services/system-ask-bindings.js";
import { sha256Hex } from "../util/crypto.js";
import { unsafeReviewText } from "./record-delete.js";
import { verifyRestore } from "./restore.js";
import { watchContext, watchEnabled } from "./watch-access.js";
import { watchReview, watchReviewEnabled } from "./watch-review.js";
import { NewWatch, prepareWatchInsert, type Watch } from "./watch-store.js";

type Proposal = z.infer<typeof watchPayload>;
type Target = Proposal["target"];
const credits = (n: number) => n / MICRO_USD_PER_AI_CREDIT;
const receipt = (
  w: Pick<Watch, "id" | "event" | "expires"> & {
    capMicroUsd: number;
    usedMicroUsd: number;
    reservedMicroUsd: number;
  },
) => ({
  id: w.id,
  event: w.event,
  expires: new Date(w.expires).toISOString(),
  cap: credits(w.capMicroUsd),
  used: credits(w.usedMicroUsd),
  reserved: credits(w.reservedMicroUsd),
});
const changed = { state: "changed" } as const;

// Called only after the verified reply. Bind the trigger and the original
// task separately. Stopping a watch never reassigns it to the newer task.
export async function queueWatchReview(
  env: Env,
  owner: string,
  epoch: number,
  task: Parameters<typeof watchReview>[3],
  name: "follow" | "unfollow",
  raw: unknown,
) {
  const review = await watchReview(env, owner, epoch, task, name, raw);
  if (!review) return;
  const actor = await mintHostedAiJobCaller(env, owner);
  if (!actor || actor.sessionEpoch !== epoch) return;
  const request = review.watch?.request ?? task.request;
  const original = await watchTask(env, actor.caller, { ...task, request });
  if (
    !original?.personal ||
    [original.title, review.title, original.prompt].some(unsafeReviewText)
  )
    return;
  const target: Target = {
    kind: review.kind,
    source: review.source,
    title: review.title,
    taskTitle: original.title,
    thread: task.thread,
    request,
    prompt: original.prompt,
    name,
    events: review.events ?? [],
    watch: review.watch ? receipt(review.watch) : null,
  };
  const row = watchBinding(owner, {
    pageId: task.destination,
    trigger: task.request,
    workspace: new URL(appOrigin(env)).host,
    epoch,
    passkey: await verifyRestore(env, actor.user),
    target,
  });
  if ((await insertSystemAsks(env, [row]).run()).meta.changes) return row.id;
}

// Recheck access separately from the active-watch lookup. A completed Stop
// still needs to be readable after it disappears from the active list.
async function readable(env: Env, user: Member, p: Proposal) {
  const actor = await mintHostedAiJobCaller(env, user.id);
  if (
    actor?.caller.kind !== "user" ||
    actor.sessionEpoch !== p.epoch ||
    capOfCaller(actor.caller) !== null ||
    new URL(appOrigin(env)).host !== p.workspace ||
    !(await watchEnabled(env, actor.caller)) ||
    !watchReviewEnabled(
      await runtimeFlags(env, actor.user, undefined, { allowStale: false }),
    )
  )
    return;
  const proof = await authorizePage(env, actor.caller, p.pageId, "view");
  if (
    proof.artifact.folderId !== null ||
    proof.artifact.archived !== 0 ||
    !(await assistantPrivateRecordPage(env, proof))
  )
    return;
  const t = p.target;
  const context = await watchContext(env, actor.caller, {
    destination: p.pageId,
    thread: t.thread,
    request: t.request,
    source: t.source,
    event: t.watch?.event ?? (t.kind === "repo" ? "pr_opened" : "version"),
  });
  if (!context?.task.personal || context.task.prompt !== t.prompt) return;
  return actor.caller;
}
export async function canReviewWatch(env: Env, user: Member, p: Proposal) {
  return !!(await readable(env, user, p).catch(() => null));
}

// Usage can settle before or after Stop. Only refresh the original ID,
// never a new watch for the same event. Keep the approved limits fixed.
export async function refreshStopCredits(
  env: Env,
  user: Member,
  review: NonNullable<SystemAsk["watchReview"]>,
) {
  if (review.name !== "unfollow" || !review.watch) return;
  const w = await env.DB.prepare(
    "select id,used,reserved from assistant_watches where owner=? and id=? and destination=? and thread=? and source=?",
  )
    .bind(
      user.id,
      review.watch.id,
      review.destination,
      review.thread,
      review.source,
    )
    .first<Pick<Watch, "id" | "used" | "reserved">>();
  if (w)
    review.watch = {
      ...review.watch,
      used: credits(w.used),
      reserved: credits(w.reserved),
    };
}

export async function executeApprovedWatch(
  env: Env,
  user: Member,
  row: SystemRow,
  body: SystemAskAnswerBody,
) {
  const p = payloadOf(row);
  if (
    p.source !== "watch" ||
    user.id !== row.actorId ||
    row.status !== "committed" ||
    !row.resultJson ||
    body.optionId !== "approve_once"
  )
    return changed;
  const { assertion: _, ...intent } = body;
  const saved = JSON.parse(row.resultJson);
  if (
    saved.intent !== (await sha256Hex(JSON.stringify(intent))) ||
    saved.result?.state !== "applying"
  )
    return changed;
  const t = p.target;
  const current = await watchReview(
    env,
    user.id,
    p.epoch,
    { destination: p.pageId, thread: t.thread, request: p.trigger },
    t.name,
    { target: t.source },
  ).catch(() => null);
  if (
    !current ||
    current.kind !== t.kind ||
    current.title !== t.title ||
    current.source !== t.source ||
    current.watch?.id !== t.watch?.id ||
    current.watch?.request !== (t.watch ? t.request : undefined) ||
    JSON.stringify(current.events ?? []) !== JSON.stringify(t.events)
  )
    return changed;
  const actor = await readable(env, user, p).catch(() => null);
  if (!actor || (!p.passkey && (await verifyRestore(env, actor.user))))
    return changed;
  const now = Date.now();
  let write: D1PreparedStatement, watch: NonNullable<Target["watch"]>;
  if (t.name === "follow") {
    const choice = WatchChoiceSchema.safeParse(body.watch).data;
    if (!choice || !t.events.includes(choice.event)) return changed;
    const input = NewWatch.parse({
      ...choice,
      operation: newId(),
      destination: p.pageId,
      source: t.source,
      thread: t.thread,
      request: t.request,
    });
    watch = {
      id: newId(),
      event: choice.event,
      expires: new Date(now + choice.hours * 3600000).toISOString(),
      cap: choice.credits,
      used: 0,
      reserved: 0,
    };
    write = prepareWatchInsert(
      env.DB,
      user.id,
      input,
      now,
      watch.id,
      watchCommitGuard(env, actor, row, p, choice.event),
    );
  } else {
    if (!current.watch || !t.watch || body.watch !== undefined) return changed;
    watch = receipt(current.watch);
    if (
      watch.event !== t.watch.event ||
      watch.expires !== t.watch.expires ||
      watch.cap !== t.watch.cap
    )
      return changed;
    const guard = watchCommitGuard(env, actor, row, p, watch.event);
    write = env.DB.prepare(`update assistant_watches set state='stopped'
     where id=? and owner=? and destination=? and thread=? and request=? and source=? and event=?
     and state='watching' and expires=? and expires>cast(unixepoch('subsec')*1000 as integer)
     and cap=? and used=? and reserved=? and (${guard.sql})`).bind(
      watch.id,
      user.id,
      p.pageId,
      t.thread,
      t.request,
      t.source,
      watch.event,
      current.watch.expires,
      current.watch.capMicroUsd,
      current.watch.usedMicroUsd,
      current.watch.reservedMicroUsd,
      ...guard.params,
    );
  }
  // Store the exact expiry and credit snapshot in the same transaction. The
  // generic finalizer can replace only an applying receipt, never this one.
  const result = { state: "completed", watch, selection: body.watch };
  const done = env.DB.prepare(
    `update ask_effects set result_json=? where id=? and actor_id=? and result_json=? and changes()=1`,
  ).bind(JSON.stringify({ ...saved, result }), row.id, user.id, row.resultJson);
  const [, updated] = await env.DB.batch([write, done]);
  return updated?.meta.changes ? result : changed;
}
