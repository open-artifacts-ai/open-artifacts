import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  docsPlaceholders,
  fillPlaceholders,
} from "../../apps/landing/src/lib/placeholders.ts";

/**
 * Docs-to-Hub sync (#3313): the Markdown files in DOCS_DIR stay the source of
 * truth in git, and this module turns them into what the Docs Hub serves:
 * one public Markdown artifact per page, plus the Hub's "pages" and "config"
 * documents.
 *
 * Nothing here touches the network, so a dry run is the same computation the
 * publish path uses.
 */

/** The docs source directory, relative to the repo root. */
export const DOCS_DIR = "apps/landing/src/content/docs";

/** The docs site the Hub serves. Source pages still link at the landing route. */
export const DOCS_SITE = "https://docs.open-artifacts.com";

/**
 * Hub page slugs are flat (no slashes) so the runtime can `get("pages", slug)`
 * in one read, and match the Hub's DataNameSchema /^[A-Za-z0-9_-]{1,128}$/.
 */
export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Any of the four placeholder families still in a body after filling. */
const UNRESOLVED_RE =
  /\{(?:LIMIT_[A-Z0-9_]+|PLAN_WARNINGS_TABLE|REPO_URL|LATEST_RELEASE_API)\}/;

/**
 * Sidebar groups for the docs site. A page not listed here must carry its own
 * `section:` in frontmatter; the sync refuses to guess, so a new page is never
 * dropped into the wrong group.
 */
const SECTION_BY_SLUG: Record<string, string> = {
  "agent-bus": "Getting started",
  "claude-and-chatgpt": "Getting started",
  "connect-agents": "Getting started",
  hosted: "Getting started",
  "self-hosting-costs": "Self-hosting",
  setup: "Self-hosting",
  uninstall: "Self-hosting",
  upgrade: "Self-hosting",
  "move-from-claude": "Getting started",
  "mcp-tools": "Reference",
  "runtime-api": "Reference",
  security: "Security",
};

/** Sidebar group order; anything else sorts after these, alphabetically. */
const SECTION_ORDER = [
  "Getting started",
  "Connectors",
  "Guides",
  "Reference",
  "Security",
  "Self-hosting",
];

export type DocSource = {
  /** Flat URL slug, from the file name. */
  slug: string;
  title: string;
  summary: string;
  order: number;
  section: string;
  /** The page body: frontmatter stripped, placeholders filled, links rewritten. */
  markdown: string;
  /** Repo-relative source path, for error messages and review. */
  file: string;
};

/** A Hub "pages" document, exactly the v1 schema (design 3.4). */
export type HubPage = {
  artifactId: string;
  /**
   * The newest version the publisher recorded, so the Hub CMS can say where a
   * pin stands without reading the artifact (the editor has no /api). Set when
   * the page is published; absent in an offline plan.
   */
  artifactVersion?: number;
  title: string;
  summary: string;
  section: string;
  order: number;
  status: "published";
};

/** The Hub "config"/"site" document. `nav` groups pages into sidebar sections. */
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
};

export type DocPlan = {
  docs: DocSource[];
  /** Pages keyed by slug, with artifactId "" until the page artifact is published. */
  pages: HubPage[];
  config: HubConfig;
};

type Frontmatter = {
  title: string;
  description: string;
  order: number;
  section?: string;
};

const fence = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/;

/**
 * Split a docs page into frontmatter and body. Throws with the file name, so a
 * broken page fails the sync instead of publishing something wrong.
 */
