import { HOSTED_AI_DEFAULT_MODEL, HOSTED_AI_IDENTITY_ID } from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { billingOn } from "../billing/plan.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { logError, logInfo } from "../log.js";
import {
  mintHostedAiJobCaller,
  type RequestCaller,
} from "../page-reads/index.js";
import { decide } from "../services/agent-requests.js";
import { listVersions, readVersionFile } from "../services/artifacts.js";
import { isTyped } from "../services/comment-provenance.js";
import { listThread } from "../services/comments.js";
import { htmlToText } from "../services/page-text.js";
import { hostedAiAgentAttr } from "./identity.js";
import { watchContext, watchEnabled } from "./watch-access.js";
import {
  endWatch,
  enqueueWatchEvent,
  MAX_PENDING_EVENTS,
  type Watch,
} from "./watch-store.js";

type Trigger = {
  source: string;
  event: Watch["event"];
  delivery: string;
  occurred: number;
};

// Bound the per-request checks even if one page has many subscribers.
// Least recently serviced first. Replay and backlog checks precede any gate.
export const WATCH_FANOUT = 24;
const collectionMs = 8000;
export async function collectWatchEvent(
  env: Env,
  trigger: Trigger,
  allow?: (watch: Watch) => Promise<boolean>,
  eligible: (watch: Watch) => boolean = () => true,
) {
  if (!billingOn(env) || !Number.isSafeInteger(trigger.occurred)) return;
  const { source, event, delivery, occurred } = trigger;
  const now = Date.now();
  if (occurred > now || (event === "comment" && !allow)) return;
  const { results } = await stmt(
    env.DB,
    `select w.* from assistant_watches w where source=? and event=? and state='watching'
      and created<? and expires>? and not exists
      (select 1 from assistant_watch_events where watch=w.id and delivery=?)
      and (select count(*) from assistant_watch_events where watch=w.id and claimed is null)<?
      order by (select max(occurred) from assistant_watch_events where watch=w.id),created,id limit ?`,
  )
    .bind(
      source,
      event,
      occurred,
      now,
      delivery,
      MAX_PENDING_EVENTS,
      WATCH_FANOUT + 1,
    )
    .all<Watch>();
  const owners = new Map<string, Watch[]>();
  if (results.length > WATCH_FANOUT)
    logInfo("assistant_watch_fanout_limit", { event });
  for (const row of results.slice(0, WATCH_FANOUT)) {
    if (!eligible(row)) continue;
    const group = owners.get(row.owner) ?? [];
    group.push(row);
    owners.set(row.owner, group);
  }
  for (const [owner, group] of owners) {
    if (Date.now() - now >= collectionMs) break;
    try {
      const who = await mintHostedAiJobCaller(env, owner);
      // A rollout switch can be temporary. Do not write, claim or retire
      // watches belonging to owners outside the rollout.
      if (who?.caller.kind !== "user" || !(await watchEnabled(env, who.caller)))
        continue;
      let permitted: boolean | undefined;
      for (const row of group) {
        if (Date.now() - now >= collectionMs) return;
        if (!(await watchContext(env, who.caller, row))) {
          await endWatch(env.DB, owner, row.id, "access");
          continue;
        }
        permitted ??= allow ? await allow(row) : true;
        if (!permitted) break;
        await enqueueWatchEvent(env.DB, row.id, delivery, occurred, Date.now());
      }
    } catch (e) {
      logError("assistant_watch_event", e);
    }
  }
}

// Re-read only the triggering version, comment or verified webhook. Ignore
// edits to a comment, held deliveries and replies already handled by Assistant.
export async function watchEvidence(
  env: Env,
  caller: RequestCaller,
  row: Watch,
) {
  if (caller.kind !== "user" || caller.user.id !== row.owner || !row.running)
    return null;
  const { source, event, running } = row;
  if (event === "version") {
    const n = Number(running);
    if (!Number.isSafeInteger(n) || n < 1) return null;
    const [v] = await listVersions(env, caller, source, n + 1);
    if (
      !v ||
      v.version !== n ||
      Date.parse(v.createdAt) <= row.created ||
      v.agent?.hosted
    )
      return null;
    const entry = v.files.find((f) => f.path === v.entry);
    let excerpt: string | undefined;
    if (
      entry &&
      entry.size <= 128 * 1024 &&
      ["markdown", "html", "doc", "code"].includes(v.format) &&
      entry.contentType.startsWith("text/")
    ) {
      const text = await (
        await readVersionFile(env, caller, source, n, v.entry)
      ).body.text();
      excerpt = (v.format === "html" ? htmlToText(text) : text).slice(0, 2000);
    }
    return {
      event,
      version: n,
      format: v.format,
      message: v.message?.slice(0, 300),
      excerpt,
    };
  }
  if (event === "comment") {
    const [thread, comment] = running.split(":");
    if (
      !thread ||
      !comment ||
      (source === row.destination && thread === row.thread)
    )
      return null;
    let sender: string | undefined;
    const result = await listThread(
      env,
      source,
      {
        caller,
        userId: row.owner,
        short: null,
        agent: hostedAiAgentAttr(HOSTED_AI_DEFAULT_MODEL),
      },
      thread,
      comment,
      {
        skipBus: true,
        onRawThread: (t) => {
          const c = t.comments.find((item) => item.id === comment);
          if (
            !c ||
            !isTyped(c.author) ||
            c.author.ownWordsMirror ||
            c.deleted ||
            c.editedAt ||
            c.held?.length ||
            c.ask ||
            Date.parse(c.createdAt) <= row.created
          )
            return;
          if (
            [
              ...(c.mentions ?? []).filter((a) => a.key !== c.pageAgentKey),
              ...(c.notified ?? []),
            ].some(
              (a) =>
                a.owner === row.owner &&
                a.identity?.identityId === HOSTED_AI_IDENTITY_ID,
            )
          )
            return;
          sender = c.author.ref;
        },
      },
    );
    const c = result.threads[0]?.comments.find((item) => item.id === comment);
    if (!sender || !c?.body || !c.typed) return null;
    if (sender !== row.owner) {
      const current = await mintHostedAiJobCaller(env, sender);
      if (
        !current ||
        !canConnect(current.user) ||
        (await decide(env, sender, row.owner, source)) !== "deliver"
      )
        return null;
    }
    return { event, comment: c.body.slice(0, 2000) };
  }
  // Only fixed fields from a verified, insider PR event. No free text from
  // a webhook, fork or checkout reaches the prompt.
  const pr = await stmt(
    env.DB,
    `select pr_number as number, commit_sha as sha from github_events
 where delivery_id=? and repo=? and kind=? and insider=1 and received_at>? limit 1`,
  )
    .bind(running, source, event, row.created)
    .first<{ number: number; sha: string }>();
  return pr ? { event, number: pr.number, sha: pr.sha } : null;
}
