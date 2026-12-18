// The Library's compact invite strip (open-artifacts-cloud#862 Slice 3),
// ported from the Design of Record zM5vcdAGCiDCTQP8 v1 section 2. The owner
// only, under Get started, no dismiss (Design, 2026-12-12). It shows nothing
// while loading or when the platform can't answer: the Library never carries
// an invites error; Settings > Plan & Invites does.

import { referralTally } from "@oa/shared";
import { useReferrals, useReferralsOn } from "../api/referrals";
import {
  INVITES_ANCHOR,
  InviteDots,
  useCopyInviteLink,
} from "../settings/Invites";
import { AppLink } from "./AppLink";
import "../settings/referrals.css";

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

export function InviteStrip() {
  const on = useReferralsOn();
  const q = useReferrals(on);
  const { copy, busy, maxed } = useCopyInviteLink(q.data);
  if (!on || !q.data) return null;
  const view = q.data;
  const { joined, banked } = referralTally(view);
  return (
    <section className="oa-ref-strip" aria-labelledby="oa-ref-strip-title">
      <div className="oa-ref-strip-main">
        <div className="oa-ref-strip-top">
          <strong id="oa-ref-strip-title">
            Invite friends, earn free months
          </strong>
          <InviteDots view={view} />
        </div>
        <div className="oa-ref-strip-sub">
          {view.quota.left} of {view.quota.max} invites left · {joined} joined ·{" "}
          {plural(banked, "free month")} banked (skip the waitlist + 2 months
          free for friends)
        </div>
      </div>
      <div className="oa-ref-strip-actions">
        <button
          type="button"
          className="oa-ref-btn"
          data-variant="primary"
          data-size="xs"
          disabled={busy || maxed}
          onClick={copy}
        >
          Copy invite link
        </button>
        <AppLink
          href={`/settings/plan#${INVITES_ANCHOR}`}
          className="oa-ref-btn"
          data-size="xs"
        >
          Manage
        </AppLink>
      </div>
    </section>
  );
}
