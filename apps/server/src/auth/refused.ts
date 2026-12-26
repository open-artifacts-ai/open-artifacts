import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { AppEnv } from "../http/middleware.js";
import { b64urlDecode, b64urlEncode } from "../util/crypto.js";
import { utf8Decoder, utf8Encoder } from "../util/text.js";
import { deriveKey } from "./keys.js";

// The account a sign-in just refused (#5958), so the no-access page can say
// which one. It lives only in that browser: a short-lived HttpOnly cookie,
// AES-GCM sealed with its expiry inside, never in a URL or a log.

const TTL_S = 600;

const name = (env: AppEnv["Bindings"]) =>
  env.ENVIRONMENT === "dev" ? "oa_refused" : "__Host-oa_refused";

const attrs = (env: AppEnv["Bindings"]) =>
  env.ENVIRONMENT === "dev"
    ? "HttpOnly; SameSite=Lax; Path=/"
    : "HttpOnly; Secure; SameSite=Lax; Path=/";

const aesKey = async (env: AppEnv["Bindings"]) =>
  crypto.subtle.importKey(
    "raw",
    b64urlDecode(await deriveKey(env, "oa:refused-account")) ??
      new Uint8Array(),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );

export async function refusedCookie(
  env: AppEnv["Bindings"],
  email: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await aesKey(env),
    utf8Encoder.encode(
      JSON.stringify({ e: email, x: Date.now() + TTL_S * 1000 }),
    ),
  );
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv);
  out.set(new Uint8Array(ct), 12);
  return `${name(env)}=${b64urlEncode(out)}; ${attrs(env)}; Max-Age=${TTL_S}`;
}

/** The refused address from this browser's own cookie, or null. */
export async function readRefused(c: Context<AppEnv>): Promise<string | null> {
  const value = getCookie(c, name(c.env));
  if (!value || value.length > 1024) return null;
  const raw = b64urlDecode(value);
  if (!raw || raw.length <= 12) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: raw.slice(0, 12) },
      await aesKey(c.env),
      raw.slice(12),
    );
    const v = JSON.parse(utf8Decoder.decode(pt)) as {
      e?: unknown;
      x?: unknown;
    };
    return typeof v.e === "string" &&
      typeof v.x === "number" &&
      v.x > Date.now()
      ? v.e
      : null;
  } catch {
    return null;
  }
}
