// #1500. No fetch fallback, redirects or user-provided destination URLs.
import { keyId, publicFromPkcs8 } from "@oa/auth-core";
import {
  NOTES_PATH,
  REQUESTS_PATH,
  type SharingPayload,
  sharingNonce,
  sharingOrigin,
  signSharing,
} from "@oa/auth-core/sharing";
import { CROSS_INSTANCE_SHARING_FLAG } from "@oa/shared";
import { sharingGate } from "../auth/broker-transport.js";
import { readPlan } from "../billing/plan.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { type FlagUser, flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { OUTSIDE_SHARING_KEY, outsideSharingOn } from "./outside.js";

export const absent = () => new ApiError("not_found", "Not found");
export const unavailable = () =>
  new ApiError("storage_unavailable", "Sharing temporarily unavailable");
export const seconds = () => Math.floor(Date.now() / 1000);

export async function sharingEnabled(
  env: Env,
  user?: FlagUser,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> {
  if (
    env.HOSTED !== "1" ||
    !sharingGate() ||
    !env.BROKER_SIGNING_KEY?.trim() ||
    !sharingOrigin(appOrigin(env))
  )
    return false;
  const flags = await runtimeFlags(
    env,
    user ?? flagUserOf({ kind: "anonymous" }),
    ctx,
    { allowStale: false, only: [CROSS_INSTANCE_SHARING_FLAG] },
  );
  if (!flags[CROSS_INSTANCE_SHARING_FLAG]) return false;
  const plan = await readPlan(env);
  if (plan?.status === "suspended") return false;
  // A delivery capability carries no billing gate. It cannot initialize
  // a Business install's outside-sharing default to true by accident.
  if (!plan && env.TIER === "business") {
    const stored = await stmt(env.DB, "select value from settings where key=?")
      .bind(OUTSIDE_SHARING_KEY)
      .first<{ value: string }>();
    return stored?.value === "true";
  }
  return outsideSharingOn(env);
}

export async function gatePost(
  path:
    | typeof NOTES_PATH
    | typeof REQUESTS_PATH
    | "/xshare/v1/home"
    | "/xshare/v1/confirm-home",
  body: string,
) {
  const gate = sharingGate();
  if (!gate) throw absent();
  try {
    return await gate.fetch(
      new Request(`https://sharing.oa.internal${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      }),
    );
  } catch {
    throw unavailable();
  }
}
export async function signedPost(
  env: Env,
  make: (
    common: Pick<SharingPayload, "v" | "iss" | "iat" | "nonce" | "kid">,
  ) => SharingPayload,
) {
  const key = env.BROKER_SIGNING_KEY?.trim();
  if (!key) throw absent();
  const payload = make({
    v: 1,
    iss: appOrigin(env),
    iat: seconds(),
    nonce: sharingNonce(),
    kid: await keyId(await publicFromPkcs8(key)),
  });
  return gatePost(
    payload.type === "ShareNote" ? NOTES_PATH : REQUESTS_PATH,
    await signSharing(payload, key),
  );
}
export type RemoteRow = {
  id: string;
  uid: string;
  issuer: string;
  grant_id: string;
  recipient: string;
  sender: string | null;
  artifact: string;
  rev: number;
  role: "viewer" | "commenter" | "editor";
  title: string;
  state: "pending" | "accepted" | "hidden" | "revoked";
  updated_s: number;
};

export async function eligible(rows: RemoteRow[]): Promise<boolean[]> {
  if (!rows.length) return [];
  const grants = rows.map(({ grant_id: id, issuer, recipient: email }) => ({
    id,
    issuer,
    email,
  }));
  const res = await gatePost("/xshare/v1/home", JSON.stringify({ grants }));
  if (res.status !== 200) throw unavailable();
  const out = await res.json<{ eligible?: unknown }>();
  if (
    !Array.isArray(out?.eligible) ||
    out.eligible.length !== grants.length ||
    !out.eligible.every((v) => typeof v === "boolean")
  )
    throw unavailable();
  return out.eligible;
}

export async function askOrigin(
  env: Env,
  row: RemoteRow,
  action:
    | { op: "accept" | "read"; version: null; path: null }
    | { op: "file"; version: number; path: string },
) {
  const response = await signedPost(env, (common) => ({
    ...common,
    type: "OnBehalfOf",
    aud: row.issuer,
    subject: row.recipient,
    agent: null,
    grant: row.grant_id,
    rev: row.rev,
    artifact: row.artifact,
    ...action,
  }));
  if (response.status === 404) throw absent();
  if (response.status !== (action.op === "accept" ? 204 : 200))
    throw unavailable();
  return response;
}
