// #3313 Slice 2: a hub site's generated text: theme templates with the
// documented tokens only (design 3.5), the slot markup the themes style
// (scripts/site-sync/README.md), and the feeds (RSS, sitemap, llms.txt).
import type { HubConfig, HubPage } from "./hub-data.js";

export const esc = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/'/g, "&#39;");

/** Escaped text tokens (`{{name}}`). */
export type TextVars = Partial<
  Record<
    | "site.title"
    | "page.title"
    | "page.summary"
    | "page.author"
    | "page.date"
    | "page.canonicalUrl"
    | "page.ogImage"
    | "page.artifactUrl"
    | "page.markdownUrl",
    string
  >
>;
/** Server-generated HTML slots (`{{{name}}}`). */
export type HtmlVars = Partial<
  Record<
    "page.contentHtml" | "site.navHtml" | "site.indexHtml" | "site.searchHtml",
    string
  >
>;

const TOKEN = /\{\{\{\s*([a-zA-Z.]+)\s*\}\}\}|\{\{\s*([a-zA-Z.]+)\s*\}\}/g;

/**
 * Fills a theme template. One pass, so a value never becomes a token; an
 * unknown token renders as nothing; text is escaped, slots are not (the
 * server builds them).
 */
export function fill(tpl: string, text: TextVars, html: HtmlVars): string {
  return tpl.replace(TOKEN, (_m, slot?: string, name?: string) => {
    if (slot !== undefined)
      return Object.hasOwn(html, slot)
        ? (html[slot as keyof HtmlVars] ?? "")
        : "";
    const v = Object.hasOwn(text, name as string)
      ? text[name as keyof TextVars]
      : undefined;
    return v === undefined ? "" : esc(v);
  });
}

// ------------------------------------------------------------ fallback theme

const FALLBACK_STYLE = `<style>
:root{color-scheme:light dark;--fg:#1a1a1a;--muted:#666;--bg:#fff;--line:#e5e5e5;--accent:#2457d6}
@media (prefers-color-scheme:dark){:root{--fg:#eee;--muted:#aaa;--bg:#141414;--line:#333;--accent:#8fb0ff}}
body{margin:0;font:16px/1.6 system-ui,sans-serif;color:var(--fg);background:var(--bg)}
a{color:var(--accent)}header.top,main{max-width:46rem;margin:0 auto;padding:1rem 1.25rem}
header.top{display:flex;gap:1rem;align-items:center;justify-content:space-between;border-bottom:1px solid var(--line)}
.brand{font-weight:600;text-decoration:none;color:var(--fg)}pre{overflow:auto;padding:1rem;border:1px solid var(--line)}
iframe.oa-embed{width:100%;min-height:24rem;border:1px solid var(--line)}
.nav-title{font-weight:600;margin:.75rem 0 .25rem}.cards,.posts,.results,nav ul{list-style:none;padding:0}
.card{display:block;padding:.75rem 0;text-decoration:none}.post-date{color:var(--muted);margin:0}
mark{background:#ffe58a;color:#000}
</style>`;

const FALLBACK_HEAD = `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="{{page.summary}}"><link rel="canonical" href="{{page.canonicalUrl}}">
<meta property="og:site_name" content="{{site.title}}"><meta property="og:title" content="{{page.title}}">
<meta property="og:description" content="{{page.summary}}"><meta property="og:url" content="{{page.canonicalUrl}}">
${FALLBACK_STYLE}`;

const FALLBACK_TOP = `<header class="top"><a class="brand" href="/">{{site.title}}</a>
<form action="/search" method="get"><input name="q" type="search" placeholder="Search" aria-label="Search" required> <button type="submit">Search</button></form></header>`;

/** The built-in page layout, for a Hub with no theme/layout.html. */
export const FALLBACK_LAYOUT = `<!doctype html><html lang="en"><head>${FALLBACK_HEAD}
<title>{{page.title}} · {{site.title}}</title></head><body>${FALLBACK_TOP}
<main><nav aria-label="Pages">{{{site.navHtml}}}</nav><article>{{{page.contentHtml}}}</article>
<footer><a href="{{page.markdownUrl}}">Markdown version</a> · <a href="{{page.artifactUrl}}">Open on Open Artifacts</a></footer></main></body></html>
`;

/** The built-in home, for a Hub with no theme/index.html. */
export const FALLBACK_INDEX = `<!doctype html><html lang="en"><head>${FALLBACK_HEAD}
<title>{{site.title}}</title></head><body>${FALLBACK_TOP}
<main><h1>{{site.title}}</h1><p>{{page.summary}}</p>{{{site.indexHtml}}}</main></body></html>
`;

// ------------------------------------------------------------------- slots

const pageTitle = (p: HubPage) => p.title;

/** The docs sidebar from config.nav, keeping only listed pages. */
export function navHtml(
  cfg: HubConfig,
  listedBySlug: Map<string, HubPage>,
  current: string | null,
): string {
  const groups: string[] = [];
  for (const g of cfg.nav) {
    const items = g.items
      .filter((i) => listedBySlug.has(i.slug))
      .map((i) => {
        const cur = i.slug === current;
        return `<li><a href="/${esc(i.slug)}"${cur ? ' aria-current="page" class="current"' : ""}>${esc(i.title)}</a></li>`;
      });
    if (!items.length) continue;
    groups.push(
      `<div class="nav-group">${g.section ? `<p class="nav-title">${esc(g.section)}</p>` : ""}<ul>${items.join("")}</ul></div>`,
    );
  }
  return groups.join("\n");
}

