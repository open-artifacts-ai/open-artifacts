// Shared per-isolate TTL caches and batched owner-scoped lookups for live bus
// agent names and role intervals (#1889, #3132, #3335, #3527). Used by both
// comments and artifact/version views so both surfaces resolve identical live
// session/role names with one shared cache.
import type { Env } from "../env.js";
import { installCache } from "../install-cache.js";
import {
  type AgentFaceRow,
  agentFacesOf,
  type RoleFaceRow,
  roleFacesOf,
} from "./bus.js";

/** #1889: most distinct owners one view reads current names for; the rest keep stored names. */
export const NAMES_OWNERS_MAX = 25;
/** #1889: current names are kept per isolate for this long (keyed by owner and identity), at most NAMES_CACHE_MAX of them. */
export const NAMES_TTL_MS = 30_000;
const NAMES_CACHE_MAX = 2000;

const namesCacheFor = installCache(
  () => new Map<string, { face: AgentFaceRow; at: number }>(),
);
const rolesCacheFor = installCache(
  () => new Map<string, { face: RoleFaceRow; at: number }>(),
);

/** For tests: forget all cached bus agent and role faces. */
export const resetAgentFaceCache = (): void => {
  namesCacheFor().clear();
  rolesCacheFor().clear();
};

/** Key for owner-scoped identity or role maps. */
export const ownerScopedKey = (owner: string, id: string): string =>
  `${owner}\n${id}`;

/**
 * #1889 / #3527: live bus names and role holding intervals for `(owner, identityId)`
 * pairs, one hub RPC per owner in parallel, bounded by NAMES_OWNERS_MAX and
 * cached per isolate for NAMES_TTL_MS. Returned map is keyed by
 * `ownerScopedKey(owner, identityId)`.
 */
export async function currentAgentFaces(
  env: Env,
  byOwner: Map<string, Set<string>>,
): Promise<Map<string, AgentFaceRow>> {
  const namesCache = namesCacheFor(env);
  const out = new Map<string, AgentFaceRow>();
  if (byOwner.size === 0) return out;
  const now = Date.now();
  const need = new Map<string, string[]>();
  for (const [owner, ids] of byOwner) {
    for (const id of ids) {
      const k = ownerScopedKey(owner, id);
      const hit = namesCache.get(k);
      if (hit && now - hit.at < NAMES_TTL_MS) out.set(k, hit.face);
      else need.set(owner, [...(need.get(owner) ?? []), id]);
    }
  }
  await Promise.all(
    [...need].slice(0, NAMES_OWNERS_MAX).map(async ([owner, ids]) => {
      for (const [id, face] of await agentFacesOf(env, owner, ids)) {
        const k = ownerScopedKey(owner, id);
        out.set(k, face);
        if (namesCache.size >= NAMES_CACHE_MAX) namesCache.clear();
        namesCache.set(k, { face, at: now });
      }
    }),
  );
  return out;
}

/**
 * #3335: current role names and holders for `(owner, roleId)` pairs, with the
 * same owner cap, per-isolate cache, and fail-soft behavior as `currentAgentFaces`.
 * `misses` collects the pairs no hub answered for (slow, failing, or past the
 * owner cap), keyed by `ownerScopedKey`.
 */
export async function currentRoleFacesFor(
  env: Env,
  byOwner: Map<string, Set<string>>,
  misses?: Set<string>,
): Promise<Map<string, RoleFaceRow>> {
  const rolesCache = rolesCacheFor(env);
  const out = new Map<string, RoleFaceRow>();
  if (byOwner.size === 0) return out;
  const now = Date.now();
  const need = new Map<string, string[]>();
  for (const [owner, ids] of byOwner) {
    for (const id of ids) {
      const k = ownerScopedKey(owner, id);
      const hit = rolesCache.get(k);
      if (hit && now - hit.at < NAMES_TTL_MS) out.set(k, hit.face);
      else need.set(owner, [...(need.get(owner) ?? []), id]);
    }
  }
  const miss = (owner: string, ids: string[]) => {
    for (const id of ids) misses?.add(ownerScopedKey(owner, id));
  };
  for (const [owner, ids] of [...need].slice(NAMES_OWNERS_MAX))
    miss(owner, ids);
  await Promise.all(
    [...need].slice(0, NAMES_OWNERS_MAX).map(async ([owner, ids]) => {
      const faces = await roleFacesOf(env, owner, ids, () => miss(owner, ids));
      for (const [id, face] of faces) {
        const k = ownerScopedKey(owner, id);
        out.set(k, face);
        if (rolesCache.size >= NAMES_CACHE_MAX) rolesCache.clear();
        rolesCache.set(k, { face, at: now });
      }
    }),
  );
  return out;
}
