/** Inter-instance sharing v1. Neither dispatch identity nor email authority
 * comes from this codec. The caller must bind both to the current request. */
import { parseDomains } from "./domains.js";
import {
  keyId,
  publicFromPkcs8,
  signTranscript,
  verifyTranscript,
} from "./ed25519.js";
import { normalizeEmail } from "./email.js";

export const NOTES_PATH = "/xshare/v1/notes";
export const REQUESTS_PATH = "/xshare/v1/requests";
export const SHARING_MAX_BYTES = 8192;
const SKEW = 60;
const encoder = new TextEncoder();
const id = /^[1-9A-HJ-NP-Za-km-z]{16}$/;

type Common = {
  v: 1;
  iss: string;
  aud: string;
  kid: string;
  iat: number;
  nonce: string;
  grant: string;
  rev: number;
  artifact: string;
};

export type ShareNote = Common & {
  type: "ShareNote";
  sender: string;
  title: string;
} & (
    | { event: "grant"; role: "viewer" | "commenter" | "editor" }
    | { event: "revoke"; role: null; title: "" }
  );

export type OnBehalfOf = Common & {
  type: "OnBehalfOf";
  subject: string;
  agent: null;
} & (
    | { op: "accept" | "read"; version: null; path: null }
    | { op: "file"; version: number; path: string }
  );

export type SharingPayload = ShareNote | OnBehalfOf;

/** Times are Unix seconds. Resolve only configured/trusted peers. Key
 * lookup must enforce revocation even for historical issuance times.
 * home returns false for a definitive mismatch, throws on outage. */
export interface VouchProvider {
  key(issuer: string, kid: string, now: number): Promise<string | null>;
  home(issuer: string, address: string, now: number): Promise<boolean>;
}
export type SharingVerification = {
  path: string;
  audience: string;
  issuer: string;
  now: number;
  vouch: VouchProvider;
  /** Insert atomically if absent, never overwrite. Keep through expires. */
  claim(issuer: string, nonce: string, expires: number): Promise<boolean>;
};

const base64url = (binary: string) =>
  btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function sharingNonce(): string {
  return base64url(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))),
  );
}

function encoded(s: unknown, bytes: number): s is string {
  if (
    typeof s !== "string" ||
    s.length !== Math.ceil((bytes * 4) / 3) ||
    !/^[A-Za-z0-9_-]+$/.test(s)
  )
    return false;
  return base64url(atob(s.replace(/-/g, "+").replace(/_/g, "/"))) === s;
}

function domain(d: string): boolean {
  return parseDomains(d).domains[0] === d && !d.endsWith("-");
}

/** Syntactic check only. PlatformVouch uses registered install origins.
 * Public transport also needs DNS resolution and address pinning. */
export function sharingOrigin(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !value.startsWith("https://") ||
    value.length > 261
  )
    return false;
  const host = value.slice(8);
  if (
    !domain(host) ||
    /\.(?:localhost|local|internal|lan|home|arpa|onion|invalid)$/.test(host)
  )
    return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}
function address(value: unknown): value is string {
  return (
    typeof value === "string" &&
    normalizeEmail(value) === value &&
    domain(value.slice(value.indexOf("@") + 1))
  );
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function filePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 512 &&
    value
      .split("/")
      .every(
        (part) =>
          part !== "." && part !== ".." && /^[A-Za-z0-9._-]+$/.test(part),
      )
  );
}

