// #3313 Slice 2: hub mode. A Site Hub artifact's live data lists the pages
// ("pages"/<slug>) and the site ("config"/"site"); each page is its own public
// artifact. site/app.ts calls serveHub after its own live site check; every
// request here re-reads D1 for the Hub and each page, so making any of them
// private or deleting it takes the page down at once.
import { normalizePath } from "@oa/shared";
import { publicServableRaw } from "../auth/authz.js";
import type { Env } from "../env.js";
import { appOrigin } from "../http/errors.js";
import { logError } from "../log.js";
import { MAX_QUERY, pickSnippet, sanitizeQuery } from "../services/search.js";
import type { Site } from "../services/sites.js";
import {
  ARTIFACT_SANDBOX_CSP,
  docPageCsp,
  IMAGE_CSP,
  siteHeaders,
} from "./csp.js";
import {
  type Hub,
  type HubPage,
  type LiveArtifact,
  listed,
  loadHub,
  type ManifestEntry,
  pageMarkdown,
  SLUG_RE,
  searchable,
  servable,
  versionFiles,
  versionOf,
} from "./hub-data.js";
import {
  esc,
  FALLBACK_INDEX,
  FALLBACK_LAYOUT,
  fill,
  humanDate,
  indexHtml,
  llmsTxt,
  markdownMirror,
  navHtml,
  ordered,
  rssXml,
  searchHtml,
  sitemapXml,
  type TextVars,
} from "./hub-render.js";

const CACHE_PUBLIC = "public, max-age=0, must-revalidate";
const NOINDEX = "noindex, nofollow";
/** First path segments a site never serves, whatever the Hub holds. */
const RESERVED = new Set(["api", "auth", "oauth", "mcp", "bus", "_oa", "a"]);
/** Search hits per query. */
export const SEARCH_LIMIT = 20;
/** /llms-full.txt reads at most this many pages, and this many bytes. */
export const LLMS_FULL_MAX_PAGES = 200;
export const LLMS_FULL_MAX_BYTES = 4 * 1024 * 1024;

type Ctx = {
  env: Env;
  site: Site;
  hub: Hub;
  url: URL;
  now: number;
  origin: string;
};

/** A 404, 405 or 500: never cached, never indexed. */
const plain = (
  status: number,
  body: string,
  extra: Record<string, string> = {},
) =>
  new Response(body, {
    status,
    headers: siteHeaders({
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": NOINDEX,
      ...extra,
    }),
  });
const notFound = () => plain(404, "Not found");

/** False when the site's row says not to index it. */
const indexable = (site: Site) => site.robotsIndex;

function text(
  c: Ctx,
  body: string,
  type: string,
  extra: Record<string, string> = {},
): Response {
  const h = siteHeaders({
    "Content-Type": type,
    "Cache-Control": CACHE_PUBLIC,
    ...extra,
  });
  if (!indexable(c.site)) h.set("X-Robots-Tag", NOINDEX);
  return new Response(body, { headers: h });
}

/** Frames a doc page may hold: the instance itself and the Hub's extras. */
const frameOrigins = (c: Ctx) => [
  appOrigin(c.env),
  ...c.hub.config.embedOrigins.filter((o) => o !== appOrigin(c.env)),
];

function htmlPage(c: Ctx, body: string, unlisted = false): Response {
  const h = siteHeaders({
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": docPageCsp(frameOrigins(c)),
    "Cache-Control": unlisted ? "no-store" : CACHE_PUBLIC,
  });
  if (unlisted || !indexable(c.site)) h.set("X-Robots-Tag", NOINDEX);
  return new Response(body, { headers: h });
}

/** A theme file's text from the Hub's current version, or null. */
async function themeText(c: Ctx, name: string): Promise<string | null> {
  const a = c.hub.live.get(c.site.artifactId);
  if (!a) return null;
  const v = await versionFiles(c.env, a.id, a.currentVersion);
  const e = v?.files.get(`theme/${name}`);
  if (!e) return null;
  // page-read-ok: public bytes of a hub file after the live check in this request
  const o = await c.env.FILES.get(e.key);
  return o ? o.text() : null;
}

