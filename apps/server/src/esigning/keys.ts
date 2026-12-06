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
  kid: string;
  kty?: string;
  crv?: string;
  x?: string;
  d?: string;
  pkcs8?: string;
  raw?: string;
  seed?: string;
}

interface RawKeysetConfig {
  activeKid?: string;
  keys: RawKeyEntry[];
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
  entry: RawKeyEntry,
): Promise<{ privateKey?: CryptoKey; publicJwk: PublicSigningJwk }> {
  const kid = typeof entry.kid === "string" ? entry.kid.trim() : "";
  if (!kid) {
    throw new ApiError("esigning_unavailable", "Signing key entry missing kid");
  }

  let privateKey: CryptoKey | undefined;
  let publicX = typeof entry.x === "string" ? entry.x.trim() : "";

  if (typeof entry.d === "string" && entry.d.trim()) {
    if (!publicX) {
      throw new ApiError(
        "esigning_unavailable",
        `Signing key ${kid} JWK requires public coordinate x`,
      );
    }
    privateKey = await crypto.subtle.importKey(
      "jwk",
      {
        kty: "OKP",
        crv: "Ed25519",
        x: publicX,
        d: entry.d.trim(),
      },
      { name: "Ed25519" },
      false,
      ["sign"],
    );
  } else if (typeof entry.pkcs8 === "string" && entry.pkcs8.trim()) {
    const der = decodeFlexibleBase64(entry.pkcs8);
    privateKey = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "Ed25519" },
      true,
      ["sign"],
    );
    if (!publicX) {
      const exported = (await crypto.subtle.exportKey(
        "jwk",
        privateKey,
      )) as JsonWebKey;
      publicX = typeof exported.x === "string" ? exported.x : "";
    }
  } else if (
    (typeof entry.raw === "string" && entry.raw.trim()) ||
    (typeof entry.seed === "string" && entry.seed.trim())
  ) {
    const seedBytes = decodeFlexibleBase64(
      (entry.raw ?? entry.seed ?? "").trim(),
    );
    const der = wrapRawSeedAsPkcs8(seedBytes);
    privateKey = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "Ed25519" },
      true,
      ["sign"],
    );
    if (!publicX) {
      const exported = (await crypto.subtle.exportKey(
        "jwk",
        privateKey,
      )) as JsonWebKey;
      publicX = typeof exported.x === "string" ? exported.x : "";
    }
  }

  if (!publicX) {
    throw new ApiError(
      "esigning_unavailable",
      `Signing key ${kid} missing public coordinate x`,
    );
  }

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
    !Array.isArray(parsed.keys) ||
    parsed.keys.length === 0
  ) {
    throw new ApiError(
      "esigning_unavailable",
      "SIGNING_KEYS_JSON must contain a non-empty keys array",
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

/** Sign a certificate payload object with the active Ed25519 key. */
export async function signCanonicalPayload(
  env: SigningKeyEnv,
  payload: unknown,
): Promise<{ canonicalPayload: string; signature: string; kid: string }> {
  const keyset = await loadSigningKeyset(env);
  const canonicalPayload = canonicalJson(payload);
  const sigBuf = await crypto.subtle.sign(
    { name: "Ed25519" },
    keyset.activePrivateKey,
    enc.encode(canonicalPayload),
  );
  return {
    canonicalPayload,
    signature: b64urlEncode(new Uint8Array(sigBuf)),
    kid: keyset.activeKid,
  };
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
