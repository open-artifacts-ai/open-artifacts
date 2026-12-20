// A publish acknowledgement (including a duplicate Rekor entry) says nothing
// about delivery. Run without OIDC on the release SHA. Only the isolated writer
// can use a recovery decision, and it repeats the safety checks before writing.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { ReleaseError } from "../../packages/bus-daemon/src/update/errors.ts";
import {
  fetchRelease,
  tarballUrl,
} from "../../packages/bus-daemon/src/update/fetch.ts";
import {
  compareVersions,
  isVersion,
  PINS,
} from "../../packages/bus-daemon/src/update/pins.ts";
import { verifyRelease } from "../../packages/bus-daemon/src/update/verify.ts";
import {
  type Clock,
  httpError,
  PendingRead,
  readWithRetry,
} from "./provider-read.ts";

// npm recorded v0.568.0 157s after CLI success (#5442) and v0.555.1 308s later
// than its publish command (#5390). The longest observed delay was 309s.
// Only an exact-version 404 gets the longer schedule. The first delay plus
// 350s of nominal backoff leaves room for jitter and reads inside seven minutes.
export const INITIAL_DELAY_MS = 20_000;
export const PROPAGATION_RETRY_MS = [
  1000, 2000, 4000, 8000, 10000, 15000, 20000, 20000, 30000, 30000, 30000,
  60000, 60000, 60000,
] as const;
export const PROPAGATION_WAIT_CAP_MS = 420_000;

const PACKAGE = `${PINS.registry}/${PINS.packageName.replace("/", "%2F")}`;
export type Publication = {
  tag: string;
  sha: string;
  sha256: string;
  sha512: string;
};

type Options = Clock & {
  fetch: typeof fetch;
  // Only the first attempt of the original trusted job can enter recovery.
  recovery?: { reason: string; attempt: string };
};

type RecordOnNpm = {
  name?: string;
  version?: string;
  oaBus?: { commit?: string };
  gitHead?: string;
  dist?: { integrity?: string; tarball?: string };
};

class MissingVersion extends PendingRead {}

// Historical one-time npm staged-publishing stub (2026-11-05); npm permanently
// retains it in `.versions`, while `dist-tags.latest` must stay strict x.y.z (#5158).
const BOOTSTRAP_STUB_VERSION = "0.0.0-stage";

/** Check the whole version list as well as latest. Never backfill or retag. */
function safeToPublish(
  data: {
    name?: string;
    versions?: Record<string, RecordOnNpm>;
    "dist-tags"?: { latest?: string };
  },
  version: string,
): boolean {
  const versions = data?.versions;
  const latest = data?.["dist-tags"]?.latest;
  return (
    data?.name === PINS.packageName &&
    !("errors" in data) &&
    !("error" in data) &&
    !!versions &&
    typeof versions === "object" &&
    !Array.isArray(versions) &&
    isVersion(latest) &&
    versions[latest]?.version === latest &&
    compareVersions(latest, version) < 0 &&
    Object.keys(versions).every(
      (v) =>
        versions[v]?.version === v &&
        (v === BOOTSTRAP_STUB_VERSION ||
          (isVersion(v) && compareVersions(v, version) < 0)),
    )
  );
}