/** Reading order: config.nav order for docs, newest first for a blog. */
export function ordered(cfg: HubConfig, pages: HubPage[]): HubPage[] {
  if (cfg.kind === "blog")
    return [...pages].sort(
      (a, b) =>
        (b.publishedAt ?? 0) - (a.publishedAt ?? 0) ||
        a.slug.localeCompare(b.slug),
    );
  const rank = new Map<string, number>();
  for (const g of cfg.nav)
    for (const i of g.items) if (!rank.has(i.slug)) rank.set(i.slug, rank.size);
  const r = (p: HubPage) => rank.get(p.slug) ?? Number.MAX_SAFE_INTEGER;
  return [...pages].sort(
    (a, b) =>
      r(a) - r(b) ||
      (a.order ?? Number.MAX_SAFE_INTEGER) -
        (b.order ?? Number.MAX_SAFE_INTEGER) ||
      a.slug.localeCompare(b.slug),
  );
}

const DATE_FMT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
export const humanDate = (t: number) => DATE_FMT.format(new Date(t));

export function indexHtml(cfg: HubConfig, pages: HubPage[]): string {
  if (cfg.kind === "blog")
    return `<ul class="posts">${pages
      .map(
        (p) =>
          `<li>${p.publishedAt !== undefined ? `<p class="post-date">${esc(humanDate(p.publishedAt))}</p>` : ""}<a href="/${esc(p.slug)}"><h2>${esc(pageTitle(p))}</h2>${p.summary ? `<p>${esc(p.summary)}</p>` : ""}</a></li>`,
      )
      .join("")}</ul>`;
  return `<ul class="cards">${pages
    .map(
      (p) =>
        `<li><a class="card" href="/${esc(p.slug)}"><h2>${esc(pageTitle(p))}</h2>${p.summary ? `<p>${esc(p.summary)}</p>` : ""}</a></li>`,
    )
    .join("")}</ul>`;
}

const OPEN = "\u0002";
const CLOSE = "\u0003";

/**
 * An FTS snippet as HTML: escaped first, then the markers become <mark>, so
 * nothing in indexed text can open a tag.
 */
export function snippetHtml(s: string): string {
  return esc(s).replaceAll(OPEN, "<mark>").replaceAll(CLOSE, "</mark>");
}

export function searchHtml(
  q: string,
  hits: Array<{ page: HubPage; snippet: string }>,
): string {
  const head = `<h1>Search</h1><form action="/search" method="get"><input name="q" type="search" value="${esc(q)}" aria-label="Search" required> <button type="submit">Search</button></form>`;
  if (!q) return head;
  if (!hits.length) return `${head}<p>No results for “${esc(q)}”.</p>`;
  return `${head}<ol class="results">${hits
    .map(
      (h) =>
        `<li><a href="/${esc(h.page.slug)}">${esc(h.page.title)}</a>${h.snippet ? `<p>${snippetHtml(h.snippet)}</p>` : ""}</li>`,
    )
    .join("")}</ol>`;
}

// ------------------------------------------------------------------- feeds

const xml = esc;

export function rssXml(
  origin: string,
  cfg: HubConfig,
  pages: HubPage[],
): string {
  const items = pages
    .slice(0, 100)
    .map((p) => {
      const url = `${origin}/${p.slug}`;
      return `<item><title>${xml(p.title)}</title><link>${xml(url)}</link><guid isPermaLink="true">${xml(url)}</guid>${p.summary ? `<description>${xml(p.summary)}</description>` : ""}${p.publishedAt !== undefined ? `<pubDate>${new Date(p.publishedAt).toUTCString()}</pubDate>` : ""}</item>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>${xml(cfg.title)}</title><link>${xml(`${origin}/`)}</link><description>${xml(cfg.tagline)}</description>${items}</channel></rss>
`;
}

export function sitemapXml(
  origin: string,
  pages: Array<{ page: HubPage; updatedAt: number }>,
): string {
  const urls = [`<url><loc>${xml(`${origin}/`)}</loc></url>`]
    .concat(
      pages.map(
        ({ page, updatedAt }) =>
          `<url><loc>${xml(`${origin}/${page.slug}`)}</loc><lastmod>${new Date(updatedAt).toISOString()}</lastmod></url>`,
      ),
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>
`;
}

/** One line of Markdown link text: no brackets or newlines to break it. */
const mdText = (s: string) => s.replace(/[\r\n]+/g, " ").replace(/[[\]]/g, "");

/** llms.txt (https://llmstxt.org): title, summary, then pages by section. */
export function llmsTxt(
  origin: string,
  cfg: HubConfig,
  pages: HubPage[],
): string {
  const out = [`# ${mdText(cfg.title)}`, ""];
  const summary = cfg.llmsSummary ?? cfg.tagline;
  if (summary) out.push(`> ${summary.replace(/\r?\n/g, " ")}`, "");
  let section: string | undefined | null = null;
  for (const p of pages) {
    const s = p.section ?? (cfg.kind === "blog" ? "Posts" : "Pages");
    if (s !== section) {
      if (section !== null) out.push("");
      out.push(`## ${mdText(s)}`, "");
      section = s;
    }
    out.push(
      `- [${mdText(p.title)}](${origin}/${p.slug}.md)${p.summary ? `: ${mdText(p.summary)}` : ""}`,
    );
  }
  return `${out.join("\n")}\n`;
}

/** The Markdown mirror: `# Title`, the summary, then the page as written. */
export function markdownMirror(p: HubPage, body: string): string {
  const head = [`# ${mdText(p.title)}`, ""];
  if (p.summary) head.push(`> ${p.summary.replace(/\r?\n/g, " ")}`, "");
  return `${head.join("\n")}\n${body}`;
}
