import { normalizeEmail } from "@oa/auth-core";
import type { Env } from "../env.js";
import { sha256Hex } from "../util/crypto.js";
import { testHooksOn } from "./on.js";

// #3564: records the last comment email sent to a TEST_DOMAIN address while
// test hooks are on, so staging suites can verify comment-email delivery
// without a live mailbox. Same D1 on-demand table + TTL + HMAC key pattern as
// test_otps; dropped from release builds when __OA_TEST_HOOKS_ALLOWED__ is false.
const TTL_S = 600;
const DDL =
  "CREATE TABLE IF NOT EXISTS `test_comment_emails` (`ek` text PRIMARY KEY NOT NULL, `reason` text NOT NULL, `artifact_id` text NOT NULL, `thread_id` text NOT NULL, `at` integer NOT NULL) WITHOUT ROWID";
const UPSERT = `insert into test_comment_emails (ek, reason, artifact_id, thread_id, at) values (?1, ?2, ?3, ?4, ?5)
  on conflict (ek) do update set reason = excluded.reason, artifact_id = excluded.artifact_id, thread_id = excluded.thread_id, at = excluded.at`;
const SWEEP = "delete from test_comment_emails where at < ?1";
const READ =
  "select reason, artifact_id, thread_id, at from test_comment_emails where ek = ?1";

export type TestCommentEmailReason = "ask" | "mention" | "reply" | "thread";

const inTestDomain = (env: Env, email: string) =>
  email.split("@")[1] === env.TEST_DOMAIN;

const commentEmailKey = (normalizedEmail: string) => sha256Hex(normalizedEmail);

/**
 * While hooks are on, for TEST_DOMAIN only: records the last sent comment email
 * for the address. Never throws.
 */
export async function noteTestCommentEmail(
  env: Env,
  email: string,
  info: {
    reason: TestCommentEmailReason;
    artifactId: string;
    threadId: string;
  },
): Promise<void> {
  const to = normalizeEmail(email);
  if (!testHooksOn(env) || !to || !inTestDomain(env, to)) return;
  const now = Date.now();
  try {
    const ek = await commentEmailKey(to);
    await env.DB.batch([
      env.DB.prepare(DDL),
      env.DB.prepare(SWEEP).bind(now - TTL_S * 1000),
      env.DB.prepare(UPSERT).bind(
        ek,
        info.reason,
        info.artifactId,
        info.threadId,
        now,
      ),
    ]);
  } catch {
    console.log(JSON.stringify({ evt: "test_hook.comment_email_note_failed" }));
  }
}

export async function readTestCommentEmail(
  env: Env,
  normalizedEmail: string,
): Promise<{
  reason: TestCommentEmailReason;
  artifactId: string;
  threadId: string;
  at: number;
} | null> {
  const ek = await commentEmailKey(normalizedEmail);
  const res = await env.DB.batch([
    env.DB.prepare(DDL),
    env.DB.prepare(READ).bind(ek),
  ]);
  const row = res.at(-1)?.results[0] as
    | {
        reason: TestCommentEmailReason;
        artifact_id: string;
        thread_id: string;
        at: number;
      }
    | undefined;
  if (!row || Date.now() - row.at >= TTL_S * 1000) return null;
  return {
    reason: row.reason,
    artifactId: row.artifact_id,
    threadId: row.thread_id,
    at: row.at,
  };
}
