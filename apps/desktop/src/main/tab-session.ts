import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { DesktopTabSummary } from "./tab-manager.ts";

const MAX_TABS = 64;
// Persist navigable workspace routes only. Never retain sign-in redirects,
// temporary presenter sessions, content capabilities, or document titles.
export function restorable(raw: unknown, origin: string) {
  if (
    typeof raw !== "string" ||
    raw.length > 4096 ||
    raw.trim() !== raw ||
    raw.includes("\\") ||
    raw.includes("@")
  )
    return;
  const url = URL.parse(raw);
  if (
    !url ||
    !/^https?:$/.test(url.protocol) ||
    url.origin !== origin ||
    url.username ||
    url.password ||
    !raw.startsWith(`${origin}/`)
  )
    return;
  if (
    raw.split(/[?#]/, 1)[0] !== origin + url.pathname ||
    url.pathname.startsWith("//") ||
    !/^\/(?:(?:a|f|folders)\/[A-Za-z0-9_-]+(?:\/v\/[1-9]\d*|\/full)?|inbox|library|search|archived|settings|agents|starred|recent|shared)?\/?$/.test(
      url.pathname,
    )
  )
    return;
  const clean = new URL(url.pathname, origin);
  for (const key of ["thread", "panel", "tab", "view", "scope"]) {
    const value = url.searchParams.get(key);
    if (value && /^[\w-]{1,128}$/.test(value))
      clean.searchParams.set(key, value);
  }
  return clean.href;
}

import { join } from "node:path";

const SAFE_INSTANCE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Returns an isolated saved-tab file path strictly scoped to an instance ID (#4283).
 */
export function instanceTabSessionPath(
  baseDir: string,
  instanceId: string,
): string {
  if (!SAFE_INSTANCE_ID_RE.test(instanceId)) {
    throw new Error("Invalid instanceId for tab session path");
  }
  return join(baseDir, "instances", instanceId, "tabs.json");
}

export function tabSession(path: string) {
  const identity = (token: Buffer) =>
    createHash("sha256").update(token).digest("hex");
  return {
    save(
      origin: string,
      token: Buffer,
      tabs: DesktopTabSummary[],
      activeId: string,
    ) {
      const urls: string[] = [];
      let active = 0;
      for (const tab of tabs) {
        if (tab.zone !== "server") continue;
        const url =
          restorable(tab.url, origin) ??
          (tab.pinned ? `${origin}/` : undefined);
        if (!url) continue;
        if (tab.id === activeId) active = urls.length;
        urls.push(url);
        if (urls.length === MAX_TABS) break;
      }
      const tmp = `${path}.${randomUUID()}`;
      try {
        writeFileSync(
          tmp,
          JSON.stringify({ origin, session: identity(token), urls, active }),
          { flag: "wx", mode: 0o600 },
        );
        renameSync(tmp, path);
      } catch {
        try {
          unlinkSync(tmp);
        } catch {
          /* Read-only profile. */
        }
      }
    },
    read(origin: string, token: Buffer) {
      try {
        const data = JSON.parse(readFileSync(path, "utf8"));
        if (
          data.origin !== origin ||
          data.session !== identity(token) ||
          !Array.isArray(data.urls) ||
          data.urls.length > MAX_TABS
        )
          return;
        const urls: string[] = [];
        let active = 0;
        for (const [i, raw] of data.urls.entries()) {
          const url =
            restorable(raw, origin) ?? (i === 0 ? `${origin}/` : undefined);
          if (!url) continue;
          if (i === data.active) active = urls.length;
          urls.push(url);
        }
        return { urls, active };
      } catch {
        return;
      }
    },
    clear() {
      try {
        unlinkSync(path);
      } catch {
        /* A different sign-in cannot reuse this file. */
      }
    },
  };
}