export function splitFrontmatter(
  raw: string,
  file = "docs page",
): { meta: Frontmatter; body: string } {
  const m = fence.exec(raw);
  if (!m) throw new Error(`${file}: no frontmatter block`);
  let parsed: unknown;
  try {
    parsed = parseYaml(m[1]);
  } catch (e) {
    throw new Error(`${file}: frontmatter is not YAML: ${String(e)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`${file}: frontmatter must be a mapping`);
  const y = parsed as Record<string, unknown>;
  const title = typeof y.title === "string" ? y.title.trim() : "";
  const description =
    typeof y.description === "string" ? y.description.trim() : "";
  const order = typeof y.order === "number" ? y.order : Number.NaN;
  if (!title) throw new Error(`${file}: frontmatter needs a title`);
  if (!description) throw new Error(`${file}: frontmatter needs a description`);
  if (!Number.isFinite(order))
    throw new Error(`${file}: frontmatter needs a numeric order`);
  if (y.section !== undefined && typeof y.section !== "string")
    throw new Error(`${file}: section must be a string`);
  return {
    meta: {
      title,
      description,
      order,
      section: typeof y.section === "string" ? y.section.trim() : undefined,
    },
    body: raw.slice(m[0].length),
  };
}

/**
 * Point the page's links at the docs site. The source still says
 * `](/docs/<slug>/)` (the landing route) and `https://open-artifacts.com/docs/`
 * (the landing host), because that is what readers of open-artifacts.com get
 * until Slice 2 flips the redirect.
 */
export function rewriteDocLinks(markdown: string): string {
  return markdown
    .replaceAll("](/download/)", "](https://open-artifacts.com/download/)")
    .replace(
      /(\]\(|https:\/\/open-artifacts\.com)\/docs\/connectors\/(?=[a-z0-9])/g,
      "$1/docs/connectors-",
    )
    .replaceAll("https://open-artifacts.com/docs/", `${DOCS_SITE}/`)
    .replaceAll("](/docs/", "](/");
}

/** Replace every placeholder, and refuse to publish a body that still has one. */
export function fillBody(
  body: string,
  placeholders: Record<string, string>,
  file = "docs page",
): string {
  const filled = fillPlaceholders(body, placeholders);
  const left = UNRESOLVED_RE.exec(filled);
  if (left) throw new Error(`${file}: unresolved placeholder ${left[0]}`);
  return filled;
}

/** The Hub has flat keys. Keep the connector namespace on its page and links. */
export function slugFromFile(name: string): string {
  return name.replace(/^connectors[\\/]/, "connectors-").replace(/\.md$/, "");
}

/** One Hub "pages" document for a source page. */
export function toHubPage(doc: DocSource, artifactId: string): HubPage {
  return {
    artifactId,
    title: doc.title,
    summary: doc.summary,
    section: doc.section,
    order: doc.order,
    status: "published",
  };
}

const sectionRank = (section: string) => {
  const i = SECTION_ORDER.indexOf(section);
  return i === -1 ? SECTION_ORDER.length : i;
};

/**
 * The Hub config document: title, tagline, and the sidebar in reading order.
 * Pages arrive sorted by `order` then slug, so the sidebar is stable.
 */
export function buildHubConfig(
  docs: DocSource[],
  opts: {
    title?: string;
    tagline?: string;
    homeSlug?: string;
    llmsSummary?: string;
  } = {},
): HubConfig {
  const groups = new Map<string, Array<{ slug: string; title: string }>>();
  for (const doc of docs) {
    const items = groups.get(doc.section) ?? [];
    items.push({ slug: doc.slug, title: doc.title });
    groups.set(doc.section, items);
  }
  const nav = [...groups.entries()]
    .sort(([a], [b]) => sectionRank(a) - sectionRank(b) || a.localeCompare(b))
    .map(([section, items]) => ({ section, items }));
  return {
    title: opts.title ?? "Open Artifacts docs",
    tagline:
      opts.tagline ??
      "Get started with Desktop, connect AI apps or self-host Open Artifacts.",
    kind: "docs",
    nav,
    ...(opts.homeSlug === undefined ? {} : { homeSlug: opts.homeSlug }),
    ...(opts.llmsSummary === undefined
      ? {}
      : { llmsSummary: opts.llmsSummary }),
  };
}

/** Read and prepare every docs page. Deterministic: same input, same plan. */
export async function readDocs(
  dir = DOCS_DIR,
  placeholders?: Record<string, string>,
): Promise<DocSource[]> {
  const fill = placeholders ?? (await docsPlaceholders());
  const names = (await readdir(dir, { recursive: true }))
    .filter((n) => n.endsWith(".md"))
    .sort();
  if (names.length === 0) throw new Error(`${dir}: no docs pages found`);
  const docs: DocSource[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const file = join(dir, name);
    const slug = slugFromFile(name);
    if (!SLUG_RE.test(slug))
      throw new Error(
        `${file}: "${slug}" is not a valid Hub slug (lowercase letters, digits, single dashes)`,
      );
    if (seen.has(slug)) throw new Error(`${file}: duplicate slug "${slug}"`);
    seen.add(slug);
    const raw = await readFile(file, "utf8");
    const { meta, body } = splitFrontmatter(raw, file);
    const section =
      meta.section ??
      SECTION_BY_SLUG[slug] ??
      (() => {
        throw new Error(
          `${file}: no sidebar section; add "section:" to its frontmatter or list it in SECTION_BY_SLUG`,
        );
      })();
    const markdown = `${rewriteDocLinks(fillBody(body, fill, file)).trim()}\n`;
    docs.push({
      slug,
      title: meta.title,
      summary: meta.description,
      order: meta.order,
      section,
      markdown,
      file,
    });
  }
  return docs.sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug));
}

/**
 * The whole sync, computed offline. `artifactIds` maps slug -> already
 * published page artifact, so a second run updates pages instead of creating
 * a new artifact for each.
 */
export async function planDocs(
  opts: {
    dir?: string;
    artifactIds?: Record<string, string>;
    placeholders?: Record<string, string>;
    title?: string;
    tagline?: string;
    homeSlug?: string;
    llmsSummary?: string;
  } = {},
): Promise<DocPlan> {
  const docs = await readDocs(opts.dir, opts.placeholders);
  return {
    docs,
    pages: docs.map((d) => toHubPage(d, opts.artifactIds?.[d.slug] ?? "")),
    config: buildHubConfig(docs, opts),
  };
}
