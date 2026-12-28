import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants as fsConstants,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { open as openFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  DESKTOP_RELEASE_TAG_RE,
  desktopSigningMarker,
  desktopTagVersion,
  installers,
  isDesktopReleaseTag,
  nextDesktopReleaseTag,
  parseDesktopRelease,
  parseDesktopSigning,
} from "../../../packages/shared/dist/desktop-release.js";
import { REPO_URL } from "../../../packages/shared/dist/meta.js";
import { resolveDesktopVersion } from "./desktop-version.mjs";
import {
  mirrorReleaseToR2,
  r2ConfigFromEnv,
  validateR2Config,
} from "./r2-mirror.mjs";

const releaseDir = join(dirname(fileURLToPath(import.meta.url)), "../release");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Each runner verifies its final bytes after signing/stapling. Repeat on the
// downloaded artifacts before making the first authenticated release write.
export function checkInstaller(dir, id, version) {
  const target = installers.find((item) => item.id === id);
  if (!target || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version))
    throw new Error("Invalid desktop target or version");
  const name = `Open-Artifacts-${version}-${target.suffix}`;
  const files = readdirSync(dir).filter((file) => file.endsWith(target.suffix));
  if (files.length !== 1 || files[0] !== name)
    throw new Error(`Expected exactly one ${name}`);
  const path = join(dir, name);
  const bytes = readFileSync(path);
  const digest = hash(bytes);
  const sidecar = readFileSync(`${path}.sha256`, "utf8");
  if (!bytes.length || sidecar !== `${digest}  ${name}\n`)
    throw new Error(`Invalid checksum for ${name}`);
  return [
    { name, path, digest },
    { name: `${name}.sha256`, path: `${path}.sha256`, digest: hash(sidecar) },
  ];
}

const strictBoolean = (env, key) => {
  if (env[key] !== "true" && env[key] !== "false")
    throw new Error(`${key} must be "true" or "false"`);
  return env[key] === "true";
};

// Signing is declared by the workflow from the credentials it actually used.
// Publishing stays strict by default: an unsigned platform needs the explicit
// ALLOW_UNSIGNED opt-in, and a missing variable fails closed.
export function signingFromEnv(env) {
  const allow = env.ALLOW_UNSIGNED ?? "";
  if (allow !== "" && allow !== "true" && allow !== "false")
    throw new Error('ALLOW_UNSIGNED must be "true" or "false"');
  const signing = {
    mac: strictBoolean(env, "MAC_SIGNED") ? "signed" : "unsigned",
    win: strictBoolean(env, "WIN_SIGNED") ? "signed" : "unsigned",
  };
  if (
    allow !== "true" &&
    (signing.mac === "unsigned" || signing.win === "unsigned")
  )
    throw new Error(
      "Refusing to publish an unsigned desktop installer without ALLOW_UNSIGNED=true",
    );
  return signing;
}

// Human-readable status plus the machine-readable marker the site reads.
export function releaseNotes(sha, signing) {
  const unsigned =
    "unsigned preview (verify the SHA-256 checksum before installing)";
  const line = [
    `macOS: ${signing.mac === "signed" ? "signed and notarized" : unsigned}.`,
    `Windows: ${signing.win === "signed" ? "signed" : unsigned}.`,
  ].join(" ");
  return `Desktop build from ${sha}.\n\n${line}\n\n${desktopSigningMarker(signing)}`;
}

export function verifyRelease(release, files, version, signing, expectedTag) {
  const expected = new Map(files.map((file) => [file.name, file.digest]));
  const assets = release.assets.filter((asset) => expected.has(asset.name));
  const parsed = parseDesktopRelease({ ...release, assets });
  if (
    assets.length !== files.length ||
    assets.some(
      (a) =>
        a.state !== "uploaded" || a.digest !== `sha256:${expected.get(a.name)}`,
    ) ||
    parsed?.version !== version ||
    (expectedTag && parsed?.tag !== expectedTag) ||
    (signing && !isDeepStrictEqual(parsed?.signing, signing))
  )
    throw new Error("Desktop release does not match the verified installers");
}

