import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  DESKTOP_RELEASE_TAG_RE,
  desktopSigningMarker,
  desktopTagVersion,
  installers,
  nextDesktopReleaseTag,
  parseDesktopRelease,
  parseDesktopSigning,
} from "../../../packages/shared/dist/desktop-release.js";
import { REPO_URL } from "../../../packages/shared/dist/meta.js";
import { resolveDesktopVersion } from "./desktop-version.mjs";
import { mirrorReleaseToR2, r2ConfigFromEnv } from "./r2-mirror.mjs";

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
      ? options.r2Config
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
    await mirrorReleaseToR2({
      tag: releaseTag,
      version,
      sha,
      signing,
      publishedAt: live.published_at ?? new Date().toISOString(),
      files,
      config: r2Config,
      fetchImpl: options.fetchImpl,
    });
  } else if (options.env || options.log) {
    (options.log ?? console.warn)(
      "::notice::Skipping R2 downloads mirror because R2_DOWNLOADS_ACCESS_KEY_ID and R2_DOWNLOADS_SECRET_ACCESS_KEY are not set.",
    );
  }
  return releaseTag;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const target = process.argv[2];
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
