import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { b64urlDecode, b64urlEncode, sha256Hex } from "../util/crypto.js";

/** RFC 8410 Ed25519 PKCS#8 DER prefix for a 32-byte private key seed. */
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04,
  0x22, 0x04, 0x20,
]);

/** Fixed HKDF-SHA256 domain salt and info label for derived Ed25519 e-signing keys. */
const ESIGNING_HKDF_SALT = "open-artifacts/hkdf/v1";
const ESIGNING_HKDF_INFO = "oa:esigning:ed25519:v1";

const enc = new TextEncoder();

/** Per-D1-binding isolate-local map of verified `kid -> x` persisted in `signing_public_keys`. */
let persistedPublicKeysByDb = new WeakMap<D1Database, Map<string, string>>();
const MAX_PERSISTED_CACHE_SIZE = 1024;

/** Legacy pre-0082 deterministic dev signing key ID kept verifiable in dev JWKS. */
const LEGACY_DEV_SIGNING_KID = "dev-ed25519-1";
const SIGNING_KEY_CONFLICT_MESSAGE =
  "Signing key kid conflicts with previously persisted public key";

/** Reset isolate-local persisted public-key cache (for tests that truncate D1). */
export function resetPersistedSigningKeyCache(db?: D1Database): void {
  if (db) {
    persistedPublicKeysByDb.delete(db);
  } else {
    persistedPublicKeysByDb = new WeakMap<D1Database, Map<string, string>>();
  }
}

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

export type SigningKeyEnv = Partial<
  Pick<
    Env,
    | "SIGNING_KEYS_JSON"
    | "ENVIRONMENT"
    | "CONTENT_SIGNING_KEY"
    | "SESSION_SECRET"
    | "DB"
  >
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

function toPublicSigningJwk(kid: string, x: string): PublicSigningJwk {
  return {
    kty: "OKP",
    crv: "Ed25519",
    kid,
    x,
    use: "sig",
    alg: "EdDSA",
  };
}

function resolveDerivedBaseSecret(env: SigningKeyEnv): string {
  const contentSecret =
    typeof env.CONTENT_SIGNING_KEY === "string" &&
    env.CONTENT_SIGNING_KEY.trim().length > 0
      ? env.CONTENT_SIGNING_KEY
      : "";
  if (contentSecret) return contentSecret;
  const sessionSecret =
    typeof env.SESSION_SECRET === "string" &&
    env.SESSION_SECRET.trim().length > 0
      ? env.SESSION_SECRET
      : "";
  if (sessionSecret) return sessionSecret;
  throw new ApiError(
    "esigning_unavailable",
    "E-signing keys are not configured",
  );
}

/**
 * Derive a deterministic 32-byte Ed25519 keypair via WebCrypto HKDF-SHA256
 * from the instance secret (CONTENT_SIGNING_KEY, falling back to SESSION_SECRET).
 * Produces a deterministic kid from SHA-256(x) so secret rotations always mint a distinct kid.
 */
async function deriveSigningKeyset(
  env: SigningKeyEnv,
): Promise<LoadedSigningKeyset> {
  const baseSecret = resolveDerivedBaseSecret(env);
  let seed: Uint8Array<ArrayBuffer> | undefined;
  let der: Uint8Array<ArrayBuffer> | undefined;
  try {
    seed = await wrapCrypto(async () => {
      const ikm = await crypto.subtle.importKey(
        "raw",
        enc.encode(baseSecret),
        "HKDF",
        false,
        ["deriveBits"],
      );
      return new Uint8Array(
        await crypto.subtle.deriveBits(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: enc.encode(ESIGNING_HKDF_SALT),
            info: enc.encode(ESIGNING_HKDF_INFO),
          },
          ikm,
          256,
        ),
      );
    }, "Failed to derive e-signing Ed25519 seed");

    const pkcs8 = wrapRawSeedAsPkcs8(seed);
    der = pkcs8;
    const probeKey = await wrapCrypto(
      () =>
        crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, [
          "sign",
        ]),
      "Failed to import derived e-signing key",
    );
    const publicX = await derivePublicXFromPrivateKey(probeKey, "derived");
    const activePrivateKey = await wrapCrypto(
      () =>
        crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, [
          "sign",
        ]),
      "Failed to import derived e-signing private key",
    );
    const xHashHex = await sha256Hex(publicX);
    const kid = `oa-ed25519-${xHashHex.slice(0, 16)}`;
    return {
      activeKid: kid,
      activePrivateKey,
      publicKeys: [toPublicSigningJwk(kid, publicX)],
    };
  } finally {
    seed?.fill(0);
    der?.fill(0);
  }
}

