import {
  isId,
  isValidSlug,
  newId,
  PersonHandleSchema,
  SLUG_MAX_LENGTH,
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

export const MAX_SLUG_ATTEMPTS = 8;

export const isSlugUniqueConflict = (err: unknown): boolean => {
  const msg = String((err as Error)?.message ?? err);
  return (
    msg.includes("UNIQUE constraint failed") &&
    (msg.includes("artifacts.owner_id, artifacts.slug") ||
      msg.includes("artifacts_owner_slug_live_idx"))
  );
};

const nextPrefix = (prefix: string): string =>
  prefix.slice(0, -1) +
  String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);

/**
 * Pick an unused live slug for `ownerId` derived from `base`, excluding
 * `excludeArtifactId` (so renaming an artifact doesn't collide with itself).
 *
 * Uses an indexed range scan (`slug >= lower and slug < upper`) rather than
 * `LIKE`, which both avoids SQLite's 50-byte `SQLITE_MAX_LIKE_PATTERN_LENGTH`
 * error on 51–64 char slugs and finds truncated suffixed siblings like
 * `a{62}-2` and `a{62}-3`.
 */
async function pickAvailableSlug(
  env: Env,
  ownerId: string,
  base: string,
  excludeArtifactId?: string,
): Promise<string> {
  const prefix =
    base.length > SLUG_MAX_LENGTH - 8
      ? base.slice(0, SLUG_MAX_LENGTH - 8).replace(/-+$/g, "") ||
        base.slice(0, 1)
      : base;
  const query =
    prefix.length < base.length
      ? env.DB.prepare(
          `select slug from artifacts
           where owner_id = ? and deleted_at is null and slug is not null
             and slug >= ? and slug < ?
             and (? is null or id <> ?)`,
        ).bind(
          ownerId,
          prefix,
          nextPrefix(prefix),
          excludeArtifactId ?? null,
          excludeArtifactId ?? null,
        )
      : env.DB.prepare(
          `select slug from artifacts
           where owner_id = ? and deleted_at is null and slug is not null
             and (slug = ? or (slug >= ? and slug < ?))
             and (? is null or id <> ?)`,
        ).bind(
          ownerId,
          base,
          `${base}-`,
          `${base}.`,
          excludeArtifactId ?? null,
          excludeArtifactId ?? null,
        );

  const { results } = await query.all<{ slug: string }>();
  const taken = new Set(results.map((r) => r.slug));
  if (!taken.has(base)) return base;
  for (let n = 2; n <= results.length + 10; n++) {
    const candidate = withSlugSuffix(base, String(n));
    if (!taken.has(candidate)) return candidate;
  }
  return withSlugSuffix(base, newId().slice(-6).toLowerCase());
}

/**
 * Statement that removes any stale redirect for `(ownerId, slug)` once
 * `artifactId` owns `slug` live (prevents redirect loops on A -> B -> A
 * renames or restores, and is a no-op if the artifact did not become live).
 */
export function clearSlugRedirectIfLiveStmt(
  env: Env,
  ownerId: string,
  slug: string,
  artifactId: string,
): D1PreparedStatement {
  return env.DB.prepare(
    `delete from artifact_slug_redirects
     where owner_id = ?1 and old_slug = ?2
       and exists (
         select 1 from artifacts
         where id = ?3 and owner_id = ?1 and slug = ?2 and deleted_at is null
       )`,
  ).bind(ownerId, slug, artifactId);
}

/**
 * Statement that removes stale `artifact_slug_redirects` rows for artifacts
 * whose ownership transferred from `fromOwnerId` to `toOwnerId`, gated on the
 * transfer actually having moved ownership in the same batch.
 */
export function deleteTransferredSlugRedirectsStmt(
  env: Env,
  fromOwnerId: string,
  toOwnerId: string,
  artifactIdsJson: string,
): D1PreparedStatement {
  return env.DB.prepare(
    `delete from artifact_slug_redirects
     where owner_id = ?1
       and artifact_id in (select value from json_each(?2))
       and exists (
         select 1 from artifacts a
         where a.id = artifact_slug_redirects.artifact_id
           and a.owner_id = ?3
       )`,
  ).bind(fromOwnerId, artifactIdsJson, toOwnerId);
}

