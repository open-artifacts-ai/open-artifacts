import {
  type AiCreditsView,
  isId,
  MICRO_USD_PER_AI_CREDIT,
  newId,
} from "@oa/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { aiQk } from "../api/ai";
import { ApiClientError } from "../api/client";
import {
  type Assignment,
  assignCredits,
  type CreditPage,
  checkAssignment,
  type Recipient,
  useCreditPage,
} from "../api/creditAllocations";
import "./creditAssignments.css";

const unit = MICRO_USD_PER_AI_CREDIT;
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
const credits = (value: number) => number.format(value / unit);

type Progress =
  | { phase: "edit"; member: Recipient; free: number }
  | {
      phase: "review" | "saving";
      member: Recipient;
      free: number;
      amount: number;
    }
  | {
      phase: "unknown";
      requestId: string;
      expected?: Assignment;
      name?: string;
    }
  | { phase: "rejected"; retryAfter: number }
  | { phase: "changed" | "unavailable" };

function readPending(key: string) {
  try {
    const id = sessionStorage.getItem(key);
    return id && isId(id) ? id : null;
  } catch {
    return null;
  }
}

function clearPending(key: string, id: string) {
  try {
    if (readPending(key) === id) sessionStorage.removeItem(key);
  } catch {
    /* A reload can still reconcile. */
  }
}

function denied(error: unknown) {
  return (
    error instanceof ApiClientError && [401, 403, 404].includes(error.status)
  );
}

function LoadError({ retry }: { retry: () => void }) {
  return (
    <div className="box" role="alert">
      <b>Couldn’t load credits</b>
      <p className="sub">Check your connection and try again.</p>
      <div>
        <button type="button" onClick={retry}>
          Retry
        </button>
      </div>
    </div>
  );
}

function Entry({
  member,
  free,
  review,
  cancel,
}: {
  member: Recipient;
  free: number;
  review: (value: number) => void;
  cancel: () => void;
}) {
  const max = Math.floor(free / unit);
  const input = useRef<HTMLInputElement>(null);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    input.current?.focus();
  }, []);
  return (
    <form
      className="box entry"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        const field = input.current;
        if (!field || !/^\d+$/.test(field.value) || !field.validity.valid) {
          setInvalid(true);
          field?.focus();
          return;
        }
        review(field.valueAsNumber);
      }}
    >
      <b>Assign prepaid credits to {member.name}</b>
      <label>
        Credits to assign
        <input
          ref={input}
          type="number"
          inputMode="numeric"
          min={1}
          max={max}
          step={1}
          required
          placeholder={"1 to " + max}
          aria-invalid={invalid}
          onChange={() => setInvalid(false)}
        />
      </label>
      <small>Whole credits only · Up to {number.format(max)}</small>
      <div className="bad" role="alert">
        {invalid && "Enter a whole number from 1 to " + max + "."}
      </div>
      <div className="actions">
        <button type="submit" className="primary">
          Review
        </button>
        <button type="button" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function matches(a: Assignment, b: Assignment) {
  return (
    a.credits === b.credits &&
    a.revision === b.revision &&
    a.memberId === b.memberId
  );
}

