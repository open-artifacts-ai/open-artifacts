import { MICRO_USD_PER_AI_CREDIT } from "@oa/shared";
import { creditAmount, type usePersonalCredits } from "../api/personalCredits";
import "./creditAssignments.css";

export function PersonalCredits({
  balance,
}: {
  balance: ReturnType<typeof usePersonalCredits>["balance"];
}) {
  const data = balance.data;
  if (balance.isError)
    return (
      <div className="oa-assign personal">
        <div role="alert" className="box">
          <b>Couldn’t load credits</b>
          <p className="sub">Check your connection and try again.</p>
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
  if (!data)
    return (
      <div className="oa-assign personal">
        <div className="box" aria-busy="true">
          Checking credits…
        </div>
      </div>
    );
  const {
    availableMicroUsd: available,
    includedRemainingMicroUsd: included,
    monthlyAllowanceMicroUsd: allowance,
    assignedMicroUsd: extra,
    reservedMicroUsd: reserved,
  } = data;
  const limited = data.workspaceLimited && available === 0;
  const held = !available && reserved > 0 && !limited;
  const exhausted = !available && !reserved && !limited;
  const resets = `${new Date(data.resetsAt).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  })} UTC`;
  const hint = limited
    ? "Your remaining credits are temporarily unavailable."
    : data.workspaceLimited
      ? "The workspace spending limit reduces what you can use right now."
      : reserved
        ? creditAmount(reserved) +
          (reserved <= MICRO_USD_PER_AI_CREDIT ? " credit" : " credits") +
          " reserved for work in progress."
        : included
          ? "Monthly credits are used first."
          : extra
            ? "New requests use your prepaid credits."
            : allowance
              ? `Your monthly allowance resets on ${resets}.`
              : "No monthly allowance is available right now.";
  return (
    <div className="oa-assign personal">
      <div className="stack">
        <b>Your AI credits</b>
        <strong className="num big">{creditAmount(available)} available</strong>
        <span className="sub">{hint}</span>
      </div>
      <div className="meters">
        <div className="box">
          <b className="sub">Monthly allowance</b>
          {allowance ? (
            <>
              <strong className="num">
                {creditAmount(included)} / {creditAmount(allowance)} credits
              </strong>
              <div className="meter">
                <i
                  style={{
                    width: `${Math.min(100, (100 * included) / allowance)}%`,
                  }}
                />
              </div>
              <span className="mini">Resets {resets}</span>
            </>
          ) : (
            <>
              <strong className="num">0 credits</strong>
              <span className="mini">
                No monthly credits included right now.
              </span>
            </>
          )}
        </div>
        <div className="box">
          <b className="sub">Your prepaid credits</b>
          <strong className="num">{creditAmount(extra)} credits</strong>
          <span className="mini">
            Only credits assigned to you are available.
          </span>
        </div>
      </div>
      {limited || exhausted ? (
        <div className="box" role="alert">
          <b>
            {limited
              ? "The workspace has reached its spending limit"
              : allowance
                ? "You’ve used all your Assistant credits"
                : "No prepaid credits available"}
          </b>
          <span>
            {limited
              ? "Ask the workspace owner to review the spending limit. Your allowance hasn’t changed."
              : allowance
                ? "Ask the owner to assign prepaid credits or wait for the monthly reset."
                : "Ask the workspace owner about prepaid credits."}
          </span>
          <span className="mini">Only you can see this notice.</span>
        </div>
      ) : (
        <p className="sub">
          {held
            ? "Check again when the work finishes."
            : data.workspaceLimited
              ? "Ask the workspace owner to review the spending limit."
              : "The workspace owner can assign you more prepaid credits."}
        </p>
      )}
    </div>
  );
}