/**
 * Assign a unique live slug to `artifactId` derived from `title`.
 *
 * When `opts.recordRedirect` (or `opts.recordRedirectFrom !== undefined`) is
 * set, atomically records `(owner_id, current_slug) -> artifact_id` in
 * `artifact_slug_redirects` from the current DB state (not a stale pre-read),
 * updates `artifacts.slug`, and deletes any stale redirect for the new slug in
 * a single `env.DB.batch(...)` with UNIQUE-conflict retry.
 */
export async function assignArtifactSlug(
  env: Env,
  ownerId: string,
  artifactId: string,
  title: string,
  opts?: { recordRedirect?: boolean; recordRedirectFrom?: string | null },
): Promise<string | null> {
  const base = slugify(title);
  const recordRedirect =
    opts?.recordRedirect ?? opts?.recordRedirectFrom !== undefined;

  for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt++) {
    const candidate =
      attempt < 4
        ? await pickAvailableSlug(env, ownerId, base, artifactId)
        : withSlugSuffix(base, newId().slice(-6).toLowerCase());
    const stmts: D1PreparedStatement[] = [];
    if (recordRedirect) {
      stmts.push(
        env.DB.prepare(
          `insert into artifact_slug_redirects (owner_id, old_slug, artifact_id, created_at)
           select owner_id, slug, id, ?1
           from artifacts
           where id = ?2 and owner_id = ?3 and deleted_at is null
             and slug is not null and slug <> ?4
           on conflict(owner_id, old_slug) do update set
             artifact_id = excluded.artifact_id,
             created_at = excluded.created_at`,
        ).bind(Date.now(), artifactId, ownerId, candidate),
      );
    }
    const updateIdx = stmts.length;
    stmts.push(
      env.DB.prepare(
        `update artifacts set slug = ?1
         where id = ?2 and owner_id = ?3 and deleted_at is null`,
      ).bind(candidate, artifactId, ownerId),
      clearSlugRedirectIfLiveStmt(env, ownerId, candidate, artifactId),
    );
    try {
      const results = await env.DB.batch(stmts);
      if (!results[updateIdx]?.meta.changes) return null;
      return candidate;
    } catch (err) {
      if (!isSlugUniqueConflict(err) || attempt === MAX_SLUG_ATTEMPTS - 1)
        throw err;
    }
  }
  return null;
}

/**
 * Pick an available slug candidate for `undelete()` to apply atomically inside
 * its restore batch (with UNIQUE-conflict retry). Does NOT mutate the DB.
 */
export async function pickRestoreSlug(
  env: Env,
  ownerId: string,
  artifactId: string,
  title: string,
  currentSlug: string | null,
  attempt = 0,
): Promise<string> {
  const desired =
    currentSlug && isValidSlug(currentSlug) ? currentSlug : slugify(title);
  return attempt < 4
    ? pickAvailableSlug(env, ownerId, desired, artifactId)
    : withSlugSuffix(desired, newId().slice(-6).toLowerCase());
}

export type ResolvedSlugTarget = {
  kind: "current" | "redirect";
  ownerId: string;
  ownerHandle: string;
  artifactId: string;
  currentSlug: string;
};

/**
 * Resolve `(handle, slug)`. The owner is the live `users.handle` first, then
 * (#4296) `user_handle_redirects` for a handle its user has since changed.
 * The slug is the owner's live artifact slug first, then
 * `artifact_slug_redirects`. A match through either redirect table is
 * `kind: "redirect"` to `/@<current-handle>/<current-slug>`.
 *
 * Never performs authorization: the caller MUST authorize `target.artifactId`
 * BEFORE revealing whether a redirect or page exists (private-slug
 * non-enumeration).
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

  let viaHandleRedirect = false;
  let owner = await env.DB.prepare(
    "select id, handle from users where handle = ? and status = 'active' limit 1",
  )
    .bind(parsedHandle.data)
    .first<{ id: string; handle: string }>();
  if (!owner) {
    // #4296: a previous handle of a user who still has a live one. A handle
    // someone else holds live never reaches here (live wins, and claiming a
    // handle deletes its redirect row).
    owner = await env.DB.prepare(
      `select u.id as id, u.handle as handle
       from user_handle_redirects r
       join users u on u.id = r.user_id
       where r.old_handle = ? and u.status = 'active'
         and u.handle is not null and u.handle <> r.old_handle
       limit 1`,
    )
      .bind(parsedHandle.data)
      .first<{ id: string; handle: string }>();
    if (!owner) return null;
    viaHandleRedirect = true;
  }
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
      kind: viaHandleRedirect ? "redirect" : "current",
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
    kind:
      !viaHandleRedirect && redir.currentSlug === slug ? "current" : "redirect",
    ownerId: owner.id,
    ownerHandle,
    artifactId: redir.artifactId,
    currentSlug: redir.currentSlug,
  };
}

/** Why an explicit slug change was refused (#4296). */
export type SetSlugOutcome =
  | { ok: true; slug: string; changed: boolean }
  | { ok: false; reason: "taken" | "gone" };

