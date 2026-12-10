import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as verifySignature,
} from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, relative } from "node:path";
import { normalizeInstanceOrigin } from "@oa/desktop-core";
import { z } from "zod";

export const UPDATE_CHANNELS = ["desktop-canary", "desktop-stable"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

/** Strict SemVer 2.0.0: no leading zeros on numeric core or prerelease parts, no empty prerelease parts. */
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
const SHA512_HEX_RE = /^[a-f0-9]{128}$/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ED25519_SIG_BYTES = 64;
const DEFAULT_MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;

export class UpdateVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateVerificationError";
  }
}

const ManifestSchema = z
  .object({
    channel: z.enum(UPDATE_CHANNELS),
    version: z.string().regex(SEMVER_RE, "Invalid semver version"),
    downloadUrl: z.string().min(1).max(2048),
    sha512: z.string().regex(SHA512_HEX_RE, "Expected 128-hex-char SHA-512"),
    releaseNotes: z.array(z.string().max(500)).max(50).optional(),
    signature: z
      .string()
      .min(1)
      .max(256)
      .regex(BASE64_RE, "Expected base64 Ed25519 signature"),
  })
  .strict();

export interface UnsignedUpdateManifest {
  readonly channel: string;
  readonly version: string;
  readonly downloadUrl: string;
  readonly sha512: string;
  readonly releaseNotes?: readonly string[];
}

export interface VerifiedUpdateManifest {
  readonly channel: UpdateChannel;
  readonly version: string;
  readonly downloadUrl: string;
  readonly sha512: string;
  readonly releaseNotes: readonly string[];
}

export interface VerifyUpdateManifestOptions {
  currentVersion: string;
  expectedChannel: UpdateChannel;
  allowedReleaseOrigins: readonly string[];
  manifestPublicKeyPem: string;
}

export interface VerifyDownloadedArtifactOptions {
  stagingDir: string;
  verifyCodeSignature: (verifiedFilePath: string) => boolean;
  maxBytes?: number;
  platform?: NodeJS.Platform;
}

/**
 * Produces the deterministic canonical JSON payload covered by an update manifest's
 * Ed25519 signature.
 */
export function canonicalManifestPayload(
  manifest: UnsignedUpdateManifest,
): string {
  return JSON.stringify({
    channel: manifest.channel,
    version: manifest.version,
    downloadUrl: manifest.downloadUrl,
    sha512: manifest.sha512.toLowerCase(),
    releaseNotes: manifest.releaseNotes ?? [],
  });
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

const NUMERIC_IDENT_RE = /^(?:0|[1-9]\d*)$/;

function parseSemver(raw: string): ParsedSemver {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) throw new UpdateVerificationError(`Invalid semver: ${raw}`);
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    throw new UpdateVerificationError(`Semver integer overflow: ${raw}`);
  }
  const prerelease = m[4] ?? null;
  if (prerelease !== null) {
    for (const part of prerelease.split(".")) {
      if (NUMERIC_IDENT_RE.test(part) && !Number.isSafeInteger(Number(part))) {
        throw new UpdateVerificationError(
          `Semver prerelease integer overflow: ${raw}`,
        );
      }
    }
  }
  return { major, minor, patch, prerelease };
}

