/// <reference types="node" />
// Which workspace the walk runs against (#4270 P02).
//
// local   (default) the real apps/server booted by global-setup.ts on
//         loopback, serving the built dashboard, with artifact content on a
//         second origin. Disposable: a fresh database per run.
// staging a staging test install, named by OA_DESKTOP_REAL_ORIGIN. Only
//         hosts under a staging suffix are accepted, so the walk can never be
//         pointed at a production workspace by mistake.
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import {
  APP,
  CONTENT_HOST,
} from "../../../../apps/dashboard/e2e/real/fixtures.ts";

/** Hosts the staging walk may touch. Test installs are named t-*. */
const STAGING_HOST = /^t-[a-z0-9-]+\.open-artifacts-staging\.app$/;

export interface LocalTarget {
  readonly kind: "local";
  readonly origin: string;
  /** Where artifact content is served: never the workspace origin. */
  readonly contentOrigin: string;
}

export interface StagingTarget {
  readonly kind: "staging";
  readonly origin: string;
  /** A test account under the install's own test domain. */
  readonly email: string;
  /** How the browser leg gets that account's web session. */
  readonly session:
    | { readonly via: "cookie"; readonly file: string }
    | { readonly via: "hook"; readonly keyFile: string };
}

export type Target = LocalTarget | StagingTarget;

const fail = (why: string): never => {
  throw new Error(`desktop real walk: ${why}`);
};

/** A secret, from a file only its owner can read. Never logged. */
export function readSecretFile(file: string, what: string): string {
  const fd = openSync(file, "r");
  try {
    if ((fstatSync(fd).mode & 0o077) !== 0) fail(`${what} must be mode 0600`);
    const value = readFileSync(fd, "utf8").trim();
    return value || fail(`${what} is empty`);
  } finally {
    closeSync(fd);
  }
}

export function stagingOrigin(raw: string | undefined): string {
  if (!raw) return fail("set OA_DESKTOP_REAL_ORIGIN");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail("OA_DESKTOP_REAL_ORIGIN is not a URL");
  }
  if (url.protocol !== "https:" || url.origin !== raw)
    fail("OA_DESKTOP_REAL_ORIGIN must be a bare https origin");
  if (!STAGING_HOST.test(url.hostname))
    fail(
      "OA_DESKTOP_REAL_ORIGIN must be a staging test install (t-<name>.open-artifacts-staging.app)",
    );
  return url.origin;
}

export function resolveTarget(env: NodeJS.ProcessEnv = process.env): Target {
  const mode = env.OA_DESKTOP_REAL_TARGET ?? "local";
  if (mode === "local") {
    return {
      kind: "local",
      origin: APP,
      contentOrigin: `http://${CONTENT_HOST}`,
    };
  }
  if (mode !== "staging")
    return fail("OA_DESKTOP_REAL_TARGET must be local or staging");
  const origin = stagingOrigin(env.OA_DESKTOP_REAL_ORIGIN);
  const email = env.OA_DESKTOP_REAL_EMAIL ?? fail("set OA_DESKTOP_REAL_EMAIL");
  const cookieFile = env.OA_DESKTOP_REAL_SESSION_FILE;
  const keyFile = env.OA_DESKTOP_REAL_HOOK_KEY_FILE;
  if (cookieFile)
    return {
      kind: "staging",
      origin,
      email,
      session: { via: "cookie", file: cookieFile },
    };
  if (keyFile)
    return {
      kind: "staging",
      origin,
      email,
      session: { via: "hook", keyFile },
    };
  return fail(
    "set OA_DESKTOP_REAL_SESSION_FILE (the test account's session cookie value) or OA_DESKTOP_REAL_HOOK_KEY_FILE (the install's test-hook key)",
  );
}
