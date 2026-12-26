import { hmacSign, hmacVerify } from "../util/crypto.js";
import { deriveKey } from "./keys.js";

// The token in an invite email's link (#5958): `<userId>.<hmac>`. It names the
// invited row and nothing else, grants nothing (admission is unchanged), and
// only what the row still says is shown: a row that signed in, was removed or
// lapsed no longer reads as a pending invite.

const signed = (userId: string) => `oa:invite\0${userId}`;

export async function signInviteLink(
  env: { SESSION_SECRET: string },
  userId: string,
): Promise<string> {
  const key = await deriveKey(env, "oa:invite-link");
  return `${userId}.${await hmacSign(key, signed(userId))}`;
}

/** The token's user id, or null when it wasn't signed by this install. */
export async function readInviteLink(
  env: { SESSION_SECRET: string },
  token: string,
): Promise<string | null> {
  const m = /^([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9_-]{16,128})$/.exec(token);
  if (!m || !env.SESSION_SECRET) return null;
  const [, userId, sig] = m as unknown as [string, string, string];
  const key = await deriveKey(env, "oa:invite-link");
  return (await hmacVerify(key, signed(userId), sig)) ? userId : null;
}
