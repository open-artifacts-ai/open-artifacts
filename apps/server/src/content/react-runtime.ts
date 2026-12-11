// #4263: the first-party React runtime at /_oa/react-v1/ (packages/react-runtime).
// Served from ASSETS on the content host and on custom-domain sites, only while
// the artifacts.react_runtime flag is on; off, every path is a plain 404.
import { REACT_RUNTIME_FLAG } from "@oa/shared";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";

export const REACT_RUNTIME_PREFIX = "/_oa/react-v1/";
const ASSET_ORIGIN = "https://assets.invalid";
const IMMUTABLE = "public, max-age=31536000, immutable";
/**
 * boot.js keeps one fixed URL (pages reference it by name), so a fix to v1
 * must reach pages that already cached it: a short cache, not immutable. Every
 * hashed chunk it loads is immutable.
 */
const ENTRY_CACHE = "public, max-age=300, must-revalidate";
const FILE = /^[A-Za-z0-9._-]+$/;

type Ctx = Pick<ExecutionContext, "waitUntil">;

/** Per ASSETS binding: the file list from react-v1/manifest.json (fixed per deploy). */
const manifests = new WeakMap<object, Promise<Set<string>>>();

async function files(env: Env): Promise<Set<string>> {
  const assets = env.ASSETS;
  if (!assets) return new Set();
  let hit = manifests.get(assets);
  if (!hit) {
    hit = (async () => {
      const r = await assets.fetch(
        new Request(
          new URL(`${REACT_RUNTIME_PREFIX}manifest.json`, ASSET_ORIGIN),
        ),
      );
      if (!r.ok) {
        await r.body?.cancel().catch(() => {});
        return new Set<string>();
      }
      try {
        const j = (await r.json()) as { files?: unknown };
        return new Set(
          Array.isArray(j.files)
            ? j.files.filter((f): f is string => typeof f === "string")
            : [],
        );
      } catch {
        return new Set<string>(); // SPA fallback (index.html): not deployed.
      }
    })();
    manifests.set(assets, hit);
    hit.then((s) => {
      if (s.size === 0) manifests.delete(assets);
    });
  }
  return hit;
}

export const isReactRuntimePath = (pathname: string): boolean =>
  pathname.startsWith(REACT_RUNTIME_PREFIX);

async function enabled(env: Env, ctx?: Ctx): Promise<boolean> {
  const f = await runtimeFlags(
    env,
    { id: "anon", role: "guest", email: "" },
    ctx,
  );
  return f[REACT_RUNTIME_FLAG] === true;
}

/**
 * The file at `pathname` (under /_oa/react-v1/), or null for a 404: flag off,
 * an unknown name, or a missing asset. `extra` adds the host's own headers.
 */
export async function serveReactRuntime(
  env: Env,
  pathname: string,
  ctx?: Ctx,
  extra?: Headers,
): Promise<Response | null> {
  if (!isReactRuntimePath(pathname)) return null;
  const name = pathname.slice(REACT_RUNTIME_PREFIX.length);
  if (!FILE.test(name)) return null;
  if (!(await enabled(env, ctx))) return null;
  if (name !== "manifest.json" && !(await files(env)).has(name)) return null;
  const r = await env.ASSETS.fetch(
    new Request(new URL(`${REACT_RUNTIME_PREFIX}${name}`, ASSET_ORIGIN)),
  );
  if (!r.ok) {
    await r.body?.cancel().catch(() => {});
    return null;
  }
  const headers = new Headers(extra);
  headers.set("Cache-Control", name === "boot.js" ? ENTRY_CACHE : IMMUTABLE);
  for (const h of ["ETag", "Content-Length"]) {
    const v = r.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set(
    "Content-Type",
    name.endsWith(".js")
      ? "text/javascript; charset=utf-8"
      : name.endsWith(".css")
        ? "text/css; charset=utf-8"
        : "application/json; charset=utf-8",
  );
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(r.body, { headers });
}