export async function verifyBusPublication(p: Publication, o: Options) {
  const version = p.tag.slice(1);
  if (
    !isVersion(version) ||
    p.tag !== `v${version}` ||
    !/^[a-f0-9]{40}$/.test(p.sha) ||
    !/^[a-f0-9]{64}$/.test(p.sha256) ||
    !/^[a-f0-9]{128}$/.test(p.sha512)
  )
    throw new Error("invalid release identity or digest");
  const integrity = `sha512-${Buffer.from(p.sha512, "hex").toString("base64")}`;
  const exact = `${PACKAGE}/${version}`;
  let attempts = 0;
  let absent = 0;
  const read = (url: string) =>
    readWithRetry(
      async (signal) => {
        if (url === exact) attempts++;
        const res = await o.fetch(url, {
          signal,
          redirect: "error",
          cache: "no-store",
          headers: {
            accept:
              url === exact
                ? "application/json"
                : "application/vnd.npm.install-v1+json",
          },
        });
        if (res.status === 404 && url === exact) {
          absent++;
          await res.body?.cancel();
          throw new MissingVersion(
            `${PINS.packageName}@${version} missing on npm (404). Verify this version or explicitly disposition it.`,
          );
        }
        if (res.status !== 200) throw httpError(res, "npm metadata");
        return res.json();
      },
      o,
      url === exact
        ? {
            retryMs: PROPAGATION_RETRY_MS,
            totalWaitCapMs: PROPAGATION_WAIT_CAP_MS - INITIAL_DELAY_MS,
            match: (e) => e instanceof MissingVersion,
          }
        : undefined,
    );

  await (o.sleep ?? delay)(INITIAL_DELAY_MS);
  let record: RecordOnNpm;
  try {
    record = (await read(exact)) as RecordOnNpm;
  } catch (e) {
    // A missing attestation, a missing tarball or an unreadable version is
    // never evidence of absence. Neither is a bare registry conflict.
    if (
      !(e instanceof MissingVersion) ||
      absent !== PROPAGATION_RETRY_MS.length + 1 ||
      attempts !== absent ||
      o.recovery?.attempt !== "1" ||
      !["rekor", "lost-ack"].includes(o.recovery.reason)
    )
      throw e;
    if (!safeToPublish(await read(PACKAGE), version))
      throw new Error(
        "npm version list conflicts with absence or latest is unsafe",
      );
    return { ...p, integrity, status: "recover" as const };
  }

  if (
    record?.name !== PINS.packageName ||
    "errors" in record ||
    "error" in record ||
    record.version !== version ||
    record.oaBus?.commit !== p.sha ||
    (record.gitHead !== undefined && record.gitHead !== p.sha) ||
    record.dist?.integrity !== integrity ||
    record.dist.tarball !== tarballUrl(version)
  )
    throw new Error("conflicting npm package, source, tarball or integrity");

  // Use the updater's fixed URLs, byte caps and offline Fulcio/Rekor/SLSA
  // checks. No registry-provided URL, assertion or local artifact is trusted.
  const rel = await readWithRetry(async (signal) => {
    // Keep the entire stream inside the deadline. The updater intentionally
    // redacts transport errors, so retain the original retry classification.
    let failure: unknown;
    try {
      return await fetchRelease(version, async (url, init) => {
        try {
          const res = await o.fetch(url, {
            ...init,
            signal,
            cache: "no-store",
          });
          if (res.status !== 200) throw httpError(res, "npm release evidence");
          if (!res.body) throw new Error("missing npm evidence body");
          return res;
        } catch (e) {
          failure = e;
          throw e;
        }
      });
    } catch (e) {
      if (failure) throw failure;
      // Both requests had valid headers, but the body stream broke.
      if (e instanceof ReleaseError && e.code === "fetch_failed")
        throw new PendingRead("interrupted npm evidence download");
      throw e;
    }
  }, o);
  if (
    rel.sha512 !== p.sha512 ||
    createHash("sha256").update(rel.tarball).digest("hex") !== p.sha256
  )
    throw new Error("registry bytes differ from pack-npm");
  const signed = verifyRelease(rel);
  if (
    signed.commit !== p.sha ||
    signed.version !== version ||
    signed.sha512 !== p.sha512
  )
    throw new Error("signed release identity differs from pack-npm");
  return { ...p, integrity, status: "verified" as const };
}

async function main() {
  const e = process.env;
  const p = {
    tag: e.TAG ?? "",
    sha: e.GITHUB_SHA ?? "",
    sha256: e.SHA256 ?? "",
    sha512: e.SHA512 ?? "",
  };
  const planning = process.argv.includes("--plan-recovery");
  if (planning && e.GITHUB_JOB !== "plan-npm-recovery")
    throw new Error(
      "recovery planning is restricted to the read-only planning job",
    );
  if (
    e.GITHUB_STEP_SUMMARY &&
    /^v\d+\.\d+\.\d+$/.test(p.tag) &&
    /^[a-f0-9]{40}$/.test(p.sha) &&
    /^[a-f0-9]{128}$/.test(p.sha512)
  )
    appendFileSync(
      e.GITHUB_STEP_SUMMARY,
      `Expected ${PINS.packageName} ${p.tag} at ${p.sha}, SHA-512 ${p.sha512}.\n`,
    );
  const result = await verifyBusPublication(p, {
    fetch,
    recovery: planning
      ? { reason: e.RECOVERY_REASON ?? "", attempt: e.GITHUB_RUN_ATTEMPT ?? "" }
      : undefined,
  });
  const recover = result.status === "recover";
  const proof = recover
    ? "Absent, eligible for one trusted publish"
    : `Verified Sigstore provenance for ${PINS.workflowPath}@${PINS.ref}`;
  const line = `${PINS.packageName} ${p.tag} · ${p.sha} · ${result.integrity} · ${proof}`;
  console.log(line);
  if (e.GITHUB_STEP_SUMMARY) appendFileSync(e.GITHUB_STEP_SUMMARY, `${line}\n`);
  if (e.GITHUB_OUTPUT) appendFileSync(e.GITHUB_OUTPUT, `recover=${recover}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        "npm delivery unverified. Check the exact release and its pack digests before taking action. A newer deployment does not resolve a missing version.\n",
      );
    process.exitCode = 1;
  });
