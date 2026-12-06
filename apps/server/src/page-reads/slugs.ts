import {
  isId,
  isValidSlug,
  newId,
  PersonHandleSchema,
  slugify,
  viewerPath,
  withSlugSuffix,
} from "@oa/shared";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { artifacts } from "../db/schema.js";
import type { Env } from "../env.js";
import { appOrigin } from "../http/errors.js";
import { publicServableSql } from "./sealed.js";

const MAX_SLUG_ATTEMPTS = 8;

const isSlugUniqueConflict = (err: unknown): boolean => {
  const msg = String((err as Error)?.message ?? err);
  return (
    msg.includes("UNIQUE constraint failed") &&
    (msg.includes("artifacts.owner_id, artifacts.slug") ||
      msg.includes("artifacts_owner_slug_live_idx"))
  );
};

/**
 * Pick an unused live slug for `ownerId` derived from `base`, excluding
 * `excludeArtifactId` (so renaming an artifact doesn't collide with itself).
 */
async function pickAvailableSlug(
  env: Env,
  ownerId: string,
  base: string,
  excludeArtifactId?: string,
): Promise<string> {
  const { results } = await env.DB.prepare(
    `select slug from artifacts
     where owner_id = ? and deleted_at is null and slug is not null
       and (slug = ? or slug like ? escape '\\')
       and (? is null or id <> ?)`,
  )
    .bind(
      ownerId,
      base,
      `${base.replace(/[%_\\]/g, "\\$&")}-%`,
      excludeArtifactId ?? null,
      excludeArtifactId ?? null,
    )
    .all<{ slug: string }>();
  const taken = new Set(results.map((r) => r.slug));
  if (!taken.has(base)) return base;
  for (let n = 2; n <= results.length + 10; n++) {
    const candidate = withSlugSuffix(base, String(n));
    if (!taken.has(candidate)) return candidate;
  }
  return withSlugSuffix(base, newId().slice(-6).toLowerCase());
}

/**
 * Assign a unique live slug to `artifactId` derived from `title`.
 *
 * When `opts.recordRedirectFrom` is provided (a rename) and differs from the
 * newly assigned slug, records `(owner_id, old_slug) -> artifact_id` in
 * `artifact_slug_redirects` so old `/@<handle>/<old-slug>` URLs permanently
 * redirect. Always removes any stale redirect row matching `(owner_id, new_slug)`
 * so renaming back to an earlier slug never forms a redirect loop.
 */
export async function assignArtifactSlug(
  env: Env,
  ownerId: string,
  artifactId: string,
  title: string,
  opts?: { recordRedirectFrom?: string | null },
): Promise<string | null> {
  const base = slugify(title);
  const oldSlug = opts?.recordRedirectFrom ?? null;
  if (oldSlug && oldSlug === base) return oldSlug;

  let assigned: string | null = null;
  for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt++) {
    const candidate =
      attempt === 0
        ? await pickAvailableSlug(env, ownerId, base, artifactId)
        : attempt < 4
          ? await pickAvailableSlug(env, ownerId, base, artifactId)
          : withSlugSuffix(base, newId().slice(-6).toLowerCase());
    try {
      const res = await env.DB.prepare(
        `update artifacts set slug = ?
         where id = ? and owner_id = ? and deleted_at is null`,
      )
        .bind(candidate, artifactId, ownerId)
        .run();
      if (!res.meta.changes) return null;
      assigned = candidate;
      break;
    } catch (err) {
      if (!isSlugUniqueConflict(err) || attempt === MAX_SLUG_ATTEMPTS - 1)
        throw err;
    }
  }
  if (!assigned) return null;

  const stmts: D1PreparedStatement[] = [
    // Never leave a redirect row for the slug now owned by a live artifact
    // (prevents redirect loops on A -> B -> A renames).
    env.DB.prepare(
      "delete from artifact_slug_redirects where owner_id = ? and old_slug = ?",
    ).bind(ownerId, assigned),
  ];
  if (oldSlug && oldSlug !== assigned) {
    stmts.push(
      env.DB.prepare(
        `insert into artifact_slug_redirects (owner_id, old_slug, artifact_id, created_at)
         values (?, ?, ?, ?)
         on conflict(owner_id, old_slug) do update set
           artifact_id = excluded.artifact_id,
           created_at = excluded.created_at`,
      ).bind(ownerId, oldSlug, artifactId, Date.now()),
    );
  }
  await env.DB.batch(stmts);
  return assigned;
}

/**
 * Prepare a trashed artifact's slug right before `undelete()` clears
 * `deleted_at`, so restoring a page whose original slug was claimed while
 * trashed never hits a UNIQUE constraint error on `artifacts_owner_slug_live_idx`.
 */