/** Project onto the fixed field order. No nested data in v1. */
function canonical(input: unknown): SharingPayload | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const p = input as Record<string, unknown>;
  const { v, type, iss, aud, kid, iat, nonce, grant, rev, artifact } = p;
  if (
    v !== 1 ||
    !sharingOrigin(iss) ||
    typeof aud !== "string" ||
    !encoded(kid, 12) ||
    !positive(iat) ||
    iat > Number.MAX_SAFE_INTEGER - 2 * SKEW ||
    !encoded(nonce, 16) ||
    typeof grant !== "string" ||
    !id.test(grant) ||
    !positive(rev) ||
    typeof artifact !== "string" ||
    !id.test(artifact)
  )
    return null;
  const common = {
    v,
    type,
    iss,
    aud,
    kid,
    iat,
    nonce,
    grant,
    rev,
    artifact,
  } as const;
  if (type === "ShareNote" && address(aud)) {
    const { sender, event, role, title } = p;
    if (
      !address(sender) ||
      typeof title !== "string" ||
      encoder.encode(title).length > 512 ||
      /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(title)
    )
      return null;
    if (
      event === "grant" &&
      (role === "viewer" || role === "commenter" || role === "editor")
    )
      return { ...common, type, sender, event, role, title };
    if (event === "revoke" && role === null && title === "")
      return { ...common, type, sender, event, role, title };
  }
  if (type === "OnBehalfOf" && sharingOrigin(aud) && iss !== aud) {
    const { subject, op, version, path, agent } = p;
    if (!address(subject) || agent !== null) return null;
    if ((op === "read" || op === "accept") && version === null && path === null)
      return { ...common, type, subject, op, version, path, agent };
    if (op === "file" && positive(version) && filePath(path))
      return { ...common, type, subject, op, version, path, agent };
  }
  return null;
}

function route(p: SharingPayload) {
  return p.type === "ShareNote" ? NOTES_PATH : REQUESTS_PATH;
}

function transcript(p: SharingPayload): string {
  return ["oa-xshare-v1", "POST", route(p), JSON.stringify(p)].join("\n");
}

export async function signSharing(
  input: SharingPayload,
  pkcs8: string,
): Promise<string> {
  const payload = canonical(input);
  if (
    !payload ||
    Object.keys(input).length !== Object.keys(payload).length ||
    !Object.keys(payload).every((k) => Object.hasOwn(input, k)) ||
    (await keyId(await publicFromPkcs8(pkcs8))) !== payload.kid
  )
    throw new Error("Invalid sharing payload or key");
  const sig = await signTranscript(pkcs8, transcript(payload));
  return JSON.stringify({ payload, sig });
}

function decode(
  body: string | Uint8Array,
): { payload: SharingPayload; sig: string } | null {
  if (body.length > SHARING_MAX_BYTES) return null;
  try {
    // Preserve a BOM so the canonical comparison rejects it.
    const raw =
      typeof body === "string"
        ? body
        : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            body,
          );
    if (encoder.encode(raw).length > SHARING_MAX_BYTES) return null;
    const parsed = JSON.parse(raw);
    const payload = canonical(parsed.payload);
    const sig = parsed.sig;
    // Reject duplicate/unknown fields, noncanonical numbers and escapes.
    if (
      !payload ||
      !encoded(sig, 64) ||
      JSON.stringify({ payload, sig }) !== raw
    )
      return null;
    return { payload, sig };
  } catch {
    return null;
  }
}

/** Untrusted routing hints only. Never authorize or fetch a URL from this. */
export function parseSharing(body: string | Uint8Array): SharingPayload | null {
  return decode(body)?.payload ?? null;
}

/** Authenticate before replay storage. A false verifiedHome is possible
 * only for a note: redact its sender and force Pending in that case. */
export async function verifySharing(
  body: string | Uint8Array,
  opts: SharingVerification,
): Promise<{ payload: SharingPayload; verifiedHome: boolean } | null> {
  const message = decode(body);
  if (!message) return null;
  const { payload: p, sig } = message;
  const { now, vouch } = opts;
  if (
    !positive(now) ||
    Math.abs(now - p.iat) > SKEW ||
    route(p) !== opts.path ||
    p.iss !== opts.issuer ||
    p.aud !== opts.audience
  )
    return null;
  try {
    const x = await vouch.key(p.iss, p.kid, now);
    if (
      !encoded(x, 32) ||
      (await keyId(x)) !== p.kid ||
      !(await verifyTranscript(x, transcript(p), sig)) ||
      (p.iat !== now && (await vouch.key(p.iss, p.kid, p.iat)) !== x)
    )
      return null;
    const verifiedHome = await vouch.home(
      p.iss,
      p.type === "ShareNote" ? p.sender : p.subject,
      now,
    );
    if (
      typeof verifiedHome !== "boolean" ||
      (!verifiedHome && p.type !== "ShareNote")
    )
      return null;
    if ((await opts.claim(p.iss, p.nonce, p.iat + 2 * SKEW)) !== true)
      return null;
    return { payload: p, verifiedHome };
  } catch {
    return null;
  }
}
