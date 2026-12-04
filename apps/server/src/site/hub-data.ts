// #3313 Slice 2: what a hub site reads. The Hub artifact's live data holds the
// site ("config"/"site") and its pages ("pages"/<slug>); D1 says, on every
// request, which of those artifacts are public and present right now.
import { DOC_ENTRY, type Format, isId } from "@oa/shared";
import { publicServableRaw } from "../auth/authz.js";
import type { Env } from "../env.js";
import { logWarn } from "../log.js";
import { runtimeCall, runtimeStub } from "../runtime/do.js";

/** Pages read from a Hub, at most (design 3.3): 4 list calls of 500. */
export const MAX_HUB_PAGES = 2000;
const LIST_LIMIT = 500;

/** A page slug (design 3.4): one flat, lowercase path segment. */
export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type PageStatus = "published" | "unlisted" | "draft";

export type HubConfig = {
  title: string;
  tagline: string;
  kind: "blog" | "docs";
  nav: Array<{
    section: string;
    items: Array<{ slug: string; title: string }>;
  }>;
  homeSlug?: string;
  llmsSummary?: string;
  /** Extra https origins whose /a/<id>/full may be embedded. */
  embedOrigins: string[];
};

export type HubPage = {
  slug: string;
  artifactId: string;
  title: string;
  summary: string;
  author?: string;
  /** Epoch ms; absent = published now. */
  publishedAt?: number;
  section?: string;
  order?: number;
  tags: string[];
  status: PageStatus;
  pinnedVersion?: number;
};

/** A live artifact (public, not deleted) as D1 has it right now. */
export type LiveArtifact = {
  id: string;
  format: Format;
  currentVersion: number;
  updatedAt: number;
  /** Who may write its live data ("editors" for a Hub, design 3.3). */
  dataWriters: string;
  capabilities: string;
};

export type Hub = {
  config: HubConfig;
  /** Every well-formed page doc, by slug (drafts included). */
  pages: Map<string, HubPage>;
  /** Live artifacts among the Hub and its pages' targets. */
  live: Map<string, LiveArtifact>;
};

const str = (v: unknown, max = 1000): string | undefined =>
  typeof v === "string" ? v.slice(0, max) : undefined;
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};

/** An https origin, exactly (no path, no credentials); null otherwise. */
export function httpsOrigin(v: unknown): string | null {
  if (typeof v !== "string") return null;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    // A literal DNS name only: URL keeps "*" in a hostname, and a wildcard
    // would reach the CSP's frame-src as a wildcard.
    if (
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(
        u.hostname,
      )
    )
      return null;
    return u.origin === v.replace(/\/$/, "") ? u.origin : null;
  } catch {
    return null;
  }
}

export function parseConfig(raw: unknown): HubConfig {
  const c = obj(raw);
  const nav: HubConfig["nav"] = [];
  if (Array.isArray(c.nav))
    for (const g of c.nav.slice(0, 100)) {
      const o = obj(g);
      const items = Array.isArray(o.items)
        ? o.items
            .slice(0, MAX_HUB_PAGES)
            .map(obj)
            .filter((i) => typeof i.slug === "string" && SLUG_RE.test(i.slug))
            .map((i) => ({
              slug: i.slug as string,
              title: str(i.title, 200) ?? (i.slug as string),
            }))
        : [];
      nav.push({ section: str(o.section, 200) ?? "", items });
    }
  const homeSlug = str(c.homeSlug, 128);
  return {
    title: str(c.title, 200) || "Site",
    tagline: str(c.tagline, 500) ?? "",
    kind: c.kind === "docs" ? "docs" : "blog",
    nav,
    ...(homeSlug && SLUG_RE.test(homeSlug) ? { homeSlug } : {}),
    ...(str(c.llmsSummary, 4000)
      ? { llmsSummary: str(c.llmsSummary, 4000) }
      : {}),
    embedOrigins: Array.isArray(c.embedOrigins)
      ? [
          ...new Set(
            c.embedOrigins
              .slice(0, 10)
              .map(httpsOrigin)
              .filter((o): o is string => o !== null),
          ),
        ]
      : [],
  };
}

