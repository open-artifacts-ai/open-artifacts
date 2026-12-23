// #5700, Design's screens (5CqL3Uhj4zXPLvBs): one To field for every
// recipient, one role, sign-in exceptions said once, and a retry of only the
// failed invites. An owner's first invite first asks who should be able to
// join (#2520, screen D). A server without the login settings gets the same
// card for one address.
import type { Me, MemberInvite } from "@oa/shared";
import {
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@oa/ui/shadcn";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import {
  type InviteReach,
  type LoginSettings,
  markFirstInviteSeen,
  reachQuery,
  useSetLoginSettings,
} from "../api/loginSettings";
import { useInviteMember, useMembers, useRestoreMember } from "../api/queries";
import { trialEndsOn, trialWouldStart } from "../api/trial";
import { emailEnabled } from "../auth/emailEnabled";
import { useSignInDomainList } from "../auth/reach";
import { useMe } from "../auth/useMe";
import { Modal } from "../layout/Modal";
import { PLAN_PAGE } from "../layout/PlanBanner";
import { AppLink } from "../library/AppLink";
import { joinBody, useDomainJoin } from "./domainJoin";
import {
  type Delivery,
  delivery,
  entries,
  type Flag,
  isConditional,
  isHeld,
  LIST_MAX,
  type Problem,
  problemOf,
  refusal,
  signInHint,
  unique,
} from "./inviteList";
import { domainList, FIRST_INVITE, INVITE, saveLine } from "./loginCopy";

/**
 * "Choose a plan" in `text`, as a link to Plan and billing. Only the owner
 * wording of a plan refusal has those words (a member's says "choose a plan"
 * in lower case, as plain text).
 */
export function withPlanLink(text: string) {
  const at = text.indexOf("Choose a plan");
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <AppLink href={PLAN_PAGE} className="underline">
        Choose a plan
      </AppLink>
      {text.slice(at + "Choose a plan".length)}
    </>
  );
}

const useMeOrNull = () => {
  const state = useMe();
  return state.status === "authed" ? state.me : null;
};

type JoinAs = "member" | "guest";
const JOIN_AS: { value: JoinAs; label: string }[] = [
  { value: "member", label: "Member" },
  { value: "guest", label: "Guest" },
];

// The design's controls: 28px, with a 44px touch area on a phone.
const TOUCH = "oa-touch-hit";
const BUTTON = `h-[28px] rounded-[6px] px-[10px] text-[length:var(--oa-text-sm)] ${TOUCH}`;
const SMALL = "m-0 text-[length:var(--oa-text-xs)]";
const HINT = `${SMALL} text-muted-foreground`;
const BOX = `${SMALL} rounded-[7px] px-[12px] py-[10px] [overflow-wrap:anywhere]`;
const PLAIN_BOX = `${BOX} bg-[var(--oa-surface-2)]`;
const INFO_BOX = `${BOX} bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)]`;
const GOOD_BOX = `${BOX} bg-[var(--oa-success-soft)] text-[var(--oa-success-fg)]`;
const STACK = "grid min-w-0 grid-cols-[minmax(0,1fr)] gap-[12px]";

type InviteProps = {
  parse: (raw: string) => string | null;
  restoreCopy: (e: unknown, email: string) => string;
  onClose: () => void;
};

/**
 * The invite dialog on a server with login settings. The owner's first invite
 * starts with who should be able to join (screen D: nobody invited yet, the
 * join off, a provable domain, and the server says it wasn't answered), then
 * the addresses.
 */
