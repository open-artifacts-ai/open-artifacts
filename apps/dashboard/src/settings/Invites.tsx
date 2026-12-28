// Settings > Plan & Invites (open-artifacts-cloud#862 Slice 3), ported from
// the Design of Record zM5vcdAGCiDCTQP8 v1 section 1 (and 5 at 390px): the
// six-dot tracker, the code-only invite link, invite by email, the invites
// with Revoke on unused ones, and the earned free months. Design's calls of
// 2026-12-12: it sits under the plan card and above the plan comparison; the
// "payments aren't open" subtitle shows only with no billing answer; "left"
// is the platform's own count (an emailed, unused invite holds its slot).

import {
  type ReferralCredit,
  type ReferralInvite,
  type ReferralsView,
  referralTally,
} from "@oa/shared";
import { useEffect, useState } from "react";
import { ApiClientError } from "../api/client";
import { errorCopy } from "../api/errorCopy";
import {
  linkInvite,
  useCreateInvite,
  useReferrals,
  useRevokeInvite,
} from "../api/referrals";
import { toast } from "../layout/toast";
import { formatDate, formatShortDate } from "./date";
import { copyText } from "./ui";
import "./referrals.css";

export const INVITES_ANCHOR = "invites";

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** The invitee's first step, as the Design of Record words it. */
export const stepText = (event: string | null): string => {
  // The platform's QUALIFY_EVENTS (cloud#884), plus the short forms.
  if (event === "published_artifact" || event === "publish")
    return "published first artifact";
  if (event === "connected_agent" || event === "agent")
    return "connected an agent";
  return "took a first step";
};

/** One dot per invite: earned, joined (no first step yet), or open. */
export function InviteDots({ view }: { view: ReferralsView }) {
  const { joined, earned } = referralTally(view);
  const max = view.quota.max;
  return (
    <span
      className="oa-ref-dots"
      role="img"
      aria-label={`${view.quota.max - view.quota.left} of ${max} invites used`}
    >
      {Array.from({ length: max }, (_, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed slots
          key={i}
          className="oa-ref-dot"
          data-state={i < earned ? "earned" : i < joined ? "joined" : "open"}
        />
      ))}
    </span>
  );
}

/** "4 of 6 invites left · 2 joined · 2 free months earned". */
export const statLine = (v: ReferralsView): string => {
  const { joined, earned } = referralTally(v);
  return `${v.quota.left} of ${v.quota.max} invites left · ${joined} joined · ${plural(earned, "free month")} earned`;
};

