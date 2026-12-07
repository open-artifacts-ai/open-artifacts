import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { b64urlDecode, b64urlEncode } from "../util/crypto.js";

/** RFC 8410 Ed25519 PKCS#8 DER prefix for a 32-byte private key seed. */
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04,
  0x22, 0x04, 0x20,
]);

const enc = new TextEncoder();

/** Public-only Ed25519 JWK published at /.well-known/oa-signing.json. */
export interface PublicSigningJwk {
  kty: "OKP";
  crv: "Ed25519";
  kid: string;
  x: string;
  use: "sig";
  alg: "EdDSA";
}

interface RawKeyEntry {
  kid?: unknown;
  kty?: unknown;
  crv?: unknown;
  alg?: unknown;
  x?: unknown;
  d?: unknown;
  pkcs8?: unknown;
  raw?: unknown;
  seed?: unknown;
}

interface RawKeysetConfig {
  activeKid?: unknown;
  keys?: unknown;
}

export interface LoadedSigningKeyset {
  activeKid: string;
  activePrivateKey: CryptoKey;
  publicKeys: PublicSigningJwk[];
}

type SigningKeyEnv = Pick<
  Env,
  "SIGNING_KEYS_JSON" | "ENVIRONMENT" | "SESSION_SECRET"
>;

async function wrapCrypto<T>(
  fn: () => Promise<T>,
  message: string,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError("esigning_unavailable", message);
  }
}

function optionalStringField(
  entry: RawKeyEntry,
  field: "x" | "d" | "pkcs8" | "raw" | "seed",
  kid: string,
): string {
  const val = entry[field];
  if (val === undefined) return "";
  if (typeof val !== "string") {
    throw new ApiError(
      "esigning_unavailable",
      `Signing key ${kid} field ${field} must be a string`,
    );
  }
  return val.trim();
}

async function validatePublicX(x: string, kid: string): Promise<void> {
  const decoded = b64urlDecode(x);
  if (decoded?.byteLength !== 32) {
    throw new ApiError(
      "esigning_unavailable",
      `Signing key ${kid} has invalid Ed25519 public coordinate x`,
    );
  }
  await wrapCrypto(
    () =>
      crypto.subtle.importKey(
        "jwk",
        {
          kty: "OKP",
          crv: "Ed25519",
          x,
        },
        { name: "Ed25519" },
        true,
        ["verify"],
      ),
    `Signing key ${kid} public coordinate x failed Ed25519 validation`,
  );
}

async function derivePublicXFromPrivateKey(
  privateKey: CryptoKey,
  kid: string,
): Promise<string> {
  const exported = await wrapCrypto(
    () => crypto.subtle.exportKey("jwk", privateKey) as Promise<JsonWebKey>,
    `Signing key ${kid} failed to export public coordinate x`,
  );
  if (typeof exported.x !== "string" || !exported.x) {
    throw new ApiError(
      "esigning_unavailable",
      `Signing key ${kid} failed to derive public coordinate x`,
    );
  }
  return exported.x;
}

function decodeFlexibleBase64(input: string): Uint8Array<ArrayBuffer> {
  const cleaned = input
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  if (!cleaned) {
    throw new ApiError(
      "esigning_unavailable",
      "Invalid e-signing key configuration",
    );
  }
  const normalized = cleaned
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const decoded = b64urlDecode(normalized);
  if (!decoded) {
    throw new ApiError(
      "esigning_unavailable",
      "Invalid base64 encoding in e-signing key configuration",
    );
  }
  return decoded;
}

function wrapRawSeedAsPkcs8(seed: Uint8Array): Uint8Array<ArrayBuffer> {
  if (seed.byteLength !== 32) {
    throw new ApiError(
      "esigning_unavailable",
      "Ed25519 seed must be exactly 32 bytes",
    );
  }
  const der = new Uint8Array(ED25519_PKCS8_PREFIX.length + seed.length);
  der.set(ED25519_PKCS8_PREFIX, 0);
  der.set(seed, ED25519_PKCS8_PREFIX.length);
  return der;
}

