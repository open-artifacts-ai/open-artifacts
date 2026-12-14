// Referral invites (open-artifacts-cloud#862 Slice 3): the owner's six
// invites, read and changed through the install (R.referrals*), which asks
// the platform. Shared by Settings > Plan & Invites and the Library strip.
import {
  R,
  REFERRAL_INVITES_FLAG,
  type ReferralInvite,
  type ReferralsView,
  ReferralsViewSchema,
} from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMe } from "../auth/useMe";
import { api } from "./client";
import { useFlag } from "./useFlag";

export const REFERRALS_KEY = ["referrals"] as const;

/** Flag on, hosted, and the instance owner: the only person with invites. */
export function useReferralsOn(): boolean {
  const on = useFlag(REFERRAL_INVITES_FLAG);
  const state = useMe();
  return (
    on &&
    state.status === "authed" &&
    state.me.instance.hosted === true &&
    state.me.user.role === "owner"
  );
}

export function useReferrals(enabled: boolean) {
  return useQuery({
    queryKey: REFERRALS_KEY,
    queryFn: ({ signal }) => api.get(R.referrals, ReferralsViewSchema, signal),
    enabled,
    // The platform is a hop away; a failure shows its own state, no retry storm.
    retry: false,
    staleTime: 30_000,
  });
}

/** The newest unused invite with no address: the one "Copy your invite link" reuses. */
export const linkInvite = (
  v: ReferralsView | undefined,
): ReferralInvite | null =>
  v?.invites.find((i) => i.state === "unused" && i.sentTo === null) ?? null;

export function useCreateInvite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (email?: string) =>
      api.send(
        "POST",
        R.referralInvites,
        email ? { email } : {},
        ReferralsViewSchema,
      ),
    onSuccess: (v) => qc.setQueryData(REFERRALS_KEY, v),
  });
}

export function useRevokeInvite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (code: string) =>
      api.send("POST", R.referralRevoke, { code }, ReferralsViewSchema),
    onSuccess: (v) => qc.setQueryData(REFERRALS_KEY, v),
  });
}
