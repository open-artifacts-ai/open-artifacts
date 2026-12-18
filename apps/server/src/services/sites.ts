// #3313: the custom-domain site registry. SITE_HOSTS (a Worker var) is the
// infrastructure allowlist; this table is the mutable mapping of a hostname to
// the artifact it serves and how. Every read here is a live D1 read: a site
// removed, or an artifact made private or deleted, stops serving at once.
import type { Member } from "@oa/shared";
import { accessLevel, callerOf } from "../auth/authz.js";
import { sealedRaw } from "../auth/sealed.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";

export type SiteMode = "single" | "hub";

export type Site = {
  host: string;
  artifactId: string;
  mode: SiteMode;
  /** #3313: crawlers may index the site unless this is false. */
  robotsIndex: boolean;
  createdAt: number;
  updatedAt: number;
};

type Row = {
  host: string;
  artifactId: string;
  mode: string;
  robotsIndex: number;
  createdAt: number;
  updatedAt: number;
};

const SELECT = `select host, artifact_id as artifactId, mode, robots_index as robotsIndex, created_at as createdAt, updated_at as updatedAt from sites`;

const toSite = (r: Row): Site => ({
  host: r.host,
  artifactId: r.artifactId,
  mode: r.mode === "hub" ? "hub" : "single",
  robotsIndex: r.robotsIndex === 1,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

/** Every site this install serves, by hostname. */
export async function listSites(env: Env): Promise<Site[]> {
  const { results } = await stmt(env.DB, `${SELECT} order by host`).all<Row>();
  return results.map(toSite);
}

/** One host's row, or null: the siteApp looks this up on every request. */
export async function siteByHost(env: Env, host: string): Promise<Site | null> {
  const r = await stmt(env.DB, `${SELECT} where host = ?1`)
    .bind(host)
    .first<Row>();
  return r ? toSite(r) : null;
}

/**
 * Point `host` at `artifactId` (#3313). Refuses an artifact the caller cannot
 * serve publicly: it must be public, not deleted, and html for a single site;
 * a hub site also needs live data the owner writes (db + viewer capabilities,
 * dataWriters "editors").
 */
export async function upsertSite(
  env: Env,
  actor: Member,
  host: string,
  input: { artifactId: string; mode: SiteMode; robotsIndex?: boolean },
  now: number,
): Promise<Site> {
  // The actor's own read authority comes first: a page they cannot read (not
  // theirs, or sealed Memory of another member) answers exactly as a missing
  // id, whatever its folder, visibility or format (rule 11). Only a page they
  // can read may name a reason.
  const access = await accessLevel(env, callerOf(actor), input.artifactId);
  if (!access) throw new ApiError("not_found", "No such artifact");
  // The row as it is now: a site may only serve what is public and present.
  const art = await stmt(
    env.DB,
    `select visibility, format, native_design as nativeDesign, deleted_at as deletedAt, capabilities,
       data_writers as dataWriters,
       ${sealedRaw()} as sealed
       from artifacts where id = ?1`,
  )
    .bind(input.artifactId)
    .first<{
      visibility: string;
      format: string;
      nativeDesign: number;
      deletedAt: number | null;
      capabilities: string;
      dataWriters: string;
      sealed: number;
    }>();
  if (!art || art.deletedAt !== null)
    throw new ApiError("not_found", "No such artifact");
  // A sealed folder's pages are never public (memory, #1218): the refusal
  // names its reason before the public check, which would only say "not public".
  if (art.sealed)
    throw new ApiError(
      "sealed_folder",
      "This page is in a sealed folder and cannot be served as a site",
    );
  if (art.visibility !== "public")
    throw new ApiError("bad_request", "A site must serve a public artifact");
  if (art.format !== "html" || art.nativeDesign === 1)
    throw new ApiError("bad_request", "A site must serve an HTML artifact");
  let caps: { db?: boolean; viewer?: boolean } = {};
  try {
    caps = JSON.parse(art.capabilities) as { db?: boolean; viewer?: boolean };
  } catch {
    // A malformed value reads as no capabilities, so a hub site is refused.
  }
  if (input.mode === "hub") {
    // Design 3.2: a hub is edited by the org's editors, so it must say so.
    if (!(caps.db === true && caps.viewer === true))
      throw new ApiError(
        "bad_request",
        "A hub site needs an artifact with live data and a viewer",
      );
    if (art.dataWriters !== "editors")
      throw new ApiError(
        "bad_request",
        "A hub site needs an artifact whose live data the editors write (dataWriters: editors)",
      );
  }
  await stmt(
    env.DB,
    `insert into sites (host, artifact_id, mode, robots_index, created_by, created_at, updated_at)
     values (?1, ?2, ?3, COALESCE(?4, 1), ?5, ?6, ?6)
     on conflict(host) do update set
       artifact_id = excluded.artifact_id,
       mode = excluded.mode,
       robots_index = COALESCE(?4, sites.robots_index),
       updated_at = excluded.updated_at`,
  )
    .bind(
      host,
      input.artifactId,
      input.mode,
      input.robotsIndex === undefined ? null : input.robotsIndex ? 1 : 0,
      actor.id,
      now,
    )
    .run();
  const site = await siteByHost(env, host);
  if (!site) throw new ApiError("internal", "The site did not save");
  return site;
}

/** Removes the row; false when there was none (DELETE stays idempotent). */
export async function deleteSite(env: Env, host: string): Promise<boolean> {
  const r = await stmt(env.DB, "delete from sites where host = ?1")
    .bind(host)
    .run();
  return (r.meta.changes ?? 0) > 0;
}