/**
 * Derive the public-only JWK for the pre-0082 deterministic dev signing key
 * (`dev-ed25519-1`) so certificates signed before migration 0082 remain
 * verifiable against /.well-known/oa-signing.json in dev environments.
 */
async function deriveLegacyDevPublicJwk(
  env: SigningKeyEnv,
): Promise<PublicSigningJwk> {
  const material = `oa:esigning:dev-key:v1:${env.SESSION_SECRET || "dev"}`;
  let seed: Uint8Array<ArrayBuffer> | undefined;
  let der: Uint8Array<ArrayBuffer> | undefined;
  try {
    seed = new Uint8Array(
      await wrapCrypto(
        () => crypto.subtle.digest("SHA-256", enc.encode(material)),
        "Failed to derive legacy dev e-signing public key",
      ),
    );
    const pkcs8 = wrapRawSeedAsPkcs8(seed);
    der = pkcs8;
    const probeKey = await wrapCrypto(
      () =>
        crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, [
          "sign",
        ]),
      "Failed to import legacy dev e-signing key",
    );
    const publicX = await derivePublicXFromPrivateKey(
      probeKey,
      LEGACY_DEV_SIGNING_KID,
    );
    return toPublicSigningJwk(LEGACY_DEV_SIGNING_KID, publicX);
  } finally {
    seed?.fill(0);
    der?.fill(0);
  }
}

async function verifyPersistedPublicKeysMatch(
  db: D1Database,
  keysToCheck: readonly PublicSigningJwk[],
): Promise<void> {
  if (keysToCheck.length === 0) return;
  if (keysToCheck.length === 1) {
    const only = keysToCheck[0];
    if (!only) return;
    const existing = await db
      .prepare("SELECT x FROM signing_public_keys WHERE kid = ?1")
      .bind(only.kid)
      .first<{ x: string }>();
    if (!existing || existing.x !== only.x) {
      throw new ApiError("esigning_unavailable", SIGNING_KEY_CONFLICT_MESSAGE);
    }
    return;
  }
  const existingResults = await db.batch<{ x: string }>(
    keysToCheck.map((jwk) =>
      db
        .prepare("SELECT x FROM signing_public_keys WHERE kid = ?1")
        .bind(jwk.kid),
    ),
  );
  for (let i = 0; i < keysToCheck.length; i++) {
    const jwk = keysToCheck[i];
    const existing = existingResults[i]?.results?.[0];
    if (!jwk || !existing || existing.x !== jwk.x) {
      throw new ApiError("esigning_unavailable", SIGNING_KEY_CONFLICT_MESSAGE);
    }
  }
}

async function persistPublicSigningKeys(
  db: D1Database | undefined,
  publicKeys: readonly PublicSigningJwk[],
): Promise<void> {
  if (!db || publicKeys.length === 0) return;

  let dbCache = persistedPublicKeysByDb.get(db);
  if (!dbCache) {
    dbCache = new Map<string, string>();
    persistedPublicKeysByDb.set(db, dbCache);
  }

  const pending: PublicSigningJwk[] = [];
  for (const jwk of publicKeys) {
    const cachedX = dbCache.get(jwk.kid);
    if (cachedX !== undefined) {
      if (cachedX !== jwk.x) {
        throw new ApiError(
          "esigning_unavailable",
          SIGNING_KEY_CONFLICT_MESSAGE,
        );
      }
      continue;
    }
    pending.push(jwk);
  }
  if (pending.length === 0) return;

  const now = Date.now();
  await wrapCrypto(async () => {
    if (pending.length === 1) {
      const only = pending[0];
      if (!only) return;
      const res = await db
        .prepare(
          "INSERT OR IGNORE INTO signing_public_keys (kid, x, created_at) VALUES (?1, ?2, ?3)",
        )
        .bind(only.kid, only.x, now)
        .run();
      if ((res?.meta?.changes ?? 0) === 0) {
        await verifyPersistedPublicKeysMatch(db, [only]);
      }
    } else {
      const existingResults = await db.batch<{ x: string }>(
        pending.map((jwk) =>
          db
            .prepare("SELECT x FROM signing_public_keys WHERE kid = ?1")
            .bind(jwk.kid),
        ),
      );
      const toInsert: PublicSigningJwk[] = [];
      for (let i = 0; i < pending.length; i++) {
        const jwk = pending[i];
        if (!jwk) continue;
        const existing = existingResults[i]?.results?.[0];
        if (existing) {
          if (existing.x !== jwk.x) {
            throw new ApiError(
              "esigning_unavailable",
              SIGNING_KEY_CONFLICT_MESSAGE,
            );
          }
        } else {
          toInsert.push(jwk);
        }
      }
      if (toInsert.length > 0) {
        const results = await db.batch(
          toInsert.map((jwk) =>
            db
              .prepare(
                "INSERT OR IGNORE INTO signing_public_keys (kid, x, created_at) VALUES (?1, ?2, ?3)",
              )
              .bind(jwk.kid, jwk.x, now),
          ),
        );
        const raced: PublicSigningJwk[] = [];
        for (let i = 0; i < toInsert.length; i++) {
          const jwk = toInsert[i];
          if (jwk && (results[i]?.meta?.changes ?? 0) === 0) {
            raced.push(jwk);
          }
        }
        if (raced.length > 0) {
          await verifyPersistedPublicKeysMatch(db, raced);
        }
      }
    }
  }, "Failed to persist e-signing public key");

  if (dbCache.size + pending.length > MAX_PERSISTED_CACHE_SIZE) {
    dbCache.clear();
  }
  for (const jwk of pending) {
    dbCache.set(jwk.kid, jwk.x);
  }
}

