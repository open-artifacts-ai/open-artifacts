import { type ArtifactSummary, FLAG_SLUG_URLS, slugPath } from "@oa/shared";
import type { Caller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ownerHandleOf } from "../page-reads/index.js";

/**
 * #3997 Slice 2: optional slugged URLs (`/@<handle>/<slug>`) run only when the
 * Quonfig runtime flag is on (default `false` in production).
 */
export const isSlugUrlsEnabled = async (
  env: Env,
  caller: Caller,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> =>
  (await runtimeFlags(env, flagUserOf(caller), ctx))[FLAG_SLUG_URLS];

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

export {
  assignArtifactSlug,
  clearSlugRedirectIfLiveStmt,
  deleteTransferredSlugRedirectsStmt,
  isSlugUniqueConflict,
  MAX_SLUG_ATTEMPTS,
  ownerHandleOf,
  type PublicPageOg,
  pickRestoreSlug,
  publicOgForPage,
  type ResolvedSlugTarget,
  resolveSlugTarget,
} from "../page-reads/index.js";
