// Transfer a departed person's personal artifacts (hosted P4 Task 13, Design
// D7, 2026-10-22): to a person (they become the owner, shares kept) or to a
// shared space (its people can see them). Counts only, never titles. The run
// repeats R.memberTransfer until nextCursor is null; a failure part-way shows
// inline, and Retry moves only what's left.
import type { Member, TransferInput, TransferResult } from "@oa/shared";
import { Button, Label } from "@oa/ui/shadcn";
import { useEffect, useId, useRef, useState } from "react";
import { hasFeature } from "../api/contract";
import { errorCopy } from "../api/errorCopy";
import {
  ALREADY_HANDLED,
  useMembers,
  useRunTransfer,
  useSpaces,
  useTransferSummary,
} from "../api/queries";
import { useMe } from "../auth/useMe";
import { LoadError } from "../layout/LoadError";
import { Modal } from "../layout/Modal";
import {
  isReleased,
  personFirst,
  personInSentence,
  personName,
} from "../layout/person";
import { toast } from "../layout/toast";
import { sharedSpaceName } from "../spaces/label";
import { OptionSelect } from "./OptionSelect";
import { errorText, muted } from "./ui";

export const artifacts = (n: number) =>
  `${n} ${n === 1 ? "artifact" : "artifacts"}`;

/**
 * "2 artifacts (and 1 in trash)", no bracket with nothing in trash. The run
 * counts trash too, so unless all that was planned moved the split would be
 * a guess: then the total alone.
 */
export const movedCount = (moved: number, live: number, trash: number) =>
  moved === live + trash && trash > 0
    ? `${artifacts(live)} (and ${trash} in trash)`
    : artifacts(moved);

/** Runs every page; resolves with the number moved. `onProgress(moved, remaining)`. */
export async function runAll(
  run: (i: TransferInput) => Promise<TransferResult>,
  to: TransferInput["to"],
  onProgress: (moved: number, remaining: number) => void,
): Promise<number> {
  let moved = 0;
  let cursor: string | undefined;
  for (;;) {
    const r = await run(cursor ? { to, cursor } : { to });
    moved += r.moved;
    onProgress(moved, r.remaining);
    if (!r.nextCursor) return moved;
    cursor = r.nextCursor;
  }
}

/** A failure part-way: how many moved before it. */
class PartialError extends Error {
  constructor(
    readonly moved: number,
    readonly cause: unknown,
  ) {
    super("partial transfer");
  }
}

