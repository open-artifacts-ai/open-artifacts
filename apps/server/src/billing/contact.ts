import { normalizeEmail } from "@oa/auth-core";
import { type BillingContactChange, newId } from "@oa/shared";
import { z } from "zod";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { audit, userActor } from "../services/audit.js";
import { billingCall } from "./transport.js";

const CONTACT = "billing.contact_id";
const CONTACT_EMAIL = "billing.contact_email";
const PENDING = "billing.contact_transfer";

export const contactIdSql = (email: string) => `coalesce(
  (select value from settings where key = '${CONTACT}'),
  (select id from users where email = ${email} and role = 'owner' and status = 'active'),
  (select min(id) from users where role = 'owner' and status = 'active' having count(*) = 1))`;

/** Capture the original owner by ID before the first promotion, including
 * legacy installs where the owner's sign-in address has since changed. */
export function pinBillingContact(env: Env) {
  return stmt(
    env.DB,
    `insert into settings(key,value) select '${CONTACT}', id from users
    where id = ${contactIdSql("?1")} on conflict(key) do nothing`,
  ).bind(normalizeEmail(env.OWNER_EMAIL ?? "") ?? "");
}

const PENDING_TARGET_SQL = `select json_extract(value, '$.toId') from settings where key = '${PENDING}'`;

// A hosted owner may step down only with a known payer and while neither
// the contact nor the recipient of an in-flight handover.
export const canDropContactSql = (hosted: string, email: string) =>
  `(${hosted} = 0 or (id <> ${contactIdSql(email)} and id not in (${PENDING_TARGET_SQL})))`;

const Transfer = z.object({
  requestId: z.string(),
  fromId: z.string(),
  toId: z.string(),
  fromEmail: z.string(),
  toEmail: z.string(),
});

// Reserve both owners before crossing the platform boundary. Retries reuse
// the same request ID and addresses if the platform applied it but the reply
// or the subsequent local commit was lost.
const RESERVE = `insert into settings (key, value)
  select '${PENDING}', json_object('requestId', ?1, 'fromId', old.id, 'toId', dest.id,
    'fromEmail', coalesce((select value from settings where key = '${CONTACT_EMAIL}'), ?4), 'toEmail', dest.email)
  from users old, users dest, users actor
  where actor.id = ?2 and dest.id = ?3 and old.id = ?5 and old.id = ${contactIdSql("?4")} and old.id <> dest.id
    and actor.role = 'owner' and actor.status = 'active'
    and old.role = 'owner' and old.status = 'active' and dest.role = 'owner' and dest.status = 'active'
  on conflict(key) do nothing`;

export async function handOverBilling(
  env: Env,
  actorId: string,
  { fromId, toId }: BillingContactChange,
): Promise<void> {
  const prior = normalizeEmail(env.OWNER_EMAIL ?? "") ?? "";
  const [, held, current] = await env.DB.batch<{ value?: string; id?: string }>(
    [
      stmt(env.DB, RESERVE).bind(newId(), actorId, toId, prior, fromId),
      stmt(
        env.DB,
        `select value from settings where key = '${PENDING}' and exists
      (select 1 from users where id = ?1 and role = 'owner' and status = 'active')`,
      ).bind(actorId),
      stmt(env.DB, `select ${contactIdSql("?1")} as id`).bind(prior),
    ],
  );
  const raw = held?.results[0]?.value;
  if (typeof raw !== "string") {
    if (current?.results[0]?.id === toId) return;
    throw new ApiError("conflict", "Choose another active owner");
  }
  const transfer = Transfer.parse(JSON.parse(raw));
  if (transfer.toId !== toId || transfer.fromId !== fromId)
    throw new ApiError("conflict", "A billing handover is already in progress");
  const { requestId, fromEmail, toEmail } = transfer;
  try {
    const reply = await billingCall(
      env,
      "/contact",
      { requestId, fromEmail, toEmail },
      Date.now(),
    );
    if (
      !z
        .object({ requestId: z.literal(requestId), email: z.literal(toEmail) })
        .safeParse(reply).success
    )
      throw new Error("Unconfirmed billing contact");
  } catch {
    throw new ApiError(
      "billing_unavailable",
      "Billing has not confirmed the handover. Retry with the same owner.",
    );
  }
  await env.DB.batch([
    stmt(
      env.DB,
      `insert into settings(key,value) select '${CONTACT}', ?1
      where exists(select 1 from settings where key = '${PENDING}' and value = ?2)
      on conflict(key) do update set value = excluded.value`,
    ).bind(toId, raw),
    audit(
      env,
      "settings.change",
      { type: "settings", id: "instance" },
      userActor(actorId),
      {
        detail: {
          changes: { billingContact: { from: transfer.fromId, to: toId } },
        },
        when: { sql: "changes() > 0", args: [] },
      },
    ),
    stmt(
      env.DB,
      `insert into settings(key,value) select '${CONTACT_EMAIL}', ?1
      where exists(select 1 from settings where key = '${PENDING}' and value = ?2)
      on conflict(key) do update set value = excluded.value`,
    ).bind(toEmail, raw),
    stmt(
      env.DB,
      `delete from settings where key = '${PENDING}' and value = ?1`,
    ).bind(raw),
  ]);
}
