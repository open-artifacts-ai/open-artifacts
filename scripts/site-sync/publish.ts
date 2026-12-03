import type { DocPlan, HubPage } from "./docs.ts";

/**
 * The publish half of the docs sync (#3313): pushes a plan to an instance over
 * the REST API. Publishing is separated from planning so a dry run never needs
 * a network, and so tests can hand in a fake fetch.
 */

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export type Client = {
  /** Instance origin, e.g. https://artifacts.leourbina.com */
  apiUrl: string;
  /** Personal access token with publish and data-write scope. */
  token: string;
  fetch?: FetchLike;
};

export type PublishedDoc = {
  slug: string;
  artifactId: string;
  version: number;
  url: string;
  /** true when an existing page artifact got a new version. */
  updated: boolean;
};

export type PublishReport = {
  docs: PublishedDoc[];
  hubPages: string[];
  config: string;
};

/** A publish or data write the server refused: the status and its error body. */
export class ApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, what: string) {
    super(`${what}: ${status} ${body}`);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

async function call(
  client: Client,
  what: string,
  path: string,
  init: { method: "POST" | "PUT"; body: unknown },
): Promise<unknown> {
  const doFetch = client.fetch ?? fetch;
  const res = await doFetch(`${client.apiUrl.replace(/\/$/, "")}${path}`, {
    method: init.method,
    headers: {
      authorization: `Bearer ${client.token}`,
      "content-type": "application/json",
      // The docs site's pages are published by this tool, not a person.
      "user-agent": "oa-docs-sync (+https://open-artifacts.com)",
    },
    body: JSON.stringify(init.body),
  });
  const text = await res.text();
  if (!res.ok) throw new ApiError(res.status, text, what);
  return text ? (JSON.parse(text) as unknown) : null;
}

type PublishResult = { id: string; version: number; url: string };

/** Publish one docs page: a new public Markdown artifact, or a new version of it. */
export async function publishDoc(
  client: Client,
  doc: { slug: string; title: string; summary: string; markdown: string },
  existingId?: string,
): Promise<PublishedDoc> {
  const body = {
    title: doc.title,
    description: doc.summary,
    format: "markdown" as const,
    content: doc.markdown,
    // The page is public so the Hub can serve it; the Hub is what the domain
    // shows, and the page artifact is also readable on APP_HOST.
    visibility: "public" as const,
    message: `docs sync: ${doc.slug}`,
  };
  const out = (await call(
    client,
    `publish ${doc.slug}`,
    existingId
      ? `/api/v1/artifacts/${existingId}/versions`
      : "/api/v1/artifacts",
    { method: "POST", body },
  )) as PublishResult;
  return {
    slug: doc.slug,
    artifactId: out.id,
    version: out.version,
    url: out.url,
    updated: existingId !== undefined,
  };
}

/** Write one Hub "pages" document (PUT replaces the document; the Hub reads it whole). */
export async function writeHubPage(
  client: Client,
  hubId: string,
  slug: string,
  page: HubPage,
): Promise<void> {
  await call(client, `hub page ${slug}`, dataPath(hubId, "pages", slug), {
    method: "PUT",
    body: page,
  });
}

/** Write the Hub "config"/"site" document. */
export async function writeHubConfig(
  client: Client,
  hubId: string,
  config: DocPlan["config"],
): Promise<void> {
  await call(client, "hub config", dataPath(hubId, "config", "site"), {
    method: "PUT",
    body: config,
  });
}

function dataPath(hubId: string, col: string, doc: string): string {
  return `/api/v1/artifacts/${hubId}/data/${encodeURIComponent(col)}/${encodeURIComponent(doc)}`;
}

/**
 * Push a whole plan: one artifact per page, then the Hub's page documents and
 * its config. `existingIds` maps slug -> artifact id, so a second run versions
 * the same pages instead of creating new ones.
 */
export async function publishPlan(
  client: Client,
  plan: DocPlan,
  opts: { hubId: string; existingIds?: Record<string, string> },
): Promise<PublishReport> {
  const docs: PublishedDoc[] = [];
  for (const doc of plan.docs) {
    docs.push(await publishDoc(client, doc, opts.existingIds?.[doc.slug]));
  }
  const bySlug = new Map(docs.map((d) => [d.slug, d]));
  const hubPages: string[] = [];
  for (const doc of plan.docs) {
    const published = bySlug.get(doc.slug);
    if (!published) throw new Error(`${doc.slug}: page artifact missing`);
    const page: HubPage = {
      artifactId: published.artifactId,
      // #3313: the version just published, for the CMS's pin standing line.
      artifactVersion: published.version,
      title: doc.title,
      summary: doc.summary,
      section: doc.section,
      order: doc.order,
      status: "published",
    };
    await writeHubPage(client, opts.hubId, doc.slug, page);
    hubPages.push(doc.slug);
  }
  await writeHubConfig(client, opts.hubId, plan.config);
  return { docs, hubPages, config: "config/site" };
}
