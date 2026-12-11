import { type ArtifactSummary, FLAG_SLUG_URLS, slugPath } from "@oa/shared";
import type { Caller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { type FlagUser, flagUserOf, runtimeFlags } from "../flags/index.js";
import { assignArtifactSlug, ownerHandleOf } from "../page-reads/index.js";

/**
 * #3997 Slice 2: optional slugged URLs (`/@<handle>/<slug>`) run only when the
 * Quonfig runtime flag is on (default `false` in production).
 *
 * Accepts either a full `Caller` (route handlers) or a `FlagUser` (internal
 * service paths like `publish` from `seedWelcome`, where the member did not
 * come through `getUser` and therefore carries no authz cap).
 */
export const isSlugUrlsEnabled = async (
  env: Env,
  caller: Caller | FlagUser,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> =>
  (
    await runtimeFlags(env, "kind" in caller ? flagUserOf(caller) : caller, ctx)
  )[FLAG_SLUG_URLS];

/**
 * Attach optional `slug` and `slugUrl` metadata to an `ArtifactSummary` when
 * `artifacts.slug_urls` is on for `caller`. When the flag is off, returns `s`
 * unchanged so existing JSON responses keep exact byte parity.
 */
export async function withSlugMetadata<T extends ArtifactSummary>(
  env: Env,
  caller: Caller,
  summary: T,
  slug: string | null | undefined,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<T> {
  if (!slug) return summary;
  if (!(await isSlugUrlsEnabled(env, caller, ctx))) return summary;
  const handle = await ownerHandleOf(env, summary.owner.id);
  return {
    ...summary,
    slug,
    ...(handle ? { slugUrl: slugPath(handle, slug) } : {}),
  };
}

/**
 * #4296: the one slug rule for a title change, shared by PATCH
 * (`services/artifacts.ts` patch) and publish (`page-reads/version-writes.ts`).
 * A slug, once assigned, stays put when the title changes, so shared links
 * never break; only an explicit PATCH { slug } moves it (recording a 308
 * redirect). A page with no slug yet (made while the flag was off) gets its
 * first one from the new title, when the flag is on.
 */
export async function ensureSlugOnRename(
  env: Env,
  user: Caller | FlagUser,
  ownerId: string,
  artifactId: string,
  currentSlug: string | null,
  title: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  if (currentSlug) return;
  if (!(await isSlugUrlsEnabled(env, user, ctx))) return;
  await assignArtifactSlug(env, ownerId, artifactId, title, {
    onlyIfUnset: true,
  });
}

export {
  assignArtifactSlug,
  clearSlugRedirectIfLiveStmt,
  deleteTransferredSlugRedirectsStmt,
  handleChangeStmts,
  isSlugUniqueConflict,
  MAX_SLUG_ATTEMPTS,
  ownerHandleOf,
  type PublicPageOg,
  pickRestoreSlug,
  publicOgForPage,
  type ResolvedSlugTarget,
  resolveSlugTarget,
  setArtifactSlug,
} from "../page-reads/index.js";
