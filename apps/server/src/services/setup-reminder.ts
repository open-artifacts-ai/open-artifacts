// #2632: one reminder email, three days after a member's first login with no
// agent connected, then silence. Daily cron. A member (admin or member, never
// the owner or a guest) gets it at most once (onboarding:reminded:<id>, the
// send time, which Settings > Members shows as "Reminded {date}"), never
// after "Don't remind me" (onboarding:no-remind:<id>), and only while their
// first sign-in is 3 to 10 days old, so people who joined before this
// shipped are never mailed out of the blue.

import { stmt } from "../db/stmt.js";
import { isStorageFailure } from "../db/storage-failure.js";
import { emailEnabled, sendEmail } from "../email/send.js";
import {
  REMIND_OFF_PATH,
  setupReminderEmail,
  signRemindOffToken,
} from "../email/setup-reminder.js";
import { setupLine } from "../email/templates.js";
import type { Env } from "../env.js";
import { appOrigin } from "../http/errors.js";
import { logWarn } from "../log.js";
import { getSettings } from "./members.js";
import { maintenanceFailed, maintenanceUnit } from "./maintenance-budget.js";

export const remindedKey = (userId: string) => `onboarding:reminded:${userId}`;
export const noRemindKey = (userId: string) => `onboarding:no-remind:${userId}`;

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long after the first sign-in the reminder goes. */
export const REMIND_AFTER_MS = 3 * DAY_MS;
/** First sign-ins older than this never get one. */
export const REMIND_UNTIL_MS = 10 * DAY_MS;
/** Most reminders one daily run sends. */
export const REMIND_MAX_PER_RUN = 50;

// "No agent connected" is the Members column's own test (memberSetups): no
// agent grant and no used, unrevoked token. ?1 latest first sign-in, ?2
// earliest, ?3 the cap.
const DUE = `select u.id as id, u.email as email
  from users u
  join (select target_id as id, min(at) as firstAt from audit_events
        where action = 'auth.signin' and target_id is not null
        group by target_id) f on f.id = u.id
  where u.status = 'active' and u.role in ('admin', 'member')
    and u.erased_at is null
    and f.firstAt <= ?1 and f.firstAt > ?2
    and not exists (select 1 from settings s where s.key = 'onboarding:reminded:' || u.id)
    and not exists (select 1 from settings s where s.key = 'onboarding:no-remind:' || u.id)
    and not exists (select 1 from settings s where s.key = 'onboarding:completed:' || u.id)
    and not exists (select 1 from agent_grants g where g.user_id = u.id)
    and not exists (select 1 from tokens t where t.user_id = u.id
                    and t.revoked_at is null and t.last_used_at is not null)
  order by f.firstAt, u.id limit ?3`;

const CLAIM = `insert into settings (key, value) values (?1, ?2)
  on conflict (key) do nothing`;
const retryDue = (
  value: string,
  now: string,
) => `case when json_valid(${value}) then
  coalesce(json_extract(${value},'$.kind') = 'retry' and
    typeof(json_extract(${value},'$.after')) in ('integer','real') and
    json_extract(${value},'$.after') <= ${now},0) else 0 end`;
const DUE_DELIVERY = DUE.replace(
  "and not exists (select 1 from settings s where s.key = 'onboarding:reminded:' || u.id)",
  `and not exists (select 1 from settings s where s.key = 'onboarding:reminded:' || u.id and not (${retryDue("s.value", "?4")}))`,
);
const CLAIM_DELIVERY = `insert into settings(key,value) values (?1,?2)
  on conflict(key) do update set value=excluded.value where ${retryDue("settings.value", "?3")}`;

/** Sends the day's due reminders; how many went. Never throws. */
export interface ReminderProgress {
  attempted: number;
  sent: number;
  released: number;
  uncertain: number;
}

