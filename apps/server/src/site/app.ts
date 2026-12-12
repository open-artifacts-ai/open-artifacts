// #3313: custom-domain site requests (see `isSiteHost` in index.ts).
//
// Every request is a live D1 read of the site row and the artifact's state, so
// a removed site, or an artifact made private or deleted, stops serving at
// once (Cache-Control: public, max-age=0, must-revalidate on what it serves;
// no-store on 404 and errors). Mode 1 serves one multi-file HTML artifact.
// Mode 2 (the hub) is site/hub.ts.
import { publicServableRaw } from "../auth/authz.js";
import {
  isReactRuntimePath,
  serveReactRuntime,
} from "../content/react-runtime.js";
import type { Env } from "../env.js";
import { type Site, siteByHost } from "../services/sites.js";
import { ARTIFACT_SANDBOX_CSP, IMAGE_CSP, siteHeaders } from "./csp.js";
import { serveHub } from "./hub.js";

/** A site with robotsIndex off tells crawlers so on the response itself. */
const withRobots = (headers: Headers, site: Site): Headers => {
  if (!site.robotsIndex) headers.set("X-Robots-Tag", "noindex, nofollow");
  return headers;
};

type ManifestEntry = {
  path: string;
  key: string;
  size: number;
  contentType: string;
};

type Version = {
  entry: string;
  files: Map<string, ManifestEntry>;
};

const notFound = (): Response =>
  new Response("Not found", {
    status: 404,
    headers: { "Cache-Control": "no-store", "Content-Type": "text/plain" },
  });

/** The artifact's live state and current version, or null when it may not serve. */
async function liveVersion(env: Env, id: string): Promise<Version | null> {
  const row = await env.DB.prepare(
    `select a.format, a.native_design nativeDesign, v.entry, v.manifest
     from artifacts a join versions v
       on v.version = a.current_version and v.artifact_id = a.id
     where a.id = ?1 and ${publicServableRaw("a")}`,
  )
    .bind(id)
    .first<{
      format: string;
      nativeDesign: number;
      entry: string | null;
      manifest: string | null;
    }>();
  if (
    !row ||
    row.format !== "html" ||
    row.nativeDesign === 1 ||
    row.entry === null ||
    row.manifest === null
  )
    return null;
  const entries = JSON.parse(row.manifest) as ManifestEntry[];
  return { entry: row.entry, files: new Map(entries.map((e) => [e.path, e])) };
}

/** The file a request path means, a redirect to try, or neither. */
const resolvePath = (
  files: Map<string, ManifestEntry>,
  entry: string,
  pathname: string,
): { file: ManifestEntry } | { redirect: string } | null => {
  const path = pathname.replace(/^\/+/, "");
  if (path === "") {
    const index = files.get("index.html") ?? files.get(entry);
    return index ? { file: index } : null;
  }
  const exact = files.get(path);
  if (exact) return { file: exact };
  // /about -> about/index.html: the folder form, redirecting first so
  // relative links resolve under /about/.
  const dirIndex = files.get(`${path.replace(/\/$/, "")}/index.html`);
  if (dirIndex)
    return path.endsWith("/") ? { file: dirIndex } : { redirect: `/${path}/` };
  // /about/ -> about.html (the clean form, when the artifact has both).
  const html = files.get(`${path.replace(/\/$/, "")}.html`);
  if (html) return { file: html };
  return null;
};

const isImage = (type: string): boolean => /^image\//.test(type);

/** One `bytes=` range over `size`, or null when the header is absent or unusable. */
const parseRange = (
  header: string | null,
  size: number,
): { offset: number; length: number } | "unsatisfiable" | null => {
  if (header === null) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, a, b] = m;
  if (a === "" && b === "") return null;
  if (a === "") {
    const n = Number(b);
    if (n === 0) return "unsatisfiable";
    return { offset: Math.max(0, size - n), length: Math.min(n, size) };
  }
  const offset = Number(a);
  if (offset >= size) return "unsatisfiable";
  const end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  if (end < offset) return "unsatisfiable";
  return { offset, length: end - offset + 1 };
};