async function importPrivateAndPublic(
  rawEntry: unknown,
): Promise<{ privateKey?: CryptoKey; publicJwk: PublicSigningJwk }> {
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
    throw new ApiError(
      "esigning_unavailable",
      "Signing key entry must be an object",
    );
  }
  const entry = rawEntry as RawKeyEntry;

  const kid = typeof entry.kid === "string" ? entry.kid.trim() : "";
  if (!kid) {
    throw new ApiError("esigning_unavailable", "Signing key entry missing kid");
  }

  if (entry.kty !== undefined && entry.kty !== "OKP") {
    throw new ApiError(
      "esigning_unavailable",
      `Signing key ${kid} has unsupported kty (expected OKP)`,
    );
  }
  if (entry.crv !== undefined && entry.crv !== "Ed25519") {
    throw new ApiError(
      "esigning_unavailable",
      `Signing key ${kid} has unsupported crv (expected Ed25519)`,
    );
  }
  if (entry.alg !== undefined && entry.alg !== "EdDSA") {
    throw new ApiError(
      "esigning_unavailable",
      `Signing key ${kid} has unsupported alg (expected EdDSA)`,
    );
  }

  const providedX = optionalStringField(entry, "x", kid);
  const dVal = optionalStringField(entry, "d", kid);
  const pkcs8Val = optionalStringField(entry, "pkcs8", kid);
  const rawVal = optionalStringField(entry, "raw", kid);
  const seedVal = optionalStringField(entry, "seed", kid);

  let privateKey: CryptoKey | undefined;
  let derivedX: string | undefined;

  if (dVal) {
    const seedBytes = decodeFlexibleBase64(dVal);
    const der = wrapRawSeedAsPkcs8(seedBytes);
    privateKey = await wrapCrypto(
      () =>
        crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, true, [
          "sign",
        ]),
      `Signing key ${kid} failed to import JWK private key`,
    );
    derivedX = await derivePublicXFromPrivateKey(privateKey, kid);
  } else if (pkcs8Val) {
    const der = decodeFlexibleBase64(pkcs8Val);
    privateKey = await wrapCrypto(
      () =>
        crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, true, [
          "sign",
        ]),
      `Signing key ${kid} failed to import PKCS#8 private key`,
    );
    derivedX = await derivePublicXFromPrivateKey(privateKey, kid);
  } else if (rawVal || seedVal) {
    const seedBytes = decodeFlexibleBase64(rawVal || seedVal);
    const der = wrapRawSeedAsPkcs8(seedBytes);
    privateKey = await wrapCrypto(
      () =>
        crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, true, [
          "sign",
        ]),
      `Signing key ${kid} failed to import raw Ed25519 seed`,
    );
    derivedX = await derivePublicXFromPrivateKey(privateKey, kid);
  }

  let publicX: string;
  if (derivedX !== undefined) {
    if (providedX && derivedX !== providedX) {
      throw new ApiError(
        "esigning_unavailable",
        `Signing key ${kid} public coordinate x does not match private key`,
      );
    }
    publicX = derivedX;
  } else {
    publicX = providedX;
  }

  if (!publicX) {
    throw new ApiError(
      "esigning_unavailable",
      `Signing key ${kid} missing public coordinate x`,
    );
  }

  await validatePublicX(publicX, kid);

  // Strictly construct public-only JWK (never copy private `d` or extra fields).
  const publicJwk: PublicSigningJwk = {
    kty: "OKP",
    crv: "Ed25519",
    kid,
    x: publicX,
    use: "sig",
    alg: "EdDSA",
  };

  return { privateKey, publicJwk };
}

async function loadDevFallbackKeyset(
  env: SigningKeyEnv,
): Promise<LoadedSigningKeyset> {
  const material = `oa:esigning:dev-key:v1:${env.SESSION_SECRET || "dev"}`;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", enc.encode(material)),
  );
  const der = wrapRawSeedAsPkcs8(digest);
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "Ed25519" },
    true,
    ["sign"],
  );
  const exported = (await crypto.subtle.exportKey(
    "jwk",
    privateKey,
  )) as JsonWebKey;
  if (typeof exported.x !== "string" || !exported.x) {
    throw new ApiError(
      "esigning_unavailable",
      "Failed to derive dev signing public key",
    );
  }
  const kid = "dev-ed25519-1";
  return {
    activeKid: kid,
    activePrivateKey: privateKey,
    publicKeys: [
      {
        kty: "OKP",
        crv: "Ed25519",
        kid,
        x: exported.x,
        use: "sig",
        alg: "EdDSA",
      },
    ],
  };
}

/**
 * Load the Ed25519 signing keyset from SIGNING_KEYS_JSON.
 * Falls back to a deterministic dev key ONLY when ENVIRONMENT === "dev".
 * Never falls back in production/staging — throws 503 esigning_unavailable.
 */