async function hasOgImage(c: Ctx): Promise<boolean> {
  const a = c.hub.live.get(c.site.artifactId);
  if (!a) return false;
  const v = await versionFiles(c.env, a.id, a.currentVersion);
  return v?.files.has("theme/og-default.png") ?? false;
}

async function baseVars(c: Ctx): Promise<TextVars> {
  return {
    "site.title": c.hub.config.title,
    "page.ogImage": (await hasOgImage(c))
      ? `${c.origin}/_theme/og-default.png`
      : "",
  };
}

const listedBySlug = (c: Ctx) =>
  new Map(listed(c.hub, c.now).map((p) => [p.slug, p]));

// ------------------------------------------------------------------ routes

async function home(c: Ctx): Promise<Response> {
  const homeSlug = c.hub.config.homeSlug;
  if (homeSlug) {
    const p = c.hub.pages.get(homeSlug);
    if (servable(c.hub, p, c.now) && p) return page(c, p, "/", true);
  }
  const pages = ordered(c.hub.config, listed(c.hub, c.now));
  const tpl = (await themeText(c, "index.html")) ?? FALLBACK_INDEX;
  const body = fill(
    tpl,
    {
      ...(await baseVars(c)),
      "page.title": c.hub.config.title,
      "page.summary": c.hub.config.tagline,
      "page.canonicalUrl": `${c.origin}/`,
    },
    {
      "site.indexHtml": indexHtml(c.hub.config, pages),
      "site.navHtml":
        c.hub.config.kind === "docs"
          ? navHtml(c.hub.config, listedBySlug(c), null)
          : "",
    },
  );
  return htmlPage(c, body);
}

