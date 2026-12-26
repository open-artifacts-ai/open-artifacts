#!/usr/bin/env node

// Pure Node (zero external dependencies) release version stamper for
// `apps/desktop-rune/Cargo.toml` and `apps/desktop-rune/Cargo.lock`.
//
// Updates the `open-artifacts-desktop-rune` package version in both files so
// release builds embed the release semver via `env!("CARGO_PKG_VERSION")`
// while remaining compatible with `cargo build --locked`.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  isStableSemver,
  parseVersionFromTag,
} from "./generate-update-feed.mjs";

const PACKAGE_NAME = "open-artifacts-desktop-rune";

/**
 * Replaces the `version = "..."` field inside the `[package]` section of Cargo.toml.
 * Fails closed if the package name or single version line cannot be matched.
 * @param {string} toml
 * @param {string} version
 * @returns {string}
 */
export function stampCargoTomlText(toml, version) {
  if (!isStableSemver(version)) {
    throw new Error(`Invalid stable semver version: ${version}`);
  }
  const lines = toml.split("\n");
  let inPackage = false;
  let sawName = false;
  let replaced = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      inPackage = trimmed === "[package]";
      continue;
    }
    if (!inPackage) {
      continue;
    }
    if (trimmed === `name = "${PACKAGE_NAME}"`) {
      sawName = true;
    } else if (/^version\s*=\s*"[^"]+"$/.test(trimmed)) {
      lines[i] = raw.replace(
        /^(\s*version\s*=\s*)"[^"]+"(\r?)$/,
        `$1"${version}"$2`,
      );
      replaced += 1;
    }
  }

  if (!sawName) {
    throw new Error(`Cargo.toml missing [package] name = "${PACKAGE_NAME}"`);
  }
  if (replaced !== 1) {
    throw new Error(
      `Expected exactly 1 [package] version line in Cargo.toml, found ${replaced}`,
    );
  }
  return lines.join("\n");
}

/**
 * Replaces the `version = "..."` line for `open-artifacts-desktop-rune` in Cargo.lock.
 * Fails closed if the package stanza cannot be matched uniquely.
 * @param {string} lockText
 * @param {string} version
 * @returns {string}
 */
export function stampCargoLockText(lockText, version) {
  if (!isStableSemver(version)) {
    throw new Error(`Invalid stable semver version: ${version}`);
  }
  const re = new RegExp(
    `(\\[\\[package\\]\\]\\r?\\nname = "${PACKAGE_NAME}"\\r?\\nversion = )"[^"]+"`,
    "g",
  );
  let replaced = 0;
  const updated = lockText.replace(re, (_, prefix) => {
    replaced += 1;
    return `${prefix}"${version}"`;
  });
  if (replaced !== 1) {
    throw new Error(
      `Expected exactly 1 [[package]] stanza for ${PACKAGE_NAME} in Cargo.lock, found ${replaced}`,
    );
  }
  return updated;
}

/**
 * Stamps `Cargo.toml` and `Cargo.lock` in `crateDir` with the resolved stable semver.
 * @param {{ version?: string, tag?: string, crateDir: string }} options
 * @returns {{ version: string, cargoTomlPath: string, cargoLockPath: string }}
 */
export function stampCrateVersion({ version, tag, crateDir }) {
  let resolvedVersion = version ?? "";
  if (tag) {
    const tagVersion = parseVersionFromTag(tag);
    if (resolvedVersion && resolvedVersion !== tagVersion) {
      throw new Error(
        `Version '${resolvedVersion}' conflicts with tag '${tag}' (resolved '${tagVersion}')`,
      );
    }
    resolvedVersion = tagVersion;
  }
  if (!isStableSemver(resolvedVersion)) {
    throw new Error(
      `Invalid stable semver version '${resolvedVersion}' (expected X.Y.Z)`,
    );
  }

  const absDir = resolve(crateDir);
  const cargoTomlPath = join(absDir, "Cargo.toml");
  const cargoLockPath = join(absDir, "Cargo.lock");

  const nextToml = stampCargoTomlText(
    readFileSync(cargoTomlPath, "utf8"),
    resolvedVersion,
  );
  const nextLock = stampCargoLockText(
    readFileSync(cargoLockPath, "utf8"),
    resolvedVersion,
  );

  writeFileSync(cargoTomlPath, nextToml, "utf8");
  writeFileSync(cargoLockPath, nextLock, "utf8");

  return {
    version: resolvedVersion,
    cargoTomlPath,
    cargoLockPath,
  };
}

/**
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  const defaultCrateDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const opts = {
    version: "",
    tag: "",
    crateDir: defaultCrateDir,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Option ${arg} requires a value`);
      }
      i += 1;
      return argv[i] ?? "";
    };
    switch (arg) {
      case "--version":
        opts.version = next();
        break;
      case "--tag":
        opts.tag = next();
        break;
      case "--crate-dir":
        opts.crateDir = next();
        break;
      case "-h":
      case "--help":
        console.log(
          [
            "Usage: stamp-version.mjs [options]",
            "  --version <X.Y.Z>      Stable semver version to stamp",
            "  --tag <vX.Y.Z[-rune]>  Release tag used to derive version",
            "  --crate-dir <path>     Path to apps/desktop-rune (default: script parent)",
          ].join("\n"),
        );
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = stampCrateVersion(opts);
    console.log(
      `Stamped ${PACKAGE_NAME} version ${result.version} in Cargo.toml and Cargo.lock`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`error: ${message}`);
    process.exit(1);
  }
}
