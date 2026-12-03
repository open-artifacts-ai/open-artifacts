// #2580: the domain join's seat limit. With per-member billing, joining by
// domain is the one path that adds paid seats without an owner or admin
// acting, so it stops at a limit the owner sets. Past it a new person at the
// login domains is refused (not added, not billed) and the owners get one
// email a day at most. The limit never removes anyone and never blocks an
// invite, a guest, or anyone who already has a row; only a NEW member made by
// the join (Google, or an email code at a login domain) is checked.
import { SEAT_LIMIT_HEADROOM } from "@oa/shared";
import { memberCount } from "../billing/seats.js";
import { stmt } from "../db/stmt.js";
import { ownerEmails } from "../directory/alert.js";
import { sendEmail } from "../email/send.js";
import { seatLimitEmail } from "../email/templates.js";
import type { Env } from "../env.js";
import { logInfo, logWarn } from "../log.js";
import { type AuditActor, audit } from "./audit.js";
import { getSettings } from "./members.js";

/** settings key: the limit, a positive integer as text. */
export const SEAT_LIMIT_KEY = "login.seat_limit";
/** settings key: the UTC day (YYYY-MM-DD) the owners were last told. */
export const SEAT_LIMIT_MAILED_KEY = "login.seat_limit.mailed";

const READ = "select value from settings where key = ?1";
const UPSERT =
  "insert into settings (key, value) values (?1, ?2) on conflict (key) do update set value = excluded.value";

const parse = (v: string | null | undefined): number | null => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** The stored limit; null when none is set. */
export async function readSeatLimit(
  env: Pick<Env, "DB">,
): Promise<number | null> {
  const row = await stmt(env.DB, READ)
    .bind(SEAT_LIMIT_KEY)
    .first<{ value: string }>();
  return parse(row?.value);
}

/** The default limit: the members now plus SEAT_LIMIT_HEADROOM. */
export const defaultSeatLimit = (members: number) =>
  members + SEAT_LIMIT_HEADROOM;

/**
 * Sets the limit and writes its settings.change audit row, together. A no-op
 * (no row) when it is already that value.
 */
export async function setSeatLimit(
  env: Env,
  limit: number,
  actor: AuditActor,
): Promise<void> {
  const from = await readSeatLimit(env);
  if (from === limit) return;
  await env.DB.batch([
    stmt(env.DB, UPSERT).bind(SEAT_LIMIT_KEY, String(limit)),
    audit(env, "settings.change", { type: "settings", id: "instance" }, actor, {
      detail: { changes: { seatLimit: { from, to: limit } } },
    }),
  ]);
}

/**
 * Whether a new member may join by domain now: the members billed now are
 * fewer than the limit. An install that turned the join on before #2580 has
 * no limit: the default (members now + headroom) is stored the first time
 * the join is used, so it stays put afterwards.
 */
export async function seatLimitAllows(
  env: Pick<Env, "DB">,
): Promise<{ ok: boolean; limit: number }> {
  const members = await memberCount(env);
  let limit = await readSeatLimit(env);
  if (limit === null) {
    await stmt(
      env.DB,
      "insert into settings (key, value) values (?1, ?2) on conflict (key) do nothing",
    )
      .bind(SEAT_LIMIT_KEY, String(defaultSeatLimit(members)))
      .run();
    limit = (await readSeatLimit(env)) ?? defaultSeatLimit(members);
    logInfo("seat_limit_defaulted", { limit });
  }
  return { ok: members < limit, limit };
}

/**
 * The refusal's side effect: the owners' email, once per UTC day at most
 * (the day is claimed first, so two refusals at once send one). Never throws.
 */
export async function seatLimitRefused(
  env: Env,
  person: string,
  limit: number,
  now = Date.now(),
): Promise<void> {
  logInfo("seat_limit_refused", { limit });
  try {
    const day = new Date(now).toISOString().slice(0, 10);
    const claimed = await stmt(
      env.DB,
      `insert into settings (key, value) values (?1, ?2)
         on conflict (key) do update set value = excluded.value
         where settings.value <> excluded.value
       returning value`,
    )
      .bind(SEAT_LIMIT_MAILED_KEY, day)
      .first();
    if (!claimed) return;
    const emails = await ownerEmails(env);
    if (!emails.length) return;
    const instance = (await getSettings(env)).name;
    await Promise.all(
      emails.map((email) =>
        sendEmail(
          env,
          null,
          email,
          () =>
            seatLimitEmail({
              instance,
              recipient: email,
              appHost: env.APP_HOST,
              person,
              limit,
            }),
          { kind: "seat_limit", instance, now },
        ),
      ),
    );
  } catch (e) {
    logWarn("seat_limit_mail_failed", e);
  }
}