/** One file from R2, with the headers a site serves it under. */
async function serveFile(
  env: Env,
  req: Request,
  file: ManifestEntry,
  site: Site,
): Promise<Response> {
  const headers: Headers = new Headers({
    "Content-Type": file.contentType,
    // Revalidated every time: an edit or a takedown takes effect at once.
    "Cache-Control": "public, max-age=0, must-revalidate",
    "Accept-Ranges": "bytes",
  });
  const image = isImage(file.contentType);
  if (/^text\/html/.test(file.contentType))
    headers.set("Content-Security-Policy", ARTIFACT_SANDBOX_CSP);
  else if (image) headers.set("Content-Security-Policy", IMAGE_CSP);
  const wanted = parseRange(req.headers.get("range"), file.size);
  if (wanted === "unsatisfiable") {
    headers.set("Content-Range", `bytes */${file.size}`);
    headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 416, headers: siteHeaders(headers) });
  }
  // page-read-ok: public bytes of a version liveVersion just read under publicServableRaw
  const obj = await env.FILES.get(
    file.key,
    wanted ? { range: wanted } : undefined,
  );
  if (!obj) return notFound();
  if (wanted)
    headers.set(
      "Content-Range",
      `bytes ${wanted.offset}-${wanted.offset + wanted.length - 1}/${file.size}`,
    );
  const out = withRobots(siteHeaders(headers), site);
  if (req.method === "HEAD")
    return new Response(null, { status: wanted ? 206 : 200, headers: out });
  return new Response(obj.body, { status: wanted ? 206 : 200, headers: out });
}

/** The generated robots.txt: allow, or deny, per the site's robotsIndex. */
export const robotsBody = (site: Pick<Site, "robotsIndex">): string =>
  site.robotsIndex
    ? "User-agent: *\nAllow: /\n"
    : "User-agent: *\nDisallow: /\n";

/** `/robots.txt` for a mode-1 site: the artifact's own, or one from robotsIndex. */
async function robots(
  env: Env,
  req: Request,
  site: Site,
  version: Version,
): Promise<Response> {
  const own = version.files.get("robots.txt");
  if (own) return serveFile(env, req, own, site);
  const body = robotsBody(site);
  return new Response(body, {
    status: 200,
    headers: siteHeaders({
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=0, must-revalidate",
    }),
  });
}

async function serveSingle(
  env: Env,
  req: Request,
  site: Site,
  url: URL,
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD")
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
    });
  const version = await liveVersion(env, site.artifactId);
  if (!version) return notFound();
  if (url.pathname === "/robots.txt") return robots(env, req, site, version);

  const hit = resolvePath(version.files, version.entry, url.pathname);
  if (hit && "redirect" in hit)
    return new Response(null, {
      status: 308,
      headers: { Location: hit.redirect, "Cache-Control": "no-store" },
    });
  if (hit) return serveFile(env, req, hit.file, site);

  const fallback = version.files.get("404.html");
  if (fallback) {
    const r = await serveFile(env, req, fallback, site);
    const headers = withRobots(new Headers(r.headers), site);
    headers.set("Cache-Control", "no-store");
    return new Response(r.body, { status: 404, headers });
  }
  return notFound();
}

export const siteApp = {
  async fetch(
    req: Request,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(req.url);
    // #4263: the first-party React runtime, served before the site lookup (it
    // is the same bytes for every site); flag off, a plain 404 like any miss.
    if (
      isReactRuntimePath(url.pathname) &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      const served = await serveReactRuntime(
        env,
        url.pathname,
        _ctx,
        siteHeaders(),
      );
      return served ?? notFound();
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    // Live: a host that was removed stops serving on this request.
    const site = await siteByHost(env, host);
    if (!site) return notFound();
    // Mode 2: the hub checks the Hub and every page live itself.
    if (site.mode === "hub") return serveHub(req, env, _ctx, site);
    return serveSingle(env, req, site, url);
  },
};
