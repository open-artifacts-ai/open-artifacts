import type { Env } from "../env.js";
import { logWarn } from "../log.js";
import {
  agentKey,
  BATCH,
  documentText,
  isAllowanceError,
  pauseRecall,
  RECALL_MODEL,
  type Recall,
  RecallPaused,
  recallAccess,
  revisionSql,
  vectorId,
} from "../services/user-word-recall.js";
import { drainRecallDeletes, writeRecallVectors } from "./recall-vectors.js";

const BATCHES_PER_TICK = 4;

type QueueRow = {
  artifact_id: string;
  comment_id: string;
  user_id: string;
  kind: string;
  attempts: number;
  at: string | null;
  rev: string | null;
  guest_question: string | null;
  guest_option_label: string | null;
  guest_text: string | null;
  filter_agent: string | null;
  guest_agent: string | null;
  vector_id: string | null;
  vrev: string | null;
  vfa: string | null;
  vga: string | null;
};

const KEY_JOIN = (t: string) =>
  `${t}.artifact_id=q.artifact_id and ${t}.comment_id=q.comment_id and ${t}.user_id=q.user_id and ${t}.kind=q.kind`;

/** A queue row that fails this many ticks in a row is dropped with a warning. */
const MAX_ATTEMPTS = 3;

/**
 * Embed rows in one request. When a batch fails for a reason other than the
 * daily allowance, retry one row at a time so a single bad text cannot block
 * the rest. Rows that fail alone come back in `failed`.
 */
async function embedRows(
  env: Env,
  recall: Recall,
  rows: QueueRow[],
  now: number,
) {
  const text = (r: QueueRow) =>
    documentText(r.guest_question, r.guest_option_label, r.guest_text);
  const vectors = new Map<QueueRow, number[]>();
  const failed: QueueRow[] = [];
  const attempt = async (group: QueueRow[]) => {
    try {
      const out = await recall.embed(group.map(text));
      for (const [i, r] of group.entries()) vectors.set(r, out[i] as number[]);
      return true;
    } catch (e) {
      if (e instanceof RecallPaused) throw e;
      if (isAllowanceError(e)) {
        await pauseRecall(env, now);
        logWarn("user_words_embed_paused", e, { why: "allowance" });
        throw new RecallPaused();
      }
      logWarn("user_words_embed_failed", e, { rows: group.length });
      return false;
    }
  };
  const deferred: QueueRow[] = [];
  if (!(await attempt(rows))) {
    if (rows.length === 1) failed.push(...rows);
    else {
      // The failed batch also spent inputs. Keep successful retries and
      // leave any untried tail in the queue without bumping its attempts.
      for (const r of rows) {
        if (recall.remaining <= 0) deferred.push(r);
        else if (!(await attempt([r]))) failed.push(r);
      }
    }
  }
  return { vectors, failed, deferred };
}

/**
 * The queue is filled by triggers on user_words (insert and delete, so a
 * rewrite, an edit, a deletion and an FK cascade all land here). Each tick
 * deletes the vectors of gone rows first, then embeds the guest-masked text
 * (question, option label, reason or own words) of changed rows, and skips
 * rows whose stored vector is for the current user_words.at. A quota or
 * index write error pauses until the next 00:00 UTC. A row whose text fails
 * on its own is retried on later ticks and dropped after MAX_ATTEMPTS, so
 * one bad row cannot block the queue. Never throws.
 */
