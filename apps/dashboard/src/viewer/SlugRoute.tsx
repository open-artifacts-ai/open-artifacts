import {
  isValidSlug,
  PersonHandleSchema,
  R,
  ResolveSlugResultSchema,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import {
  useLocation,
  useNavigate,
  useParams,
  useRouter,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { ApiClientError, api } from "../api/client";
import { useLoginRedirect } from "../auth/redirect";
import { useMe } from "../auth/useMe";
import { isEmbed } from "../embed";
import { CheckingSession } from "../handoff/Handoff";
import { NotFound } from "../pages/NotFound";
import { ErrorPanel, Shell } from "./Shell";

const safeDecode = (p: string) => {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
};
const samePath = (a: string, b: string) =>
  safeDecode(a).replace(/\/+$/, "").toLowerCase() ===
  safeDecode(b).replace(/\/+$/, "").toLowerCase();

/**
 * #4296: the artifact id the server's `/@<handle>/<slug>` shell named, with
 * the path it was served for. Read once at boot, so after an SPA navigation
 * the meta (left over from that first load) is used only for the same path.
 */
let boot: { path: string; id: string } | null | undefined;
export function bootSlugTarget(): { path: string; id: string } | null {
  if (boot !== undefined) return boot;
  const id =
    typeof document === "undefined"
      ? null
      : document
          .querySelector('meta[name="oa-artifact-id"]')
          ?.getAttribute("content");
  boot = id ? { path: location.pathname, id } : null;
  return boot;
}
// At module load: before the router's first navigation can move the URL.
bootSlugTarget();

/**
 * Once the app has left the path the meta was served for, forget it: coming
 * back later by an SPA navigation asks the server again, so a slug moved to
 * another page meanwhile never opens the old one.
 */
function forgetBootOnLeaving(left: string, now: string): void {
  if (boot && samePath(boot.path, left) && !samePath(left, now)) boot = null;
}

/** Test seam: forget the boot meta (unit tests that change the document). */
export function resetBootSlugTarget(): void {
  boot = undefined;
}

/** A `?v=` that names a version, else undefined (the latest). */
const versionOf = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 ? n : undefined;
};

/**
 * `/@<handle>/<slug>` (#3997, #4296): the artifact viewer at its readable
 * link. On the first load the server already resolved and authorized the
 * slug and put the id in `<meta name="oa-artifact-id">`; on an SPA navigation
 * this asks R.resolveSlug, which answers the same 404 for every refusal (flag
 * off, no such slug, no access). Query params (`?v=`, `?thread=`, `?tab=`)
 * stay on the URL for the viewer to read.
 */
export function SlugRoute() {
  const params = useParams({ strict: false }) as {
    handle?: string;
    slug?: string;
  };
  // Mid-transition the params can be briefly missing.
  const handle = params.handle ?? "";
  const slug = params.slug ?? "";
  const loc = useLocation();
  const v = versionOf((loc.search as Record<string, unknown>).v);
  // From the params, not loc.pathname: mid-navigation the two can disagree
  // for a render, and the meta must only ever name the path it was served for.
  const path = `/@${handle}/${slug}`;
  const fromBoot = bootSlugTarget();
  const bootId = fromBoot && samePath(fromBoot.path, path) ? fromBoot.id : null;
  // On leaving this path (an unmount, or another slug), the URL has already
  // moved; a remount at the same path (StrictMode) keeps the meta.
  const router = useRouter();
  useEffect(
    () => () => forgetBootOnLeaving(path, router.latestLocation.pathname),
    [router, path],
  );
  const wellFormed =
    PersonHandleSchema.safeParse(handle).success &&
    isValidSlug(slug.toLowerCase());
  const q = useQuery({
    queryKey: ["resolve-slug", handle.toLowerCase(), slug.toLowerCase()],
    queryFn: ({ signal }) =>
      api.get(R.resolveSlug(handle, slug), ResolveSlugResultSchema, signal),
    enabled: !bootId && wellFormed,
    retry: (n, e) =>
      !(e instanceof ApiClientError && e.status === 404) && n < 2,
    staleTime: 30_000,
  });
  const me = useMe();
  const navigate = useNavigate();
  const target = q.data;
  // An old handle or slug: move to the current link, keeping the query.
  const moveTo =
    target?.redirect && !samePath(target.slugPath, path)
      ? target.slugPath
      : null;
  useEffect(() => {
    if (moveTo)
      void navigate({
        href: `${moveTo}${loc.searchStr}${loc.hash ? `#${loc.hash}` : ""}`,
        replace: true,
      });
  }, [moveTo, navigate, loc.searchStr, loc.hash]);
  // Every refusal is the server's one 404; anything else (offline, 5xx) is
  // retried by the query, shows as loading meanwhile, then as the viewer's
  // own load error with Retry.
  const refused =
    !wellFormed ||
    (q.error instanceof ApiClientError && q.error.status === 404);
  const signedOut = me.status === "anonymous" || me.status === "error";
  // Signed out and refused: sign in, then come back here (as /a/<id> does).
  useLoginRedirect(
    refused && !bootId && signedOut && !isEmbed(),
    `${loc.pathname}${loc.searchStr}`,
  );

  const id = bootId ?? target?.id;
  if (id) return <Shell id={id} v={v} />;
  if (refused) {
    if (me.status === "loading") return null;
    if (signedOut && !isEmbed()) return null;
    return <NotFound />;
  }
  if (q.isError && !q.isFetching)
    return <ErrorPanel onRetry={() => void q.refetch()} />;
  return <CheckingSession />;
}