export async function releaseFiles(
  dir,
  version,
  signing = { mac: "signed", win: "signed" },
) {
  // Reject missing or unknown signing statuses instead of skipping manifests.
  desktopSigningMarker(signing);
  const files = installers.flatMap(({ id }) =>
    checkInstaller(join(dir, id), id, version),
  );
  function add(path, bytes) {
    const name = basename(path);
    files.push({ name, path, digest: hash(bytes) });
  }
  function entry(path, bytes) {
    return {
      url: basename(path),
      size: bytes.length,
      sha512: createHash("sha512").update(bytes).digest("base64"),
    };
  }
  function manifest(name, entries) {
    const path = join(dir, name);
    const bytes = JSON.stringify({
      version,
      files: entries,
      path: entries[0].url,
      sha512: entries[0].sha512,
    });
    writeFileSync(path, bytes);
    add(path, bytes);
  }
  const mac =
    signing.mac === "signed"
      ? ["mac-arm64", "mac-x64"].map((id) => {
          const path = join(dir, id, `Open-Artifacts-${version}-${id}.zip`);
          const bytes = readFileSync(path);
          if (
            !bytes.length ||
            readFileSync(`${path}.sha256`, "utf8") !==
              `${hash(bytes)}  ${basename(path)}\n`
          )
            throw new Error("Invalid ZIP checksum");
          add(path, bytes);
          return entry(path, bytes);
        })
      : null;
  if (signing.win === "signed") {
    const { buildBlockMap } = await import(
      "app-builder-lib/out/targets/blockmap/blockmap.js"
    );
    const setup = files.find((f) => f.name.endsWith(".exe")).path;
    const blockmap = `${setup}.blockmap`;
    await buildBlockMap(setup, "gzip", blockmap);
    add(blockmap, readFileSync(blockmap));
    manifest("latest.yml", [entry(setup, readFileSync(setup))]);
  }
  if (mac) manifest("latest-mac.yml", mac);
  return files;
}

function gh(...args) {
  return execFileSync("gh", args, { encoding: "utf8" });
}

export function resolveReleaseTag(version, run = gh) {
  const out = run(
    "api",
    "--paginate",
    `repos/{owner}/{repo}/git/matching-refs/tags/v${version}-desktop`,
    "--jq",
    ".[].ref",
  );
  const refs = out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const tag = nextDesktopReleaseTag(version, refs);
  if (!DESKTOP_RELEASE_TAG_RE.test(tag) || desktopTagVersion(tag) !== version)
    throw new Error(`Resolved invalid desktop release tag: ${tag}`);
  return tag;
}