function comparePrerelease(a: string, b: string): number {
  const partsA = a.split(".");
  const partsB = b.split(".");
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const idA = partsA[i];
    const idB = partsB[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    const numA = NUMERIC_IDENT_RE.test(idA);
    const numB = NUMERIC_IDENT_RE.test(idB);
    if (numA && numB) return Number(idA) - Number(idB);
    if (numA) return -1;
    if (numB) return 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
}

/** Returns > 0 if `a > b`, 0 if equal, < 0 if `a < b` (SemVer 2.0.0 §11.4). */
function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

/**
 * Validates an auto-update release manifest against strict schema, channel, HTTPS release
 * origin allowlist, and monotonic semver upgrade rules (rejecting downgrades and replays).
 */
export function verifyUpdateManifest(
  raw: unknown,
  opts: VerifyUpdateManifestOptions,
): VerifiedUpdateManifest {
  const parsed = ManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new UpdateVerificationError(
      `Invalid update manifest: ${parsed.error.issues[0]?.message ?? "schema error"}`,
    );
  }
  const data = parsed.data;

  // Verify detached Ed25519 signature over canonical manifest payload before trusting any field.
  const sigBuf = Buffer.from(data.signature, "base64");
  if (sigBuf.length !== ED25519_SIG_BYTES) {
    throw new UpdateVerificationError("Invalid Ed25519 signature length");
  }
  let validSig = false;
  try {
    const pubKey = createPublicKey(opts.manifestPublicKeyPem);
    const payload = Buffer.from(canonicalManifestPayload(data), "utf8");
    validSig = verifySignature(null, payload, pubKey, sigBuf);
  } catch {
    throw new UpdateVerificationError(
      "Failed to verify update manifest Ed25519 signature",
    );
  }
  if (!validSig) {
    throw new UpdateVerificationError(
      "Update manifest Ed25519 signature invalid",
    );
  }

  if (data.channel !== opts.expectedChannel) {
    throw new UpdateVerificationError(
      `Update channel mismatch: expected ${opts.expectedChannel}, got ${data.channel}`,
    );
  }

  const current = parseSemver(opts.currentVersion);
  const candidate = parseSemver(data.version);
  if (compareSemver(candidate, current) <= 0) {
    throw new UpdateVerificationError(
      `Refusing non-upgrade version ${data.version} (current ${opts.currentVersion})`,
    );
  }

  const allowedOrigins = new Set<string>();
  for (const origin of opts.allowedReleaseOrigins) {
    allowedOrigins.add(normalizeInstanceOrigin(origin));
  }

  let parsedDownload: URL;
  try {
    parsedDownload = new URL(data.downloadUrl);
  } catch {
    throw new UpdateVerificationError("Invalid downloadUrl");
  }
  if (parsedDownload.protocol !== "https:") {
    throw new UpdateVerificationError("Update downloadUrl must use https:");
  }

  let downloadOrigin: string;
  try {
    downloadOrigin = normalizeInstanceOrigin(data.downloadUrl);
  } catch (err) {
    throw new UpdateVerificationError(
      err instanceof Error ? err.message : "Invalid downloadUrl",
    );
  }
  if (!allowedOrigins.has(downloadOrigin)) {
    throw new UpdateVerificationError(
      `Disallowed update download origin: ${downloadOrigin}`,
    );
  }

  return {
    channel: data.channel,
    version: data.version,
    downloadUrl: new URL(data.downloadUrl).href,
    sha512: data.sha512.toLowerCase(),
    releaseNotes: data.releaseNotes ?? [],
  };
}

/**
 * Streams a downloaded update package from an owner-only staging directory via
 * `O_NOFOLLOW | O_NONBLOCK`, verifies containment, regular-file identity (`dev/ino`,
 * `nlink <= 1`), size cap, constant-time SHA-512, and OS code-signature verification.
 */