// Only the opaque request id survives a reload. The status route verifies
// the signed-in owner. No navigation or recovery path can repeat the POST.
export function CreditAssignments({
  owner,
  view,
  reset,
}: {
  owner: string;
  view: AiCreditsView;
  reset: string;
}) {
  const key = "oa:credit-assignment:" + owner;
  const client = useQueryClient();
  const [progress, setProgress] = useState<Progress | null>(() => {
    const requestId = readPending(key);
    return requestId ? { phase: "unknown", requestId } : null;
  });
  const [saved, setSaved] = useState("");
  const [path, setPath] = useState([""]);
  const [previous, setPrevious] = useState<{
    rows: CreditPage;
    depth: number;
  } | null>(null);
  const current = useCreditPage(
    owner,
    path.at(-1) ?? "",
    view.prepaidBalanceMicroUsd,
  );
  const checking = progress?.phase === "unknown" ? progress : null;
  const lookup = useQuery({
    queryKey: ["ai", "assignment-status", owner, checking?.requestId],
    queryFn: ({ signal }) => checkAssignment(checking?.requestId ?? "", signal),
    enabled: !!checking && !checking.expected,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  // Preserve the rows AND their range while a cursor or workspace balance
  // changes. The parent remounts this component on a change of owner.
  const page = current.data ?? previous?.rows;
  const depth = current.data ? path.length : (previous?.depth ?? 1);
  const confirm = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  useEffect(() => {
    if (progress?.phase === "review") confirm.current?.focus();
  }, [progress]);
  useEffect(() => {
    if (current.data) setPrevious({ rows: current.data, depth: path.length });
  }, [current.data, path.length]);
  useEffect(() => {
    if (progress?.phase !== "rejected" || !progress.retryAfter) return;
    const timeout = window.setTimeout(
      () => setProgress({ phase: "rejected", retryAfter: 0 }),
      progress.retryAfter * 1000,
    );
    return () => window.clearTimeout(timeout);
  }, [progress]);
  const refresh = current.refetch;
  useEffect(() => {
    const receipt = lookup.data?.receipt;
    if (
      !checking ||
      !receipt ||
      (checking.expected && !matches(receipt, checking.expected))
    )
      return;
    clearPending(key, checking.requestId);
    const name =
      checking.name ??
      page?.members.find((m) => m.id === receipt.memberId)?.name;
    setSaved(
      name
        ? "Status confirmed. " +
            name +
            " received " +
            number.format(receipt.credits) +
            " credits."
        : "Status confirmed. " +
            number.format(receipt.credits) +
            " credits assigned.",
    );
    setProgress(null);
    void refresh();
    void client.invalidateQueries({ queryKey: aiQk.credits });
    void client.invalidateQueries({
      queryKey: ["ai", "personal-credits", owner],
    });
  }, [checking, lookup.data, key, page, refresh, client, owner]);

  async function commit() {
    if (busy.current || progress?.phase !== "review") return;
    const prior = readPending(key);
    if (prior) {
      setProgress({ phase: "unknown", requestId: prior });
      return;
    }
    const { member, amount } = progress;
    const expected = {
      memberId: member.id,
      revision: member.revision,
      credits: amount,
    };
    const requestId = newId();
    try {
      sessionStorage.setItem(key, requestId);
      if (readPending(key) !== requestId) throw Error();
    } catch {
      setProgress({ phase: "unavailable" });
      return;
    }
    busy.current = true;
    setProgress({ ...progress, phase: "saving" });
    try {
      const result = await assignCredits(requestId, expected);
      if (!matches(expected, result.receipt)) throw Error();
      clearPending(key, requestId);
      setSaved(
        number.format(amount) + " credits assigned to " + member.name + ".",
      );
      setProgress(null);
      void refresh();
      void client.invalidateQueries({ queryKey: aiQk.credits });
      void client.invalidateQueries({
        queryKey: ["ai", "personal-credits", owner],
      });
    } catch (error) {
      if (
        error instanceof ApiClientError &&
        [400, 422, 429].includes(error.status)
      ) {
        clearPending(key, requestId);
        setProgress({ phase: "rejected", retryAfter: error.retryAfter ?? 0 });
      } else if (
        error instanceof ApiClientError &&
        (error.status === 409 || denied(error))
      ) {
        clearPending(key, requestId);
        setProgress({ phase: denied(error) ? "unavailable" : "changed" });
      } else
        setProgress({
          phase: "unknown",
          requestId,
          expected,
          name: member.name,
        });
    } finally {
      busy.current = false;
    }
  }

  function reload() {
    setSaved("");
    if (checking) void lookup.refetch();
    else if (!busy.current) setProgress(null);
    void client.invalidateQueries({ queryKey: aiQk.credits });
    void refresh();
  }
  const failed =
    denied(current.error) ||
    denied(lookup.error) ||
    progress?.phase === "unavailable";
  const pageError = current.isError && depth !== path.length && !failed;
  if (failed || (!pageError && current.isError))
    return (
      <div className="oa-assign">
        <LoadError retry={reload} />
      </div>
    );
  if (!page)
    return (
      <div className="oa-assign">
        <div className="box" aria-busy="true">
          Checking credits…
        </div>
      </div>
    );
  const total = page.prepaidBalanceMicroUsd;
  const free = page.unassignedMicroUsd;
  const empty = !page.members.length;
  const many = depth > 1 || page.next;
  const start = 50 * (depth - 1) + 1;
  const locked = current.isFetching || !!pageError;
  const status =
    !!checking ||
    progress?.phase === "saving" ||
    progress?.phase === "changed" ||
    progress?.phase === "rejected";
  function navigate(next: string[]) {
    setPath(next);
    setSaved("");
    panel.current?.scrollIntoView?.({ block: "start" });
  }
  const pager = pageError ? (
    <div className="box" role="alert">
      Couldn’t load the {depth < path.length ? "next" : "previous"} recipients.
      Your current list is unchanged.
      <div>
        <button
          type="button"
          disabled={current.isFetching}
          onClick={() => void refresh()}
        >
          Retry
        </button>
      </div>
    </div>
  ) : many && !progress ? (
    <div className="pager">
      {!empty && (
        <b>
          Recipients {start}–{start + page.members.length - 1}
        </b>
      )}
      <div className="actions">
        {depth > 1 && (
          <button
            type="button"
            disabled={locked}
            onClick={() => navigate(path.slice(0, -1))}
          >
            Previous
          </button>
        )}
        {page.next && (
          <button
            type="button"
            disabled={locked}
            onClick={() => navigate([...path, page.next ?? ""])}
          >
            Next
          </button>
        )}
      </div>
    </div>
  ) : null;
  const pct = view.monthlyAllowanceMicroUsd
    ? Math.min(
        100,
        (100 * view.includedRemainingMicroUsd) / view.monthlyAllowanceMicroUsd,
      )
    : 0;
  return (
    <div className="oa-assign" ref={panel}>
      {status && <p className="sub">Last confirmed balances</p>}
      <div className="meters">
        <div className="box">
          <b className="sub">
            Monthly included (
            {view.planTier === "business" ? "Business" : "Team"})
          </b>
          <strong className="num" data-ai-credits-included="">
            {credits(view.includedRemainingMicroUsd)} /{" "}
            {credits(view.monthlyAllowanceMicroUsd)} credits
          </strong>
          <div className="meter">
            <i style={{ width: pct + "%" }} />
          </div>
          <span className="mini">
            Across {view.seatCount}{" "}
            {view.seatCount === 1 ? "member" : "members"} · Resets {reset} UTC
          </span>
        </div>
        <div className="box">
          <b className="sub">Prepaid credit balance</b>
          <strong className="num" data-ai-credits-prepaid="">
            {credits(total)} credits
          </strong>
          <div className="meter">
            <i className="prepaid" style={{ width: total ? "100%" : "0%" }} />
          </div>
          <span className="mini">Workspace total · Never expires</span>
        </div>
      </div>
      <div className="stack">
        <h3>Prepaid assignments</h3>
        <span className="sub">
          {!total
            ? "No prepaid credits yet."
            : empty
              ? "No eligible recipients."
              : credits(free) +
                " unassigned · " +
                credits(total - free) +
                " assigned"}
        </span>
        {!!total && !free && !empty && (
          <p className="sub">All prepaid credits have been assigned.</p>
        )}
      </div>
      {saved && (
        <p className="good" role="status">
          {saved}
        </p>
      )}
      {progress?.phase === "edit" && (
        <Entry
          member={progress.member}
          free={progress.free}
          review={(amount) =>
            setProgress({ ...progress, phase: "review", amount })
          }
          cancel={() => setProgress(null)}
        />
      )}
      {progress?.phase === "review" && (
        <div className="box">
          <b>
            Assign {number.format(progress.amount)} credits to{" "}
            {progress.member.name}?
          </b>
          <p>{progress.member.email}</p>
          <p>
            Member balance · {credits(progress.member.remainingMicroUsd)} →{" "}
            {credits(
              progress.member.remainingMicroUsd + progress.amount * unit,
            )}{" "}
            credits
          </p>
          <p>
            Unassigned · {credits(progress.free)} →{" "}
            {credits(progress.free - progress.amount * unit)} credits
          </p>
          <p className="sub">This uses existing credits. No charge.</p>
          <div className="actions">
            <button
              ref={confirm}
              type="button"
              className="primary"
              onClick={() => void commit()}
            >
              Assign credits
            </button>
            <button type="button" onClick={() => setProgress(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {progress?.phase === "saving" && (
        <div className="box" role="status" aria-busy="true">
          <b>Assigning {number.format(progress.amount)} credits…</b>
          <p>Waiting for confirmation.</p>
        </div>
      )}
      {progress?.phase === "changed" && (
        <div className="box" role="alert">
          <b>The balance changed</b>
          <p>No credits were assigned. Refresh before choosing an amount.</p>
          <div>
            <button type="button" onClick={reload}>
              Refresh
            </button>
          </div>
        </div>
      )}
      {progress?.phase === "rejected" && (
        <div className="box" role="alert">
          <b>Assignment declined</b>
          <p>No credits were assigned. Refresh balances before trying again.</p>
          <div className="actions">
            <button
              type="button"
              disabled={progress.retryAfter > 0 || current.isFetching}
              onClick={reload}
            >
              Refresh balances
            </button>
          </div>
        </div>
      )}
      {checking && lookup.isError && (
        <div className="box" role="alert">
          <b>Couldn’t check assignment status</b>
          <p>
            We still don’t know whether the credits were assigned. Check again
            in a moment.
          </p>
          <span className="mini">Request · {checking.requestId}</span>
          <div className="actions">
            <button
              type="button"
              disabled={lookup.isFetching}
              onClick={() => void lookup.refetch()}
            >
              Check status
            </button>
          </div>
        </div>
      )}
      {checking && !lookup.isError && (
        <div className="box" role="status">
          {checking.expected ? (
            <>
              <b>Assignment status unknown</b>
              <p>
                Check whether {checking.name} received{" "}
                {number.format(checking.expected.credits)} credits before you
                try again.
              </p>
            </>
          ) : (
            <>
              <b>Assignment pending confirmation</b>
              <span>
                We haven’t received a receipt yet. Check the status before
                assigning more credits.
              </span>
              <span className="mini">Request · {checking.requestId}</span>
            </>
          )}
          {lookup.isFetched && <span>Still waiting for confirmation.</span>}
          <div>
            <button
              type="button"
              disabled={lookup.isFetching}
              onClick={() => void lookup.refetch()}
            >
              Check status
            </button>
          </div>
        </div>
      )}
      {free > 0 && free < unit && (
        <p className="sub">
          Less than 1 credit is unassigned. Assignments require a whole credit.
        </p>
      )}
      <div>
        {pager}
        {empty && (
          <>
            <p className="sub">
              No recipients are available. Refresh to check membership.
            </p>
            <button
              type="button"
              disabled={locked || !!progress}
              onClick={reload}
            >
              Refresh
            </button>
          </>
        )}
        {page.members.map((member) => (
          <div key={member.id} className="line row">
            <div className="stack name">
              <b>
                {member.name}
                {member.id === owner ? " (you)" : ""}
              </b>
              <span className="mini">{member.email}</span>
            </div>
            <div className="actions">
              <span className="num">
                {credits(member.remainingMicroUsd)} cr
              </span>
              {free >= unit && !progress && (
                <button
                  type="button"
                  disabled={locked}
                  aria-label={"Assign to " + member.name}
                  onClick={() => {
                    setSaved("");
                    setProgress({ phase: "edit", member, free });
                  }}
                >
                  Assign
                </button>
              )}
            </div>
          </div>
        ))}
        {!pageError && page.members.length === 50 && pager}
      </div>
    </div>
  );
}
