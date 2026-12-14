import {
  type AccessLevel,
  type ArtifactSummary,
  type Me,
  R,
  shareRoleLabel,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { ApiClientError, api } from "../api/client";
import {
  type ArtifactCan,
  type CapReason,
  canOf,
  DashboardMeSchema,
  type FeatureFlag,
  features,
  type InstanceDirectory,
  type InstanceSignIn,
  type MySpace,
  type SpaceKind,
  type SpaceRole,
  type Tier,
} from "../api/contract";
import { qk } from "../api/queries";

export interface Hosted {
  features: FeatureFlag[];
  tier: Tier | null;
  spaces: MySpace[];
  personalSpaceId: string | null;
  readOnly: boolean;
  cap: CapReason | null;
  /**
   * An unpaid Solo (billing reason solo_unpaid): view-only for everyone, the
   * owner too. Publishing, restoring, uploads and live-data writes are
   * refused; reading, sharing and visibility still work.
   */
  soloPaused: boolean;
  signIn: InstanceSignIn | null;
  directory: InstanceDirectory | null;
}

/** The view-only lock of an unpaid Solo, as /me reports it. */
export const isSoloPaused = (me: Me | null | undefined) => {
  const b = me?.instance.billing;
  return b?.reason === "solo_unpaid" && b.readOnly;
};

/**
 * The hosted fields of /me; all empty or null on a self-hosted install.
 * A passive observer: it reads whatever useMe fetched and never fetches
 * itself, so mounting it doesn't refetch a failed (anonymous) /me.
 */
export function useHosted(): Hosted {
  const q = useQuery({
    queryKey: qk.me,
    queryFn: ({ signal }) => api.get(R.me, DashboardMeSchema, signal),
    enabled: false,
  });
  const anon = q.error instanceof ApiClientError && q.error.status === 401;
  const me = anon ? null : (q.data ?? null);
  return {
    features: features(me),
    tier: me?.instance.tier ?? null,
    spaces: me?.spaces ?? [],
    personalSpaceId: me?.personalSpaceId ?? null,
    readOnly: me?.auth?.readOnly ?? false,
    cap: me?.auth?.cap ?? null,
    soloPaused: isSoloPaused(me),
    signIn: me?.instance.signIn ?? null,
    directory: me?.instance.directory ?? null,
  };
}

/** What the caller may do with `a`. Every action gate reads this, never `access`. */
export const useCan = (a: ArtifactSummary): ArtifactCan =>
  artifactPermissions(a, useHosted());

export function artifactPermissions(
  a: ArtifactSummary,
  { features, cap, soloPaused }: Hosted,
): ArtifactCan {
  // Sharing is free on every plan: the plan cap leaves share and visibility
  // as the artifact's own `can` says (the server keeps both on for the
  // owner), while the other capped callers lose them with every write.
  const can = canOf(a, features, cap === "plan" ? null : cap);
  // A capped caller (guest, restricted, plan) writes nothing, whatever `can`
  // says: the server's answer is the same, this keeps the UI honest if stale.
  // An unpaid Solo binds the owner too (they carry no cap): no edit, no live
  // data writes. Sharing, visibility and delete are not refused, so they stay.
  if (cap == null)
    return soloPaused ? { ...can, edit: false, dataWrite: false } : can;
  return {
    ...can,
    edit: false,
    share: cap === "plan" && can.share,
    setVisibility: cap === "plan" && can.setVisibility,
    delete: false,
    transfer: false,
    move: false,
    dataWrite: false,
  };
}

/** Legacy shared roots the caller can see, including read-only memberships. */
export const sharedRoots = ({ features, spaces, personalSpaceId }: Hosted) =>
  features.includes("spaces")
    ? spaces.filter((s) => s.kind === "shared" && s.id !== personalSpaceId)
    : [];

/** Whether the caller may publish into a space: never when capped (guest, restricted). */
export const canPublishTo = (
  s: { kind: SpaceKind; myRole: SpaceRole | null },
  cap: CapReason | null,
) =>
  cap === null &&
  (s.kind === "personal" || s.myRole === "editor" || s.myRole === "manager");

const LABEL = {
  owner: "Owner",
  manager: "Manager",
  editor: "Editor",
  viewer: "Viewer",
} as const satisfies Record<AccessLevel, string>;

export const accessLabel = (level: AccessLevel) => LABEL[level];

/** The title bar names the signed-in visitor's effective page access. */
export const ownAccessLabel = (
  a: Pick<ArtifactSummary, "access" | "shareRole">,
) =>
  a.access === "viewer" && a.shareRole === "commenter"
    ? shareRoleLabel("commenter")
    : LABEL[a.access];

/**
 * The plan locked the instance for this caller (cap "plan", readOnly): every
 * write control is off, reads stay. The hosted billing contact is exempt from this cap.
 */
export function useFrozen(): boolean {
  const { cap, readOnly } = useHosted();
  return cap === "plan" && readOnly;
}
