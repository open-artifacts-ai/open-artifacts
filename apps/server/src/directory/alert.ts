import { stmt } from "../db/stmt.js";
import { sendEmail } from "../email/send.js";
import {
  type DirectoryAlert,
  directoryAlertEmail,
} from "../email/templates.js";
import type { Env } from "../env.js";
import { logWarn } from "../log.js";
import { getSettings } from "../services/members.js";

// The owner alert (P3 T13): one email to every active org owner. DirectorySync
// sends it for outages, a customer mismatch and break-glass; disconnect sends
// it too.

const OWNERS = `select email from users where role = 'owner' and status = 'active'
  and email_recycled = 0`;

/** Active owners whose addresses still belong to them. */
export async function ownerEmails(env: Pick<Env, "DB">): Promise<string[]> {
  const { results } = await stmt(env.DB, OWNERS).all<{ email: string }>();
  return results.map((r) => r.email);
}

/** Sends `why` to `to` (default: every active owner). */
export async function alertOwners(
  env: Env,
  why: DirectoryAlert,
  to?: string[],
): Promise<void> {
  const emails = to ?? (await ownerEmails(env));
  if (!emails.length) return;
  const instance = (await getSettings(env)).name;
  await Promise.all(
    emails.map((email) =>
      sendEmail(
        env,
        null,
        email,
        () =>
          directoryAlertEmail({
            instance,
            recipient: email,
            appHost: env.APP_HOST,
            why,
          }),
        { kind: "directory", instance },
      ),
    ),
  );
}

/** Fixed single-recipient directory lifecycle delivery, using canonical caps. */
export async function sendOwnerOffboardAlert(env: Env, recipient: string) {
  const instance = (await getSettings(env)).name;
  const outcome: NonNullable<Parameters<typeof sendEmail>[4]["outcome"]> = {};
  const accepted = await sendEmail(
    env,
    null,
    recipient,
    () =>
      directoryAlertEmail({
        instance,
        recipient,
        appHost: env.APP_HOST,
        why: "owner_offboarded",
      }),
    {
      kind: "directory",
      instance,
      refundOnFailure: true,
      captureErrors: true,
      outcome,
    },
  );
  return {
    accepted,
    // A cap refusal/render skip/definite non-send is safe to retry under the
    // unchanged canonical caps. Unknown delivery never releases its claim.
    retryable:
      !accepted &&
      (outcome.acceptance === "rejected" ||
        outcome.limited === true ||
        outcome.skipped === true),
    ...(outcome.failure === undefined ? {} : { failure: outcome.failure }),
  };
}

/** Call only after revocation. A failed delivery cannot undo offboarding. */
export async function alertOwnerOffboarded(
  env: Env,
  ctx?: Pick<ExecutionContext, "waitUntil">,
) {
  const mail = alertOwners(env, "owner_offboarded").catch((err) =>
    logWarn("directory_owner_alert", err),
  );
  if (ctx) {
    try {
      ctx.waitUntil(mail);
      return;
    } catch (err) {
      logWarn("directory_owner_alert", err);
    }
  }
  await mail;
}