/** A page doc, or null when it can't be one (bad slug, id or status). */
export function parsePage(slug: string, raw: unknown): HubPage | null {
  if (!SLUG_RE.test(slug) || slug.length > 128) return null;
  const p = obj(raw);
  const artifactId = p.artifactId;
  if (typeof artifactId !== "string" || !isId(artifactId)) return null;
  const status = p.status;
  if (status !== "published" && status !== "unlisted" && status !== "draft")
    return null;
  let publishedAt: number | undefined;
  if (p.publishedAt !== undefined) {
    const t =
      typeof p.publishedAt === "string" ? Date.parse(p.publishedAt) : NaN;
    // An unreadable date is never "due": the page stays hidden, not early.
    publishedAt = Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
  }
  const pin = p.pinnedVersion;
  if (
    pin !== undefined &&
    !(typeof pin === "number" && Number.isSafeInteger(pin) && pin >= 1)
  )
    return null;
  return {
    slug,
    artifactId,
    title: str(p.title, 300) || slug,
    summary: str(p.summary, 1000) ?? "",
    ...(str(p.author, 200) ? { author: str(p.author, 200) } : {}),
    ...(publishedAt === undefined ? {} : { publishedAt }),
    ...(str(p.section, 200) ? { section: str(p.section, 200) } : {}),
    ...(typeof p.order === "number" && Number.isFinite(p.order)
      ? { order: p.order }
      : {}),
    tags: Array.isArray(p.tags)
      ? p.tags.filter((t): t is string => typeof t === "string").slice(0, 20)
      : [],
    status,
    ...(pin === undefined ? {} : { pinnedVersion: pin as number }),
  };
}

const SERVED_FORMATS = new Set<Format>(["markdown", "doc", "html"]);

type LiveRow = {
  id: string;
  format: Format;
  current_version: number;
  updated_at: number;
  data_writers: string;
  capabilities: string;
};

/**
 * The artifacts among `ids` that are public and not deleted, now. One
 * statement whatever the count: the ids go in as one JSON parameter.
 */
export async function liveArtifacts(
  env: Env,
  ids: string[],
): Promise<Map<string, LiveArtifact>> {
  const out = new Map<string, LiveArtifact>();
  if (!ids.length) return out;
  const { results } = await env.DB.prepare(
    `select a.id, a.format, a.current_version, a.updated_at, a.data_writers, a.capabilities
       from artifacts a
      where a.id in (select value from json_each(?1))
        and ${publicServableRaw("a")}`,
  )
    .bind(JSON.stringify(ids))
    .all<LiveRow>();
  for (const r of results)
    out.set(r.id, {
      id: r.id,
      format: r.format,
      currentVersion: r.current_version,
      updatedAt: r.updated_at,
      dataWriters: r.data_writers,
      capabilities: r.capabilities,
    });
  return out;
}

/**
 * The Hub's config, pages and live set. Reads the Hub's live data (one get
 * plus one list call per 500 pages, capped at MAX_HUB_PAGES) and one D1
 * statement. Null when the Hub itself is not live.
 */
export async function loadHub(env: Env, hubId: string): Promise<Hub | null> {
  // page-read-ok: public the Hub is a published site; its config and page list are its public content, served by the site route
  const stub = runtimeStub(env, hubId);
  const [cfg, pageDocs] = await Promise.all([
    runtimeCall(() => stub.get("config", "site")),
    (async () => {
      const docs: Array<{ id: string; data: unknown }> = [];
      let cursor: string | undefined;
      do {
        const page = await runtimeCall(() =>
          stub.list("pages", cursor, LIST_LIMIT),
        );
        docs.push(...page.items);
        cursor = page.nextCursor ?? undefined;
      } while (cursor && docs.length < MAX_HUB_PAGES);
      if (cursor)
        logWarn("site.hub_pages_capped", undefined, {
          hubId,
          max: MAX_HUB_PAGES,
        });
      return docs.slice(0, MAX_HUB_PAGES);
    })(),
  ]);
  const pages = new Map<string, HubPage>();
  for (const d of pageDocs) {
    const p = parsePage(d.id, d.data);
    if (p) pages.set(p.slug, p);
  }
  const ids = [hubId, ...new Set([...pages.values()].map((p) => p.artifactId))];
  const live = await liveArtifacts(env, ids);
  if (!isHubArtifact(live.get(hubId))) return null;
  return { config: parseConfig(cfg?.data), pages, live };
}