export function InvitePeople({
  settings,
  ...props
}: InviteProps & { settings: LoginSettings }) {
  const me = useMeOrNull();
  const owner = me?.user.role === "owner" && me.auth?.cap == null;
  const members = useMembers();
  const invitedAny = (members.data ?? []).some(
    (m) => m.id !== me?.user.id && m.role !== "guest" && m.role !== "owner",
  );
  const ask =
    owner &&
    settings.editable &&
    !settings.autoJoin &&
    settings.provable !== null &&
    members.isSuccess &&
    !invitedAny &&
    !settings.firstInviteSeen;
  const [answered, setAnswered] = useState(false);
  const setSettings = useSetLoginSettings();
  if (ask && !answered && settings.provable)
    return (
      <FirstInviteStep
        settings={settings}
        domain={settings.provable}
        instance={me?.instance.name ?? ""}
        onClose={props.onClose}
        onNext={() => {
          setAnswered(true);
          // Recording it never holds the invite up; a failure asks again next time.
          markFirstInviteSeen().then(
            () => setSettings({ ...settings, firstInviteSeen: true }),
            () => {},
          );
        }}
      />
    );
  return <InviteList me={me} domains={settings.domains} {...props} />;
}

/** The same card for one address, on a server without the login settings. */
export function InviteOne(props: InviteProps) {
  const me = useMeOrNull();
  const domains = useSignInDomainList();
  return <InviteList me={me} domains={domains} one {...props} />;
}

/** Screen D: invite-only by default; the other option asks, then turns the join on. */
export function FirstInviteStep({
  settings,
  domain,
  instance,
  onClose,
  onNext,
}: {
  settings: LoginSettings;
  domain: string;
  instance: string;
  onClose: () => void;
  onNext: () => void;
}) {
  const join = useDomainJoin({ onDone: onNext });
  const [pick, setPick] = useState<"only" | "domain">("only");
  const [confirming, setConfirming] = useState(false);
  // Back from the login: asked again, nothing sent until confirmed.
  useEffect(() => {
    if (!join.resume) return;
    setPick("domain");
    setConfirming(true);
  }, [join.resume]);
  // domain_unproven: nothing offers to resend it.
  useEffect(() => {
    if (!join.locked) return;
    setPick("only");
    setConfirming(false);
  }, [join.locked]);
  const name = useId();
  const option = (
    value: "only" | "domain",
    title: string,
    line: string,
    off = false,
  ) => (
    <label
      className={`flex cursor-pointer items-start gap-[9px] rounded-[8px] border p-[12px] ${pick === value ? "border-[var(--oa-accent-fg)]" : "border-[var(--oa-border)]"}`}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={pick === value}
        disabled={off}
        onChange={() => setPick(value)}
        className="mt-[3px] accent-[var(--oa-accent-fg)]"
      />
      <span className="block min-w-0 [overflow-wrap:anywhere]">
        <b className="block font-semibold">{title}</b>
        <span className="block text-[length:var(--oa-text-xs)] text-[var(--oa-text-2)]">
          {line}
        </span>
      </span>
    </label>
  );
  const note = join.locked
    ? null
    : saveLine(join.state, join.unproven, settings.provable);
  return (
    <Modal
      card
      closeDisabled={join.busy}
      onClose={join.busy ? () => {} : onClose}
      title={FIRST_INVITE.title(instance)}
      footer={
        confirming ? (
          <>
            <Button
              variant="ghost"
              className={BUTTON}
              disabled={join.busy}
              onClick={() => setConfirming(false)}
            >
              {FIRST_INVITE.back}
            </Button>
            <Button
              className={BUTTON}
              disabled={join.busy}
              onClick={() => join.change(joinBody(settings, true))}
            >
              {FIRST_INVITE.confirm}
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" className={BUTTON} onClick={onNext}>
              {FIRST_INVITE.skip}
            </Button>
            <Button
              className={BUTTON}
              onClick={() =>
                pick === "domain" ? setConfirming(true) : onNext()
              }
            >
              {FIRST_INVITE.next}
            </Button>
          </>
        )
      }
    >
      <div className={STACK}>
        {confirming ? (
          <>
            <p className="m-0">{FIRST_INVITE.confirmLine(domain)}</p>
            {/* Back from the login, they've just signed in again. */}
            {!join.resume && <p className={INFO_BOX}>{FIRST_INVITE.reauth}</p>}
          </>
        ) : (
          <>
            <p className={`${SMALL} text-[var(--oa-text-2)]`}>
              {FIRST_INVITE.sub}
            </p>
            <fieldset className="m-0 grid gap-[12px] border-0 p-0">
              <legend className="sr-only">
                {FIRST_INVITE.title(instance)}
              </legend>
              {option("only", FIRST_INVITE.only, FIRST_INVITE.onlyLine)}
              {option(
                "domain",
                FIRST_INVITE.domain(domain),
                FIRST_INVITE.domainLine,
                join.locked,
              )}
            </fieldset>
            {join.locked && (
              <p role="alert" className="m-0 text-[var(--oa-danger)]">
                {FIRST_INVITE.unproven(domain)}
              </p>
            )}
          </>
        )}
        {note && (
          <p
            role={note.error ? "alert" : "status"}
            className={`m-0 ${note.error ? "text-[var(--oa-danger)]" : HINT}`}
          >
            {note.text}
          </p>
        )}
      </div>
    </Modal>
  );
}

