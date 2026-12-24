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

/**
 * Shown at the top of Inbox "Needs you" when onboarding.context_bootstrap is ON
 * and there is a pending batch or unresolved receipt.
 * Strictly renders nothing (and makes zero requests) when the flag is OFF.
 */
export function MemoryProposalInboxCard() {
  const flagOn = useFlag(CONTEXT_BOOTSTRAP_FLAG);
  if (!flagOn) return null;
  return <MemoryProposalInboxCardInner />;
}

function MemoryProposalInboxCardInner() {
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const enabled = canAccessMemoryProposals(me);
  const receipt = enabled ? readPendingReceipt(me?.user.id) : null;
  const proposalsQ = useMemoryProposals(enabled);
  const pending = flattenPendingProposals(proposalsQ.data);

  if (!enabled || (!receipt && pending.length === 0)) return null;

  const host = typeof window !== "undefined" ? window.location.host : "";
  const isReceipt = Boolean(receipt);
  const heading = isReceipt
    ? "Check your import"
    : `${pending.length} suggested ${pluralMemory(pending.length)}`;
  const description = isReceipt
    ? `Receipt ${receipt?.receiptId}${host ? ` · ${host}` : ""}. Checking won't resend excerpts or charge twice.`
    : "Review suggestions from your conversations.";

  return (
    <div className="oa-mi-inbox-card" data-memory-proposal-inbox-card="">
      <div className="oa-mi-inbox-head">
        <span>1 waiting</span>
      </div>
      <div className="oa-mi-inbox-entry">
        <span className="oa-mi-inbox-tile">
          <Sparkles aria-hidden="true" />
        </span>
        <div>
          <b style={{ fontSize: 13.5, fontWeight: 600 }}>{heading}</b>
          <div className="oa-mi-inbox-snippet">
            <div className="oa-mi-inbox-snippet-head">
              <LockKeyhole aria-hidden="true" />
              <span>Only you</span>
            </div>
            <p>{description}</p>
          </div>
          <span className="oa-mi-inbox-meta">Memory · Private review</span>
        </div>
        <div className="oa-mi-inbox-entry-action">
          <Link
            to={isReceipt ? "/memory/import" : "/memory/review"}
            className="oa-mi-btn is-primary"
          >
            {isReceipt ? "Check status" : "Review"}
          </Link>
        </div>
      </div>
    </div>
  );
}