export async function publishRelease(
  dir,
  version,
  sha,
  run = gh,
  _pause = (ms) => delay(ms),
  signing = { mac: "signed", win: "signed" },
  options = {},
) {
  const r2Config =
    options.r2Config !== undefined
      ? options.r2Config === null
        ? null
        : validateR2Config(options.r2Config)
      : options.env
        ? r2ConfigFromEnv(options.env)
        : null;
  const notes = releaseNotes(sha, signing);
  const files = await releaseFiles(dir, version, signing);
  const api = "repos/{owner}/{repo}/releases";

  // Pick a fresh immutable vX.Y.Z-desktop[.N] tag. Existing v* tags are never
  // updated, renamed, or deleted.
  const releaseTag = resolveReleaseTag(version, run);

  // Create the draft directly via REST so we capture the exact numeric draft ID
  // (never resolving ambiguously by tag name across stranded drafts). No git
  // tag ref exists while draft=true.
  const created = JSON.parse(
    run(
      "api",
      "--method",
      "POST",
      api,
      "-f",
      `tag_name=${releaseTag}`,
      "-f",
      `target_commitish=${sha}`,
      "-f",
      `name=Open Artifacts Desktop ${version}`,
      "-f",
      `body=${notes}`,
      "-F",
      "draft=true",
      "-F",
      "prerelease=false",
      "-f",
      "make_latest=false",
    ),
  );
  const id = created?.id;
  const uploadBase =
    typeof created?.upload_url === "string"
      ? created.upload_url.replace(/\{.*$/, "")
      : "";
  const uploadPattern = new RegExp(
    `^https://uploads\\.github\\.com/repos/[^/]+/[^/]+/releases/${id}/assets$`,
  );
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    created.draft !== true ||
    created.tag_name !== releaseTag ||
    !uploadPattern.test(uploadBase)
  ) {
    throw new Error("Failed to create verified desktop draft release");
  }

  try {
    for (const file of files) {
      run(
        "api",
        "--method",
        "POST",
        `${uploadBase}?name=${encodeURIComponent(file.name)}`,
        "-H",
        "Content-Type: application/octet-stream",
        "--input",
        file.path,
      );
    }

    const draft = JSON.parse(run("api", `${api}/${id}`));
    if (
      !draft.draft ||
      draft.tag_name !== releaseTag ||
      draft.target_commitish !== sha ||
      draft.assets.length !== files.length ||
      !isDeepStrictEqual(parseDesktopSigning(draft.body), signing) ||
      files.some(
        (file) =>
          !draft.assets.some(
            (asset) =>
              asset.name === file.name &&
              asset.state === "uploaded" &&
              asset.digest === `sha256:${file.digest}`,
          ),
      )
    ) {
      throw new Error("Incomplete desktop draft");
    }
  } catch (error) {
    // Delete the unpublished draft so it cannot strand or collide with a retry.
    // Deleting a draft never touches any git tag ref.
    try {
      run("api", "--method", "DELETE", `${api}/${id}`);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Desktop draft failed and cleanup was incomplete",
        { cause: error },
      );
    }
    throw error;
  }

  // Publish the verified draft in one request, creating the immutable v* tag
  // at `sha` while keeping make_latest=false so server releases remain latest.
  run(
    "api",
    "--method",
    "PATCH",
    `${api}/${id}`,
    "-F",
    "draft=false",
    "-F",
    "prerelease=false",
    "-f",
    "make_latest=false",
  );
  const live = JSON.parse(run("api", `${api}/tags/${releaseTag}`));
  if (
    live.id !== id ||
    live.draft !== false ||
    live.prerelease !== false ||
    live.tag_name !== releaseTag
  )
    throw new Error(
      `Published ${releaseTag} release failed the download check`,
    );
  verifyRelease(live, files, version, signing, releaseTag);
  if (r2Config) {
    const signedWindowsSha256 =
      options.signedWindowsSha256 !== undefined
        ? options.signedWindowsSha256
        : options.env?.SIGNED_WINDOWS_INSTALLER_SHA256;
    try {
      await mirrorReleaseToR2({
        tag: releaseTag,
        version,
        sha,
        signing,
        signedWindowsSha256,
        publishedAt: live.published_at ?? new Date().toISOString(),
        files,
        config: r2Config,
        fetchImpl: options.fetchImpl,
      });
    } catch (r2Error) {
      const detail =
        r2Error instanceof Error ? r2Error.message : String(r2Error);
      throw new Error(
        `GitHub Release ${releaseTag} was published and verified, but the R2 mirror phase failed: ${detail}. Do not re-run --publish (which would mint a duplicate tag); replay only the R2 mirror with: node apps/desktop/scripts/desktop-release.mjs --mirror-r2 ${releaseTag}`,
        { cause: r2Error },
      );
    }
  } else if (options.env || options.log) {
    (options.log ?? console.warn)(
      "::notice::Skipping R2 downloads mirror because R2_DOWNLOADS_ACCESS_KEY_ID and R2_DOWNLOADS_SECRET_ACCESS_KEY are not set.",
    );
  }
  return releaseTag;
}