export async function embedUserWords(
  env: Env,
  now = Date.now(),
  boundedMaintenance = false,
): Promise<void> {
  const recall = await recallAccess(env, now);
  if (recall.mode === "keyword") return;
  const { index } = recall;
  const maxBatch = boundedMaintenance ? 4 : BATCH;
  const batches = boundedMaintenance ? 1 : BATCHES_PER_TICK;
  try {
    if (!boundedMaintenance) await drainRecallDeletes(env, now);
    for (let n = 0; n < batches; n++) {
      if (recall.remaining <= 0) return;
      const batch = Math.min(maxBatch, recall.remaining);
      // page-read-ok: own-rows scheduled embedding of guest-masked words.
      // Keep fenced sources queued without repeatedly charging AI for them.
      const { results } = await env.DB.prepare(
        `select q.artifact_id, q.comment_id, q.user_id, q.kind, q.attempts, w.at, ${revisionSql("w")} as rev,
          w.guest_question, w.guest_option_label, w.guest_text, w.filter_agent, w.guest_agent, v.vector_id, v.rev as vrev, v.fa as vfa, v.ga as vga
         from user_words_embed_queue q
         left join user_words w on ${KEY_JOIN("w")}
         left join user_word_vectors v on ${KEY_JOIN("v")}
         left join users u on u.id=w.user_id
         left join artifacts a on a.id=w.artifact_id
         left join memory_meta m on m.artifact_id=w.artifact_id
         where w.id is null or (u.id is not null and u.erased_at is null and u.erase_claimed_at is null
           and a.id is not null and a.deleted_at is null and (m.expires_at is null or m.expires_at>?1)
           and not exists (select 1 from recall_vectors r join user_word_vector_deletes d using(vector_id)
             where ${KEY_JOIN("r")}))
         order by q.attempts, q.artifact_id, q.comment_id, q.user_id, q.kind
         limit ${batch}`,
      )
        .bind(now)
        .all<QueueRow>();
      if (!results.length) {
        if (boundedMaintenance) await drainRecallDeletes(env, now);
        return;
      }
      const gone = results.filter((r) => r.at === null && r.vector_id);
      if (gone.length) {
        await env.DB.batch(
          gone.flatMap((r) => [
            env.DB.prepare(
              "insert or ignore into user_word_vector_deletes(vector_id) values(?)",
            ).bind(r.vector_id),
            env.DB.prepare(
              "delete from user_word_vectors where vector_id=?",
            ).bind(r.vector_id),
          ]),
        );
        if (!boundedMaintenance) await drainRecallDeletes(env, now);
      }
      // A vector is current when its version and both agent keys match.
      const keys = new Map<QueueRow, { fa: string; ga: string }>();
      await Promise.all(
        results
          .filter((r) => r.at !== null && r.guest_text !== null)
          .map(async (r) =>
            keys.set(r, {
              fa: await agentKey(r.filter_agent),
              ga: await agentKey(r.guest_agent),
            }),
          ),
      );
      const stale = results.filter((r) => {
        const k = keys.get(r);
        return !!k && (r.vrev !== r.rev || r.vfa !== k.fa || r.vga !== k.ga);
      });
      let failed: QueueRow[] = [];
      let handled = results;
      if (stale.length) {
        let embedded: Awaited<ReturnType<typeof embedRows>>;
        try {
          embedded = await embedRows(env, recall, stale, now);
        } catch (e) {
          if (e instanceof RecallPaused) return;
          throw e;
        }
        failed = embedded.failed;
        if (embedded.deferred.length) {
          handled = results.filter((r) => !embedded.deferred.includes(r));
          if (!handled.length) return;
        }
        const ok = stale.filter((r) => embedded.vectors.has(r));
        if (ok.length) {
          const ids = await Promise.all(
            ok.map((r) =>
              vectorId(
                r.artifact_id,
                r.comment_id,
                r.user_id,
                r.kind,
                r.rev as string,
              ),
            ),
          );
          try {
            const written = await writeRecallVectors(
              env,
              index,
              ok.map((r, i) => ({
                id: ids[i] as string,
                values: embedded.vectors.get(r) as number[],
                metadata: {
                  u: r.user_id,
                  a: r.artifact_id,
                  t: Date.parse(r.at as string),
                  s: "word",
                  ...(keys.get(r) as { fa: string; ga: string }),
                },
                word: {
                  comment: r.comment_id,
                  kind: r.kind,
                  rev: r.rev as string,
                  model: RECALL_MODEL,
                },
              })),
            );
            // A concurrent write, removal or revision change owns the key.
            // Keep the queue row until the current revision is accounted for.
            if (!written) return;
          } catch (e) {
            await pauseRecall(env, now);
            logWarn("user_words_embed_paused", e, { why: "index_write" });
            return;
          }
          if (!boundedMaintenance) await drainRecallDeletes(env, now);
        }
      }
      const park = failed.filter((r) => r.attempts + 1 >= MAX_ATTEMPTS);
      for (const r of park)
        logWarn("user_words_embed_dropped", undefined, {
          artifactId: r.artifact_id,
          commentId: r.comment_id,
          kind: r.kind,
          attempts: r.attempts + 1,
        });
      const retry = failed.filter((r) => !park.includes(r));
      await env.DB.batch([
        // Leave a row queued when it changed while we worked: the current
        // revision must still be the one we handled (empty when the entry is
        // gone).
        ...handled
          .filter((r) => !retry.includes(r))
          .map((r) =>
            env.DB.prepare(
              `delete from user_words_embed_queue
               where artifact_id=?1 and comment_id=?2 and user_id=?3 and kind=?4
               and coalesce((select ${revisionSql("w")} from user_words w where w.artifact_id=?1 and w.comment_id=?2 and w.user_id=?3 and w.kind=?4),'')=?5`,
            ).bind(r.artifact_id, r.comment_id, r.user_id, r.kind, r.rev ?? ""),
          ),
        ...retry.map((r) =>
          env.DB.prepare(
            "update user_words_embed_queue set attempts=attempts+1 where artifact_id=?1 and comment_id=?2 and user_id=?3 and kind=?4",
          ).bind(r.artifact_id, r.comment_id, r.user_id, r.kind),
        ),
      ]);
      if (boundedMaintenance) await drainRecallDeletes(env, now);
      if (results.length < batch) return;
    }
  } catch (e) {
    logWarn("user_words_embed_failed", e);
  }
}