/**
 * Load the Ed25519 signing keyset.
 * Precedence:
 * 1. Explicit SIGNING_KEYS_JSON (highest-precedence override).
 * 2. Deterministic Ed25519 key derived via HKDF-SHA256 from CONTENT_SIGNING_KEY,
 *    falling back to SESSION_SECRET only when CONTENT_SIGNING_KEY is unset.
 * Fails closed with 503 esigning_unavailable when all key sources are missing or invalid.
 * Persists active public JWK metadata (kid, x) into D1 signing_public_keys when DB is bound.
 */
export async function loadSigningKeyset(
  env: SigningKeyEnv,
): Promise<LoadedSigningKeyset> {
  const raw = env.SIGNING_KEYS_JSON?.trim();
  if (!raw) {
    const derived = await deriveSigningKeyset(env);
    await persistPublicSigningKeys(env.DB, derived.publicKeys);
    return derived;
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

  await persistPublicSigningKeys(env.DB, publicKeys);
  return { activeKid, activePrivateKey, publicKeys };
}

/**
 * Public JWKS payload served at GET /.well-known/oa-signing.json.
 * Returns the active key(s) plus all historical public JWKs persisted in D1
 * `signing_public_keys`, deduped by `kid` and strictly limited to public OKP/Ed25519 fields.
 */
export async function publicSigningJwks(
  env: SigningKeyEnv,
): Promise<{ keys: PublicSigningJwk[] }> {
  const { publicKeys } = await loadSigningKeyset(env);
  const seenKids = new Set<string>();
  const activeXByKid = new Map<string, string>();
  const keys: PublicSigningJwk[] = [];

  for (const k of publicKeys) {
    if (seenKids.has(k.kid)) continue;
    seenKids.add(k.kid);
    activeXByKid.set(k.kid, k.x);
    keys.push(toPublicSigningJwk(k.kid, k.x));
  }

  const db = env.DB;
  if (db) {
    const rows = await wrapCrypto(
      async () =>
        (
          await db
            .prepare(
              "SELECT kid, x FROM signing_public_keys ORDER BY created_at ASC, kid ASC",
            )
            .all<{ kid: string; x: string }>()
        ).results,
      "Failed to load historical e-signing public keys",
    );
    for (const row of rows ?? []) {
      const kid = typeof row.kid === "string" ? row.kid.trim() : "";
      const x = typeof row.x === "string" ? row.x.trim() : "";
      if (!kid || !x) continue;
      const activeX = activeXByKid.get(kid);
      if (activeX !== undefined) {
        if (activeX !== x) {
          throw new ApiError(
            "esigning_unavailable",
            SIGNING_KEY_CONFLICT_MESSAGE,
          );
        }
        continue;
      }
      if (seenKids.has(kid)) continue;
      if (b64urlDecode(x)?.byteLength !== 32) continue;
      seenKids.add(kid);
      keys.push(toPublicSigningJwk(kid, x));
    }
  }

  if (env.ENVIRONMENT === "dev" && !seenKids.has(LEGACY_DEV_SIGNING_KID)) {
    const legacyDevJwk = await deriveLegacyDevPublicJwk(env);
    seenKids.add(legacyDevJwk.kid);
    keys.push(legacyDevJwk);
  }

  return { keys };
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