/** The link as the box shows it: no scheme. */
const shortLink = (link: string) => link.replace(/^https?:\/\//, "");

/**
 * "Copy your invite link": the newest unused link invite, else a new one
 * (spends a slot until someone signs up or it is revoked).
 */
export function useCopyInviteLink(view: ReferralsView | undefined) {
  const create = useCreateInvite();
  const existing = linkInvite(view);
  const copy = () => {
    if (existing) return copyText(existing.link, "Invite link copied");
    create.mutate(undefined, {
      onSuccess: (v) => {
        const made = linkInvite(v);
        if (made) copyText(made.link, "Invite link copied");
      },
      onError: (e) =>
        toast({
          title: errorCopy(e, "Couldn't make an invite link."),
          tone: "danger",
        }),
    });
  };
  const maxed = !existing && (view?.quota.left ?? 0) === 0;
  return { copy, busy: create.isPending, maxed, link: existing?.link ?? null };
}

function InviteRow({
  invite,
  onRevoke,
  revoking,
}: {
  invite: ReferralInvite;
  onRevoke: (code: string) => void;
  revoking: boolean;
}) {
  const sent = formatShortDate(invite.createdAt);
  let title = invite.joinedAs ?? invite.sentTo ?? "Invite link";
  let sub: string;
  let pill: { text: string; tone?: "ok" | "warn" };
  switch (invite.state) {
    case "earned":
      sub = `joined ${formatShortDate(invite.joinedAt ?? invite.createdAt)} · ${stepText(invite.event)}`;
      pill = { text: "+1 month", tone: "ok" };
      break;
    case "joined":
      sub = `joined ${formatShortDate(invite.joinedAt ?? invite.createdAt)} · hasn't published or connected an agent yet`;
      pill = { text: "Pending first step", tone: "warn" };
      break;
    case "revoked":
      title = invite.sentTo ?? "Invite link";
      sub = `invited ${sent} · taken back`;
      pill = { text: "Revoked" };
      break;
    default:
      sub = `invited ${sent} · link not used yet`;
      pill = { text: "Not yet" };
  }
  return (
    <li className="oa-ref-row" data-state={invite.state}>
      <div className="oa-ref-row-main">
        <div className="oa-ref-row-title">{title}</div>
        <div className="oa-ref-row-sub">{sub}</div>
      </div>
      <div className="oa-ref-row-right">
        <span className="oa-ref-pill" data-tone={pill.tone}>
          {pill.text}
        </span>
        {invite.state === "unused" && (
          <button
            type="button"
            className="oa-ref-btn"
            data-size="xs"
            data-variant="danger"
            disabled={revoking}
            aria-label={`Revoke invite ${invite.sentTo ?? shortLink(invite.link)}`}
            onClick={() => onRevoke(invite.code)}
          >
            Revoke
          </button>
        )}
      </div>
    </li>
  );
}

function CreditRow({ credit }: { credit: ReferralCredit }) {
  const who = credit.who ?? "an invite";
  const earned = formatDate(credit.earnedAt);
  const sub =
    credit.status === "applied"
      ? `Earned ${earned} · Applied to a bill`
      : `Earned ${earned} · ${credit.event ? stepText(credit.event).replace(/^./, (c) => c.toUpperCase()) : "Worth 1 Solo month or $10 off Team"}`;
  return (
    <li className="oa-ref-row">
      <div className="oa-ref-row-main">
        <div className="oa-ref-row-title">+1 free month · {who} qualified</div>
        <div className="oa-ref-row-sub">{sub}</div>
      </div>
      <span
        className="oa-ref-pill"
        data-tone={credit.status === "banked" ? "ok" : undefined}
      >
        {credit.status === "banked" ? "Banked · next bill" : "Used"}
      </span>
    </li>
  );
}

function EmailInvite() {
  const create = useCreateInvite();
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (e: { preventDefault: () => void }) => {
    e.preventDefault();
    const value = email.trim();
    if (!value) {
      setError("Enter your friend's email address.");
      return;
    }
    setError(null);
    create.mutate(value, {
      onSuccess: () => {
        setEmail("");
        toast({ title: `Invite sent to ${value}`, tone: "success" });
      },
      onError: (err) => {
        // The owner's own mistakes read under the field; anything else toasts.
        if (
          err instanceof ApiClientError &&
          ["bad_request", "self_invite", "already_invited"].includes(err.code)
        )
          setError(errorCopy(err, "Check the address."));
        else
          toast({
            title: errorCopy(err, "Couldn't send the invite."),
            tone: "danger",
          });
      },
    });
  };
  return (
    <form
      className="oa-ref-form"
      data-reload-guard={email ? "draft" : undefined}
      onSubmit={submit}
      noValidate
    >
      <input
        type="email"
        className="oa-ref-input"
        placeholder="Invite by email (e.g. alex@company.com)"
        aria-label="Friend email address"
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? "oa-ref-email-error" : undefined}
        autoComplete="off"
        value={email}
        onChange={(e) => {
          setEmail(e.target.value);
          if (error) setError(null);
        }}
      />
      <button type="submit" className="oa-ref-btn" disabled={create.isPending}>
        Invite by email
      </button>
      {error && (
        <p id="oa-ref-email-error" className="oa-ref-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** The whole Invites block for the Plan page. Render only when useReferralsOn(). */
export function InvitesSection({ noBilling }: { noBilling: boolean }) {
  const q = useReferrals(true);
  const revoke = useRevokeInvite();
  const { copy, busy, maxed, link } = useCopyInviteLink(q.data);
  // The Library strip's Manage links here (#invites): the block only exists
  // once the list answers, so scroll to it then.
  const loaded = q.isSuccess;
  useEffect(() => {
    if (loaded && window.location.hash === `#${INVITES_ANCHOR}`)
      document
        .getElementById(INVITES_ANCHOR)
        ?.scrollIntoView({ block: "start" });
  }, [loaded]);
  const head = (banked: number | null) => (
    <div className="oa-ref-head" id={INVITES_ANCHOR}>
      <div>
        <h2>Invites &amp; referrals</h2>
        {noBilling && <p>Beta workspace · Payments are not open yet</p>}
      </div>
      {banked !== null && (
        <span className="oa-ref-pill" data-tone="ok">
          {plural(banked, "free month")} banked
        </span>
      )}
    </div>
  );
  if (q.isPending)
    return (
      <section
        className="oa-ref-section"
        aria-labelledby="oa-ref-title"
        aria-busy="true"
      >
        {head(null)}
        <div className="oa-ref-hero">
          <div className="oa-ref-hero-title" id="oa-ref-title">
            Invite friends to Open Artifacts
          </div>
          <div className="oa-ref-explain">Loading your invites…</div>
        </div>
      </section>
    );
  if (q.isError || !q.data)
    return (
      <section className="oa-ref-section" aria-labelledby="oa-ref-title">
        {head(null)}
        <div className="oa-ref-hero">
          <div className="oa-ref-hero-title" id="oa-ref-title">
            Invite friends to Open Artifacts
          </div>
          <div className="oa-ref-explain" role="status">
            {errorCopy(
              q.error,
              "Invites aren't available right now. Try again in a minute.",
            )}
          </div>
          <div className="oa-ref-actions">
            <button
              type="button"
              className="oa-ref-btn"
              onClick={() => q.refetch()}
            >
              Try again
            </button>
          </div>
        </div>
      </section>
    );
  const view = q.data;
  const { banked } = referralTally(view);
  const shown = view.invites;
  return (
    <section className="oa-ref-section" aria-labelledby="oa-ref-title">
      {head(banked)}
      <div className="oa-ref-hero">
        <div>
          <div className="oa-ref-hero-title" id="oa-ref-title">
            Invite friends to Open Artifacts
          </div>
          <div className="oa-ref-tally">
            <InviteDots view={view} />
            <span className="oa-ref-stat">{statLine(view)}</span>
          </div>
        </div>
        <div className="oa-ref-explain">
          Friends skip the waitlist and start with{" "}
          <strong>2 free months</strong>. You earn <strong>1 free month</strong>{" "}
          (1 Solo month or <strong>$10 off Team</strong>) once they publish a
          page or connect an agent.
        </div>
        <div className="oa-ref-actions" data-maxed={maxed || undefined}>
          <button
            type="button"
            className="oa-ref-btn"
            data-variant="primary"
            disabled={busy || maxed}
            onClick={copy}
          >
            Copy your invite link
          </button>
          {link && <span className="oa-ref-link">{shortLink(link)}</span>}
          <span className="oa-ref-note">
            {maxed
              ? "All 6 invites are used. Revoke an unused one to free a slot."
              : "Code only · never exposes your email"}
          </span>
        </div>
        {view.quota.left > 0 && <EmailInvite />}
      </div>

      <div className="oa-ref-label">Your invites</div>
      <ul className="oa-ref-list" aria-label="Your invites">
        {shown.length === 0 ? (
          <li className="oa-ref-empty">
            No invites yet. Copy your link or invite someone by email.
          </li>
        ) : (
          shown.map((i) => (
            <InviteRow
              key={i.code}
              invite={i}
              revoking={revoke.isPending}
              onRevoke={(code) =>
                revoke.mutate(code, {
                  onSuccess: () =>
                    toast({ title: "Invite revoked", tone: "success" }),
                  onError: (e) =>
                    toast({
                      title: errorCopy(e, "Couldn't revoke the invite."),
                      tone: "danger",
                    }),
                })
              }
            />
          ))
        )}
      </ul>

      <div className="oa-ref-label">
        Earned free months
        <span>Applied one at a time before any bill</span>
      </div>
      <ul className="oa-ref-list" aria-label="Earned free months">
        {view.credits.length === 0 ? (
          <li className="oa-ref-empty">
            None yet. You earn one when a friend you invited publishes a page or
            connects an agent.
          </li>
        ) : (
          view.credits.map((c) => <CreditRow key={c.id} credit={c} />)
        )}
      </ul>
    </section>
  );
}