/** Starts with a level-1 heading (the page brings its own title). */
const HAS_H1 = /^\s*(?:#\s|[^\n]+\n=+\s*\n)/;

function pager(c: Ctx, slug: string): string {
  if (c.hub.config.kind !== "docs") return "";
  const all = ordered(c.hub.config, listed(c.hub, c.now));
  const i = all.findIndex((p) => p.slug === slug);
  if (i < 0) return "";
  const prev = all[i - 1];
  const next = all[i + 1];
  if (!prev && !next) return "";
  return `<nav class="pager" aria-label="Pages">${prev ? `<a rel="prev" href="/${esc(prev.slug)}">← ${esc(prev.title)}</a>` : ""}${next ? `<a rel="next" href="/${esc(next.slug)}">${esc(next.title)} →</a>` : ""}</nav>`;
}

/** GET /<slug> (and / with homeSlug). */
async function page(
  c: Ctx,
  p: HubPage,
  path: string,
  isHome = false,
): Promise<Response> {
  const a = servable(c.hub, p, c.now) as LiveArtifact;
  const version = versionOf(p, a);
  if (a.format === "html") return htmlEntry(c, p, a, version, path, isHome);
  const md = await pageMarkdown(c.env, a, version);
  if (!md) return notFound();
  const { renderMarkdown } = await import("./hub-markdown.js");
  const origins = frameOrigins(c);
  let content = renderMarkdown(md.text, p.slug, origins);
  if (!HAS_H1.test(md.text)) content = `<h1>${esc(p.title)}</h1>\n${content}`;
  content += pager(c, p.slug);
  const tpl = (await themeText(c, "layout.html")) ?? FALLBACK_LAYOUT;
  const body = fill(
    tpl,
    {
      ...(await baseVars(c)),
      "page.title": p.title,
      "page.summary": p.summary,
      ...(p.author ? { "page.author": p.author } : {}),
      ...(p.publishedAt !== undefined
        ? { "page.date": humanDate(p.publishedAt) }
        : {}),
      "page.canonicalUrl": isHome ? `${c.origin}/` : `${c.origin}/${p.slug}`,
      "page.artifactUrl": `${appOrigin(c.env)}/a/${a.id}`,
      "page.markdownUrl": `/${p.slug}.md`,
    },
    {
      "page.contentHtml": content,
      "site.navHtml":
        c.hub.config.kind === "docs"
          ? navHtml(c.hub.config, listedBySlug(c), p.slug)
          : "",
    },
  );
  return htmlPage(c, body, p.status === "unlisted");
}

function fileHeaders(c: Ctx, e: ManifestEntry, unlisted: boolean): Headers {
  const image = /^image\//i.test(e.contentType);
  const type =
    /^(text\/|application\/(javascript|json|xml)|image\/svg\+xml)/i.test(
      e.contentType,
    ) && !/charset=/i.test(e.contentType)
      ? `${e.contentType}; charset=utf-8`
      : e.contentType;
  const h = siteHeaders({
    "Content-Type": type,
    "Content-Security-Policy": image ? IMAGE_CSP : ARTIFACT_SANDBOX_CSP,
    "Cache-Control": unlisted ? "no-store" : CACHE_PUBLIC,
    "Content-Length": String(e.size),
  });
  if (unlisted || !indexable(c.site)) h.set("X-Robots-Tag", NOINDEX);
  return h;
}

async function serveEntry(
  c: Ctx,
  e: ManifestEntry,
  unlisted: boolean,
): Promise<Response> {
  // page-read-ok: public bytes of a hub file after the live check in this request
  const o = await c.env.FILES.get(e.key);
  if (!o) return notFound();
  return new Response(o.body, { headers: fileHeaders(c, e, unlisted) });
}

/** An html page: its entry, sandboxed; /<slug> → /<slug>/ when it has files. */
async function htmlEntry(
  c: Ctx,
  p: HubPage,
  a: LiveArtifact,
  version: number,
  path: string,
  isHome: boolean,
): Promise<Response> {
  const v = await versionFiles(c.env, a.id, version);
  const e = v?.files.get(v.entry);
  if (!v || !e) return notFound();
  // With sibling files, the entry must be served from /<slug>/ so its
  // relative links resolve to pageAsset. A home page (homeSlug) with files
  // goes there with a temporary redirect: the Hub may change homeSlug.
  if (v.files.size > 1 && (isHome || !path.endsWith("/"))) {
    const to = new URL(`/${p.slug}/`, c.url);
    to.search = c.url.search;
    const h = siteHeaders({ Location: to.href, "Cache-Control": "no-store" });
    if (p.status === "unlisted" || !indexable(c.site))
      h.set("X-Robots-Tag", NOINDEX);
    return new Response(null, { status: isHome ? 302 : 308, headers: h });
  }
  return serveEntry(c, e, p.status === "unlisted");
}

/** GET /<slug>/<file>: a file of the page's own artifact version. */
async function pageAsset(c: Ctx, p: HubPage, rest: string): Promise<Response> {
  const a = servable(c.hub, p, c.now);
  if (!a) return notFound();
  const path = filePath(rest);
  if (!path) return notFound();
  // A home page (homeSlug) is also served from the root, so its files are
  // reachable only below /<slug>/; that's where relative links resolve.
  const v = await versionFiles(c.env, a.id, versionOf(p, a));
  const e = v?.files.get(path);
  if (!e) return notFound();
  return serveEntry(c, e, p.status === "unlisted");
}

/** GET /<slug>.md: the Markdown as served, for AI agents. */
async function mirror(c: Ctx, p: HubPage): Promise<Response> {
  const a = servable(c.hub, p, c.now);
  if (!a || a.format === "html") return notFound();
  const md = await pageMarkdown(c.env, a, versionOf(p, a));
  if (!md) return notFound();
  const unlisted = p.status === "unlisted";
  const res = text(
    c,
    markdownMirror(p, md.text),
    "text/markdown; charset=utf-8",
  );
  if (unlisted) {
    res.headers.set("Cache-Control", "no-store");
    res.headers.set("X-Robots-Tag", NOINDEX);
  }
  return res;
}

async function theme(c: Ctx, rest: string): Promise<Response> {
  const path = filePath(rest);
  const a = c.hub.live.get(c.site.artifactId);
  if (!path || !a) return notFound();
  const v = await versionFiles(c.env, a.id, a.currentVersion);
  const e = v?.files.get(`theme/${path}`);
  if (!e) return notFound();
  return serveEntry(c, e, false);
}

type SearchRow = {
  id: string;
  slug: string;
  sb: string;
  sd: string;
  st: string;
};

/**
 * FTS hits among `pages` (reading order) for the MATCH expression `m`. The
 * pages go in as one JSON parameter (D1 binds at most 100), and the
 * statement repeats the public and not-deleted test and compares each pin
 * with current_version itself: the FTS row holds only the newest version.
 * One hit per artifact, under its first eligible page.
 */
export async function ftsHits(
  env: Env,
  pages: HubPage[],
  m: string,
): Promise<Array<{ page: HubPage; snippet: string }>> {
  if (!pages.length) return [];
  const bySlug = new Map(pages.map((p) => [p.slug, p]));
  const eligible = pages.map((p, i) => ({
    s: p.slug,
    id: p.artifactId,
    pin: p.pinnedVersion ?? null,
    o: i,
  }));
  // `elig` keeps one row per artifact (its first eligible page: SQLite takes
  // the bare column from the min() row) before the MATCH, so many pages on
  // one artifact can't use up the limit.
  // page-read-ok: after-guard publicServableRaw is in the WHERE of the elig CTE; a CTE shape the scan cannot classify
  const { results } = await env.DB.prepare(
    `with e as (
        select json_extract(value, '$.id') as id, json_extract(value, '$.s') as s,
               json_extract(value, '$.pin') as pin, json_extract(value, '$.o') as o
          from json_each(?1)),
      elig as (
        select a.rowid as rid, a.id as id, e.s as slug, min(e.o) as o
          from e join artifacts a on a.id = e.id
         where ${publicServableRaw("a")}
           and (e.pin is null or e.pin = a.current_version)
         group by a.id)
     select elig.id, elig.slug,
        snippet(artifact_search, 3, char(2), char(3), '…', 12) as sb,
        snippet(artifact_search, 2, char(2), char(3), '…', 12) as sd,
        snippet(artifact_search, 1, char(2), char(3), '…', 12) as st
      from artifact_search join elig on elig.rid = artifact_search.rowid
      where artifact_search match ?2
      order by bm25(artifact_search, 0, 10, 5, 1), elig.id
      limit ?3`,
  )
    .bind(JSON.stringify(eligible), m, SEARCH_LIMIT)
    .all<SearchRow>();
  const hits: Array<{ page: HubPage; snippet: string }> = [];
  const seen = new Set<string>();
  for (const r of results) {
    const page = bySlug.get(r.slug);
    if (!page || seen.has(r.id)) continue;
    seen.add(r.id);
    hits.push({
      page,
      snippet: pickSnippet(r.sb ?? "", r.sd ?? "", r.st ?? ""),
    });
    if (hits.length >= SEARCH_LIMIT) break;
  }
  return hits;
}

/**
 * GET /search?q=: FTS over the Hub's searchable pages only (ftsHits).
 */
async function search(c: Ctx): Promise<Response> {
  const q = (c.url.searchParams.get("q") ?? "").trim().slice(0, MAX_QUERY);
  // Every listed page, in reading order, with the version its pin requires.
  // The statement itself compares the pin with current_version, so a publish
  // after loadHub's read can't put newer text under a pinned slug.
  const pages = ordered(c.hub.config, searchable(c.hub, c.now));
  const m = q ? sanitizeQuery(q) : null;
  const hits = m ? await ftsHits(c.env, pages, m) : [];
  const tpl = (await themeText(c, "layout.html")) ?? FALLBACK_LAYOUT;
  const results = searchHtml(q, hits);
  const body = fill(
    tpl,
    {
      ...(await baseVars(c)),
      "page.title": q ? `Search: ${q}` : "Search",
      "page.canonicalUrl": `${c.origin}/search`,
    },
    {
      "page.contentHtml": results,
      "site.searchHtml": results,
      "site.navHtml":
        c.hub.config.kind === "docs"
          ? navHtml(c.hub.config, listedBySlug(c), null)
          : "",
    },
  );
  const res = htmlPage(c, body);
  // Result pages are never indexed.
  res.headers.set("X-Robots-Tag", NOINDEX);
  return res;
}

async function llmsFull(c: Ctx): Promise<Response> {
  const pages = ordered(c.hub.config, listed(c.hub, c.now))
    .filter((p) => c.hub.live.get(p.artifactId)?.format !== "html")
    .slice(0, LLMS_FULL_MAX_PAGES);
  const parts: string[] = [`# ${c.hub.config.title}\n`];
  let bytes = parts[0]?.length ?? 0;
  for (let i = 0; i < pages.length && bytes < LLMS_FULL_MAX_BYTES; i += 10) {
    const batch = await Promise.all(
      pages.slice(i, i + 10).map(async (p) => {
        const a = c.hub.live.get(p.artifactId) as LiveArtifact;
        const md = await pageMarkdown(c.env, a, versionOf(p, a));
        return md
          ? `\n---\n\nSource: ${c.origin}/${p.slug}.md\n\n${markdownMirror(p, md.text)}\n`
          : null;
      }),
    );
    for (const s of batch) {
      if (s === null || bytes + s.length > LLMS_FULL_MAX_BYTES) continue;
      parts.push(s);
      bytes += s.length;
    }
  }
  return text(c, parts.join(""), "text/plain; charset=utf-8");
}

function robots(c: Ctx): Response {
  const body = indexable(c.site)
    ? `User-agent: *\nAllow: /\nSitemap: ${c.origin}/sitemap.xml\n`
    : "User-agent: *\nDisallow: /\n";
  return text(c, body, "text/plain; charset=utf-8");
}

/** Decode once, normalize; null when invalid. */
function filePath(rest: string): string | null {
  let p: string;
  try {
    p = decodeURIComponent(rest);
  } catch {
    return null;
  }
  const r = normalizePath(p);
  return r.ok ? r.path : null;
}

async function route(c: Ctx): Promise<Response> {
  const path = c.url.pathname;
  switch (path) {
    case "/":
      return home(c);
    case "/search":
      return search(c);
    case "/robots.txt":
      return robots(c);
    case "/rss.xml": {
      const pages = ordered(
        { ...c.hub.config, kind: "blog" },
        listed(c.hub, c.now),
      );
      return text(
        c,
        rssXml(c.origin, c.hub.config, pages),
        "application/rss+xml; charset=utf-8",
      );
    }
    case "/sitemap.xml": {
      const pages = ordered(c.hub.config, listed(c.hub, c.now)).map((page) => ({
        page,
        updatedAt: (c.hub.live.get(page.artifactId) as LiveArtifact).updatedAt,
      }));
      return text(
        c,
        sitemapXml(c.origin, pages),
        "application/xml; charset=utf-8",
      );
    }
    case "/llms.txt": {
      const pages = ordered(c.hub.config, listed(c.hub, c.now)).filter(
        (p) => c.hub.live.get(p.artifactId)?.format !== "html",
      );
      return text(
        c,
        llmsTxt(c.origin, c.hub.config, pages),
        "text/plain; charset=utf-8",
      );
    }
    case "/llms-full.txt":
      return llmsFull(c);
  }
  const m = /^\/([^/]+)(\/.*)?$/s.exec(path);
  if (!m) return notFound();
  const first = m[1] as string;
  const rest = m[2] ?? "";
  if (RESERVED.has(first)) return notFound();
  if (first === "_theme")
    return rest.length > 1 ? theme(c, rest.slice(1)) : notFound();
  if (!rest && first.endsWith(".md")) {
    const slug = first.slice(0, -3);
    const p = SLUG_RE.test(slug) ? c.hub.pages.get(slug) : undefined;
    return p ? mirror(c, p) : notFound();
  }
  if (!SLUG_RE.test(first)) return notFound();
  const p = c.hub.pages.get(first);
  if (!p || !servable(c.hub, p, c.now)) return notFound();
  if (rest === "" || rest === "/") return page(c, p, path);
  return pageAsset(c, p, rest.slice(1));
}

/**
 * A hub site's request. `site` is the live row site/app.ts read; the Hub and
 * every page are checked against D1 again here.
 */
export async function serveHub(
  req: Request,
  env: Env,
  _ctx: ExecutionContext,
  site: Site,
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD")
    return plain(405, "Method not allowed", { Allow: "GET, HEAD" });
  const url = new URL(req.url);
  try {
    const hub = await loadHub(env, site.artifactId);
    if (!hub) return notFound();
    return await route({
      env,
      site,
      hub,
      url,
      now: Date.now(),
      origin: url.origin,
    });
  } catch (err) {
    logError("site.hub_failed", err, { host: site.host });
    return plain(500, "Something went wrong");
  }
}