export function verifyDownloadedArtifactSha512(
  filePath: string,
  expectedSha512Hex: string,
  opts: VerifyDownloadedArtifactOptions,
): { ok: true; sha512: string; sizeBytes: number } {
  if (!SHA512_HEX_RE.test(expectedSha512Hex)) {
    throw new UpdateVerificationError("Invalid expected SHA-512 digest");
  }
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const platform = opts.platform ?? process.platform;

  let stagingStat: ReturnType<typeof lstatSync>;
  try {
    stagingStat = lstatSync(opts.stagingDir);
  } catch (err) {
    throw new UpdateVerificationError(
      `Invalid stagingDir: ${err instanceof Error ? err.message : "stat failed"}`,
    );
  }
  if (stagingStat.isSymbolicLink() || !stagingStat.isDirectory()) {
    throw new UpdateVerificationError(
      `Staging directory must be a non-symlink directory: ${opts.stagingDir}`,
    );
  }
  if (platform !== "win32") {
    if ((stagingStat.mode & 0o077) !== 0) {
      throw new UpdateVerificationError(
        `Staging directory must not be group/world accessible: ${opts.stagingDir}`,
      );
    }
    if (
      typeof process.getuid === "function" &&
      stagingStat.uid !== process.getuid()
    ) {
      throw new UpdateVerificationError(
        `Staging directory must be owned by the current user: ${opts.stagingDir}`,
      );
    }
  }
  const realStagingDir = realpathSync.native(opts.stagingDir);

  let expectedStat: ReturnType<typeof lstatSync>;
  try {
    expectedStat = lstatSync(filePath);
  } catch (err) {
    throw new UpdateVerificationError(
      `Update artifact not accessible: ${err instanceof Error ? err.message : "stat failed"}`,
    );
  }
  if (expectedStat.isSymbolicLink()) {
    throw new UpdateVerificationError(
      `Refusing symlink update artifact: ${filePath}`,
    );
  }
  if (!expectedStat.isFile()) {
    throw new UpdateVerificationError(
      `Update artifact is not a regular file: ${filePath}`,
    );
  }
  if (expectedStat.nlink > 1) {
    throw new UpdateVerificationError(
      `Refusing hard-linked update artifact: ${filePath}`,
    );
  }

  const realFilePath = realpathSync.native(filePath);
  const rel = relative(realStagingDir, realFilePath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new UpdateVerificationError(
      `Update artifact must reside strictly inside stagingDir: ${filePath}`,
    );
  }

  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(realFilePath, flags);
  } catch (err) {
    throw new UpdateVerificationError(
      `Failed to open update artifact: ${err instanceof Error ? err.message : "open error"}`,
    );
  }

  try {
    const st = fstatSync(fd);
    const afterLstat = lstatSync(realFilePath);
    if (
      !st.isFile() ||
      st.nlink > 1 ||
      st.dev !== expectedStat.dev ||
      st.ino !== expectedStat.ino ||
      afterLstat.isSymbolicLink() ||
      !afterLstat.isFile() ||
      afterLstat.birthtimeMs !== st.birthtimeMs ||
      afterLstat.size !== st.size
    ) {
      throw new UpdateVerificationError(
        `Update artifact identity changed during verification: ${filePath}`,
      );
    }
    if (st.size > maxBytes) {
      throw new UpdateVerificationError(
        `Update artifact (${st.size} bytes) exceeds limit (${maxBytes} bytes)`,
      );
    }

    const hash = createHash("sha512");
    const buf = Buffer.allocUnsafe(64 * 1024);
    let totalRead = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      totalRead += n;
      if (totalRead > maxBytes) {
        throw new UpdateVerificationError(
          `Update artifact grew past size limit (${maxBytes} bytes)`,
        );
      }
      hash.update(buf.subarray(0, n));
    }

    const actualBuf = hash.digest();
    const expectedBuf = Buffer.from(expectedSha512Hex.toLowerCase(), "hex");
    if (
      actualBuf.length !== expectedBuf.length ||
      !timingSafeEqual(actualBuf, expectedBuf)
    ) {
      throw new UpdateVerificationError("Update artifact SHA-512 mismatch");
    }

    let sigValid = false;
    try {
      sigValid = opts.verifyCodeSignature(realFilePath);
    } catch (err) {
      if (err instanceof UpdateVerificationError) throw err;
      throw new UpdateVerificationError(
        `Update artifact OS code signature verification threw: ${err instanceof Error ? err.message : "signature error"}`,
      );
    }
    if (!sigValid) {
      throw new UpdateVerificationError(
        "Update artifact OS code signature verification failed",
      );
    }

    return {
      ok: true,
      sha512: actualBuf.toString("hex"),
      sizeBytes: totalRead,
    };
  } finally {
    closeSync(fd);
  }
}