const MAX_REPLAY_REDIRECTS = 5;
const ALLOWED_REPLAY_CDN_HOSTS = new Set([
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

function hasRawReplayPathTraversal(raw) {
  if (typeof raw !== "string" || !raw || raw.includes("#")) return true;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  const beforeQuery = raw.split("?")[0] ?? "";
  const lower = beforeQuery.toLowerCase();
  return (
    beforeQuery.includes("\\") ||
    beforeQuery.includes("..") ||
    lower.includes("%2e") ||
    lower.includes("%2f") ||
    lower.includes("%5c")
  );
}

function validateReplayDownloadUrl(rawUrl, expectedImmutableUrl) {
  if (hasRawReplayPathTraversal(rawUrl)) {
    throw new Error("Refusing unsafe download URL during R2 replay");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Refusing malformed download URL during R2 replay");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.hash
  ) {
    throw new Error("Refusing disallowed download URL during R2 replay");
  }
  if (ALLOWED_REPLAY_CDN_HOSTS.has(parsed.hostname)) {
    if (parsed.pathname.length <= 1) {
      throw new Error("Refusing empty CDN path during R2 replay");
    }
    return parsed.href;
  }
  if (
    rawUrl !== expectedImmutableUrl ||
    parsed.href !== expectedImmutableUrl ||
    parsed.search
  ) {
    throw new Error("Refusing disallowed redirect host during R2 replay");
  }
  return parsed.href;
}

async function writeAllToHandle(fileHandle, chunk) {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await fileHandle.write(
      chunk,
      offset,
      chunk.byteLength - offset,
    );
    if (bytesWritten <= 0) {
      throw new Error("Short write saving GitHub Release asset");
    }
    offset += bytesWritten;
  }
}

async function downloadVerifiedAssetToFile(
  asset,
  destPath,
  fetchImpl = fetch,
  timeoutMs = 10 * 60 * 1000,
  openFileImpl = openFile,
) {
  const expectedImmutableUrl = asset.browser_download_url;
  let currentUrl = validateReplayDownloadUrl(
    expectedImmutableUrl,
    expectedImmutableUrl,
  );
  let response;
  for (let hop = 0; hop <= MAX_REPLAY_REDIRECTS; hop++) {
    response = await fetchImpl(currentUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const status = response?.status;
    if (
      status === 301 ||
      status === 302 ||
      status === 303 ||
      status === 307 ||
      status === 308
    ) {
      await response?.body?.cancel?.().catch(() => {});
      if (hop === MAX_REPLAY_REDIRECTS) {
        throw new Error(
          `Too many redirects downloading GitHub Release asset ${asset.name}`,
        );
      }
      const location = response?.headers?.get?.("location");
      if (!location || hasRawReplayPathTraversal(location)) {
        throw new Error(
          `Refusing unsafe redirect downloading GitHub Release asset ${asset.name}`,
        );
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).href;
      } catch {
        throw new Error(
          `Refusing invalid redirect downloading GitHub Release asset ${asset.name}`,
        );
      }
      currentUrl = validateReplayDownloadUrl(nextUrl, expectedImmutableUrl);
      continue;
    }
    break;
  }

  if (response?.status !== 200) {
    await response?.body?.cancel?.().catch(() => {});
    throw new Error(
      `Failed to download GitHub Release asset ${asset.name}: HTTP ${response?.status ?? "unknown"}`,
    );
  }

  const sha256 = createHash("sha256");
  let bytesWritten = 0;
  if (response.body) {
    const reader = response.body.getReader();
    let fileHandle = null;
    let failed = false;
    try {
      fileHandle = await openFileImpl(
        destPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600,
      );
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        if (bytesWritten + chunk.byteLength > asset.size) {
          throw new Error(
            `Downloaded GitHub Release asset ${asset.name} exceeded declared size`,
          );
        }
        sha256.update(chunk);
        bytesWritten += chunk.byteLength;
        await writeAllToHandle(fileHandle, chunk);
      }
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      if (fileHandle) {
        await fileHandle.close().catch(() => {});
      }
      if (failed) {
        rmSync(destPath, { force: true });
      }
    }
  } else {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > asset.size) {
      throw new Error(
        `Downloaded GitHub Release asset ${asset.name} exceeded declared size`,
      );
    }
    sha256.update(buf);
    bytesWritten = buf.byteLength;
    const fileHandle = await openFileImpl(
      destPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    try {
      await writeAllToHandle(fileHandle, buf);
    } catch (err) {
      rmSync(destPath, { force: true });
      throw err;
    } finally {
      await fileHandle.close().catch(() => {});
    }
  }
  const expectedDigest = asset.digest.slice("sha256:".length);
  const actualDigest = sha256.digest("hex");
  if (bytesWritten !== asset.size || actualDigest !== expectedDigest) {
    rmSync(destPath, { force: true });
    throw new Error(
      `SHA-256 or size mismatch downloading GitHub Release asset ${asset.name}`,
    );
  }
  return { name: asset.name, path: destPath, digest: actualDigest };
}

/**
 * Replays only the R2 mirror phase for an already-published immutable
 * `vX.Y.Z-desktop[.N]` GitHub Release without minting any new tag or mutating
 * GitHub Releases. Verifies every downloaded asset against GitHub's SHA-256
 * digest and refuses to overwrite mutable R2 feeds with an older tag.
 *
 * @param {string} tag
 * @param {{
 *   run?: typeof gh;
 *   env?: NodeJS.ProcessEnv;
 *   r2Config?: Parameters<typeof validateR2Config>[0];
 *   signedWindowsSha256?: string;
 *   fetchImpl?: typeof fetch;
 *   tmpBaseDir?: string;
 *   openFileImpl?: typeof openFile;
 * }} [options]
 */
