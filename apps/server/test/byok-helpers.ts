// #5711: people, passkeys and requests for the model key tests.
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { registerBegin, registerFinish } from "../src/services/passkeys.js";
import { getUser } from "../src/services/users.js";
import { fetchAndWait, login } from "./helpers.js";
import { FakeAuthenticator } from "./passkey-helper.js";

export const KEY_1 = "byok-test-encryption-key-one-0123456789";
export const KEY_2 = "byok-test-encryption-key-two-0123456789";

export const byokEnv = (over: Partial<Env> = {}) =>
  ({
    ...(env as object),
    HOSTED: undefined,
    TIER: undefined,
    FLAG_OVERRIDES: "ai.byok=true",
    BYOK_ENCRYPTION_KEY: KEY_1,
    ...over,
  }) as unknown as Env;

export async function person(role: "owner" | "admin" | "member" | "guest") {
  const s = await login(`byok-${role}-${newId().toLowerCase()}@x.com`, role);
  const user = await getUser(env as Env, s.userId);
  if (!user) throw new Error("no user");
  return { cookie: s.cookie, user };
}
export type Person = Awaited<ReturnType<typeof person>>;

const origin = `http://${env.APP_HOST}`;
const rpId = env.APP_HOST.split(":")[0] as string;

/** A passkey past its 24 hour wait. */
export async function passkeyFor(p: Person) {
  const auth = await FakeAuthenticator.create();
  const { options } = await registerBegin(env as Env, p.user, undefined);
  const { id } = await registerFinish(
    env as Env,
    p.user,
    await auth.attest({
      challenge: options.challenge as string,
      origin,
      rpId,
    }),
    "Test key",
    undefined,
  );
  await env.DB.prepare("update passkeys set created_at = ? where id = ?")
    .bind(Date.now() - 48 * 3_600_000, id)
    .run();
  return auth;
}

const app = createApp();
/** What the hosted gateway passes with each request; none unless a test sets it. */
export const gateway: { props?: Record<string, unknown> } = {};
export const call = (
  e: Env,
  method: string,
  path: string,
  auth: { cookie?: string; token?: string },
  body?: unknown,
) =>
  fetchAndWait(
    app,
    new Request(`http://app.localhost${path}`, {
      method,
      headers: {
        "x-oa-request": "1",
        ...(auth.cookie ? { cookie: auth.cookie } : {}),
        ...(auth.token ? { authorization: `Bearer ${auth.token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    e,
    gateway.props,
  );

type Change = Record<string, unknown> & { revision: number };

/** Asks for the passkey prompt for `change` and signs it. */
export async function signed(
  e: Env,
  p: Person,
  auth: FakeAuthenticator,
  action: "save" | "remove",
  change: Change,
) {
  const r = await call(e, "POST", R.aiByokChallenge, p, { action, ...change });
  if (r.status !== 200)
    throw new Error(`challenge: ${r.status} ${await r.text()}`);
  const { options } = (await r.json()) as { options: { challenge: string } };
  return auth.assert({ challenge: options.challenge, origin, rpId });
}

export async function save(
  e: Env,
  p: Person,
  auth: FakeAuthenticator,
  change: Change,
) {
  const assertion = await signed(e, p, auth, "save", change);
  return call(e, "PUT", R.aiByok, p, { ...change, assertion });
}

export async function remove(
  e: Env,
  p: Person,
  auth: FakeAuthenticator,
  revision: number,
) {
  const assertion = await signed(e, p, auth, "remove", { revision });
  return call(e, "DELETE", R.aiByok, p, { revision, assertion });
}

export const clearByok = () =>
  env.DB.batch(
    [
      "delete from ai_byok_credentials",
      "delete from ai_turn_admissions",
      "delete from ai_credit_reservations",
      "delete from audit_events where action like 'ai.byok.%'",
      "delete from counters where key like 'byok:%' or key like 'pk:ch:%'",
    ].map((q) => env.DB.prepare(q)),
  );
