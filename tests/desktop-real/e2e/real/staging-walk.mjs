#!/usr/bin/env node
// The same walk as CI's, against a staging test install (#4270 P02):
// the dev Electron app signs in to a real t-* workspace and writes the same
// surface matrix, with shots.
//
//   OA_DESKTOP_REAL_ORIGIN=https://t-acme.open-artifacts-staging.app \
//   OA_DESKTOP_REAL_EMAIL=walker@acme.example \
//   OA_DESKTOP_REAL_SESSION_FILE=/path/to/session-cookie \
//   node tests/desktop-real/e2e/real/staging-walk.mjs
//
// OA_DESKTOP_REAL_ORIGIN         the install: a bare https origin, and only a
//                                staging test install (t-<name>) is accepted.
// OA_DESKTOP_REAL_EMAIL          a test account of that install. The walk
//                                renames it "Desktop Walk <run>".
// OA_DESKTOP_REAL_SESSION_FILE   a file (mode 0600) holding the value of that
//                                account's __Host-oa_session cookie, or
// OA_DESKTOP_REAL_HOOK_KEY_FILE  a file (mode 0600) holding the install's
//                                test-hook key: the walk asks /__test/session
//                                for a session itself.
// OA_DESKTOP_REAL_OUT            where the matrix and shots go (default
//                                tests/desktop-real/test-results/real-matrix).
//
// Before running: `pnpm --filter "@oa/desktop..." run build` and
// `pnpm --filter @oa/desktop run ensure:electron`. The install needs the
// flags the walk's surfaces sit behind: desktop.app, memory.enabled,
// artifacts.inline_edit, comments.page_chat, and Docs, Slides and Design.
//
// The app runs with a throwaway profile and home folder, the mock keychain and
// no bus; it never reads the real profile. What it publishes on the install
// (six artifacts, comments, asks, one memory) it deletes at the end.
// Every FAIL in the matrix is a finding: tie it to a gap id in
// e2e/real/known-gaps.ts, or file a new one.
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DESKTOP = join(dirname(fileURLToPath(import.meta.url)), "../..");
const HOST = /^t-[a-z0-9-]+\.open-artifacts-staging\.app$/;

function fail(why) {
  console.error(`staging walk: ${why}`);
  process.exit(2);
}

const origin = process.env.OA_DESKTOP_REAL_ORIGIN;
if (!origin) fail("set OA_DESKTOP_REAL_ORIGIN");
let url;
try {
  url = new URL(origin);
} catch {
  fail("OA_DESKTOP_REAL_ORIGIN is not a URL");
}
if (url.protocol !== "https:" || url.origin !== origin)
  fail("OA_DESKTOP_REAL_ORIGIN must be a bare https origin");
if (!HOST.test(url.hostname))
  fail(
    "OA_DESKTOP_REAL_ORIGIN must be a staging test install (t-<name>.open-artifacts-staging.app)",
  );
if (!process.env.OA_DESKTOP_REAL_EMAIL) fail("set OA_DESKTOP_REAL_EMAIL");

const secret =
  process.env.OA_DESKTOP_REAL_SESSION_FILE ??
  process.env.OA_DESKTOP_REAL_HOOK_KEY_FILE;
if (!secret)
  fail("set OA_DESKTOP_REAL_SESSION_FILE or OA_DESKTOP_REAL_HOOK_KEY_FILE");
let mode;
try {
  mode = statSync(secret).mode;
} catch {
  fail("the session or hook key file cannot be read");
}
if ((mode & 0o077) !== 0)
  fail("the session or hook key file must be mode 0600");

const run = spawnSync(
  "pnpm",
  [
    "exec",
    "playwright",
    "test",
    "--config",
    "playwright.real.config.ts",
    ...process.argv.slice(2),
  ],
  {
    cwd: DESKTOP,
    stdio: "inherit",
    env: { ...process.env, OA_DESKTOP_REAL_TARGET: "staging" },
    shell: process.platform === "win32",
  },
);
process.exit(run.status ?? 1);