export async function loadSigningKeyset(
  env: SigningKeyEnv,
): Promise<LoadedSigningKeyset> {
  const raw = env.SIGNING_KEYS_JSON?.trim();
  if (!raw) {
    if (env.ENVIRONMENT === "dev") {
      return loadDevFallbackKeyset(env);
    }
    throw new ApiError(
      "esigning_unavailable",
      "E-signing keys are not configured",
    );
  }

  let parsed: RawKeysetConfig;
  try {
    parsed = JSON.parse(raw) as RawKeysetConfig;
  } catch {
    throw new ApiError(
      "esigning_unavailable",
      "Invalid SIGNING_KEYS_JSON configuration",
    );
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Array.isArray(parsed.keys) ||
    parsed.keys.length === 0
  ) {
    throw new ApiError(
      "esigning_unavailable",
      "SIGNING_KEYS_JSON must contain a non-empty keys array",
    );
  }

  if (parsed.activeKid !== undefined && typeof parsed.activeKid !== "string") {
    throw new ApiError(
      "esigning_unavailable",
      "SIGNING_KEYS_JSON activeKid must be a string",
    );
  }

  const publicKeys: PublicSigningJwk[] = [];
  const privateByKid = new Map<string, CryptoKey>();
  const seenKids = new Set<string>();

  for (const entry of parsed.keys) {
    const { privateKey, publicJwk } = await importPrivateAndPublic(entry);
    if (seenKids.has(publicJwk.kid)) {
      throw new ApiError(
        "esigning_unavailable",
        `Duplicate signing key kid: ${publicJwk.kid}`,
      );
    }
    seenKids.add(publicJwk.kid);
    publicKeys.push(publicJwk);
    if (privateKey) privateByKid.set(publicJwk.kid, privateKey);
  }

  const activeKid =
    (typeof parsed.activeKid === "string" && parsed.activeKid.trim()) ||
    publicKeys[0]?.kid ||
    "";
  const activePrivateKey = privateByKid.get(activeKid);
  if (!activePrivateKey) {
    throw new ApiError(
      "esigning_unavailable",
      `Active signing key ${activeKid || "(unset)"} has no private key`,
    );
  }

  return { activeKid, activePrivateKey, publicKeys };
}

/** Public JWKS payload served at GET /.well-known/oa-signing.json. */
export async function publicSigningJwks(
  env: SigningKeyEnv,
): Promise<{ keys: PublicSigningJwk[] }> {
  const { publicKeys } = await loadSigningKeyset(env);
  return {
    keys: publicKeys.map((k) => ({
      kty: "OKP",
      crv: "Ed25519",
      kid: k.kid,
      x: k.x,
      use: "sig",
      alg: "EdDSA",
    })),
  };
}

/**
 * Deterministic canonical JSON serialization:
 * recursively sorts object keys lexicographically and omits undefined values.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs = keys.map(
    (k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`,
  );
  return `{${pairs.join(",")}}`;
}

/** Sign a certificate payload object with an already-loaded Ed25519 keyset. */
export async function signCanonicalPayloadWithKeyset(
  keyset: LoadedSigningKeyset,
  payload: unknown,
): Promise<{ canonicalPayload: string; signature: string; kid: string }> {
  const canonicalPayload = canonicalJson(payload);
  const sigBuf = await wrapCrypto(
    () =>
      crypto.subtle.sign(
        { name: "Ed25519" },
        keyset.activePrivateKey,
        enc.encode(canonicalPayload),
      ),
    "Failed to sign e-signing certificate",
  );
  return {
    canonicalPayload,
    signature: b64urlEncode(new Uint8Array(sigBuf)),
    kid: keyset.activeKid,
  };
}

/** Sign a certificate payload object with the active Ed25519 key. */
export async function signCanonicalPayload(
  env: SigningKeyEnv,
  payload: unknown,
): Promise<{ canonicalPayload: string; signature: string; kid: string }> {
  const keyset = await loadSigningKeyset(env);
  return signCanonicalPayloadWithKeyset(keyset, payload);
}

/** Offline verification of a canonical JSON payload + base64url Ed25519 signature against a public JWK. */
export async function verifyCanonicalPayload(
  canonicalPayload: string,
  signatureB64Url: string,
  publicJwk: PublicSigningJwk,
): Promise<boolean> {
  try {
    const pubKey = await crypto.subtle.importKey(
      "jwk",
      {
        kty: "OKP",
        crv: "Ed25519",
        x: publicJwk.x,
      },
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const sigBytes = b64urlDecode(signatureB64Url);
    if (!sigBytes) return false;
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      pubKey,
      sigBytes,
      enc.encode(canonicalPayload),
    );
  } catch {
    return false;
  }
}
