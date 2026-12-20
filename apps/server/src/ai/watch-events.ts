import { HOSTED_AI_DEFAULT_MODEL, HOSTED_AI_IDENTITY_ID } from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { billingOn } from "../billing/plan.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { logError } from "../log.js";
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
import { endWatch, enqueueWatchEvent, type Watch } from "./watch-store.js";

type Trigger = {
  source: string;
  event: Watch["event"];
  delivery: string;
  occurred: number;
};

// Only server-originated IDs reach this boundary. Events contain no document
// content. Access is required at registration, before reads, inference and release.
export async function collectWatchEvent(
  env: Env,
  trigger: Trigger,
  allow?: (watch: Watch) => Promise<boolean>,
) {
  if (!billingOn(env) || !Number.isSafeInteger(trigger.occurred)) return;
  const { source, event, delivery, occurred } = trigger;
  const now = Date.now();
  if (occurred > now) return;
  // Fan out the opaque receipt in one statement, independent of the number
  // of subscribers. Only the scheduled runner can read a version or PR.
  if (event !== "comment") {
    await stmt(
      env.DB,
      `insert into assistant_watch_events (watch,delivery,occurred)
      select id,?3,?4 from assistant_watches where source=?1 and event=?2
      and state='watching' and created<?4 and expires>?5
      on conflict(watch,delivery) do nothing`,
    )
      .bind(source, event, delivery, occurred, now)
      .run();
    return;
  }
  // Comments must also pass the sender's live per-recipient mention gate.
  if (!allow) return;
  const { results } = await stmt(
    env.DB,
    // A replay must not consume another mention slot for a recorded delivery.
    // The unique receipt still serializes competing first deliveries.
    `select w.* from assistant_watches w where source=? and event=? and state='watching'
      and created<? and expires>? and not exists
      (select 1 from assistant_watch_events where watch=w.id and delivery=?)
      order by created,id`,
  )
    .bind(source, event, occurred, now, delivery)
    .all<Watch>();
  for (const row of results) {
    try {
      const who = await mintHostedAiJobCaller(env, row.owner);
      if (
        who?.caller.kind !== "user" ||
        !(await watchEnabled(env, who.caller)) ||
        !(await watchContext(env, who.caller, row))
      ) {
        await endWatch(env.DB, row.owner, row.id, "access");
        continue;
      }
      if (!(await allow(row))) continue;
      await enqueueWatchEvent(env.DB, row.id, delivery, occurred, Date.now());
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
            [...(c.mentions ?? []), ...(c.notified ?? [])].some(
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