export async function ensureSlugForRestore(
  env: Env,
  ownerId: string,
  artifactId: string,
  title: string,
  currentSlug: string | null,
): Promise<string> {
  const desired =
    currentSlug && isValidSlug(currentSlug) ? currentSlug : slugify(title);
  const available = await pickAvailableSlug(env, ownerId, desired, artifactId);
  if (available !== currentSlug) {
    await env.DB.prepare(
      "update artifacts set slug = ? where id = ? and owner_id = ? and deleted_at is not null",
    )
      .bind(available, artifactId, ownerId)
      .run();
  }
  await env.DB.prepare(
    "delete from artifact_slug_redirects where owner_id = ? and old_slug = ?",
  )
    .bind(ownerId, available)
    .run();
  return available;
}

export type ResolvedSlugTarget = {
  kind: "current" | "redirect";
  ownerId: string;
  ownerHandle: string;
  artifactId: string;
  currentSlug: string;
};

/**
 * Resolve `(handle, slug)` against live artifacts first, then
 * `artifact_slug_redirects`. Never performs authorization: the caller MUST
 * authorize `target.artifactId` BEFORE revealing whether a redirect or page
 * exists (private-slug non-enumeration).
 */
export async function resolveSlugTarget(
  env: Env,
  rawHandle: string,
  rawSlug: string,
): Promise<ResolvedSlugTarget | null> {
  const parsedHandle = PersonHandleSchema.safeParse(rawHandle);
  if (!parsedHandle.success) return null;
  const slug = rawSlug.toLowerCase();
  if (!isValidSlug(slug)) return null;

  const owner = await env.DB.prepare(
    "select id, handle from users where handle = ? and status = 'active' limit 1",
  )
    .bind(parsedHandle.data)
    .first<{ id: string; handle: string }>();
  if (!owner) return null;
  const ownerHandle = owner.handle.toLowerCase();

  const current = await env.DB.prepare(
    `select id, slug from artifacts
     where owner_id = ? and slug = ? and deleted_at is null
     limit 1`,
  )
    .bind(owner.id, slug)
    .first<{ id: string; slug: string }>();
  if (current) {
    return {
      kind: "current",
      ownerId: owner.id,
      ownerHandle,
      artifactId: current.id,
      currentSlug: current.slug,
    };
  }

  const redir = await env.DB.prepare(
    `select r.artifact_id as artifactId, a.slug as currentSlug
     from artifact_slug_redirects r
     join artifacts a on a.id = r.artifact_id
     where r.owner_id = ? and r.old_slug = ?
       and a.owner_id = r.owner_id
       and a.deleted_at is null
       and a.slug is not null
     limit 1`,
  )
    .bind(owner.id, slug)
    .first<{ artifactId: string; currentSlug: string }>();
  if (!redir || !isValidSlug(redir.currentSlug)) return null;

  return {
    kind: redir.currentSlug === slug ? "current" : "redirect",
    ownerId: owner.id,
    ownerHandle,
    artifactId: redir.artifactId,
    currentSlug: redir.currentSlug,
  };
}

/** Look up a user's active handle (lowercased), or null if unset. */
export async function ownerHandleOf(
  env: Env,
  ownerId: string,
): Promise<string | null> {
  const row = await env.DB.prepare(
    "select handle from users where id = ? and status = 'active' limit 1",
  )
    .bind(ownerId)
    .first<{ handle: string | null }>();
  return row?.handle ? row.handle.toLowerCase() : null;
}

const INVISIBLE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;
const clean = (s: string) => s.replace(INVISIBLE, "");

export type PublicPageOg = {
  title: string;
  description: string | null;
  url: string;
  image: string | null;
};

/** Public, live page OG metadata for slug shell rendering; private/missing/deleted is null. */
export async function publicOgForPage(
  env: Env,
  id: string,
): Promise<PublicPageOg | null> {
  if (!isId(id)) return null;
  const a = (
    await getDb(env)
      .select({
        title: artifacts.title,
        description: artifacts.description,
        hasThumbnail: artifacts.hasThumbnail,
      })
      .from(artifacts)
      .where(and(eq(artifacts.id, id), publicServableSql()))
      .limit(1)
  )[0];
  if (!a) return null;
  const origin = appOrigin(env);
  return {
    title: clean(a.title),
    description: a.description
      ? Array.from(clean(a.description)).slice(0, 300).join("")
      : null,
    url: origin + viewerPath(id),
    image: a.hasThumbnail ? `${origin}/api/v1/artifacts/${id}/thumbnail` : null,
  };
}