export async function mirrorPublishedReleaseToR2(tag, options = {}) {
  if (!isDesktopReleaseTag(tag)) {
    throw new Error(`Invalid desktop release tag: ${String(tag)}`);
  }
  const r2Config =
    options.r2Config !== undefined
      ? validateR2Config(options.r2Config)
      : r2ConfigFromEnv(options.env ?? process.env);
  if (!r2Config) {
    throw new Error(
      "R2 replay requires R2_DOWNLOADS_ACCESS_KEY_ID, R2_DOWNLOADS_SECRET_ACCESS_KEY, and CLOUDFLARE_ACCOUNT_ID",
    );
  }
  const run = options.run ?? gh;
  const fetchImpl = options.fetchImpl ?? fetch;
  let live;
  try {
    live = JSON.parse(run("api", `repos/{owner}/{repo}/releases/tags/${tag}`));
  } catch {
    throw new Error("Invalid JSON response from GitHub release lookup");
  }
  const parsed = parseDesktopRelease(live);
  if (!parsed || parsed.tag !== tag) {
    throw new Error(
      `GitHub Release ${tag} is missing, unpublished, or failed desktop release verification`,
    );
  }
  const signing = {
    mac: parsed.signing.mac,
    win: parsed.signing.win,
  };
  desktopSigningMarker(signing);

  const expectedPrefix = `${REPO_URL}/releases/download/${tag}/`;
  const tempDir = mkdtempSync(
    join(options.tmpBaseDir ?? tmpdir(), "oa-r2-replay-"),
  );
  try {
    const files = [];
    for (const asset of live.assets ?? []) {
      if (
        !asset ||
        typeof asset.name !== "string" ||
        asset.state !== "uploaded" ||
        !Number.isSafeInteger(asset.size) ||
        asset.size <= 0 ||
        typeof asset.digest !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
        asset.browser_download_url !== `${expectedPrefix}${asset.name}` ||
        asset.name.includes("/") ||
        asset.name.includes("\\") ||
        asset.name.includes("..")
      ) {
        throw new Error(
          `GitHub Release ${tag} contains an unverified or malformed asset`,
        );
      }
      const destPath = join(tempDir, asset.name);
      files.push(
        await downloadVerifiedAssetToFile(
          asset,
          destPath,
          fetchImpl,
          undefined,
          options.openFileImpl,
        ),
      );
    }
    const signedWindowsSha256 =
      options.signedWindowsSha256 !== undefined
        ? options.signedWindowsSha256
        : (options.env ?? process.env).SIGNED_WINDOWS_INSTALLER_SHA256;
    const result = await mirrorReleaseToR2({
      tag,
      version: parsed.version,
      sha:
        typeof live.target_commitish === "string"
          ? live.target_commitish
          : undefined,
      signing,
      signedWindowsSha256,
      publishedAt: live.published_at ?? new Date().toISOString(),
      files,
      config: r2Config,
      fetchImpl,
      checkLiveDowngrade: true,
    });
    return { tag, version: parsed.version, ...result };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const target = process.argv[2];
  if (target === "--mirror-r2") {
    const tag = process.argv[3];
    if (!tag || !isDesktopReleaseTag(tag)) {
      throw new Error(
        "Usage: desktop-release.mjs --mirror-r2 <vX.Y.Z-desktop[.N]>",
      );
    }
    await mirrorPublishedReleaseToR2(tag, { env: process.env });
  } else {
    const version = resolveDesktopVersion();
    if (target === "--publish") {
      const { GH_REPO, SOURCE_SHA } = process.env;
      if (
        `https://github.com/${GH_REPO}` !== REPO_URL ||
        !/^[a-f0-9]{40}$/.test(SOURCE_SHA ?? "")
      )
        throw new Error(
          "Expected the desktop release repository and a source commit",
        );
      await publishRelease(
        releaseDir,
        version,
        SOURCE_SHA,
        undefined,
        undefined,
        signingFromEnv(process.env),
        { env: process.env },
      );
    } else {
      checkInstaller(join(releaseDir, target), target, version);
    }
  }
}