export async function sendSetupReminders(
  env: Env,
  now: number,
  batch = REMIND_MAX_PER_RUN,
  boundedDelivery = false,
  progress?: ReminderProgress,
): Promise<number> {
  if (!emailEnabled(env)) return 0;
  let sent = 0;
  try {
    const due = stmt(env.DB, boundedDelivery ? DUE_DELIVERY : DUE);
    const { results } = await (boundedDelivery
      ? due.bind(now - REMIND_AFTER_MS, now - REMIND_UNTIL_MS, batch + 2, now)
      : due.bind(now - REMIND_AFTER_MS, now - REMIND_UNTIL_MS, batch)
    ).all<{ id: string; email: string }>();
    if (!results.length) return 0;
    const instance = (await getSettings(env)).name;
    const origin = appOrigin(env);
    const release = (id: string, current: Env) =>
      stmt(
        current.DB,
        boundedDelivery
          ? "delete from settings where key=?1 and value=?2"
          : "delete from settings where key=?1",
      )
        .bind(
          ...(boundedDelivery
            ? [remindedKey(id), String(now)]
            : [remindedKey(id)]),
        )
        .run();
    const retryLater = async (id: string, current: Env) => {
      const value = JSON.stringify({ kind: "retry", after: now + 2 * DAY_MS });
      // This owner-CAS assignment is idempotent under a lost reply. Quota
      // refunds are NOT retried: repeating a decrement could refund others.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await stmt(
            current.DB,
            "update settings set value=?2 where key=?1 and value=?3",
          )
            .bind(remindedKey(id), value, String(now))
            .run();
          return;
        } catch (error) {
          if (attempt || !isStorageFailure(error)) throw error;
        }
      }
    };
    let deferred = 0;
    for (const u of results) {
      if (boundedDelivery && sent >= batch) break;
      const admitted = await maintenanceUnit(env, 7, async (current) => {
        if (progress) progress.attempted++;
        // Claim first, so two runs can't both send.
        const reservation = stmt(
          current.DB,
          boundedDelivery ? CLAIM_DELIVERY : CLAIM,
        );
        const claim = await (boundedDelivery
          ? reservation.bind(remindedKey(u.id), String(now), now)
          : reservation.bind(remindedKey(u.id), String(now))
        ).run();
        if (!claim.meta.changes) return true;
        let offUrl: string;
        try {
          offUrl = `${origin}${REMIND_OFF_PATH}?t=${encodeURIComponent(
            await signRemindOffToken(env, u.id),
          )}`;
        } catch (e) {
          // Nothing went out: let the next day try again.
          await release(u.id, current);
          throw e;
        }
        const outcome: {
          timedOut?: boolean;
          limited?: boolean;
          limitIndex?: number;
          acceptance?: "rejected" | "unknown";
          skipped?: boolean;
        } = {};
        const ok = await sendEmail(
          current,
          null,
          u.email,
          () =>
            setupReminderEmail({
              instance,
              recipient: u.email,
              origin,
              setupLine: setupLine(origin),
              offUrl,
            }),
          {
            kind: "setup_reminder",
            instance,
            now,
            outcome,
            refundOnFailure: boundedDelivery,
          },
        );
        if (ok) {
          sent++;
          if (progress) progress.sent++;
        } else if (boundedDelivery) {
          if (outcome.limited && outcome.limitIndex === 0) {
            await release(u.id, current);
            if (progress) progress.released++;
            return false; // The instance bucket cannot admit any other recipient.
          }
          if (
            outcome.acceptance === "rejected" ||
            outcome.limited ||
            outcome.skipped
          ) {
            await retryLater(u.id, current);
            if (progress) progress.released++;
            if (++deferred >= 2) return false;
          } else {
            // Timeout, unknown code or transport rejection: the provider may
            // already have accepted it. Keep the claim and its quota, never resend.
            if (progress) progress.uncertain++;
          }
        } else if (!outcome.timedOut) {
          await release(u.id, current);
          if (progress) progress.released++;
        } else if (progress) progress.uncertain++;
        return true;
      });
      if (!admitted.admitted || !admitted.value) break;
    }
  } catch (e) {
    maintenanceFailed();
    logWarn("setup_reminder_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
  return sent;
}

/** "Don't remind me": idempotent. */
export async function remindOff(env: Env, userId: string): Promise<void> {
  await stmt(env.DB, CLAIM).bind(noRemindKey(userId), String(Date.now())).run();
}
