// #4453: one notification to one device, a browser (Web Push) or an iPhone
// (APNs). Kept out of push.ts so the page-reads lint sees no new read there.
import type { PushPayload } from "@oa/shared";
import type { Env } from "../env.js";
import { type ApnsTarget, sendApnsRecorded } from "./apns.js";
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
): Promise<Awaited<ReturnType<typeof sendPush>> | PhoneOutcome> {
  if ("phone" in device)
    return { phone: await sendApnsRecorded(env, device.phone, msg, now) };
  return sendPush(env, device.web, msg, now);
}
