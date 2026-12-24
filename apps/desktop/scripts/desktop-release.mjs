import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  desktopSigningMarker,
  installers,
  parseDesktopRelease,
  parseDesktopSigning,
} from "../../../packages/shared/dist/desktop-release.js";
import { REPO_URL } from "../../../packages/shared/dist/meta.js";
import { resolveDesktopVersion } from "./desktop-version.mjs";

const tag = "desktop-stable";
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

export function verifyRelease(release, files, version, signing) {
  const expected = new Map(files.map((file) => [file.name, file.digest]));
  const assets = release.assets.filter((asset) => expected.has(asset.name));
  if (
    assets.length !== files.length ||
    assets.some(
      (a) =>
        a.state !== "uploaded" || a.digest !== `sha256:${expected.get(a.name)}`,
    ) ||
    parseDesktopRelease({ ...release, assets })?.version !== version ||
    (signing &&
      !isDeepStrictEqual(
        parseDesktopRelease({ ...release, assets })?.signing,
        signing,
      ))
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

export async function publishRelease(
  dir,
  version,
  sha,
  run = gh,
  pause = (ms) => delay(ms),
  signing = { mac: "signed", win: "signed" },
) {
  const notes = releaseNotes(sha, signing);
  const files = await releaseFiles(dir, version, signing);
  const api = "repos/{owner}/{repo}/releases/";
  const idFor = (name) =>
    JSON.parse(run("release", "view", name, "--json", "databaseId")).databaseId;
  const notFound = (error) =>
    /release not found/i.test(error.stderr?.toString() ?? error.message ?? "");
  let previous;
  try {
    previous = idFor(tag);
  } catch (error) {
    if (!notFound(error)) throw error;
  }
  // Upload every asset off-channel. A failed upload leaves stable untouched.
  const runId = process.env.GITHUB_RUN_ID ?? sha;
  const attempt = process.env.GITHUB_RUN_ATTEMPT ?? 1;
  const candidate = `desktop-candidate-${version}-${runId}-${attempt}`;
  run(
    "release",
    "create",
    candidate,
    ...files.map((f) => f.path),
    "--draft",
    "--target",
    sha,
    "--title",
    `Open Artifacts Desktop ${version}`,
    "--notes",
    notes,
  );
  // gh release create prints a URL, and draft tag lookup can lag uploads.
  let id;
  for (let attempt = 0; ; attempt++) {
    try {
      id = idFor(candidate);
      break;
    } catch (error) {
      if (attempt >= 4 || !notFound(error)) throw error;
      await pause(250 * 2 ** attempt);
    }
  }
  const draft = JSON.parse(run("api", api + id));
  if (
    !draft.draft ||
    draft.tag_name !== candidate ||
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
  )
    throw new Error("Incomplete desktop draft");
  // GitHub has no multi-asset swap. Move the old release aside as a
  // recoverable draft, then expose the complete set in one publish request.
  function edit(id, name, draft) {
    run(
      "api",
      "--method",
      "PATCH",
      api + id,
      "-f",
      `tag_name=${name}`,
      "-F",
      `draft=${draft}`,
      ...(draft ? [] : ["-f", "make_latest=false"]),
    );
  }
  if (previous) edit(previous, `desktop-previous-${previous}`, true);
  try {
    edit(id, tag, false);
    const live = JSON.parse(run("api", `${api}tags/${tag}`));
    if (live.id !== id || parseDesktopRelease(live)?.version !== version)
      throw new Error(
        "Published desktop-stable release failed the download check",
      );
    verifyRelease(live, files, version, signing);
  } catch (error) {
    const failures = [error];
    try {
      edit(id, candidate, true);
    } catch (retractionError) {
      failures.push(retractionError);
    }
    if (previous) {
      try {
        edit(previous, tag, false);
      } catch (restoreError) {
        failures.push(restoreError);
      }
    }
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        "Desktop promotion failed and rollback was incomplete",
        { cause: error },
      );
    throw error;
  }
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
    );
  } else {
    checkInstaller(join(releaseDir, target), target, version);
  }
}
