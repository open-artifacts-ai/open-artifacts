import { hmacSign, hmacVerify } from "../util/crypto.js";
import { deriveKey } from "./keys.js";

// The token in an invite email's link (#5958): `<userId>.<invitedAt>.<hmac>`.
// It binds the link to one specific invite issuance (`invitedAt`), grants
// nothing (admission is unchanged), and only what the row still says is shown:
// a row that signed in, was removed, was re-invited (new `invitedAt`), or
// passed the expired disclosure window no longer resolves.

const signed = (userId: string, invitedAt: number) =>
  `oa:invite\0${userId}\0${invitedAt}`;

export async function signInviteLink(
  env: { SESSION_SECRET: string },
  userId: string,
  invitedAt: number,
): Promise<string> {
  const key = await deriveKey(env, "oa:invite-link");
  return `${userId}.${invitedAt}.${await hmacSign(key, signed(userId, invitedAt))}`;
}

/** The token's `{ userId, invitedAt }`, or null when invalid or unsigned by this install. */
export async function readInviteLink(
  env: { SESSION_SECRET: string },
  token: string,
): Promise<{ userId: string; invitedAt: number } | null> {
  const m = /^([A-Za-z0-9_-]{1,64})\.(\d{1,16})\.([A-Za-z0-9_-]{16,128})$/.exec(
    token,
  );
  if (!m || !env.SESSION_SECRET) return null;
  const [, userId, rawInvitedAt, sig] = m as unknown as [
    string,
    string,
    string,
    string,
  ];
  const invitedAt = Number(rawInvitedAt);
  if (!Number.isSafeInteger(invitedAt) || invitedAt <= 0) return null;
  const key = await deriveKey(env, "oa:invite-link");
  return (await hmacVerify(key, signed(userId, invitedAt), sig))
    ? { userId, invitedAt }
    : null;
}