export function TransferDialog({
  member,
  pick = null,
  onClose,
}: {
  member: Member;
  /** Someone already chosen: "Transfer all to me" opens with the viewer. */
  pick?: string | null;
  onClose: () => void;
}) {
  const name = personInSentence(member);
  const firstName = personFirst(member);
  const summary = useTransferSummary(member.id);
  const members = useMembers();
  const state = useMe();
  // Without spaces every artifact is personal: only a person can receive them (parity 1).
  const withSpaces =
    state.status === "authed" && hasFeature(state.me, "spaces");
  const spaces = useSpaces({ kind: "shared" }, withSpaces);
  const run = useRunTransfer(member.id);
  const [kind, setKind] = useState<"user" | "space">("user");
  const [userId, setUserId] = useState<string | null>(pick);
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; of: number } | null>(
    null,
  );
  const [failed, setFailed] = useState<{
    done: number;
    of: number;
    why: string;
  } | null>(null);
  const radios = useId();
  // Every shared space, not only the first page (a failed page stops here).
  useEffect(() => {
    if (spaces.hasNextPage && !spaces.isFetching && !spaces.isError)
      void spaces.fetchNextPage();
  }, [spaces]);
  /** The first run's totals: a Retry continues them. */
  const first = useRef<{ live: number; of: number; done: number } | null>(null);

  /** They stay on as a guest but get no share of what moves. */
  const activeGuest =
    member.role === "guest" && (member.status ?? "active") === "active";
  /** The counts never loaded: no "0 artifacts", and nothing to run. */
  const unknown = summary.isError && !summary.data;
  // Fixed once a run starts: the summary refetches as pages move.
  const live = first.current?.live ?? summary.data?.live ?? 0;
  const trash = summary.data?.deleted ?? 0;
  const noWayBack = `${live + trash === 1 ? "This artifact" : "These artifacts"} can't be moved back to anyone's Personal afterwards.`;
  // Active, non-guest, non-restricted members other than them.
  const successors = (members.data ?? []).filter(
    (m) =>
      m.id !== member.id &&
      (m.status ?? "active") === "active" &&
      m.role !== "guest" &&
      !m.restriction,
  );
  const shared = (spaces.data?.pages.flatMap((p) => p.items) ?? []).filter(
    (s) => s.kind === "shared",
  );
  const person = successors.find((m) => m.id === userId);
  const meId = state.status === "authed" ? state.me.user.id : null;
  /** They go to the viewer: the helper and the toast speak to them. */
  const toYou = !!person && person.id === meId;
  const space = shared.find((s) => s.id === spaceId);
  const target =
    kind === "user"
      ? person && {
          to: { kind, userId: person.id } as const,
          label: personName(person),
        }
      : space && {
          to: { kind, spaceId: space.id } as const,
          label: sharedSpaceName(space.name),
        };
  const busy = progress !== null;

  const start = async () => {
    if (!target) return;
    // Trash moves too: progress counts it. A Retry keeps the first run's totals.
    first.current ??= { live, of: live + trash, done: 0 };
    const t = first.current;
    const before = t.done;
    setFailed(null);
    setProgress({ done: before, of: t.of });
    let done = before;
    try {
      await runAll(
        (i) =>
          run.mutateAsync(i).catch((e: unknown) => {
            throw new PartialError(done, e);
          }),
        target.to,
        (moved) => {
          done = before + moved;
          setProgress({ done, of: t.of });
        },
      );
      // What really moved: another admin may have taken some, and nothing at
      // all means they got there first.
      toast(
        done === 0
          ? { title: ALREADY_HANDLED, tone: "info" }
          : {
              title: toYou
                ? `Moved ${movedCount(done, t.live, t.of - t.live)} from ${name} to you.`
                : `Moved ${movedCount(done, t.live, t.of - t.live)} to ${target.label}.`,
              tone: "success",
            },
      );
      onClose();
    } catch (e) {
      const p = e instanceof PartialError ? e : new PartialError(done, e);
      t.done = p.moved;
      setProgress(null);
      setFailed({ done: p.moved, of: t.of, why: errorCopy(p.cause, "") });
    }
  };

  return (
    <Modal
      onClose={busy ? () => {} : onClose}
      title={
        unknown
          ? `Transfer ${name}'s artifacts`
          : `Transfer ${name}'s ${live} ${withSpaces ? "personal " : ""}${live === 1 ? "artifact" : "artifacts"}`
      }
      description={
        unknown
          ? undefined
          : trash > 0
            ? `Plus ${trash} in trash: ${trash === 1 ? "it moves" : "they move"} too and ${trash === 1 ? "keeps its" : "keep their"} trash timer.`
            : withSpaces
              ? "Their shared folder artifacts stay where they are."
              : undefined
      }
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Later
          </Button>
          {!unknown && (
            <Button disabled={!target || busy} onClick={() => void start()}>
              Transfer {live}
            </Button>
          )}
        </>
      }
    >
      {unknown ? (
        <LoadError
          title="Couldn't load their artifacts."
          error={summary.error}
          onRetry={() => void summary.refetch()}
        />
      ) : (
        <div className="grid gap-[var(--oa-space-3)] text-[length:var(--oa-text-sm)]">
          {withSpaces && (
            <fieldset className="grid gap-[var(--oa-space-2)] border-0 p-0">
              <legend className="sr-only">Transfer to</legend>
              <label className="flex items-center gap-[var(--oa-space-2)]">
                <input
                  type="radio"
                  name={radios}
                  checked={kind === "user"}
                  disabled={busy}
                  onChange={() => setKind("user")}
                />
                <span>
                  To a person{" "}
                  <span className={muted}>· they become the owner</span>
                </span>
              </label>
              <label className="flex items-center gap-[var(--oa-space-2)]">
                <input
                  type="radio"
                  name={radios}
                  checked={kind === "space"}
                  disabled={busy}
                  onChange={() => setKind("space")}
                />
                <span>
                  To a shared folder{" "}
                  <span className={muted}>
                    · people with access to it can see them
                  </span>
                </span>
              </label>
            </fieldset>
          )}
          {kind === "user" ? (
            <div className="grid gap-[6px]">
              <Label>Give them to</Label>
              {members.isError ? (
                <LoadError
                  title="Couldn't load people."
                  error={members.error}
                  onRetry={() => void members.refetch()}
                />
              ) : (
                <OptionSelect
                  label="Give them to"
                  value={userId}
                  options={successors.map((m) => ({
                    value: m.id,
                    // As Members marks you.
                    label:
                      m.id === meId ? `${personName(m)} (you)` : personName(m),
                  }))}
                  placeholder="Choose a person"
                  disabled={busy}
                  onChange={setUserId}
                />
              )}
              {person && toYou && (
                <p className={muted}>
                  {withSpaces
                    ? "They go to your Personal"
                    : "You become the owner"}
                  {activeGuest
                    ? `, ${name} loses access, and people they shared with keep theirs.`
                    : `, with ${firstName}'s shares kept.`}
                  {/* True whether they're suspended, removed or can't be restored; a deleted Workspace account can't come back. */}
                  {!activeGuest &&
                    !isReleased(member) &&
                    ` If ${firstName} comes back later, these stay with you.`}
                </p>
              )}
              {person && !toYou && (
                <p className={muted}>
                  You won't see titles or contents. {personName(person)}{" "}
                  {withSpaces
                    ? "gets them in their Personal"
                    : "becomes the owner"}
                  {activeGuest
                    ? `, ${name} loses access, and people they shared with keep theirs.`
                    : `, with ${name}'s shares kept.`}
                </p>
              )}
            </div>
          ) : (
            <div className="grid gap-[6px]">
              <Label>Shared folder</Label>
              {spaces.isError ? (
                <LoadError
                  title="Couldn't load shared folders."
                  error={spaces.error}
                  onRetry={() => void spaces.refetch()}
                />
              ) : (
                <OptionSelect
                  label="Shared folder"
                  value={spaceId}
                  options={shared.map((s) => ({
                    value: s.id,
                    label: sharedSpaceName(s.name),
                  }))}
                  placeholder="Choose a folder"
                  disabled={busy}
                  onChange={setSpaceId}
                />
              )}
              {space && (
                <p className={muted}>
                  {activeGuest
                    ? `You won't see titles or contents. ${name} loses access. Anyone with access to the shared folder can see them. ${noWayBack}`
                    : `Everyone with access to ${space.name} can open them, by their role. ${noWayBack}`}
                </p>
              )}
            </div>
          )}
          {progress && (
            <p role="status" className={muted}>
              Transferring… {progress.done} of {progress.of}
              {progress.of > live ? ", including trash." : ""}
            </p>
          )}
          {failed && (
            <div
              role="alert"
              className={`flex flex-wrap items-center gap-[var(--oa-space-2)] ${errorText}`}
            >
              <span>
                {failed.done > 0
                  ? `Moved ${failed.done} of ${failed.of}. ${failed.of - failed.done} didn't move.`
                  : failed.why || "Couldn't transfer the artifacts. Try again."}
              </span>
              {failed.done > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void start()}
                >
                  Retry
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
