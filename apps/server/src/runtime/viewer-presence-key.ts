// The opaque per-artifact key a viewer shows under on the presence roster.

import { deriveKey } from "../auth/keys.js";
import type { Env } from "../env.js";
import { hmacSign } from "../util/crypto.js";

/**
 * First 16 base64url characters of HMAC(artifact id + NUL + identity) under
 * the `oa:viewer-presence` key. Per artifact, so it cannot link a viewer
 * across artifacts, and it reveals no user id, cookie or token.
 * `identity` uses `u:` for a user, `p:` for an anonymous session, `b:` for
 * an owner's verified bus identity and `a:` for an unlinked connection.
 */
export async function viewerPresenceKey(
  env: Pick<Env, "SESSION_SECRET">,
  artifactId: string,
  identity: string,
): Promise<string> {
  const mac = await hmacSign(
    await deriveKey(env, "oa:viewer-presence"),
    `${artifactId}\0${identity}`,
  );
  return mac.slice(0, 16);
}
