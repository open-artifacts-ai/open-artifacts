import { MICRO_USD_PER_AI_CREDIT } from "@oa/shared";
import { creditAmount, type TurnCredits } from "../api/personalCredits";
import "./creditAssignments.css";

const noGrant = "No monthly allowance is available right now.";
const prepaid = "New requests use your prepaid credits.";
function reservedCopy(amount: number) {
  const subject =
    amount <= MICRO_USD_PER_AI_CREDIT ? "credit is" : "credits are";
  return `${creditAmount(amount)} ${subject} reserved for work in progress. Check again when it finishes.`;
}

export function PersonalModelFooter({
  credits,
  modelWeight = 1,
}: {
  credits: TurnCredits;
  modelWeight?: number;
}) {
  const { enabled, balance } = credits.personal;
  if (!enabled || balance.isError || !balance.data) return null;
  const {
    availableMicroUsd,
    reservedMicroUsd,
    includedRemainingMicroUsd,
    assignedMicroUsd,
    workspaceLimited,
  } = balance.data;
  const weight = Math.max(1, Math.floor(modelWeight));
  const perReplyCopy =
    weight === 1
      ? "Up to 1 credit per reply."
      : `Up to ${weight} credits per reply.`;
  const detail = workspaceLimited
    ? `${creditAmount(includedRemainingMicroUsd)} monthly credits left · ${creditAmount(assignedMicroUsd)} prepaid credits assigned`
    : availableMicroUsd
      ? balance.data.monthlyAllowanceMicroUsd
        ? perReplyCopy
        : prepaid
      : reservedMicroUsd
        ? reservedCopy(reservedMicroUsd)
        : balance.data.monthlyAllowanceMicroUsd
          ? null
          : noGrant;
  return (
    <div className="oa-ai-mp-personal" role="status">
      <b>Your credits · {creditAmount(availableMicroUsd)} available</b>
      {detail && <span>{detail}</span>}
    </div>
  );
}

// For the authenticated member's own editor only. Never copy a private
// refusal, balance or reset date into a comment or notification preview.
export function TurnCreditNotice({
  credits,
  refused,
}: {
  credits: TurnCredits;
  refused?: boolean;
}) {
  const { personal, blocked } = credits;
  // The balance read and the actual turn can disagree during a plan or
  // eligibility change. Keep the refusal visible without using billing data.
  if (
    refused &&
    personal.scoped &&
    !blocked &&
    (!personal.enabled || !personal.balance.isFetching)
  )
    return (
      <div className="oa-assign">
        <div className="box" role="alert">
          Assistant couldn’t complete this request.
        </div>
      </div>
    );
  if (!personal.enabled) return null;
  const { balance } = personal;
  if (balance.isError) {
    return (
      <div className="oa-assign">
        <div className="box" role="alert">
          <b>Couldn’t load credits</b>
          <div>
            <button
              type="button"
              disabled={balance.isFetching}
              onClick={() => void balance.refetch()}
            >
              Retry
            </button>
          </div>
        </div>
      </div>
    );
  }
  if (!balance.data) {
    return (
      <div className="oa-assign">
        <div className="box" aria-busy="true">
          Checking your credits…
        </div>
      </div>
    );
  }
  const { workspaceLimited, reservedMicroUsd, resetsAt } = balance.data;
  if (!blocked) {
    if (!workspaceLimited && !balance.data.monthlyAllowanceMicroUsd)
      return (
        <div className="oa-assign">
          <p className="sub">
            {creditAmount(balance.data.availableMicroUsd)} available · {prepaid}
          </p>
        </div>
      );
    return workspaceLimited ? (
      <div className="oa-assign">
        <div className="box" role="status">
          The workspace spending limit reduces what you can use right now. Your
          remaining credits are unchanged.
        </div>
      </div>
    ) : null;
  }
  if (!workspaceLimited && reservedMicroUsd) {
    return (
      <div className="oa-assign oa-held-notice">
        <div className="box" role="status">
          {reservedCopy(reservedMicroUsd)}
        </div>
      </div>
    );
  }
  if (!workspaceLimited && !balance.data.monthlyAllowanceMicroUsd) {
    return (
      <div className="oa-assign">
        <div className="box" role="alert">
          <b>No prepaid credits available</b>
          <span>{noGrant} Ask the workspace owner about prepaid credits.</span>
          <span className="mini">Only you can see this notice.</span>
        </div>
      </div>
    );
  }
  const reset = new Date(resetsAt).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  return (
    <div className="oa-assign">
      <div className="box" role="alert">
        <b>
          {workspaceLimited
            ? "The workspace has reached its spending limit"
            : "You’ve used all your Assistant credits"}
        </b>
        <span>
          {workspaceLimited
            ? "Your remaining credits are unchanged. Ask the workspace owner to review the spending limit."
            : `Ask the owner to assign prepaid credits or wait for your monthly reset on ${reset} UTC.`}
        </span>
        <span className="mini">Only you can see this notice.</span>
      </div>
    </div>
  );
}
