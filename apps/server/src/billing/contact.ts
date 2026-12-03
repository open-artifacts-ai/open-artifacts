import { normalizeEmail } from "@oa/auth-core";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";

const CONTACT = "billing.contact_id";

export const contactIdSql = (email: string) => `coalesce(
  (select value from settings where key = '${CONTACT}'),
  (select id from users where email = ${email} and role = 'owner' and status = 'active'),
  (select min(id) from users where role = 'owner' and status = 'active' having count(*) = 1))`;

export function billingContactId(env: Env) {
  return stmt(env.DB, `select ${contactIdSql("?1")} as id`)
    .bind(normalizeEmail(env.OWNER_EMAIL ?? "") ?? "")
    .first<string | null>("id");
}

/** Capture the original owner by ID before the first promotion, including
 * legacy installs where the owner's sign-in address has since changed. */
export function pinBillingContact(env: Env) {
  return stmt(
    env.DB,
    `insert into settings(key,value) select '${CONTACT}', id from users
    where id = ${contactIdSql("?1")} on conflict(key) do nothing`,
  ).bind(normalizeEmail(env.OWNER_EMAIL ?? "") ?? "");
}