/**
 * A Hub serves a site only while it has live data and a viewer (db, viewer)
 * and viewers can't write that data, since its pages and config are what the
 * site shows (design 3.3). Checked on every request, so a change stops the
 * site at once.
 */
export function isHubArtifact(a: LiveArtifact | undefined): boolean {
  if (!a || a.format !== "html" || a.dataWriters !== "editors") return false;
  try {
    const caps = JSON.parse(a.capabilities) as {
      db?: unknown;
      viewer?: unknown;
    };
    return caps.db === true && caps.viewer === true;
  } catch {
    return false;
  }
}

/** The page's live target, if it may be served at all at `now`. */
export function servable(
  hub: Hub,
  page: HubPage | undefined,
  now: number,
): LiveArtifact | null {
  if (!page || page.status === "draft") return null;
  if (page.publishedAt !== undefined && page.publishedAt > now) return null;
  const a = hub.live.get(page.artifactId);
  if (!a || !SERVED_FORMATS.has(a.format)) return null;
  // A pin ahead of the newest version serves nothing.
  if (page.pinnedVersion !== undefined && page.pinnedVersion > a.currentVersion)
    return null;
  return a;
}

/** Listed pages (index, nav, feeds, sitemap, llms): published and servable. */
export function listed(hub: Hub, now: number): HubPage[] {
  return [...hub.pages.values()].filter(
    (p) => p.status === "published" && servable(hub, p, now) !== null,
  );
}

/**
 * Pages /search may match. The FTS row indexes only the artifact's newest
 * version, so a page pinned behind it is left out: its newer text never shows
 * (Leo's pick, keep_pinned_exclude_search).
 */
export function searchable(hub: Hub, now: number): HubPage[] {
  return listed(hub, now).filter((p) => {
    const a = hub.live.get(p.artifactId);
    return (
      p.pinnedVersion === undefined ||
      (a !== undefined && p.pinnedVersion === a.currentVersion)
    );
  });
}

/** The version a page serves: its pin, else the newest. */
export const versionOf = (p: HubPage, a: LiveArtifact) =>
  p.pinnedVersion ?? a.currentVersion;

// ------------------------------------------------------------ version files

export type ManifestEntry = {
  path: string;
  key: string;
  size: number;
  contentType: string;
};
export type VersionFiles = { entry: string; files: Map<string, ManifestEntry> };

/**
 * Immutable version manifests, per isolate. Only read after the live D1 check
 * passed for this request; never holds visibility or deletion.
 */
const LRU_MAX = 200;
const lru = new Map<string, VersionFiles>();

export async function versionFiles(
  env: Env,
  artifactId: string,
  version: number,
): Promise<VersionFiles | null> {
  const key = `${artifactId}:${version}`;
  const hit = lru.get(key);
  if (hit) {
    lru.delete(key);
    lru.set(key, hit);
    return hit;
  }
  const row = await env.DB.prepare(
    `select v.entry, v.manifest from versions v join artifacts a on a.id = v.artifact_id
      where v.artifact_id = ?1 and v.version = ?2 and ${publicServableRaw("a")}`,
  )
    .bind(artifactId, version)
    .first<{ entry: string | null; manifest: string | null }>();
  if (!row || row.entry == null || row.manifest == null) return null;
  const entries = JSON.parse(row.manifest) as ManifestEntry[];
  const v: VersionFiles = {
    entry: row.entry,
    files: new Map(entries.map((e) => [e.path, e])),
  };
  lru.set(key, v);
  if (lru.size > LRU_MAX) lru.delete(lru.keys().next().value as string);
  return v;
}

/** The Markdown a markdown or doc page serves at `version`, or null. */
export async function pageMarkdown(
  env: Env,
  a: LiveArtifact,
  version: number,
): Promise<{ text: string; files: VersionFiles } | null> {
  const v = await versionFiles(env, a.id, version);
  if (!v) return null;
  const e = v.files.get(a.format === "doc" ? DOC_ENTRY : v.entry);
  if (!e) return null;
  // page-read-ok: public bytes of a version versionFiles read under publicServableRaw
  const obj = await env.FILES.get(e.key);
  if (!obj) return null;
  return { text: await obj.text(), files: v };
}
