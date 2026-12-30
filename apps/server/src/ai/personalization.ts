import {
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  ASSISTANT_AVATAR_MAX_BYTES,
  ASSISTANT_AVATAR_TYPES,
  ASSISTANT_HANDLE_RE,
  type AssistantAvatar,
  type AssistantAvatarMimeType,
  type AssistantHandleCheck,
  type AssistantIdentity,
  type AssistantIdentityPatch,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_FLAG,
  isValidAssistantAnimal,
  type Member,
  newId,
  PRESENCE_PALETTE_SIZE,
  R,
  validateAssistantHandleFormat,
} from "@oa/shared";
import { requireFreeStorage } from "../billing/caps.js";
import { stmt } from "../db/stmt.js";
import { takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { type FlagUser, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import {
  deleteAssistantAvatarBlob,
  getAssistantAvatarBlob,
  putAssistantAvatarBlob,
} from "../page-reads/index.js";
import { busOn, busView } from "../services/bus.js";
import { readPicture } from "../services/picture-image.js";
import { syncWorkspaceBusRolesForUser } from "../services/workspace-bus-roles.js";

/** Max declared image side/pixel count to stop decompression bombs. */
const MAX_AVATAR_SIDE = 16_384;
const MAX_AVATAR_PIXELS = 50_000_000;
/** Max custom avatar uploads per member per day. */
const AVATAR_UPLOADS_PER_DAY = 30;
/** TTL for cached per-owner bus role snapshots (kept fresh on role mutations in services/bus.ts). */
const BUS_ROLE_SYNC_TTL_MS = 10 * 60_000;
/** Bounded parallel DO reads per batch when syncing workspace bus roles. */
const BUS_ROLE_SYNC_CONCURRENCY = 10;
/** Max live hub RPCs performed in a single request; larger workspaces converge across calls. */
const BUS_ROLE_MAX_HUB_SYNC_PER_REQ = 100;

const ALLOWED_AVATAR_MIMES = new Set<string>(ASSISTANT_AVATAR_TYPES);

export function isAllowedAvatarMime(
  mime: string | null | undefined,
): mime is AssistantAvatarMimeType {
  return typeof mime === "string" && ALLOWED_AVATAR_MIMES.has(mime);
}

export type AssistantPersonalizationRow = {
  user_id: string;
  handle: string | null;
  handle_lower: string | null;
  avatar_kind: string | null;
  avatar_key: string | null;
  avatar_type: string | null;
  avatar_animal: string | null;
  avatar_color: number | null;
  avatar_version: number | null;
  updated_at: number | null;
};

const PERSONALIZATION_COLS = `user_id, handle, handle_lower, avatar_kind, avatar_key, avatar_type, avatar_animal, avatar_color, avatar_version, updated_at`;

/**
 * Matches any non-erased workspace member whose explicit handle OR effective
 * display name collides case-insensitively with `?handleLower`.
 */
const USER_COLLIDES_WITH_HANDLE_SQL = (param: string) => `exists (
  select 1 from users
   where erased_at is null
     and (
       lower(handle) = ${param}
       or lower(trim(display_name)) = ${param}
       or (display_name is null and lower(trim(name)) = ${param})
     )
)`;

/** Fail-closed evaluation of `ai.assistant_personalization` (also requires `agents.hosted_ai`). */
export async function isAssistantPersonalizationEnabled(
  env: Env,
  user: FlagUser,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> {
  const flags = await runtimeFlags(env, user, ctx, { allowStale: false });
  return (
    flags[HOSTED_AI_FLAG] === true &&
    flags[AI_ASSISTANT_PERSONALIZATION_FLAG] === true
  );
}

export function avatarOfRow(
  row: Pick<
    AssistantPersonalizationRow,
    | "user_id"
    | "avatar_kind"
    | "avatar_key"
    | "avatar_type"
    | "avatar_animal"
    | "avatar_color"
    | "avatar_version"
  >,
): AssistantAvatar {
  if (
    row.avatar_kind === "upload" &&
    row.avatar_key &&
    isAllowedAvatarMime(row.avatar_type) &&
    typeof row.avatar_version === "number" &&
    row.avatar_version >= 1
  ) {
    return {
      kind: "upload",
      url: R.assistantAvatar(row.user_id, row.avatar_version),
      version: row.avatar_version,
    };
  }
  if (
    row.avatar_kind === "animal" &&
    row.avatar_animal &&
    isValidAssistantAnimal(row.avatar_animal) &&
    typeof row.avatar_color === "number" &&
    Number.isInteger(row.avatar_color) &&
    row.avatar_color >= 0 &&
    row.avatar_color < PRESENCE_PALETTE_SIZE
  ) {
    return {
      kind: "animal",
      animal: row.avatar_animal,
      color: row.avatar_color,
    };
  }
  return { kind: "default" };
}

export function identityOfRow(
  row: AssistantPersonalizationRow | null | undefined,
): AssistantIdentity {
  const handle =
    row?.handle && ASSISTANT_HANDLE_RE.test(row.handle) ? row.handle : null;
  return {
    handle,
    displayHandle: handle ? `@${handle}` : HOSTED_AI_AGENT_HANDLE,
    fallbackHandle: HOSTED_AI_AGENT_HANDLE,
    avatar: row ? avatarOfRow(row) : { kind: "default" },
    updatedAt:
      row?.updated_at != null ? new Date(row.updated_at).toISOString() : null,
  };
}

/** Reads one member's assistant personalization (callers gate behind `ai.assistant_personalization`). */
export async function getAssistantIdentity(
  env: Env,
  userId: string,
): Promise<AssistantIdentity> {
  const row = await stmt(
    env.DB,
    `select ${PERSONALIZATION_COLS} from assistant_prefs where user_id = ?1`,
  )
    .bind(userId)
    .first<AssistantPersonalizationRow>();
  return identityOfRow(row);
}

/** Batched read of assistant personalizations for a set of owner user IDs. */
export async function getAssistantIdentitiesForUsers(
  env: Env,
  userIds: Iterable<string>,
): Promise<Map<string, AssistantIdentity>> {
  const unique = [...new Set(userIds)].filter(Boolean);
  const out = new Map<string, AssistantIdentity>();
  if (unique.length === 0) return out;
  for (let i = 0; i < unique.length; i += 90) {
    const chunk = unique.slice(i, i + 90);
    const { results } = await stmt(
      env.DB,
      `select ${PERSONALIZATION_COLS} from assistant_prefs where user_id in (select value from json_each(?1))`,
    )
      .bind(JSON.stringify(chunk))
      .all<AssistantPersonalizationRow>();
    for (const row of results) {
      out.set(row.user_id, identityOfRow(row));
    }
  }
  return out;
}

/**
 * Checks whether any OTHER workspace member owns `handleLower` as their
 * personalized assistant handle. Used to block cross-member invocation and
 * prevent silent fallback to a same-named local bus agent (#6108).
 */
export async function findOtherAssistantHandles(
  env: Env,
  callerUserId: string,
  names: Iterable<string>,
): Promise<Map<string, string>> {
  const lowers = [
    ...new Set(
      [...names]
        .map((n) => n.trim().replace(/^@/, "").toLowerCase())
        .filter((n) => n.length >= 2 && n.length <= 24),
    ),
  ];
  const out = new Map<string, string>();
  if (lowers.length === 0) return out;
  for (let i = 0; i < lowers.length; i += 90) {
    const chunk = lowers.slice(i, i + 90);
    const { results } = await stmt(
      env.DB,
      `select handle, handle_lower
         from assistant_prefs
        where user_id <> ?1
          and handle_lower in (select value from json_each(?2))`,
    )
      .bind(callerUserId, JSON.stringify(chunk))
      .all<{ handle: string | null; handle_lower: string | null }>();
    for (const r of results) {
      if (r.handle && r.handle_lower) out.set(r.handle_lower, r.handle);
    }
  }
  return out;
}

function busRolesUnavailable(): ApiError {
  return new ApiError(
    "storage_unavailable",
    "Couldn't verify workspace bus roles right now. Try again in a moment.",
    { reason: "bus_roles_unavailable" },
  );
}

/**
 * Authoritative, bounded, fail-closed workspace bus role lookup:
 * - Backed by D1 `workspace_bus_roles` + `workspace_bus_role_sync` (updated on
 *   role mutations in `services/bus.ts`), eliminating per-keystroke fanout on
 *   repeated `GET /handle` checks while never silently truncating at 50 owners.
 * - Syncs at most `BUS_ROLE_MAX_HUB_SYNC_PER_REQ` owners per request and
 *   persists each synced owner's roles & timestamp into D1 before returning, so
 *   large (>100-owner) workspaces make guaranteed forward progress and converge
 *   in `ceil(N / batch)` calls instead of stalling permanently.
 * - Fails closed (`503 storage_unavailable`) if any hub throws/returns
 *   `read: false` OR if any stale owners remain un-synced after this request's
 *   bounded batch (unless a colliding role was already found).
 */
async function matchesActiveBusRole(
  env: Env,
  handleLower: string,
  opts: { authoritative: boolean; now: number },
): Promise<boolean> {
  if (!busOn(env)) return false;

  // Fast D1 index hit on non-authoritative checks (zero hub RPCs).
  if (!opts.authoritative) {
    const cachedHit = await stmt(
      env.DB,
      `select 1 as hit from workspace_bus_roles where role_name_lower = ?1 limit 1`,
    )
      .bind(handleLower)
      .first<{ hit: number }>();
    if (cachedHit) return true;
  }

  let owners: { user_id: string; synced_at: number | null }[];
  try {
    const res = await stmt(
      env.DB,
      `select m.user_id, s.synced_at
         from (
           select distinct user_id
             from bus_machines
            where revoked_at is null
              and last_used_at is not null
         ) m
         join users u on u.id = m.user_id and u.erased_at is null
         left join workspace_bus_role_sync s on s.user_id = m.user_id
        order by coalesce(s.synced_at, 0) asc, m.user_id asc`,
    ).all<{ user_id: string; synced_at: number | null }>();
    owners = res.results;
  } catch (err) {
    logWarn("assistant_handle_bus_machines_read_failed", err);
    throw busRolesUnavailable();
  }

  const stale = owners.filter(
    (o) =>
      o.synced_at === null || opts.now - o.synced_at >= BUS_ROLE_SYNC_TTL_MS,
  );
  // On PATCH (authoritative): live-verify every connected owner when within the
  // per-request RPC bound so newly created roles or failing hubs are caught
  // immediately; for large (>100-owner) workspaces, incrementally sync stale
  // owners in bounded per-request batches (persisting progress) and fail closed
  // until all owners are synced.
  const toSync =
    opts.authoritative && owners.length <= BUS_ROLE_MAX_HUB_SYNC_PER_REQ
      ? owners
      : stale;
  const batchToSync = toSync.slice(0, BUS_ROLE_MAX_HUB_SYNC_PER_REQ);
  const remainingStale = toSync.length - batchToSync.length;

  let matched = false;
  for (let i = 0; i < batchToSync.length; i += BUS_ROLE_SYNC_CONCURRENCY) {
    const batch = batchToSync.slice(i, i + BUS_ROLE_SYNC_CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map(async ({ user_id }) => {
        const view = await busView(env, user_id, { roles: true });
        if (!view.read) {
          throw busRolesUnavailable();
        }
        const roles = view.roles ?? [];
        await syncWorkspaceBusRolesForUser(env, user_id, roles, opts.now);
        return roles.some(
          (r) => !r.autoName && r.name.trim().toLowerCase() === handleLower,
        );
      }),
    );
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        throw busRolesUnavailable();
      }
      if (outcome.value) matched = true;
    }
  }

  if (matched) return true;

  const hit = await stmt(
    env.DB,
    `select 1 as hit from workspace_bus_roles where role_name_lower = ?1 limit 1`,
  )
    .bind(handleLower)
    .first<{ hit: number }>();
  if (hit) return true;

  // Progress was persisted above, but un-synced owners remain: fail closed so
  // an incomplete index never claims availability or lets a save slip through.
  if (remainingStale > 0) {
    throw busRolesUnavailable();
  }

  return false;
}

/**
 * Checks handle syntax, reserved words, member handles/display names, other
 * members' assistant handles, and active workspace bus roles (`unique_workspace_wide`).
 */
export async function checkAssistantHandleAvailability(
  env: Env,
  userId: string,
  raw: string,
  opts?: { authoritative?: boolean; now?: number },
): Promise<AssistantHandleCheck> {
  const fmt = validateAssistantHandleFormat(raw);
  if (!fmt.ok) {
    return {
      available: false,
      reason: fmt.reason,
      message: fmt.message,
    };
  }
  const { handle, handleLower } = fmt;

  // 1. Reject collision with any non-erased workspace member handle OR display name.
  const memberHit = await stmt(
    env.DB,
    `select 1 as hit where ${USER_COLLIDES_WITH_HANDLE_SQL("?1")}`,
  )
    .bind(handleLower)
    .first<{ hit: number }>();
  if (memberHit) {
    return {
      available: false,
      reason: "taken_member",
      message: `@${handle} is already taken by a teammate in this workspace.`,
    };
  }

  // 2. Reject collision with another member's personalized assistant handle.
  const assistantHit = await stmt(
    env.DB,
    `select user_id from assistant_prefs where handle_lower = ?1 and user_id <> ?2 limit 1`,
  )
    .bind(handleLower, userId)
    .first<{ user_id: string }>();
  if (assistantHit) {
    return {
      available: false,
      reason: "taken_assistant",
      message: `@${handle} is already taken by a teammate in this workspace.`,
    };
  }

  // 3. Reject collision with any active workspace bus role (fail-closed on lookup failure).
  if (
    await matchesActiveBusRole(env, handleLower, {
      authoritative: opts?.authoritative === true,
      now: opts?.now ?? Date.now(),
    })
  ) {
    return {
      available: false,
      reason: "reserved_role",
      message: `@${handle} is reserved for a workspace bus role.`,
    };
  }

  return {
    available: true,
    reason: "ok",
    message: `@${handle} is available. @Assistant continues to work as your fallback alias.`,
  };
}

/** Classifies why a conditional atomic handle write matched 0 rows (race lost). */
async function classifyHandleConflict(
  env: Env,
  userId: string,
  handle: string,
  handleLower: string,
): Promise<ApiError> {
  const memberHit = await stmt(
    env.DB,
    `select 1 as hit where ${USER_COLLIDES_WITH_HANDLE_SQL("?1")}`,
  )
    .bind(handleLower)
    .first<{ hit: number }>();
  if (memberHit) {
    return new ApiError(
      "conflict",
      `@${handle} is already taken by a teammate in this workspace.`,
      { path: "handle", reason: "taken_member" },
    );
  }
  const roleHit = await stmt(
    env.DB,
    `select 1 as hit from workspace_bus_roles where role_name_lower = ?1 limit 1`,
  )
    .bind(handleLower)
    .first<{ hit: number }>();
  if (roleHit) {
    return new ApiError(
      "conflict",
      `@${handle} is reserved for a workspace bus role.`,
      { path: "handle", reason: "reserved_role" },
    );
  }
  const assistantHit = await stmt(
    env.DB,
    `select user_id from assistant_prefs where handle_lower = ?1 and user_id <> ?2 limit 1`,
  )
    .bind(handleLower, userId)
    .first<{ user_id: string }>();
  if (assistantHit) {
    return new ApiError(
      "conflict",
      `@${handle} is already taken by a teammate in this workspace.`,
      { path: "handle", reason: "taken_assistant" },
    );
  }
  return new ApiError(
    "conflict",
    `@${handle} is already taken by a teammate in this workspace.`,
    { path: "handle", reason: "taken_member" },
  );
}

/**
 * Updates the caller's assistant handle and/or non-upload avatar (default or animal),
 * or resets both to default. Retains `model` and `custom_instructions`.
 *
 * Uses partial, field-scoped SQL updates so a handle-only PATCH can never
 * overwrite a concurrent avatar update (or vice versa), and enforces cross-table
 * handle uniqueness (`users`, `assistant_prefs`, `workspace_bus_roles`) inside
 * the same atomic SQL write statement.
 */
export async function updateAssistantIdentity(
  env: Env,
  user: Member,
  patch: AssistantIdentityPatch,
  now = Date.now(),
): Promise<AssistantIdentity> {
  if (patch.reset === true) {
    const [beforeRes] = await env.DB.batch([
      stmt(
        env.DB,
        `select avatar_key from assistant_prefs where user_id = ?1`,
      ).bind(user.id),
      stmt(
        env.DB,
        `insert into assistant_prefs (
           user_id, model, custom_instructions, updated_at,
           handle, handle_lower, avatar_kind, avatar_key, avatar_type, avatar_animal, avatar_color, avatar_version
         ) values (?1, null, '', ?2, null, null, 'default', null, null, null, null, 0)
         on conflict (user_id) do update set
           handle = null,
           handle_lower = null,
           avatar_kind = 'default',
           avatar_key = null,
           avatar_type = null,
           avatar_animal = null,
           avatar_color = null,
           avatar_version = case
             when coalesce(assistant_prefs.avatar_version, 0) > 0
             then assistant_prefs.avatar_version + 1
             else 0
           end,
           updated_at = excluded.updated_at`,
      ).bind(user.id, now),
    ]);
    const oldAvatarKey =
      (beforeRes?.results?.[0] as { avatar_key: string | null } | undefined)
        ?.avatar_key ?? null;
    if (oldAvatarKey) {
      await deleteAssistantAvatarBlob(env, oldAvatarKey).catch((err) => {
        logWarn("assistant_avatar_r2_delete_failed", err);
      });
    }
    return getAssistantIdentity(env, user.id);
  }

  let nextHandle: string | null | undefined;
  let nextHandleLower: string | null | undefined;

  if (patch.handle !== undefined) {
    if (patch.handle === null) {
      nextHandle = null;
      nextHandleLower = null;
    } else {
      const check = await checkAssistantHandleAvailability(
        env,
        user.id,
        patch.handle,
        { authoritative: true, now },
      );
      if (!check.available) {
        const code =
          check.reason === "taken_member" ||
          check.reason === "taken_assistant" ||
          check.reason === "reserved_role"
            ? "conflict"
            : "bad_request";
        throw new ApiError(code, check.message, {
          path: "handle",
          reason: check.reason,
        });
      }
      const fmt = validateAssistantHandleFormat(patch.handle);
      if (!fmt.ok) {
        throw new ApiError("bad_request", fmt.message, {
          path: "handle",
          reason: fmt.reason,
        });
      }
      nextHandle = fmt.handle;
      nextHandleLower = fmt.handleLower;
    }
  }

  const updatingHandle = patch.handle !== undefined;
  const updatingAvatar = patch.avatar !== undefined;

  if (!updatingHandle && !updatingAvatar) {
    return getAssistantIdentity(env, user.id);
  }

  const avatarKind = patch.avatar?.kind === "animal" ? "animal" : "default";
  const avatarAnimal =
    patch.avatar?.kind === "animal" ? patch.avatar.animal : null;
  const avatarColor =
    patch.avatar?.kind === "animal" ? patch.avatar.color : null;

  let oldAvatarKeyToDelete: string | null = null;

  try {
    if (updatingHandle && !updatingAvatar) {
      if (
        typeof nextHandleLower !== "string" ||
        typeof nextHandle !== "string"
      ) {
        await stmt(
          env.DB,
          `insert into assistant_prefs (
             user_id, model, custom_instructions, updated_at,
             handle, handle_lower
           ) values (?1, null, '', ?2, null, null)
           on conflict (user_id) do update set
             handle = null,
             handle_lower = null,
             updated_at = excluded.updated_at`,
        )
          .bind(user.id, now)
          .run();
      } else {
        const res = await stmt(
          env.DB,
          `insert into assistant_prefs (
             user_id, model, custom_instructions, updated_at,
             handle, handle_lower
           )
           select ?1, null, '', ?2, ?3, ?4
            where not ${USER_COLLIDES_WITH_HANDLE_SQL("?4")}
              and not exists (
                    select 1 from assistant_prefs
                     where handle_lower = ?4 and user_id <> ?1
                  )
              and not exists (
                    select 1 from workspace_bus_roles
                     where role_name_lower = ?4
                  )
           on conflict (user_id) do update set
             handle = excluded.handle,
             handle_lower = excluded.handle_lower,
             updated_at = excluded.updated_at`,
        )
          .bind(user.id, now, nextHandle, nextHandleLower)
          .run();
        if (!res.meta.changes) {
          throw await classifyHandleConflict(
            env,
            user.id,
            nextHandle,
            nextHandleLower,
          );
        }
      }
    } else if (!updatingHandle && updatingAvatar) {
      const [beforeRes] = await env.DB.batch([
        stmt(
          env.DB,
          `select avatar_key from assistant_prefs where user_id = ?1`,
        ).bind(user.id),
        stmt(
          env.DB,
          `insert into assistant_prefs (
             user_id, model, custom_instructions, updated_at,
             avatar_kind, avatar_key, avatar_type, avatar_animal, avatar_color, avatar_version
           ) values (?1, null, '', ?2, ?3, null, null, ?4, ?5, 0)
           on conflict (user_id) do update set
             avatar_kind = excluded.avatar_kind,
             avatar_key = null,
             avatar_type = null,
             avatar_animal = excluded.avatar_animal,
             avatar_color = excluded.avatar_color,
             avatar_version = case
               when coalesce(assistant_prefs.avatar_version, 0) > 0
               then assistant_prefs.avatar_version + 1
               else 0
             end,
             updated_at = excluded.updated_at`,
        ).bind(user.id, now, avatarKind, avatarAnimal, avatarColor),
      ]);
      oldAvatarKeyToDelete =
        (beforeRes?.results?.[0] as { avatar_key: string | null } | undefined)
          ?.avatar_key ?? null;
    } else {
      // Both handle and avatar specified in one PATCH: atomic conditional batch.
      const hasHandle =
        typeof nextHandle === "string" && typeof nextHandleLower === "string";
      const writeStmt = !hasHandle
        ? stmt(
            env.DB,
            `insert into assistant_prefs (
                 user_id, model, custom_instructions, updated_at,
                 handle, handle_lower,
                 avatar_kind, avatar_key, avatar_type, avatar_animal, avatar_color, avatar_version
               ) values (?1, null, '', ?2, null, null, ?3, null, null, ?4, ?5, 0)
               on conflict (user_id) do update set
                 handle = null,
                 handle_lower = null,
                 avatar_kind = excluded.avatar_kind,
                 avatar_key = null,
                 avatar_type = null,
                 avatar_animal = excluded.avatar_animal,
                 avatar_color = excluded.avatar_color,
                 avatar_version = case
                   when coalesce(assistant_prefs.avatar_version, 0) > 0
                   then assistant_prefs.avatar_version + 1
                   else 0
                 end,
                 updated_at = excluded.updated_at`,
          ).bind(user.id, now, avatarKind, avatarAnimal, avatarColor)
        : stmt(
            env.DB,
            `insert into assistant_prefs (
                 user_id, model, custom_instructions, updated_at,
                 handle, handle_lower,
                 avatar_kind, avatar_key, avatar_type, avatar_animal, avatar_color, avatar_version
               )
               select ?1, null, '', ?2, ?3, ?4, ?5, null, null, ?6, ?7, 0
                where not ${USER_COLLIDES_WITH_HANDLE_SQL("?4")}
                  and not exists (
                        select 1 from assistant_prefs
                         where handle_lower = ?4 and user_id <> ?1
                      )
                  and not exists (
                        select 1 from workspace_bus_roles
                         where role_name_lower = ?4
                      )
               on conflict (user_id) do update set
                 handle = excluded.handle,
                 handle_lower = excluded.handle_lower,
                 avatar_kind = excluded.avatar_kind,
                 avatar_key = null,
                 avatar_type = null,
                 avatar_animal = excluded.avatar_animal,
                 avatar_color = excluded.avatar_color,
                 avatar_version = case
                   when coalesce(assistant_prefs.avatar_version, 0) > 0
                   then assistant_prefs.avatar_version + 1
                   else 0
                 end,
                 updated_at = excluded.updated_at`,
          ).bind(
            user.id,
            now,
            nextHandle,
            nextHandleLower,
            avatarKind,
            avatarAnimal,
            avatarColor,
          );
      const [beforeRes, writeRes] = await env.DB.batch([
        stmt(
          env.DB,
          `select avatar_key from assistant_prefs where user_id = ?1`,
        ).bind(user.id),
        writeStmt,
      ]);
      if (
        typeof nextHandle === "string" &&
        typeof nextHandleLower === "string" &&
        !writeRes?.meta.changes
      ) {
        throw await classifyHandleConflict(
          env,
          user.id,
          nextHandle,
          nextHandleLower,
        );
      }
      oldAvatarKeyToDelete =
        (beforeRes?.results?.[0] as { avatar_key: string | null } | undefined)
          ?.avatar_key ?? null;
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("UNIQUE constraint failed") && nextHandle) {
      throw new ApiError(
        "conflict",
        `@${nextHandle} is already taken by a teammate in this workspace.`,
        { path: "handle", reason: "taken_assistant" },
      );
    }
    throw err;
  }

  if (oldAvatarKeyToDelete) {
    await deleteAssistantAvatarBlob(env, oldAvatarKeyToDelete).catch((err) => {
      logWarn("assistant_avatar_r2_delete_failed", err);
    });
  }

  return getAssistantIdentity(env, user.id);
}

/**
 * Validates raster bytes (PNG/JPEG/WebP only, <= 2 MB, server-side magic-byte
 * sniff + EXIF/XMP/IPTC metadata strip), stores in R2 under a random key,
 * increments `avatar_version`, and deletes any replaced R2 object.
 */
export async function uploadAssistantAvatar(
  env: Env,
  user: Member,
  raw: Uint8Array,
  now = Date.now(),
): Promise<AssistantIdentity> {
  if (raw.byteLength === 0) {
    throw new ApiError("bad_request", "Avatar image is empty.", {
      reason: "empty",
    });
  }
  if (raw.byteLength > ASSISTANT_AVATAR_MAX_BYTES) {
    throw new ApiError(
      "too_large",
      "Choose a PNG, JPEG, or WebP image that is 2 MB or smaller.",
      { reason: "too_large", maxBytes: ASSISTANT_AVATAR_MAX_BYTES },
    );
  }

  const day = new Date(now).toISOString().slice(0, 10);
  if (
    (await takeAll(env, [[`aav:${user.id}`, AVATAR_UPLOADS_PER_DAY, day]])) !==
    -1
  ) {
    throw new ApiError(
      "rate_limited",
      "You have updated your assistant avatar many times today. Try again tomorrow.",
      { reason: "day", limit: AVATAR_UPLOADS_PER_DAY },
    );
  }

  // Server-side magic-byte verification and lossless metadata stripping (never trust Content-Type).
  const parsed = readPicture(raw);
  if (parsed === "svg") {
    throw new ApiError(
      "unsupported_format",
      "SVG images are not allowed. Choose a PNG, JPEG, or WebP image.",
      { reason: "svg" },
    );
  }
  if (parsed === "heic") {
    throw new ApiError(
      "unsupported_format",
      "HEIC images are not supported. Choose a PNG, JPEG, or WebP image.",
      { reason: "heic" },
    );
  }
  if (parsed === "not_image" || parsed === "corrupt") {
    throw new ApiError(
      "unsupported_format",
      "Choose a valid PNG, JPEG, or WebP image.",
      { reason: parsed },
    );
  }
  if (!isAllowedAvatarMime(parsed.type)) {
    throw new ApiError(
      "unsupported_format",
      "Choose a PNG, JPEG, or WebP image.",
      { reason: "type" },
    );
  }
  if (
    parsed.w <= 0 ||
    parsed.h <= 0 ||
    parsed.w > MAX_AVATAR_SIDE ||
    parsed.h > MAX_AVATAR_SIDE ||
    parsed.w * parsed.h > MAX_AVATAR_PIXELS
  ) {
    throw new ApiError("bad_request", "Image dimensions are invalid.", {
      reason: "dimensions",
    });
  }
  if (parsed.bytes.byteLength > ASSISTANT_AVATAR_MAX_BYTES) {
    throw new ApiError(
      "too_large",
      "Choose a PNG, JPEG, or WebP image that is 2 MB or smaller.",
      { reason: "too_large", maxBytes: ASSISTANT_AVATAR_MAX_BYTES },
    );
  }

  await requireFreeStorage(env, parsed.bytes.byteLength);

  const newKey = `assistant-avatars/${user.id}/${newId()}`;
  await putAssistantAvatarBlob(env, newKey, parsed.bytes, parsed.type);

  let oldKey: string | null = null;
  try {
    const [beforeRes] = await env.DB.batch([
      stmt(
        env.DB,
        `select avatar_key from assistant_prefs where user_id = ?1`,
      ).bind(user.id),
      stmt(
        env.DB,
        `insert into assistant_prefs (
           user_id, model, custom_instructions, updated_at,
           avatar_kind, avatar_key, avatar_type, avatar_animal, avatar_color, avatar_version
         ) values (?1, null, '', ?2, 'upload', ?3, ?4, null, null, 1)
         on conflict (user_id) do update set
           avatar_kind = 'upload',
           avatar_key = excluded.avatar_key,
           avatar_type = excluded.avatar_type,
           avatar_animal = null,
           avatar_color = null,
           avatar_version = coalesce(assistant_prefs.avatar_version, 0) + 1,
           updated_at = excluded.updated_at`,
      ).bind(user.id, now, newKey, parsed.type),
    ]);
    oldKey =
      (beforeRes?.results?.[0] as { avatar_key: string | null } | undefined)
        ?.avatar_key ?? null;
  } catch (err) {
    await deleteAssistantAvatarBlob(env, newKey).catch(() => {});
    throw err;
  }

  if (oldKey && oldKey !== newKey) {
    await deleteAssistantAvatarBlob(env, oldKey).catch((err) => {
      logWarn("assistant_avatar_r2_delete_failed", err);
    });
  }

  return getAssistantIdentity(env, user.id);
}

/** Removes any custom uploaded avatar and resets avatar to default mark. */
export async function deleteAssistantAvatar(
  env: Env,
  user: Member,
  now = Date.now(),
): Promise<AssistantIdentity> {
  return updateAssistantIdentity(
    env,
    user,
    { avatar: { kind: "default" } },
    now,
  );
}

export type AssistantAvatarObject = {
  body: ReadableStream;
  type: AssistantAvatarMimeType;
  bytes: number;
  version: number;
};

/** Reads a member's uploaded assistant avatar from R2 with verified MIME type. */
export async function getAssistantAvatarObject(
  env: Env,
  targetUserId: string,
  expectedVersion?: number,
): Promise<AssistantAvatarObject> {
  const row = await stmt(
    env.DB,
    `select p.avatar_kind, p.avatar_key, p.avatar_type, p.avatar_version
       from assistant_prefs p
       join users u on u.id = p.user_id
      where p.user_id = ?1 and u.erased_at is null`,
  )
    .bind(targetUserId)
    .first<{
      avatar_kind: string | null;
      avatar_key: string | null;
      avatar_type: string | null;
      avatar_version: number | null;
    }>();

  if (
    row?.avatar_kind !== "upload" ||
    !row.avatar_key ||
    !isAllowedAvatarMime(row.avatar_type) ||
    typeof row.avatar_version !== "number" ||
    row.avatar_version < 1
  ) {
    throw new ApiError("not_found", "Not found");
  }

  if (expectedVersion !== undefined && row.avatar_version !== expectedVersion) {
    throw new ApiError("not_found", "Not found");
  }

  const obj = await getAssistantAvatarBlob(env, row.avatar_key);
  if (!obj) {
    throw new ApiError("not_found", "Not found");
  }

  return {
    body: obj.body,
    type: row.avatar_type,
    bytes: obj.size,
    version: row.avatar_version,
  };
}

/** Cleanup helper for member erasure (`members.ts`): removes any uploaded avatar from R2. */
export async function deleteAssistantAvatarForUser(
  env: Env,
  userId: string,
): Promise<void> {
  const row = await stmt(
    env.DB,
    `select avatar_key from assistant_prefs where user_id = ?1`,
  )
    .bind(userId)
    .first<{ avatar_key: string | null }>();
  if (row?.avatar_key) {
    await deleteAssistantAvatarBlob(env, row.avatar_key).catch((err) => {
      logWarn("assistant_avatar_erase_r2_delete_failed", err);
    });
  }
}
