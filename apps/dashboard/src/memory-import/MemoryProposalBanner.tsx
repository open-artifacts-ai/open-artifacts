import { CONTEXT_BOOTSTRAP_FLAG } from "@oa/shared";
import { Link } from "@tanstack/react-router";
import { LockKeyhole, Sparkles } from "lucide-react";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import {
  canAccessMemoryProposals,
  flattenPendingProposals,
  pluralMemory,
  readPendingReceipt,
  useMemoryProposals,
} from "./api";
import "./memoryImport.css";

/**
 * Shown in Memory when onboarding.context_bootstrap is ON.
 * Strictly renders nothing (and makes zero requests) when the flag is OFF.
 */
export function MemoryProposalBanner({
  showEntry = false,
}: {
  showEntry?: boolean;
}) {
  const flagOn = useFlag(CONTEXT_BOOTSTRAP_FLAG);
  if (!flagOn) return null;
  return <MemoryProposalBannerInner showEntry={showEntry} />;
}

function MemoryProposalBannerInner({ showEntry }: { showEntry: boolean }) {
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const enabled = canAccessMemoryProposals(me);
  const receipt = enabled ? readPendingReceipt(me?.user.id) : null;
  const proposalsQ = useMemoryProposals(enabled);
  const pending = flattenPendingProposals(proposalsQ.data);

  if (!enabled) return null;

  if (receipt) {
    const host = typeof window !== "undefined" ? window.location.host : "";
    return (
      <div className="oa-mi-banner" data-memory-proposal-banner="receipt">
        <div className="oa-mi-banner-body">
          <b>Check your import</b>
          <span>
            Receipt {receipt.receiptId}
            {host ? ` · ${host}` : ""}. Checking won't resend excerpts or charge
            twice.
          </span>
        </div>
        <div className="oa-mi-banner-actions">
          <Link to="/memory/import" className="oa-mi-btn is-primary">
            Check status
          </Link>
        </div>
      </div>
    );
  }

  if (pending.length > 0) {
    return (
      <div className="oa-mi-banner" data-memory-proposal-banner="pending">
        <div className="oa-mi-banner-body">
          <b>
            {pending.length} suggested {pluralMemory(pending.length)}
          </b>
          <span>Only me · Review before anything is saved to Memory</span>
        </div>
        <div className="oa-mi-banner-actions">
          <Link to="/memory/review" className="oa-mi-btn is-primary">
            Review
          </Link>
        </div>
      </div>
    );
  }

  if (!showEntry) return null;

  return (
    <div className="oa-mi-banner" data-memory-proposal-banner="entry">
      <div className="oa-mi-banner-body">
        <b>Remember how you work</b>
        <span>
          Import preferences from web prompts or conversation exports.
        </span>
      </div>
      <div className="oa-mi-banner-actions">
        <Link to="/memory/import" className="oa-mi-btn is-primary">
          Import from conversations
        </Link>
      </div>
    </div>
  );
}

export type MemoryProposalInboxState = {
  active: boolean;
  count: number;
  heading: string;
  description: string;
  href: "/memory/import" | "/memory/review";
  actionLabel: "Check status" | "Review";
};

const EMPTY_INBOX_STATE: MemoryProposalInboxState = {
  active: false,
  count: 0,
  heading: "",
  description: "",
  href: "/memory/review",
  actionLabel: "Review",
};

/**
 * Reads waiting private Memory proposal/receipt state for Inbox counters.
 * Strictly inert (zero requests, count 0) when onboarding.context_bootstrap is OFF.
 */
export function useMemoryProposalInboxItem(): MemoryProposalInboxState {
  const flagOn = useFlag(CONTEXT_BOOTSTRAP_FLAG);
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const enabled = flagOn && canAccessMemoryProposals(me);
  const receipt = enabled ? readPendingReceipt(me?.user.id) : null;
  const proposalsQ = useMemoryProposals(enabled);
  if (!enabled) return EMPTY_INBOX_STATE;
  const pending = flattenPendingProposals(proposalsQ.data);
  if (!receipt && pending.length === 0) return EMPTY_INBOX_STATE;

  const host = typeof window !== "undefined" ? window.location.host : "";
  if (receipt) {
    return {
      active: true,
      count: 1,
      heading: "Check your import",
      description: `Receipt ${receipt.receiptId}${host ? ` · ${host}` : ""}. Checking won't resend excerpts or charge twice.`,
      href: "/memory/import",
      actionLabel: "Check status",
    };
  }
  return {
    active: true,
    count: 1,
    heading: `${pending.length} suggested ${pluralMemory(pending.length)}`,
    description: "Review suggestions from your conversations.",
    href: "/memory/review",
    actionLabel: "Review",
  };
}

/**
 * Embedded row inside Inbox's unified waiting container (no duplicate header).
 * Kept outside ordinary bulk-triage checkboxes because Memory proposals are private.
 */
export function MemoryProposalInboxCard({
  item,
}: {
  item: MemoryProposalInboxState;
}) {
  if (!item.active) return null;
  return (
    <div className="oa-mi-inbox-embedded" data-memory-proposal-inbox-card="">
      <div className="oa-mi-inbox-entry">
        <span className="oa-mi-inbox-tile">
          <Sparkles aria-hidden="true" />
        </span>
        <div>
          <b style={{ fontSize: 13.5, fontWeight: 600 }}>{item.heading}</b>
          <div className="oa-mi-inbox-snippet">
            <div className="oa-mi-inbox-snippet-head">
              <LockKeyhole aria-hidden="true" />
              <span>Only you</span>
            </div>
            <p>{item.description}</p>
          </div>
          <span className="oa-mi-inbox-meta">Memory · Private review</span>
        </div>
        <div className="oa-mi-inbox-entry-action">
          <Link to={item.href} className="oa-mi-btn is-primary">
            {item.actionLabel}
          </Link>
        </div>
      </div>
    </div>
  );
}
