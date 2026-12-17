import { normalizeEmail } from "@oa/auth-core";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";

const CONTACT = "billing.contact_id";

export const contactIdSql = (email: string) => `coalesce(
  (select value from settings where key = '${CONTACT}'),
  (select id from users where email = ${email} and role = 'owner' and status = 'active'),
  (select min(id) from users where role = 'owner' and status = 'active' having count(*) = 1))`;

/** Legacy installs identify their billing contact by their configured owner address. */
export const configuredOwnerEmail = (env: Pick<Env, "OWNER_EMAIL">) =>
  normalizeEmail(env.OWNER_EMAIL ?? "") ?? "";

/**
 * Evaluate at the write so simultaneous departures preserve an active owner.
 * For the directory, an unknown contact grants no exemption. The comparison
 * must be two-valued because sign-in and break-glass negate this expression.
 * A voluntary departure still requires a known contact on hosted.
 */
export const canOffboardOwnerSql = (
  id: string,
  hosted: string,
  email: string,
  allowMissingContact = "1",
) =>
  `(exists (select 1 from users other where other.role = 'owner' and other.status = 'active' and other.id <> ${id})
    and (${hosted} = 0 or coalesce(${id} <> ${contactIdSql(email)}, ${allowMissingContact})))`;

export function billingContactId(env: Env) {
  return stmt(env.DB, `select ${contactIdSql("?1")} as id`)
    .bind(configuredOwnerEmail(env))
    .first<string | null>("id");
}

/** Capture the original owner by ID before the first promotion, including
 * legacy installs where the owner's sign-in address has since changed. */
export function pinBillingContact(env: Env) {
  return stmt(
    env.DB,
    `insert into settings(key,value) select '${CONTACT}', id from users
    where id = ${contactIdSql("?1")} on conflict(key) do nothing`,
  ).bind(configuredOwnerEmail(env));
}
