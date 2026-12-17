import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  installers,
  parseDesktopRelease,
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

export function verifyRelease(release, files, version) {
  const expected = new Map(files.map((file) => [file.name, file.digest]));
  const assets = release.assets.filter((asset) => expected.has(asset.name));
  if (
    assets.length !== files.length ||
    assets.some(
      (a) =>
        a.state !== "uploaded" || a.digest !== `sha256:${expected.get(a.name)}`,
    ) ||
    parseDesktopRelease({ ...release, assets })?.version !== version
  )
    throw new Error("Desktop release does not match the verified installers");

  // The download parser rejects mixed versions. Only prune older managed
  // installers and their sidecars, and only after checking the new uploads.
  return release.assets
    .map((a) => a.name)
    .filter((name) => {
      const match = /^Open-Artifacts-\d+\.\d+\.\d+-(.+)$/.exec(name);
      return (
        match &&
        !expected.has(name) &&
        installers.some(
          ({ suffix }) =>
            match[1] === suffix || match[1] === `${suffix}.sha256`,
        )
      );
    });
}

function gh(...args) {
  return execFileSync("gh", args, { encoding: "utf8" });
}

export function publishRelease(dir, version, sha, run = gh) {
  const files = installers.flatMap(({ id }) =>
    checkInstaller(join(dir, id), id, version),
  );
  const paths = files.map(({ path }) => path);
  const title = `Open Artifacts Desktop ${version}`;
  const metadata = [
    "--title",
    title,
    "--notes",
    `Desktop build from ${sha}.`,
    "--latest=false",
  ];
  let exists = false;
  try {
    run("release", "view", tag, "--json", "tagName");
    exists = true;
  } catch (error) {
    if (!/release not found/i.test(error.stderr?.toString() ?? "")) throw error;
  }
  if (exists) {
    run("release", "upload", tag, ...paths, "--clobber");
    run(
      "release",
      "edit",
      tag,
      "--draft=false",
      "--prerelease=false",
      ...metadata,
    );
  } else {
    run("release", "create", tag, ...paths, "--target", sha, ...metadata);
  }

  const readRelease = () =>
    JSON.parse(run("api", `repos/{owner}/{repo}/releases/tags/${tag}`));
  const obsolete = verifyRelease(readRelease(), files, version);
  for (const name of obsolete)
    run("release", "delete-asset", tag, name, "--yes");
  const release = readRelease();
  if (
    parseDesktopRelease(release)?.version !== version ||
    verifyRelease(release, files, version).length
  )
    throw new Error(
      "Published desktop-stable release failed the download check",
    );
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
    publishRelease(releaseDir, version, SOURCE_SHA);
  } else {
    checkInstaller(join(releaseDir, target), target, version);
  }
}