type Busy = "checking" | { at: number; of: number } | null;

function InviteList({
  me,
  domains,
  one = false,
  parse,
  restoreCopy,
  onClose,
}: InviteProps & {
  me: Me | null;
  /** The team's sign-in domains; empty when unknown. */
  domains: readonly string[];
  /** A server without the login settings: one address, a member. */
  one?: boolean;
}) {
  const sends = emailEnabled(me);
  const invite = useInviteMember();
  const restore = useRestoreMember();
  const removedList = useMembers("removed");
  const queryClient = useQueryClient();
  // #1836: decided when the dialog opens, so the date doesn't move under the owner.
  const [trial] = useState(() =>
    trialWouldStart(me) ? { endsOn: trialEndsOn() } : null,
  );
  const [items, setItems] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [role, setRole] = useState<JoinAs>("member");
  const [flags, setFlags] = useState<Record<string, Flag>>({});
  const [message, setMessage] = useState("");
  const [results, setResults] = useState<[string, Delivery][]>([]);
  const [restored, setRestored] = useState<string[]>([]);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [focus, setFocus] = useState(0);
  // Set synchronously: state only changes on the next render.
  const sending = useRef(false);
  const entry = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const doneButton = useRef<HTMLButtonElement>(null);
  const max = one ? 1 : LIST_MAX;
  const locked = busy !== null || restore.isPending;

  const checked = one ? [] : items.filter((v) => parse(v));
  const checks = useQueries({ queries: checked.map(reachQuery) });
  const reaches = new Map<string, InviteReach>();
  // Not answered yet: nothing is said about where these sit.
  const unanswered = new Set(checked.filter((_, i) => checks[i]?.isPending));
  checked.forEach((email, i) => {
    const data = checks[i]?.data;
    if (data) reaches.set(email, data);
  });
  const problem = (email: string, reach = reaches.get(email)) =>
    problemOf(!!parse(email), flags[email], reach);

  const all = unique([...items, ...entries(draft, parse)]);
  const count = all.filter((v) => parse(v) && !isHeld(problem(v))).length;
  const tooMany = all.length > max;
  const invalid = all.some((v) => !parse(v));

  // The field or, on the results, Done: after a send or an edit.
  useEffect(() => {
    if (!focus) return;
    if (done) return doneButton.current?.focus();
    // With its one address, the field is hidden: the chip takes focus.
    const only =
      one && box.current?.querySelector<HTMLElement>("[data-chip] button");
    if (only) return only.focus();
    entry.current?.focus();
    // An edited address arrives selected.
    entry.current?.select();
  }, [focus, done, one]);
  // The last chip stays in view as the box scrolls.
  useEffect(() => {
    if (items.length && box.current)
      box.current.scrollTop = box.current.scrollHeight;
  }, [items.length]);

  /** The text becomes chips; null (and the text kept) when that's too many. */
  const commit = (raw = draft): string[] | null => {
    const typed = entries(raw, parse);
    const next = unique([...items, ...typed]);
    if (next.length > max) {
      setDraft(raw);
      setMessage("");
      return null;
    }
    setMessage(
      next.length < items.length + typed.length ? INVITE.duplicate : "",
    );
    setItems(next);
    setDraft("");
    return next;
  };
  /** A keyboard or paste commit: the hidden field hands focus to its chip. */
  const add = (raw?: string) => {
    if (commit(raw)?.length && one) setFocus((n) => n + 1);
  };
  const forget = (email: string) => setFlags(({ [email]: _, ...rest }) => rest);
  const revise = (index: number, edit: boolean) => {
    const email = items[index];
    if (email === undefined || locked) return;
    // A draft in the field becomes its own chip first.
    const next = edit && draft.trim() ? commit() : items;
    if (!next) return;
    setItems(next.filter((v) => v !== email));
    forget(email);
    if (edit) setDraft(email);
    setMessage("");
    setFocus((n) => n + 1);
  };

  const submit = async () => {
    if (sending.current || restore.isPending) return;
    const next = commit();
    if (!next?.length || next.some((v) => !parse(v))) return;
    sending.current = true;
    const unchecked =
      !one &&
      next.some(
        (v) => queryClient.getQueryData(reachQuery(v).queryKey) === undefined,
      );
    setBusy(unchecked ? "checking" : { at: 1, of: next.length });
    // Every check is in before anything goes; a failed one holds nothing
    // back (the server refuses too).
    const known = await Promise.all(
      next.map((v) =>
        one
          ? undefined
          : queryClient.ensureQueryData(reachQuery(v)).catch(() => undefined),
      ),
    );
    const out = next.filter((v, i) => !isHeld(problem(v, known[i])));
    const sent: [string, Delivery][] = [];
    const refused: Record<string, Flag> = {};
    setFlags((f) =>
      Object.fromEntries(
        Object.entries(f).filter(([email]) => !out.includes(email)),
      ),
    );
    for (const [i, email] of out.entries()) {
      setBusy({ at: i + 1, of: out.length });
      try {
        const res = await invite.mutateAsync({
          email,
          role: (one ? "member" : role) as MemberInvite["role"],
        });
        sent.push([email, delivery(res, sends)]);
      } catch (e) {
        refused[email] = refusal(e, me);
      }
    }
    sending.current = false;
    setBusy(null);
    const left = next.filter((v) => !sent.some(([email]) => email === v));
    setItems(left);
    setResults((r) => [...r, ...sent]);
    setFlags((f) => ({ ...f, ...refused }));
    setDone(left.length === 0);
    setFocus((n) => n + 1);
  };

  /** A refused restore: what can't be tried again says so, without Restore. */
  const restoreFlag = (
    e: unknown,
    email: string,
    userId: string | undefined,
  ): Flag => {
    const was = refusal(e, me);
    if (["directory", "lapsed", "plan"].includes(was.kind)) return was;
    return {
      kind: "restoreError",
      userId,
      text:
        e instanceof ApiClientError && e.status < 500
          ? restoreCopy(e, email)
          : undefined,
    };
  };

  const restoreOne = (email: string, userId: string | undefined) => {
    // Set here, not by the next render: a second click restores nothing.
    if (sending.current) return;
    const id =
      userId ??
      removedList.data?.find(
        (m) => m.email.toLowerCase() === email && m.status === "removed",
      )?.id;
    const failed = (e: unknown) =>
      setFlags((f) => ({ ...f, [email]: restoreFlag(e, email, id) }));
    if (!id) {
      // So that "Try again" has a list to look in.
      void removedList.refetch();
      return failed(undefined);
    }
    sending.current = true;
    restore.mutate(id, {
      onSettled: () => {
        sending.current = false;
      },
      onSuccess: () => {
        queryClient.removeQueries({ queryKey: reachQuery(email).queryKey });
        const left = items.filter((v) => v !== email);
        setItems(left);
        forget(email);
        setRestored((r) => [...r, email]);
        setDone(left.length === 0 && !draft.trim());
        setFocus((n) => n + 1);
      },
      onError: failed,
    });
  };

  const eligible = items.filter((v) => parse(v) && !isHeld(problem(v)));
  const ways = eligible.flatMap((v) => {
    const r = reaches.get(v);
    return r ? [{ email: v, ways: r.ways }] : [];
  });
  const hint = one
    ? INVITE.oneAtATime
    : !items.length
      ? INVITE.paste
      : busy === "checking"
        ? INVITE.checking
        : !eligible.length
          ? INVITE.select
          : ways.length
            ? signInHint(
                ways.map((w) => w.ways),
                sends,
              )
            : checks.some((c) => c.isFetching)
              ? INVITE.checking
              : sends
                ? INVITE.lasts
                : "";

  const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1);
  const conditional = eligible.filter((v) => {
    const r = reaches.get(v);
    return r && isConditional(r.ways);
  });
  // No domain is assumed: unknown ones flag nothing.
  const outside = domains.length
    ? eligible.filter(
        (v) =>
          !unanswered.has(v) &&
          !domains.includes(domainOf(v)) &&
          !conditional.includes(v),
      )
    : [];
  const note = (list: string[], says: string) =>
    list.length > 0 && (
      <p className={`${PLAIN_BOX} mt-[8px]`}>
        {INVITE.outside(
          list.length,
          domainList(domains),
          unique(list.map(domainOf)).join(", "),
        )}
        . {says}
      </p>
    );

  const receipt = <Receipt results={results} link={location.origin} />;
  const problems = items.flatMap((email, index) => {
    const p = problem(email);
    return p ? [{ email, index, p }] : [];
  });
  const label = one ? INVITE.email : INVITE.to;

  return (
    <Modal
      card
      initialFocus={entry}
      closeDisabled={locked}
      onClose={locked ? () => {} : onClose}
      title={
        done ? doneTitle(results, sends) : one ? INVITE.oneTitle : INVITE.title
      }
      footer={
        done ? (
          <Button ref={doneButton} className={BUTTON} onClick={onClose}>
            {INVITE.done}
          </Button>
        ) : (
          <>
            <Button
              variant="ghost"
              className={BUTTON}
              disabled={locked}
              onClick={onClose}
            >
              {INVITE.cancel}
            </Button>
            <Button
              className={`${BUTTON} disabled:opacity-[.43]`}
              disabled={locked || !count || tooMany || invalid}
              onClick={() => void submit()}
            >
              {busy === "checking"
                ? INVITE.checkingButton
                : busy
                  ? INVITE.sending
                  : INVITE.submit(sends, count)}
            </Button>
          </>
        )
      }
    >
      <div className={STACK}>
        {done ? (
          <>
            <Restored emails={restored} />
            {results.length > 0 && receipt}
          </>
        ) : (
          <>
            <div className="min-w-0">
              <label
                htmlFor="oa-invite-entry"
                className="mb-[6px] block font-medium"
              >
                {label}
              </label>
              {/* biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: a click on the empty part of the box; the keyboard is already in the field. */}
              <div
                ref={box}
                className="flex max-h-[148px] min-h-[66px] cursor-text flex-wrap content-start items-center gap-[5px] overflow-auto rounded-[7px] border border-[var(--oa-border)] p-[7px] [scrollbar-width:thin] focus-within:border-[var(--oa-accent-fg)] focus-within:shadow-[0_0_0_2px_var(--oa-accent-soft)] max-[600px]:max-h-[176px] max-[600px]:min-h-[82px] max-[600px]:gap-x-[6px] max-[600px]:gap-y-[16px] max-[600px]:py-[9px]"
                onClick={(e) => {
                  if (e.target === e.currentTarget) entry.current?.focus();
                }}
              >
                {items.map((email, index) => (
                  <Chip
                    key={email}
                    email={email}
                    problem={problem(email)}
                    disabled={locked}
                    onEdit={() => revise(index, true)}
                    onRemove={() => revise(index, false)}
                  />
                ))}
                <input
                  ref={entry}
                  id="oa-invite-entry"
                  type="text"
                  inputMode="email"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  aria-describedby="oa-invite-hint oa-invite-message"
                  aria-invalid={tooMany || invalid}
                  disabled={locked}
                  placeholder={
                    items.length
                      ? one
                        ? ""
                        : INVITE.another
                      : INVITE.placeholder
                  }
                  className={`h-[24px] w-[124px] max-w-full flex-[1_1_124px] border-0 bg-transparent px-[3px] outline-none placeholder:text-muted-foreground max-[600px]:h-[28px] max-[600px]:text-[16px] ${one && items.length ? "not-focus:hidden" : ""}`}
                  value={draft}
                  onChange={(e) => {
                    const v = e.target.value;
                    setMessage("");
                    // A typed separator (phone keyboards send no key for it);
                    // never while an input method is still composing.
                    if (
                      !(e.nativeEvent as InputEvent).isComposing &&
                      /[\s,;]/.test(v)
                    )
                      add(v);
                    else setDraft(v);
                  }}
                  onPaste={(e) => {
                    e.preventDefault();
                    const field = e.currentTarget;
                    add(
                      // New lines as spaces: the field would drop them.
                      (
                        field.value.slice(0, field.selectionStart ?? 0) +
                        e.clipboardData.getData("text") +
                        field.value.slice(field.selectionEnd ?? 0)
                      ).replace(/\s*[\r\n]+\s*/g, " "),
                    );
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    const commits = ["Enter", " ", ",", ";", "Tab"].includes(
                      e.key,
                    );
                    if (commits && draft.trim()) {
                      // Tab goes on to the next control.
                      if (e.key === "Tab") commit();
                      else {
                        e.preventDefault();
                        add();
                      }
                    } else if (e.key === "Enter") e.preventDefault();
                    else if (e.key === "Backspace" && !draft && items.length) {
                      e.preventDefault();
                      box.current
                        ?.querySelector<HTMLElement>(
                          "[data-chip]:last-of-type button",
                        )
                        ?.focus();
                    }
                  }}
                />
              </div>
              <p id="oa-invite-hint" className={`${HINT} mt-[6px]`}>
                {hint}
              </p>
              <p role="status" className="sr-only">
                {items.length ? INVITE.listed(items.length) : ""}
              </p>
              <div aria-live="polite">
                {problems.map(({ email, index, p }) => (
                  <Issue
                    key={email}
                    email={email}
                    problem={p}
                    disabled={locked}
                    // Its id comes from the removed list.
                    finding={!p.userId && removedList.isPending}
                    owner={me?.user.role === "owner"}
                    onEdit={() => revise(index, true)}
                    onRestore={() => restoreOne(email, p.userId)}
                  />
                ))}
                {note(
                  outside,
                  role === "guest" ? INVITE.guestsSee : INVITE.membersSee,
                )}
                {note(conditional, INVITE.conditional)}
              </div>
              <p
                id="oa-invite-message"
                role="status"
                className={`${SMALL} mt-[6px] ${tooMany ? "text-[var(--oa-danger)]" : "text-muted-foreground"}`}
              >
                {tooMany ? (one ? INVITE.oneOnly : INVITE.tooMany) : message}
              </p>
            </div>
            {!sends && <p className={PLAIN_BOX}>{INVITE.emailOff}</p>}
            {!one && (
              <JoinAsField role={role} disabled={locked} onChange={setRole} />
            )}
            {trial && !results.length && (
              <p className={INFO_BOX}>
                <b className="font-semibold">{INVITE.trial}</b>
                <br />
                {INVITE.trialEnds(trial.endsOn)}
              </p>
            )}
            {results.length > 0 && (
              <p className={GOOD_BOX}>{INVITE.created(results.length)}</p>
            )}
            {results.some(([, status]) => status !== "Sent") && receipt}
            <Restored emails={restored} />
            {busy && busy !== "checking" && (
              <p role="status" className={`${SMALL} text-[var(--oa-text-2)]`}>
                {INVITE.progress(sends, busy.at, busy.of)}
              </p>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

const doneTitle = (results: [string, Delivery][], sends: boolean) => {
  if (!results.length) return INVITE.accessRestored;
  if (results.every(([, status]) => status === "Sent"))
    return INVITE.sentTitle(results.length);
  return sends ? INVITE.createdTitle : INVITE.shareTitle;
};

function Chip({
  email,
  problem,
  disabled,
  onEdit,
  onRemove,
}: {
  email: string;
  problem: Problem | null;
  disabled: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const tone = !problem
    ? "bg-[var(--oa-bg)]"
    : problem.kind === "removed" || problem.kind === "restoreError"
      ? "bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)]"
      : "bg-[var(--oa-danger-soft)] text-[var(--oa-danger)]";
  const button = `${TOUCH} h-[24px] cursor-pointer border-0 bg-transparent p-0 hover:bg-[#80808020] disabled:cursor-default disabled:opacity-50 max-[600px]:h-[28px]`;
  const remove = (e: { key: string; preventDefault: () => void }) => {
    if (e.key !== "Delete") return;
    e.preventDefault();
    onRemove();
  };
  return (
    <span
      data-chip={email}
      className={`flex min-h-[24px] max-w-full items-center gap-[2px] rounded-[5px] pl-[7px] text-[length:var(--oa-text-xs)] max-[600px]:min-h-[28px] ${tone}`}
    >
      <button
        type="button"
        title={email}
        aria-label={INVITE.editLabel(email)}
        disabled={disabled}
        className={`${button} min-w-0 text-left`}
        onClick={onEdit}
        onKeyDown={remove}
      >
        <span className="block overflow-hidden text-ellipsis whitespace-nowrap">
          {email}
        </span>
      </button>
      <button
        type="button"
        aria-label={INVITE.remove(email)}
        disabled={disabled}
        className={`${button} w-[24px] flex-none font-[system-ui] text-[16px] leading-none max-[600px]:w-[29px]`}
        onClick={onRemove}
        onKeyDown={remove}
      >
        ×
      </button>
    </span>
  );
}

/** An address that can't go as it is, why, and what to do. */
function Issue({
  email,
  problem,
  disabled,
  finding,
  owner,
  onEdit,
  onRestore,
}: {
  email: string;
  problem: Problem;
  disabled: boolean;
  /** Restore's id is still loading. */
  finding: boolean;
  owner: boolean;
  onEdit: () => void;
  onRestore: () => void;
}) {
  const { kind, text } = problem;
  const button = `${BUTTON} flex-none`;
  let action: ReactNode = null;
  if (kind === "removed" || kind === "restoreError")
    action = (
      <Button
        type="button"
        variant="outline"
        className={button}
        aria-label={INVITE.restoreLabel(email)}
        disabled={disabled || finding}
        onClick={onRestore}
      >
        {INVITE.restore}
      </Button>
    );
  else if (kind === "plan" && owner)
    action = (
      <Button asChild variant="outline" className={button}>
        <AppLink href={PLAN_PAGE}>{INVITE.choosePlan}</AppLink>
      </Button>
    );
  else if (kind === "invalid" || kind === "blocked")
    action = (
      <Button
        type="button"
        variant="outline"
        className={button}
        disabled={disabled}
        onClick={onEdit}
      >
        {INVITE.edit}
      </Button>
    );
  return (
    <div className="mt-[8px] flex items-center justify-between gap-[8px] [overflow-wrap:anywhere] max-[600px]:py-[4px]">
      <div
        className={`min-w-0 text-[length:var(--oa-text-xs)] ${kind === "removed" ? "text-[var(--oa-text-2)]" : "text-[var(--oa-danger)]"}`}
      >
        <b className="font-semibold">{email}</b>
        <br />
        <span>{text}</span>
      </div>
      {action}
    </div>
  );
}

function JoinAsField({
  role,
  disabled,
  onChange,
}: {
  role: JoinAs;
  disabled: boolean;
  onChange: (role: JoinAs) => void;
}) {
  return (
    <div className="border-0 border-t border-solid border-[var(--oa-border)] pt-[12px]">
      <div className="flex items-start justify-between gap-[8px] max-[600px]:items-center">
        <b id="oa-invite-join-as" className="font-semibold">
          {INVITE.joinAs}
        </b>
        <Select
          value={role}
          disabled={disabled}
          onValueChange={(v) => onChange(v as JoinAs)}
        >
          <SelectTrigger
            aria-labelledby="oa-invite-join-as"
            aria-describedby="oa-invite-join-as-line"
            size="sm"
            className="w-[115px] rounded-[6px] border-[var(--oa-border)] px-[10px] text-[length:var(--oa-text-sm)] font-medium data-[size=sm]:h-[28px] max-[600px]:w-[102px] max-[600px]:data-[size=sm]:h-[30px]"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            {JOIN_AS.map((r) => (
              <SelectItem
                key={r.value}
                value={r.value}
                className="text-[length:var(--oa-text-sm)]"
              >
                {r.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <p
        id="oa-invite-join-as-line"
        className={`${HINT} mt-[6px] max-w-[280px]`}
      >
        {role === "member" ? INVITE.memberLine : INVITE.guestLine}
      </p>
    </div>
  );
}

function Restored({ emails }: { emails: string[] }) {
  return emails.map((email) => (
    <p key={email} role="status" className={GOOD_BOX}>
      {INVITE.restored(email)}
    </p>
  ));
}

/** Each delivery, what to do about it, and the login link (the origin only). */
function Receipt({
  results,
  link,
}: {
  results: [string, Delivery][];
  link: string;
}) {
  const [copied, setCopied] = useState("");
  const left = results.filter(([, status]) => status !== "Sent");
  const copy = () => {
    const byHand = () => setCopied(INVITE.copyByHand);
    if (!navigator.clipboard) return byHand();
    navigator.clipboard
      .writeText(link)
      .then(() => setCopied(INVITE.copied), byHand);
  };
  return (
    <>
      <ul className="m-0 max-h-[160px] list-none overflow-auto p-0 [overflow-wrap:anywhere] max-[600px]:max-h-[136px]">
        {results.map(([email, status]) => (
          <li
            key={email}
            className="flex items-center justify-between gap-[8px] border-0 border-b border-solid border-[var(--oa-border)] py-[7px]"
          >
            <span className="min-w-0">{email}</span>
            <b
              className={`flex-none text-[length:var(--oa-text-xs)] font-semibold ${status === "Email failed" ? "text-[var(--oa-danger)]" : ""}`}
            >
              {status}
            </b>
          </li>
        ))}
      </ul>
      <p className={`${SMALL} text-[var(--oa-text-2)]`}>
        {left.length
          ? `${left.some(([, s]) => s === "Unconfirmed") ? `${INVITE.unconfirmed} ` : ""}${INVITE.shareLine}`
          : INVITE.signInLine}
      </p>
      <div>
        <div className="mb-[6px] font-medium">{INVITE.linkLabel}</div>
        <div className="flex items-center justify-between gap-[8px] rounded-[7px] border border-[var(--oa-border)] p-[8px] text-[length:var(--oa-text-xs)] [overflow-wrap:anywhere]">
          <span className="min-w-0 select-all">{link}</span>
          <Button
            type="button"
            variant="outline"
            className={`${BUTTON} flex-none`}
            onClick={copy}
          >
            {INVITE.copy}
          </Button>
        </div>
        <p role="status" className={`${HINT} mt-[6px] empty:mt-0`}>
          {copied}
        </p>
      </div>
    </>
  );
}
