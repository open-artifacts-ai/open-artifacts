import {
  ASK_PASS_REASON_MAX,
  type Comment,
  type CommentAuthor,
} from "@oa/shared";
import { useId, useState } from "react";
import { usePassAsk } from "../../api/comments";
import { firstInitial } from "./AuthorFace";
import { usePassCandidates } from "./people";
import "./passAsk.css";

export function PassFace({
  person,
  small = false,
  guest = false,
}: {
  person: CommentAuthor;
  small?: boolean;
  guest?: boolean;
}) {
  const initial = firstInitial(person.name);
  const colors = ["#c2512e", "#7a4bd1", "#4a6a1f", "#0f7c86"];
  return (
    <span
      aria-hidden="true"
      className={small ? "pass-face small" : "pass-face"}
      style={{
        backgroundColor: guest
          ? "var(--oa-text-muted)"
          : colors[initial.charCodeAt(0) % colors.length],
      }}
    >
      {initial}
    </span>
  );
}

export function PassAsk({
  artifactId,
  threadId,
  commentId,
  ask,
}: {
  artifactId: string;
  threadId: string;
  commentId: string;
  ask: NonNullable<Comment["ask"]>;
}) {
  const pass = usePassAsk(artifactId);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [reason, setReason] = useState("");
  const label = useId();
  const moves = ask.handoffs?.length ?? 0;
  const candidates = usePassCandidates(artifactId, threadId, commentId, moves);
  const choices = candidates.data?.items.filter(
    (p) =>
      p.id &&
      !p.me &&
      p.id !== ask.decider?.id &&
      (!ask.passWithin || ask.passWithin.includes(p.id)),
  );
  if (
    (!candidates.data && candidates.isError) ||
    !choices?.some((p) => !p.guest)
  )
    return null;
  const recipient = choices.find((p) => p.id === selected && !p.guest);
  const close = () => {
    setOpen(false);
    setSelected("");
    setReason("");
    pass.reset();
  };
  const rows = choices.map((p) => (
    <button
      type="button"
      className="pass-row"
      key={p.id}
      aria-pressed={selected === p.id}
      disabled={p.guest || pass.isPending}
      onClick={() => setSelected(p.id ?? "")}
      title={p.name}
    >
      <PassFace person={p} guest={p.guest} />
      <span className="min-w-0">
        <span className="block truncate">{p.name}</span>
        {p.guest && <small>Guest. Can't decide.</small>}
      </span>
    </button>
  ));
  return (
    <>
      <button
        className="pass-link"
        type="button"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
      >
        Not mine to decide
      </button>
      {open && (
        <form
          className="pass-box"
          aria-labelledby={label}
          onSubmit={(e) => {
            e.preventDefault();
            if (!recipient?.id || pass.isPending) return;
            pass.mutate(
              {
                thread: threadId,
                comment: commentId,
                passTo: recipient.id,
                reason,
                expectedMoves: moves,
              },
              { onSuccess: close },
            );
          }}
        >
          <span className="pass-label" id={label}>
            Who should decide?
          </span>
          {ask.passWithin && (
            <p className="pass-hint">
              This ask has ten people. Choose someone already on it.
            </p>
          )}
          <div className="pass-rows">
            {rows.slice(0, 6)}
            {rows.length > 6 && (
              <div className="pass-extra">{rows.slice(6)}</div>
            )}
          </div>
          <label className="pass-label">
            Why (optional)
            <input
              className="pass-reason"
              maxLength={ASK_PASS_REASON_MAX}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <div className="pass-foot">
            <button
              type="submit"
              className="pass-confirm"
              disabled={!recipient || pass.isPending}
              title={recipient?.name}
            >
              {recipient ? `Pass to ${recipient.name}` : "Pass on"}
            </button>
            <button type="button" disabled={pass.isPending} onClick={close}>
              Cancel
            </button>
          </div>
          {pass.error && (
            <p className="pass-error" role="alert">
              {pass.error.message}
            </p>
          )}
        </form>
      )}
    </>
  );
}