/**
 * #4296: set `artifactId`'s slug to an explicit, already-validated `slug`.
 *
 * In one batch: records `(owner_id, old_slug) -> artifact_id` from the
 * current DB state (not a stale pre-read), updates `artifacts.slug`, and
 * deletes any stale redirect for the newly claimed slug (so an A -> B -> A
 * change never loops). Refuses a slug another live artifact of the same owner
 * holds; a slug that only lives on as another artifact's redirect is claimed,
 * and that redirect row goes.
 */
export async function setArtifactSlug(
  env: Env,
  ownerId: string,
  artifactId: string,
  slug: string,
): Promise<SetSlugOutcome> {
  const row = await env.DB.prepare(
    "select slug from artifacts where id = ? and owner_id = ? and deleted_at is null",
  )
    .bind(artifactId, ownerId)
    .first<{ slug: string | null }>();
  if (!row) return { ok: false, reason: "gone" };
  if (row.slug === slug) return { ok: true, slug, changed: false };
  const taken = await env.DB.prepare(
    `select 1 from artifacts
     where owner_id = ? and slug = ? and deleted_at is null and id <> ?
     limit 1`,
  )
    .bind(ownerId, slug, artifactId)
    .first();
  if (taken) return { ok: false, reason: "taken" };
  try {
    const results = await env.DB.batch([
      env.DB.prepare(
        `insert into artifact_slug_redirects (owner_id, old_slug, artifact_id, created_at)
         select owner_id, slug, id, ?1
         from artifacts
         where id = ?2 and owner_id = ?3 and deleted_at is null
           and slug is not null and slug <> ?4
         on conflict(owner_id, old_slug) do update set
           artifact_id = excluded.artifact_id,
           created_at = excluded.created_at`,
      ).bind(Date.now(), artifactId, ownerId, slug),
      env.DB.prepare(
        `update artifacts set slug = ?1
         where id = ?2 and owner_id = ?3 and deleted_at is null`,
      ).bind(slug, artifactId, ownerId),
      clearSlugRedirectIfLiveStmt(env, ownerId, slug, artifactId),
    ]);
    if (!results[1]?.meta.changes) return { ok: false, reason: "gone" };
  } catch (err) {
    if (isSlugUniqueConflict(err)) return { ok: false, reason: "taken" };
    throw err;
  }
  return { ok: true, slug, changed: true };
}

/**
 * #4296: statements that keep `user_handle_redirects` right when `userId`
 * moves to `newHandle`, for the caller's batch around its `users` update.
 *
 * `before` (runs ahead of the update) records the user's current handle as a
 * redirect, guarded by the same "not taken" check the update uses, so a
 * refused change records nothing. `after` deletes any redirect for
 * `newHandle` once the user holds it live: the live handle always wins, both
 * for a user taking back an old handle and for anyone else claiming it.
 */
export function handleChangeStmts(
  env: Env,
  userId: string,
  newHandle: string,
  now = Date.now(),
): { before: D1PreparedStatement; after: D1PreparedStatement } {
  return {
    before: env.DB.prepare(
      `insert into user_handle_redirects (old_handle, user_id, created_at)
       select handle, id, ?3 from users
       where id = ?1 and handle is not null and handle <> ?2
         and not exists (select 1 from users where handle = ?2 and id <> ?1)
       on conflict(old_handle) do update set
         user_id = excluded.user_id,
         created_at = excluded.created_at`,
    ).bind(userId, newHandle, now),
    after: env.DB.prepare(
      `delete from user_handle_redirects
       where old_handle = ?2
         and exists (select 1 from users where id = ?1 and handle = ?2)`,
    ).bind(userId, newHandle),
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
