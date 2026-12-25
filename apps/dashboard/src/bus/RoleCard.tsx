// #3132: the handover card. An agent asked to take over (or set, or remove) a
// role; the member answers with one click, in their own browser session
// (POST R.busRoleProposal). The same card shows in For you > Needs you and on
// the role's row in Agents > Roles. Plain words; the sentence is shared with
// the server's item text (roleCardText).
import {
  type RoleCard as RoleCardData,
  roleCardText,
  roleTransferText,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { ApiClientError } from "../api/client";
import {
  isTerminalRoleProposalError,
  useDecideRoleProposal,
  useRoleProposalError,
} from "../foryou/api";
import { useIsRoleProposalPending } from "../foryou/pendingRoleProposals";

/** Why a Yes was refused (409 details.reason), in plain words; nothing was moved. */
const REFUSED: Record<string, string> = {
  used: "This was already answered.",
  expired: "This ask has expired. Ask the agent to send it again.",
  changed: "The role changed since this was asked, so nothing was moved.",
  agent_not_open: "That agent isn't open anymore, so nothing was moved.",
  holds_role: "That session already holds another role, so nothing was moved.",
  name_taken: "That name is taken in this namespace, so nothing was moved.",
  role_limit: "You have the most roles allowed, so nothing was moved.",
};

export function roleDecideError(e: unknown): string {
  if (e instanceof ApiClientError) {
    const reason = (e.details as { reason?: unknown } | undefined)?.reason;
    if (
      reason === "name_taken" &&
      Array.isArray((e.details as { reservations?: unknown }).reservations)
    )
      return e.message;
    if (typeof reason === "string" && REFUSED[reason]) return REFUSED[reason];
    if (e.status === 404) return "This ask is gone.";
  }
  return "That didn't go through. Try again.";
}

export function RoleCard({
  card,
  now,
  layout = "stack",
  meta,
}: {
  card: RoleCardData;
  /** For the "away N min" wording (tests pin it). */
  now?: number;
  /** Row layout used on Agents > Roles Requests section (#5784). */
  layout?: "stack" | "row";
  /** Optional subtitle line (project, machine, expiry) shown in row layout. */
  meta?: string;
}) {
  const decide = useDecideRoleProposal();
  const isPending = useIsRoleProposalPending(card.proposalId);
  const persistedError = useRoleProposalError(card.proposalId);
  const dismissed =
    isPending ||
    decide.isPending ||
    (decide.isSuccess && decide.data !== undefined) ||
    (decide.isError && isTerminalRoleProposalError(decide.error));
  if (dismissed) return null;
  const error = decide.isError ? decide.error : persistedError;
  const yes =
    card.action === "clear"
      ? "Yes, remove it"
      : card.action === "set"
        ? "Yes, give it"
        : "Yes, hand it over";
  const answer = (decision: "confirm" | "reject") => {
    if (isPending || decide.isPending) return;
    decide.mutate({ id: card.proposalId, decision });
  };
  if (layout === "row") {
    return (
      <div data-role-card={card.proposalId} className="req">
        <div className="req-body">
          <span>{roleCardText(card, now)}</span>
          {(meta || card.transfer) && (
            <small className="req-meta">
              {meta}
              {meta && card.transfer ? " · " : ""}
              {card.transfer && (
                <span data-role-transfer="">
                  {roleTransferText(card.transfer)}
                </span>
              )}
            </small>
          )}
          {error != null && (
            <p
              role="alert"
              className="m-0 mt-1 text-[length:var(--oa-text-sm)] text-destructive"
            >
              {roleDecideError(error)}
            </p>
          )}
        </div>
        <span className="req-actions">
          <Button
            size="sm"
            className="primary"
            disabled={isPending || decide.isPending}
            onClick={() => answer("confirm")}
          >
            {yes}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={isPending || decide.isPending}
            onClick={() => answer("reject")}
          >
            No
          </Button>
        </span>
      </div>
    );
  }
  return (
    <div data-role-card={card.proposalId} className="grid gap-1.5">
      <span>{roleCardText(card, now)}</span>
      {card.transfer && (
        <span
          data-role-transfer=""
          className="text-[length:var(--oa-text-xs)] font-normal text-muted-foreground"
        >
          {roleTransferText(card.transfer)}
        </span>
      )}
      <span className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          disabled={isPending || decide.isPending}
          onClick={() => answer("confirm")}
        >
          {yes}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={isPending || decide.isPending}
          onClick={() => answer("reject")}
        >
          No
        </Button>
      </span>
      {error != null && (
        <p
          role="alert"
          className="m-0 text-[length:var(--oa-text-sm)] text-destructive"
        >
          {roleDecideError(error)}
        </p>
      )}
    </div>
  );
}
