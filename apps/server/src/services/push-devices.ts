// #4453: one notification to one device, a browser (Web Push) or an iPhone
// (APNs). Kept out of push.ts so the page-reads lint sees no new read there.
import type { PushPayload } from "@oa/shared";
import type { Env } from "../env.js";
import { apnsApprovalOption } from "../page-reads/index.js";
import { type ApnsPayload, type ApnsTarget, sendApnsRecorded } from "./apns.js";
import type { Pending as PendingPush } from "./push.js";
import { sendPush } from "./web-push.js";

type WebTarget = { id: string; endpoint: string; p256dh: string; auth: string };
export type PhoneOutcome = { phone: { sent: boolean; removed: boolean } };

/**
 * A browser answers like sendPush (and may throw, as it does). An iPhone's
 * answer is recorded on its row by sendApnsRecorded, which never throws.
 */
export async function deliverTo(
  env: Env,
  device: { web: WebTarget } | { phone: ApnsTarget },
  msg: PushPayload,
  now: number,
  detailedItem?: PendingPush,
): Promise<Awaited<ReturnType<typeof sendPush>> | PhoneOutcome> {
  if ("web" in device) return sendPush(env, device.web, msg, now);
  const row = detailedItem;
  // Only an unabridged question may authorize a one-tap answer.
  let approval: ApnsPayload["approval"];
  if (
    row?.kind === "ask" &&
    row.key.startsWith("ask:") &&
    row.thread_id &&
    row.canDecide &&
    row.approval === false &&
    msg.body === `${row.asker_name} asks: ${row.excerpt}`
  ) {
    const commentId = row.key.slice(4);
    const optionId = await apnsApprovalOption(
      env,
      row.user_id,
      row.artifact_id,
      row.thread_id,
      commentId,
      row.excerpt,
    ).catch(() => undefined);
    if (optionId) approval = { commentId, optionId, question: row.excerpt };
  }
  return {
    phone: await sendApnsRecorded(env, device.phone, { ...msg, approval }, now),
  };
}
