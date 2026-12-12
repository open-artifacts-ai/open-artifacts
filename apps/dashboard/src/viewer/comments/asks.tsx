import { isSendingAnswer, isSendingAsk, myPickOf, needsMe } from "./askState";

export { isSendingAnswer, needsMe } from "./askState";

import type {
  ArtifactAgent,
  CommentAuthor,
  CommentMention,
  CommentNotified,
  Comment as CommentT,
  CommentThread,
  KeyRef,
  MentionDelivery,
  CommentPictureRef as PictureRef,
} from "@oa/shared";
import { PRESENCE_PALETTE_SIZE, viewerPath } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCheck, Clock, Minus, ShieldCheck } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  answerError,
  useAnswerAsk,
  useCommentErrorCtx,
  useReaskSplit,
  useTakeBackAsk,
  useWithdrawAsk,
} from "../../api/comments";
import { fk } from "../../api/folders";
import { useFlag } from "../../api/useFlag";
import { AppMark, appName } from "../../bus/AgentApp";
import {
  type AlwaysOnProposalChoice,
  MemoryAlwaysOnAskCard,
} from "../../folders/MemoryAlwaysOnAskCard";
import { useLiveAlwaysOnBudget } from "../../folders/useLiveAlwaysOnBudget";
import { firstName } from "../../foryou/held";
import { AskWaiting, askWaitingSince } from "../../foryou/waiting";
import { AppLink } from "../../library/AppLink";
import { relativeTime } from "../../library/time";
import { TXT } from "../ui";
import { clockTime, exactDate, versionDate } from "../versionDate";
import {
  AuthorFace,
  AuthorSub,
  initials,
  PartyFace,
  PresenceDot,
} from "./AuthorFace";
import { type Face, FaceStack } from "./FaceStack";
import { Markdown, MarkdownInline } from "./Markdown";
import { type Block, type Inline, parseMarkdown } from "./mdparse";
import {
  OWN_ID,
  OWN_PLACEHOLDER,
  OWN_WORDS_COUNT_FROM,
  OWN_WORDS_MAX,
  optionIdOf,
  optionsWithOwn,
  textOf,
} from "./ownWords";
import { PassAsk, PassFace } from "./PassAsk";
import { PersonCard } from "./PersonCard";
import { isPersonKey, isRoleKey, useMentionCandidates } from "./people";
import { OptionPicture } from "./pictures/view";
import { onViewport } from "./viewport";

const MUTED = "text-muted-foreground";

/** What the composer sends beyond the text. */
export type Extras = {
  mentions: KeyRef[];
  /** The people @mentioned, by user id. */
  people?: string[];
  /** #3376 part 2: share the artifact with mentioned non-readers before posting. */
  sharePeople?: "commenter" | "viewer";
  /** #2508: the pictures attached in the box. */
  pictures?: PictureRef[];
};

export const extrasBody = (x: Extras) => ({
  ...(x.mentions.length ? { mentions: x.mentions } : {}),
  ...(x.people?.length ? { people: x.people } : {}),
  ...(x.sharePeople ? { sharePeople: x.sharePeople } : {}),
  ...(x.pictures?.length ? { pictures: x.pictures } : {}),
});

type AskT = NonNullable<CommentT["ask"]>;

export function SignoffSummary({ ask }: { ask: AskT }) {
  const picks = ask.picks ?? [];
  const ready = picks.filter((p) => p.optionId === "ready").length;
  return (
    <div className="flex flex-col gap-1">
      <strong>
        {ask.signoffState === "ready"
          ? "Everyone is Ready"
          : ask.signoffState === "split"
            ? "Split"
            : "Everyone signs off"}{" "}
        · {ready} of {ask.to.length} Ready
      </strong>
      <ul className="m-0 list-none p-0">
        {ask.to.map((person) => {
          const pick = picks.find((p) => p.by.id === person.id);
          return (
            <li key={person.id}>
              {person.me ? "You" : person.name} ·{" "}
              {pick?.optionId === "ready"
                ? "Ready"
                : pick?.optionId === "not_yet"
                  ? `Not yet — ${pick.reason}`
                  : "Waiting"}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const COUNT_WORD = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];

/** Design 72J9, "2 Shapes": the small mono tag at the right of a header or a person's row. */
function SignoffTag({
  tone,
  children,
}: {
  tone: "ok" | "warn" | "quiet";
  children: ReactNode;
}) {
  return (
    <span
      data-signoff-tag=""
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-1.5 py-px font-[family-name:var(--oa-font-mono)] text-[11px] leading-normal font-medium ${
        tone === "ok"
          ? "bg-[var(--oa-success-soft)] text-[var(--oa-success-fg)]"
          : tone === "warn"
            ? "bg-[var(--oa-warning-soft)] text-[var(--oa-warning)]"
            : "bg-[var(--oa-chrome)] text-muted-foreground"
      }`}
    >
      {children}
    </span>
  );
}

/**
 * #3798, mock 72J9 ".av": a sign-off row's face is a 22px filled round avatar
 * with one white letter, coloured from the presence palette, stable per person.
 * An agent keeps its tile.
 */
function SignoffFace({ a }: { a: CommentAuthor }) {
  if (a.kind === "agent") return <AuthorFace a={a} />;
  const key = String(a.id ?? a.name);
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (
    <span
      aria-hidden="true"
      data-avatar=""
      style={{
        backgroundColor: `var(--oa-presence-${h % PRESENCE_PALETTE_SIZE})`,
      }}
      className="flex size-[22px] shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white"
    >
      {Array.from(a.name.trim())[0]?.toUpperCase() ?? "?"}
    </span>
  );
}

/** Design 72J9, "2 Shapes", "Everyone signs off": the header, one row per person, and a split's "Not decided" line. */
export function SignoffRows({
  ask,
  reask,
}: {
  ask: AskT;
  /** The asker's way out of a split: "Close and ask one person". */
  reask?: ReactNode;
}) {
  const picks = ask.picks ?? [];
  const n = ask.to.length;
  const ready = picks.filter((p) => p.optionId === "ready").length;
  const split = ask.signoffState === "split";
  const word =
    n === 1 ? "One person" : n === 2 ? "Both" : `All ${COUNT_WORD[n] ?? n}`;
  const names = ask.to
    .filter(
      (person) =>
        picks.find((p) => p.by.id === person.id)?.optionId === "not_yet",
    )
    .map((person) => person.name);
  const pending = ask.to
    .filter((person) => !picks.some((p) => p.by.id === person.id))
    .map((person) => person.name);
  const list = (xs: string[]) =>
    xs.length > 1
      ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`
      : (xs[0] ?? "");
  // v13's sentence when every other signer is Ready; otherwise it also names
  // each signer who has not answered, since the split is not decided until
  // they sign too.
  const who =
    pending.length === 0
      ? `${list(names)} ${names.length > 1 ? "change" : "changes"} to Ready`
      : `${list(names)} ${names.length > 1 ? "change" : "changes"} to Ready and ${list(pending)} ${pending.length > 1 ? "sign" : "signs"} off`;
  return (
    <div className="flex flex-col" data-signoff="">
      <div
        data-signoff-head=""
        className={`mb-[10px] flex flex-wrap items-center gap-x-[10px] gap-y-[6px] rounded-lg bg-[var(--oa-chrome)] px-[9px] py-[7px] ${TXT} text-[var(--oa-text-2)]`}
      >
        <span className="inline-flex items-center gap-[5px]">
          <b className="font-semibold text-foreground">{word}</b>{" "}
          {n === 1 ? "signs off" : "sign off"}
        </span>
        <SignoffTag tone={split ? "warn" : "quiet"}>
          {split ? "Split" : `${ready} of ${n}`}
        </SignoffTag>
      </div>
      <ul className="m-0 list-none p-0">
        {ask.to.map((person) => {
          const pick = picks.find((p) => p.by.id === person.id);
          return (
            <li
              key={person.id}
              data-signoff-row=""
              data-signoff-me={person.me ? "" : undefined}
              className="flex items-center gap-2 border-0 border-t border-solid border-[var(--oa-divider)] py-2 text-[length:var(--oa-text-md)]"
            >
              <SignoffFace a={person} />
              <span className="min-w-0 flex-1 break-words">
                {person.name}
                {person.me ? " (you)" : ""}
                {pick?.optionId === "not_yet" && pick.reason && (
                  <small
                    data-signoff-reason=""
                    className="block text-[12.5px] text-muted-foreground"
                  >
                    "{pick.reason}"
                  </small>
                )}
              </span>
              {pick?.optionId === "ready" ? (
                <SignoffTag tone="ok">✓ Ready</SignoffTag>
              ) : pick?.optionId === "not_yet" ? (
                <SignoffTag tone="warn">Not yet</SignoffTag>
              ) : (
                // Every signer without a pick is still Waiting, split or not.
                <SignoffTag tone="quiet">Waiting</SignoffTag>
              )}
            </li>
          );
        })}
      </ul>
      {split && names.length > 0 && (
        <div
          data-signoff-undecided=""
          className={`mt-[10px] flex flex-wrap items-center gap-2 ${TXT} text-[var(--oa-text-2)]`}
        >
          <span>Not decided. It's decided when {who}.</span>
          {reask}
        </div>
      )}
    </div>
  );
}

/** A risky ask: any option with an `action`. It is only answered in the pane. A passkey is never asked for (#2864). */
export const isRiskyAsk = (ask: AskT): boolean =>
  ask.options.some((o) => !!o.action);

/** #3846: True only for asks carrying structured always-on memory proposal metadata. */
export const isAlwaysOnMemoryAsk = (ask: AskT): boolean =>
  ask.memoryProposal?.kind === "always_on_memory";

const ALWAYS_ON_CHOICES: readonly AlwaysOnProposalChoice[] = [
  "always",
  "regular",
  "discard",
];

/**
 * Resolve option IDs for the three always-on memory proposal choices without
 * ever allowing two displayed choices to collide on the same option ID.
 * Priority: explicit mapping -> canonical choice id -> unused positional fallback.
 */
export function resolveAlwaysOnProposalOptionIds(ask: {
  options: readonly { id: string }[];
  memoryProposal?: {
    options?: Partial<Record<AlwaysOnProposalChoice, string>>;
  };
}): Record<AlwaysOnProposalChoice, string | undefined> {
  const mapped = ask.memoryProposal?.options;
  const validIds = new Set(ask.options.map((o) => o.id));
  const used = new Set<string>();
  const resolved: Record<AlwaysOnProposalChoice, string | undefined> = {
    always: undefined,
    regular: undefined,
    discard: undefined,
  };

  // Pass 1: honor explicit option mappings first (must exist in ask.options and stay distinct).
  for (const choice of ALWAYS_ON_CHOICES) {
    const explicit = mapped?.[choice];
    if (
      explicit !== undefined &&
      validIds.has(explicit) &&
      !used.has(explicit)
    ) {
      resolved[choice] = explicit;
      used.add(explicit);
    }
  }

  // Pass 2: for omitted mappings, prefer exact canonical IDs if not already claimed.
  for (const choice of ALWAYS_ON_CHOICES) {
    if (mapped?.[choice] !== undefined || resolved[choice] !== undefined) {
      continue;
    }
    if (validIds.has(choice) && !used.has(choice)) {
      resolved[choice] = choice;
      used.add(choice);
    }
  }

  // Pass 3: for remaining omitted mappings, fall back positionally only if that option ID is still unused.
  ALWAYS_ON_CHOICES.forEach((choice, idx) => {
    if (mapped?.[choice] !== undefined || resolved[choice] !== undefined) {
      return;
    }
    const positional = ask.options[idx]?.id;
    if (positional !== undefined && !used.has(positional)) {
      resolved[choice] = positional;
      used.add(positional);
    }
  });

  return resolved;
}

/** Open asks addressed to the viewer that nobody has answered, in the given order. */
export function asksForMe(threads: readonly CommentThread[]): string[] {
  return threads
    .filter((t) => t.status === "open")
    .filter((t) => t.comments.some((c) => c.ask && needsMe(c.ask)))
    .map((t) => t.id);
}

/**
 * The next unanswered ask for the viewer after `fromId`, in page order (whole-page
 * asks, then by position, then earlier text), wrapping. Never `fromId` itself.
 */
export function nextAskFor(
  api: {
    ordered: readonly CommentThread[];
    orphans: readonly CommentThread[];
  },
  fromId: string | null,
  opts: { includeSelf?: boolean } = {},
): string | undefined {
  const all = [...api.ordered, ...api.orphans];
  const order = all.map((t) => t.id);
  const pending = new Set(asksForMe(all));
  const at = fromId ? order.indexOf(fromId) : -1;
  const next = [...order.slice(at + 1), ...order.slice(0, Math.max(at, 0))]
    .filter((id) => id !== fromId)
    .find((id) => pending.has(id));
  return (
    next ??
    (opts.includeSelf && fromId && pending.has(fromId) ? fromId : undefined)
  );
}

type DState = MentionDelivery;
type RequestFact = NonNullable<CommentT["requestFacts"]>[number];
/** What a mark shows: a queued notice is "busy" when the live session is mid-turn, or "sending" until the comment is HELD_AFTER_MS old. */
type Shown = DState | "sending" | "busy";
const isWait = (d: Shown) => d === "queued" || d === "gone" || d === "busy";

const factMap = (facts?: readonly RequestFact[]) =>
  new Map((facts ?? []).map((f) => [f.key, f]));

/** #2577: tooltip/description copy when the server reports a per-target requestFact. */
export const factMarkText = (
  name: string,
  fact: RequestFact,
  owner?: string,
  multi = false,
): string => {
  const who = owner ? firstName(owner) : "the owner";
  if (fact.status === "waiting_owner") return `${name}: Waiting for ${who}`;
  if (fact.status === "lapsed")
    return multi ? `${name}: lapsed after 7 days` : "Lapsed after 7 days";
  return multi
    ? `${name}: offline, gets it when back`
    : `Sent. ${name} is offline and gets it when it is back.`;
};

/** #2577: comment problem line when the server reports a per-target requestFact. */
export const factProblemLine = (
  name: string,
  fact: RequestFact,
  owner?: string,
): string => {
  const who = owner ? firstName(owner) : undefined;
  if (fact.status === "waiting_owner")
    return `Waiting for ${who ?? "the owner"}`;
  if (fact.status === "lapsed")
    return who
      ? `${who} didn't pass this on. Mention ${who} to reach them.`
      : "Not passed on after 7 days.";
  return `Sent. ${name} is offline and gets it when it is back.`;
};

/** A queued notice is delivered within moments; it is "held" only after this long. */
export const HELD_AFTER_MS = 30_000;

/** #3425: plain-English duration for how long a live agent has been busy ("25 min", "1 hr 15 min"). */
/**
 * #3801: how the chosen-decider line names the asker's own agent. The card
 * header names an agent by its `name` (the server's agentFace: the bus name,
 * the client's own name, or "Agent" when nothing is known), so this uses the
 * same name; a known product ("Claude Code", "Codex") wins so the line reads
 * "Your Claude" or "Your Codex" like the mock.
 */
function ownAgentLabel(a: {
  name?: string;
  product?: string;
  appKind?: string;
}): string {
  const product = (a.product ?? a.appKind ?? "").trim();
  if (product)
    return /^claude/i.test(product)
      ? "Claude"
      : (product.split(/\s+/)[0] ?? "");
  const name = (a.name ?? "").trim().replace(/^your\s+/i, "");
  if (/\bclaude\b/i.test(name)) return "Claude";
  // The header's neutral name is "Agent"; the line reads "Your agent".
  return !name || /^agent$/i.test(name) ? "agent" : name;
}

function busyDuration(
  busySince?: string,
  now = Date.now(),
): string | undefined {
  if (!busySince) return undefined;
  const since = Date.parse(busySince);
  if (!Number.isFinite(since)) return undefined;
  const mins = Math.floor((now - since) / 60_000);
  if (mins < 1) return undefined;
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${h} hr ${rem} min` : `${h} hr`;
}

/** #3425: plain-English delivery copy when a live agent is busy in its current step. */
export const busyText = (
  name: string,
  busySince?: string,
  now = Date.now(),
): string => {
  const dur = busyDuration(busySince, now);
  return dur
    ? `Will reach ${name} when it finishes its current step (busy for ${dur})`
    : `Will reach ${name} when it finishes its current step`;
};

/** Maps each state to what to show now; re-renders once when the oldest pending one turns held. */
function useShown(
  createdAt: string | undefined,
  items: readonly { delivery: DState; busy?: boolean; fact?: RequestFact }[],
) {
  const [, tick] = useState(0);
  const born = createdAt ? Date.parse(createdAt) : Number.NaN;
  // The end of "sending", fixed on first sight and clamped: a client clock running
  // behind cannot stretch it past HELD_AFTER_MS from now.
  const until = useRef<number | null>(null);
  if (until.current === null)
    until.current = Number.isNaN(born)
      ? 0
      : Date.now() + Math.min(HELD_AFTER_MS, born + HELD_AFTER_MS - Date.now());
  const end = until.current;
  const sending = Date.now() < end;
  const pending =
    sending && items.some((x) => x.delivery === "queued" && !x.busy && !x.fact);
  useEffect(() => {
    if (!pending) return;
    const t = setTimeout(() => tick((n) => n + 1), end - Date.now() + 5);
    return () => clearTimeout(t);
  }, [pending, end]);
  return (d: DState, busy?: boolean, fact?: RequestFact): Shown =>
    fact
      ? "queued"
      : d === "queued"
        ? busy
          ? "busy"
          : sending
            ? "sending"
            : "queued"
        : d;
}

/** #2229/#3425: the details a mark opens. A busy live session says when it will reach it; a mention's gone is its own word. */
export const markText = (
  name: string,
  d: Shown,
  mention = false,
  busySince?: string,
) =>
  d === "busy"
    ? busyText(name, busySince)
    : `${name}: ${
        d === "sending"
          ? "sending"
          : d === "queued"
            ? "held until it's back"
            : d === "gone"
              ? mention
                ? "not on the bus"
                : "expired, offline too long"
              : d === "withdrawn"
                ? "removed before delivery"
                : d === "seen"
                  ? "seen"
                  : "delivered"
      }`;

/** Two ticks for delivered or seen, a clock for held or expired. */
export function DeliveryIcon({ d }: { d: Shown }) {
  if (d === "sending")
    return (
      <Clock
        aria-hidden="true"
        data-mark="sending"
        className="size-3.5 text-muted-foreground"
      />
    );
  if (d === "withdrawn")
    return (
      <Minus
        aria-hidden="true"
        data-mark="removed"
        className="size-3.5 text-muted-foreground"
      />
    );
  return isWait(d) ? (
    <Clock
      aria-hidden="true"
      data-mark="wait"
      className="size-3.5 text-[var(--oa-warning)]"
    />
  ) : (
    <CheckCheck
      aria-hidden="true"
      data-mark="ok"
      className="size-3.5 text-[var(--oa-success)]"
    />
  );
}

import { FLOAT, useDetail } from "./detail";

/** What a mention card's delivery line says (#3939): no name, the name is the card's own. */
function mentionCardLine(
  name: string,
  d: Shown,
  createdAt?: string,
  busySince?: string,
): string {
  switch (d) {
    case "delivered":
    case "seen":
      return createdAt ? `Delivered ${versionDate(createdAt)}` : "Delivered";
    case "sending":
      return "Sending";
    case "busy":
      return busyText(name, busySince);
    case "queued":
      return "Away. Gets this when its machine reconnects, within an hour.";
    case "gone":
      return "Not on the bus.";
    case "withdrawn":
      return "Removed before delivery.";
  }
}

/**
 * A mention token: just `@handle` (agents `@Name`), no face or display name
 * (#3939). Blue; yellow only when it is you; a dashed blue outline when it is
 * not delivered yet or the person was invited by email. Hovering or focusing it
 * opens one profile card, with the delivery line for a posted mention.
 */
function MentionToken({
  text,
  face,
  guest,
  marks,
  createdAt,
  fact,
}: {
  text: string;
  face: NonNullable<MentionedProps["mentions"]>[number];
  guest: boolean;
  marks?: boolean;
  createdAt?: string;
  fact?: RequestFact;
}) {
  const person = face.person;
  const delivery = face.delivery;
  const hasDelivery = marks && !guest && delivery !== undefined;
  const shown = useShown(
    hasDelivery ? createdAt : undefined,
    hasDelivery
      ? [{ delivery: delivery as DState, busy: face.busy, fact }]
      : [],
  )(delivery ?? "delivered", face.busy, fact);
  const dashed =
    person?.invited === true ||
    (hasDelivery && shown !== "delivered" && shown !== "seen");
  const me = person?.me === true;
  const cardAuthor: CommentAuthor = person
    ? person
    : {
        kind: "agent",
        name: face.name,
        for: face.for,
        linked: face.linked,
        product: face.product,
        appKind: face.appKind,
        animal: face.animal,
        me: false,
      };
  const line = person?.invited
    ? {
        text: "Invited, hasn't signed in yet. Sent by email.",
        state: "wait" as const,
      }
    : hasDelivery
      ? {
          text: fact
            ? factMarkText(face.name, fact, face.for)
            : mentionCardLine(face.name, shown, createdAt, face.busySince),
          state: (shown === "delivered" || shown === "seen" ? "ok" : "wait") as
            | "ok"
            | "wait",
        }
      : undefined;
  return (
    <PersonCard
      a={cardAuthor}
      delivery={line}
      trigger={(open, props) => (
        <button
          type="button"
          data-mention-chip=""
          data-me={me ? "" : undefined}
          data-dashed={dashed ? "" : undefined}
          data-delivery={hasDelivery ? delivery : undefined}
          data-invited={person?.invited ? "true" : undefined}
          aria-expanded={open}
          className={`inline-flex cursor-pointer items-center rounded-[4px] border-0 px-[3px] py-0 font-[inherit] font-semibold text-[length:inherit] ${
            me
              ? "bg-[var(--oa-me-soft)] text-[var(--oa-me)]"
              : dashed
                ? "bg-transparent text-[var(--oa-accent-fg)] outline-1 outline-dashed outline-offset-[-1px] outline-[var(--oa-accent)]"
                : "bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)]"
          }`}
          {...props}
        >
          {text}
        </button>
      )}
    />
  );
}

/** #2229/#3425: a problem's sentence, shown on the first comment it happens in. */
const problemLine = (
  name: string,
  d: Shown,
  notified: boolean,
  busySince?: string,
) =>
  d === "busy"
    ? busyText(name, busySince)
    : d === "queued"
      ? `${name} is offline. Held until it's back.`
      : notified
        ? `${name} didn't get this: it was offline too long. @-mention it to try again.`
        : `${name} isn't on the bus anymore. Mention another agent.`;

type Problem = {
  id: string;
  m: CommentNotified;
  notified: boolean;
  fact?: RequestFact;
};

/** Per comment, the problems that are new in it: an agent held or expired in an
    earlier comment of the thread is not told again, only marked. */
export function newProblems(comments: readonly CommentT[]) {
  const seen = new Set<string>();
  const out = new Map<string, Problem[]>();
  for (const c of comments) {
    const facts = factMap(c.requestFacts);
    const list: Problem[] = [];
    const addedKeys = new Set<string>();
    const add = (m: CommentMention, notified: boolean) => {
      const fact = facts.get(m.key);
      if (!fact && (!m.delivery || !isWait(m.delivery))) return;
      const id = fact
        ? `${m.key}:fact:${fact.status}`
        : `${m.key}:${m.delivery}`;
      if (seen.has(id)) return;
      seen.add(id);
      addedKeys.add(m.key);
      list.push({
        id: `${notified ? "n" : "m"}-${m.key}`,
        m: { ...m, delivery: m.delivery ?? "queued" } as CommentNotified,
        notified,
        fact,
      });
    };
    for (const m of c.mentions ?? []) add(m, false);
    for (const m of c.notified ?? []) add(m, true);
    if (list.length) out.set(c.id, list);
  }
  return out;
}

/** The sentence for each new problem. Marks live on the chip and in the header. Names are text, never HTML. */
export function Delivery({
  c,
  guest = false,
  problems,
}: {
  c: CommentT;
  guest?: boolean;
  /** What is new in this comment; by default whatever is wrong in it. */
  problems?: readonly Problem[];
}) {
  const all = problems ?? newProblems([c]).get(c.id) ?? [];
  // A queued notice is only "held" once the comment is HELD_AFTER_MS old (unless live & busy or requestFact).
  const shownOf = useShown(
    c.createdAt,
    all.map((p) => ({ delivery: p.m.delivery, busy: p.m.busy, fact: p.fact })),
  );
  const list = all.filter(
    (p) => shownOf(p.m.delivery, p.m.busy, p.fact) !== "sending",
  );
  if (!list.length) return null;
  return (
    <ul className={`m-0 list-none p-0 ${TXT} ${MUTED}`}>
      {list.map(({ id, m, notified, fact }) => (
        <li
          key={id}
          {...(notified
            ? { "data-notified": m.key }
            : { "data-mention": m.key })}
          data-request-fact={fact?.status}
          className="flex items-center gap-1"
        >
          <PartyFace p={m} guest={guest} />
          {fact
            ? factProblemLine(m.name, fact, m.for)
            : problemLine(
                m.name,
                shownOf(m.delivery, m.busy),
                notified,
                m.busySince,
              )}
        </li>
      ))}
    </ul>
  );
}

/** #2229: everyone a comment notified (the agents it @-mentions, then the thread agents told by a reply), as up to three faces and one summary mark in the header. */
export function DeliveryFaces({
  mentions = [],
  told = [],
  requestFacts,
  createdAt,
  compact = false,
}: {
  mentions?: readonly CommentNotified[];
  told?: readonly CommentNotified[];
  /** #2577: per-target request facts on the sender's own comment. */
  requestFacts?: readonly RequestFact[];
  /** The comment's createdAt: a queued notice reads "sending" until it is HELD_AFTER_MS old. */
  createdAt?: string;
  /** A tight header: the summary mark and its count, no faces. */
  compact?: boolean;
}) {
  const { open, props, float } = useDetail();
  const did = useId();
  const facts = factMap(requestFacts);
  const seen = new Set<string>();
  // A mention keeps its own wording for a gone agent ("not on the bus"), as its chip does.
  const merged = [
    ...mentions.map((m) => ({ ...m, mention: true, fact: facts.get(m.key) })),
    ...told.map((m) => ({ ...m, mention: false, fact: facts.get(m.key) })),
  ].filter((m) => !seen.has(m.key) && seen.add(m.key));
  const shownOf = useShown(
    createdAt,
    merged.map((m) => ({ delivery: m.delivery, busy: m.busy, fact: m.fact })),
  );
  if (!merged.length) return null;
  const all = merged.map((m) => ({
    ...m,
    shown: shownOf(m.delivery, m.busy, m.fact),
  }));
  // A removed notice was never sent: it is listed in the details, not counted.
  const told2 = all.filter((m) => m.shown !== "withdrawn");
  const rank = (d: Shown) => (isWait(d) ? 2 : d === "sending" ? 1 : 0);
  const sorted = [...told2].sort((a, b) => rank(b.shown) - rank(a.shown));
  const ok = told2.filter((m) => rank(m.shown) === 0).length;
  const held = told2.filter((m) => isWait(m.shown)).length;
  const sending = told2.length - ok - held;
  const rows = [...sorted, ...all.filter((m) => m.shown === "withdrawn")];
  const rowText = (m: (typeof rows)[number]) =>
    m.fact
      ? factMarkText(m.name, m.fact, m.for, true)
      : markText(m.name, m.shown, m.mention, m.busySince);
  const faces: Face[] = sorted.map((m) => ({
    key: m.key,
    round: false,
    el: <PartyFace p={m} />,
  }));
  const label = !told2.length
    ? "Removed before delivery"
    : `${ok} of ${told2.length} delivered`;
  return (
    <span className="relative inline-flex shrink-0" data-delivery-faces="">
      {/* #2247: the label is the name; each agent's state is the description. */}
      <span id={did} hidden>
        {rows.map(rowText).join(". ")}
      </span>
      <button
        type="button"
        aria-label={label}
        aria-describedby={did}
        aria-expanded={open}
        className="inline-flex cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent p-0.5 text-muted-foreground"
        {...props}
      >
        {!compact && <FaceStack faces={faces} moreClass={TXT} more />}
        <DeliveryIcon
          d={
            !told2.length
              ? "withdrawn"
              : held
                ? "queued"
                : sending
                  ? "sending"
                  : "delivered"
          }
        />
        {held + sending > 0 && (
          <span className={TXT} data-summary="">
            {ok} of {told2.length}
          </span>
        )}
      </button>
      {open && (
        <span
          role="tooltip"
          data-delivery-detail=""
          className={`${FLOAT} right-0 ${TXT}`}
          {...float}
        >
          {rows.map((m) => (
            <span
              key={m.key}
              data-told={m.key}
              data-request-fact={m.fact?.status}
              className="flex items-center gap-1.5"
            >
              <PartyFace p={m} />
              {rowText(m)}
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

/** Who did it, in words: "you" for the viewer's own act, never for their agent
    (#1789: an owner's token answers with \`me\` set), and "<name> (agent)" for an agent. */
export const actor = (
  a: { kind: string; name: string; me: boolean },
  you: string,
) => (a.kind === "agent" ? `${a.name} (agent)` : a.me ? you : a.name);

/** Who an ask is for: " you", else the addressees as the API names them (masked ones stay masked). */
export const askedWho = (to: { name: string }[], mine: boolean) => {
  if (mine) return " you";
  const [a, b] = to;
  if (!a) return "";
  if (!b) return ` ${a.name}`;
  return to.length === 2
    ? ` ${a.name} and ${b.name}`
    : ` ${a.name} and ${to.length - 1} others`;
};

/** The comment and For you share the asker's identity, addressee and timestamp. */
export function AskHeader({ c }: { c: CommentT }) {
  const askCardsV2 = useFlag("comments.ask_cards_v2");
  const ask = c.ask;
  if (!ask) return null;
  const mine = ask.to.some((a) => a.me) || ask.role !== undefined;
  const who =
    ask.decider && !isRiskyAsk(ask)
      ? askedWho([ask.decider], ask.role === "decide" || !!ask.decider.me)
      : askedWho(ask.to, mine);
  return (
    <div
      className="flex min-w-0 items-start gap-2"
      data-ask-head=""
      data-ask-by-me={c.author.me ? "" : undefined}
    >
      <AuthorFace a={c.author} />
      <div className="flex min-w-0 flex-col self-center">
        <p className={`m-0 min-w-0 ${TXT} ${MUTED}`} data-ask-from="">
          <b className="text-foreground">{c.author.name}</b>{" "}
          {askCardsV2 && ask.answer ? "asked" : "asks"}
          {who}
          <span title={exactDate(c.createdAt)}>
            {" "}
            · {versionDate(c.createdAt)}
            {c.editedAt !== null && " · edited"}
          </span>
          {askWaitingSince(c) && (
            <>
              {" "}
              <AskWaiting c={c} />
            </>
          )}
        </p>
        <AuthorSub a={c.author} askedBy={c.askedBy?.name} />
      </div>
    </div>
  );
}

const letter = (i: number) => String.fromCharCode(65 + i);
/** Letters are shown unless every option's id already equals its label ("yes"/"Yes"). */
const showLetters = (opts: { id: string; label: string }[]) =>
  !opts.every(
    (o) => o.id.trim().toLowerCase() === o.label.trim().toLowerCase(),
  );

const inlineText = (nodes: Inline[]): string =>
  nodes
    .map((n) => ("s" in n ? n.s : "label" in n ? n.label : inlineText(n.c)))
    .join("");

const blockText = (blocks: Block[]): string =>
  blocks
    .map((b) =>
      b.t === "pre"
        ? b.s
        : b.t === "list"
          ? b.items.map(inlineText).join(" ")
          : b.t === "q"
            ? blockText(b.c)
            : inlineText(b.c),
    )
    .join(" ");

const words = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}\p{M}]+/gu)
    ?.join(" ") ?? "";

function AskContext({ c, body }: { c: CommentT; body: ReactNode }) {
  const askCardsV2 = useFlag("comments.ask_cards_v2");
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const preview = blockText(parseMarkdown(c.body));
  const context = words(preview);
  const question = words(blockText(parseMarkdown(c.ask?.question ?? "")));
  // #3777 (behind comments.ask_cards_v2): hide only when the body repeats or is
  // contained within the question; a body that adds words beyond the question
  // stays visible. Flag-off preserves exact origin/main behavior.
  const repeatsQuestion = askCardsV2
    ? ` ${question} `.includes(` ${context} `)
    : ` ${context} `.includes(` ${question} `) ||
      ` ${question} `.includes(` ${context} `);
  if (!preview.trim() || (context && question && repeatsQuestion)) return null;
  return (
    <div
      className={`flex min-w-0 items-baseline gap-1 leading-[1.45] ${TXT} ${MUTED}`}
    >
      <div
        id={id}
        className={expanded ? "min-w-0 flex-1" : "min-w-0 truncate"}
        data-ask-body=""
      >
        {expanded ? body : preview}
      </div>
      <button
        type="button"
        className="shrink-0 cursor-pointer underline"
        aria-controls={id}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? "Less" : "More"}
      </button>
    </div>
  );
}

/**
 * The mock's face under a bar (72J9 .av.sm): a solid colored circle, one white initial. Agents keep their tile.
 * The mock fixes a colour per person (Maya purple, Sam teal, Priya orange, Lee green) and draws a guest grey.
 */
const OPTION_FACE_COLORS = ["#7a4bd1", "#0f7c86", "#c2512e", "#4a6a1f"];
const OPTION_FACE_GUEST = "#6b7280";
const OPTION_FACE_BY_NAME: Record<string, string> = {
  maya: OPTION_FACE_COLORS[0],
  sam: OPTION_FACE_COLORS[1],
  priya: OPTION_FACE_COLORS[2],
  lee: OPTION_FACE_COLORS[3],
};
function optionFaceColor(a: CommentAuthor, guest: boolean): string {
  if (guest) return OPTION_FACE_GUEST;
  const named =
    OPTION_FACE_BY_NAME[(a.name.trim().split(/\s+/)[0] ?? "").toLowerCase()];
  if (named) return named;
  const key = a.id ?? a.name;
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return OPTION_FACE_COLORS[h % 4] as string;
}
function OptionFace({ a, guest }: { a: CommentAuthor; guest: boolean }) {
  if (a.kind === "agent") return <AuthorFace a={a} small />;
  return (
    <span
      aria-hidden="true"
      data-avatar=""
      title={a.handle ? `${a.name} @${a.handle}` : undefined}
      style={{ backgroundColor: optionFaceColor(a, guest) }}
      className="grid size-[18px] shrink-0 place-items-center rounded-full text-[9px] font-semibold leading-none text-white"
    >
      {Array.from(initials(a.name))[0]}
    </span>
  );
}

/**
 * #2381: the bar and count under an option (4 people or more). No vote total. Up to 3 weigh-ins are named
 * inside the option's own box (OptionWeighIns), not here.
 */
function OptionViews({
  views,
  total,
  bars,
  showFaces,
}: {
  views: NonNullable<AskT["picks"]>;
  total: number;
  bars: boolean;
  showFaces: boolean;
}) {
  if (!bars) return null;
  return (
    <div
      data-option-views=""
      className={`flex flex-col gap-0.5 px-2 pt-0.5 ${TXT} ${MUTED}`}
    >
      {bars ? (
        showFaces ? (
          <>
            <span className="flex items-center gap-2" data-option-bar="">
              <span
                aria-hidden="true"
                data-option-meter=""
                className="h-1.5 rounded bg-[var(--oa-accent)]"
                style={{
                  width: `${total ? Math.max(4, (views.length / total) * 60) : 4}%`,
                  opacity: views.length ? 1 : 0.25,
                }}
              />
              <span className="font-medium text-foreground">
                {views.length}
              </span>
            </span>
            {views.length > 0 && (
              // 3800: the mock's faces row: 18px faces, 4px apart, 6px below the PAINTED bar. The bar is
              // centred in a row as tall as one line (1lh), and the column gap is 2px, so pull the row up by the rest.
              <span
                data-option-faces=""
                className="mt-[calc(6px-(1lh-6px)/2-2px)] flex flex-wrap items-center gap-1 [&>*]:size-[18px] [&>*]:text-[9px]"
              >
                <span className="sr-only">
                  Picked by{" "}
                  {views
                    .map((p) => `${p.by.name}${p.guest ? " (guest)" : ""}`)
                    .join(", ")}
                </span>
                {views.map((p, i) => (
                  <OptionFace
                    // biome-ignore lint/suspicious/noArrayIndexKey: two guests can share a name and have no id
                    key={`${p.by.id ?? p.by.name}-${i}`}
                    a={p.by}
                    guest={!!p.guest}
                  />
                ))}
              </span>
            )}
          </>
        ) : (
          <span className="flex items-center gap-2" data-option-bar="">
            <span
              aria-hidden="true"
              className="h-1.5 rounded bg-[var(--oa-accent)]"
              style={{
                width: `${total ? Math.max(4, (views.length / total) * 60) : 4}%`,
                opacity: views.length ? 1 : 0.25,
              }}
            />
            <span className="font-medium text-foreground">{views.length}</span>
          </span>
        )
      ) : null}
    </div>
  );
}

/**
 * #3794, mock 72J9 ".av.sm": a weigh-in face is an 18px filled round avatar
 * with one white letter. People have no colour of their own, so it comes from
 * the presence palette, stable per person. An agent keeps its tile.
 */
function WeighFace({ a }: { a: CommentAuthor }) {
  if (a.kind === "agent") {
    return (
      <FaceStack
        faces={[
          {
            key: String(a.id ?? a.name),
            round: false,
            el: <AuthorFace a={a} small />,
          },
        ]}
      />
    );
  }
  const key = String(a.id ?? a.name);
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (
    <span
      aria-hidden="true"
      data-avatar=""
      style={{
        backgroundColor: `var(--oa-presence-${h % PRESENCE_PALETTE_SIZE})`,
      }}
      className="flex size-[18px] shrink-0 items-center justify-center rounded-full text-[9px] font-semibold text-white"
    >
      {Array.from(a.name.trim())[0]?.toUpperCase() ?? "?"}
    </span>
  );
}

/**
 * #3794, mock 72J9 "1 Decider" (".faces"): who weighed in on an option, as one
 * flex row inside that option's box: every face first, then the names joined
 * by ", ". Once it is decided the text ends " weighed in". Four or more people
 * draw bars instead.
 */
function OptionWeighIns({
  views,
  decided,
}: {
  views: NonNullable<AskT["picks"]>;
  decided: boolean;
}) {
  if (views.length === 0) return null;
  const name = (p: (typeof views)[number]) =>
    `${p.by.me ? "You" : p.by.name}${p.guest ? " (guest)" : ""}`;
  // The mock draws only ordinary picks. A weigh-in in own words keeps its
  // author with the typed response, one row each, as it shipped before.
  const plain = views.filter((p) => !textOf(p));
  const typed = views.filter((p) => textOf(p));
  return (
    <>
      {plain.length > 0 && (
        <span
          data-weigh-ins=""
          data-faces={plain.length}
          className={`mt-1.5 flex items-center gap-1 text-[12.5px] font-normal ${MUTED}`}
        >
          {plain.map((p, i) => (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: two guests can share a name and have no id
              key={`${p.by.id ?? p.by.name}-${i}`}
              data-view-by={p.by.id ?? p.by.name}
              className="flex"
            >
              <WeighFace a={p.by} />
            </span>
          ))}
          <span
            data-weigh-names=""
            className="min-w-0 max-w-full [overflow-wrap:anywhere]"
          >
            {plain.map(name).join(", ")}
            {decided ? " weighed in" : ""}
          </span>
        </span>
      )}
      {typed.map((p, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: two guests can share a name and have no id
          key={`${p.by.id ?? p.by.name}-${i}`}
          data-weigh-ins=""
          data-own-words-row=""
          data-faces={1}
          data-view-by={p.by.id ?? p.by.name}
          className={`mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-[12.5px] font-normal ${MUTED}`}
        >
          <WeighFace a={p.by} />
          <span
            data-weigh-names=""
            className="max-w-full min-w-0 [overflow-wrap:anywhere]"
          >
            {name(p)}
            {decided ? " weighed in" : ""}
          </span>
          <q
            data-own-words-text=""
            className="max-w-full min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
          >
            {textOf(p)}
          </q>
        </span>
      ))}
    </>
  );
}

/** The options of a decided own-words card, folded behind "N options not picked". */
function Fold({
  on,
  n,
  children,
}: {
  on: boolean;
  n: number;
  children: React.ReactNode;
}) {
  if (!on) return <>{children}</>;
  return (
    <details data-unpicked="" className={`${TXT} ${MUTED}`}>
      <summary className="cursor-pointer">
        {n} {n === 1 ? "option" : "options"} not picked
      </summary>
      <div className="mt-1">{children}</div>
    </details>
  );
}

/** #3794, mock 72J9 ".tag.ok": the "✓ Maya decided" tag beside the chosen option's title. Same markup as #3797. */
function DecidedTag({ by }: { by: string }) {
  return (
    <span
      data-decided-tag=""
      className="shrink-0 rounded-full bg-[var(--oa-success-soft)] px-1.5 py-px font-mono text-[11px] leading-snug font-medium text-[var(--oa-success-fg)]"
    >
      ✓ {by} decided
    </span>
  );
}

function ReaskSplit({
  artifactId,
  thread,
  comment,
  inline = false,
}: {
  artifactId: string;
  thread: string;
  comment: string;
  inline?: boolean;
}) {
  const reask = useReaskSplit(artifactId);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [decider, setDecider] = useState("");
  const candidates = useMentionCandidates(
    artifactId,
    search,
    open,
    thread,
    comment,
  );
  if (!open)
    return inline ? (
      <button
        type="button"
        className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-[length:var(--oa-text-sm)] text-[var(--oa-accent-fg)] underline"
        onClick={() => setOpen(true)}
      >
        Close and ask one person
      </button>
    ) : (
      <Button size="xs" variant="link" onClick={() => setOpen(true)}>
        Close and ask one person
      </Button>
    );
  return (
    <form
      className={inline ? "grid w-full gap-1" : "grid gap-1"}
      onSubmit={(e) => {
        e.preventDefault();
        if (decider) reask.mutate({ thread, comment, decider });
      }}
    >
      <label>
        Who should decide?
        <input
          className="block rounded border p-1"
          placeholder="Search by name"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setDecider("");
          }}
        />
      </label>
      <select
        aria-label="New decider"
        value={decider}
        onChange={(e) => setDecider(e.target.value)}
      >
        <option value="">Choose an editor</option>
        {candidates.items
          .filter((p) => p.id)
          .map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
      </select>
      <div>
        <Button size="xs" type="submit" disabled={!decider || reask.isPending}>
          Close and re-ask
        </Button>
        <Button
          size="xs"
          variant="link"
          type="button"
          onClick={() => setOpen(false)}
        >
          Cancel
        </Button>
      </div>
      {reask.isError && <p role="alert">{answerError(reask.error)}</p>}
    </form>
  );
}

/** #4401: 2-step inline withdraw control for asks.tsx (Comments drawer). */
function WithdrawAskControl({
  artifactId,
  threadId,
  commentId,
}: {
  artifactId: string;
  threadId: string;
  commentId: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const withdraw = useWithdrawAsk(artifactId);
  const errCtx = useCommentErrorCtx();

  if (withdraw.isPending) {
    return (
      <span className="text-[12px] text-muted-foreground">Withdrawing…</span>
    );
  }
  if (withdraw.isError) {
    return (
      <span role="alert" className="text-[12px] text-destructive">
        {answerError(withdraw.error, errCtx)}
      </span>
    );
  }
  if (!confirming) {
    return (
      <button
        type="button"
        data-withdraw-ask=""
        onClick={() => setConfirming(true)}
        className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-[12px] text-muted-foreground underline underline-offset-2 hover:text-destructive"
      >
        Withdraw ask
      </button>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px]">
      <span className="text-muted-foreground">Withdraw ask?</span>
      <button
        type="button"
        data-withdraw-confirm=""
        onClick={() =>
          withdraw.mutate({ thread: threadId, comment: commentId })
        }
        className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-[12px] font-medium text-destructive underline underline-offset-2"
      >
        Withdraw
      </button>
      <button
        type="button"
        data-withdraw-cancel=""
        onClick={() => setConfirming(false)}
        className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-[12px] text-muted-foreground underline underline-offset-2"
      >
        Cancel
      </button>
    </span>
  );
}

/** The ask on a comment: question, options, recommendation, and the answer buttons for those it is addressed to. */
export function AskBlock({
  artifactId,
  thread,
  c,
  next,
  reply,
  guest = false,
  outsider = false,
  body,
  from = true,
  boxed = true,
  openCard,
  onAnswerError,
}: {
  /** The "X asks you" line; off where the card's header already says it (#2486). */
  from?: boolean;
  /** The ask's own ring; off where the thread's card is the box (#2486). */
  boxed?: boolean;
  artifactId: string;
  /** The comment's own text (its steps), shown below the question; the caller renders it. */
  body?: React.ReactNode;
  /** A guest sees the masked name and no tile (#1890). */
  guest?: boolean;
  /** A signed-in guest (outside the team): weighs in, never decides (72J9). */
  outsider?: boolean;
  thread: CommentThread;
  c: CommentT;
  /** Jump to the next unanswered ask, when there is one. */
  next?: () => void;
  /** Open this thread's reply composer, when the viewer may comment. */
  reply?: () => void;
  /** #2511: jump to and open the thread of the card that replaced this one (a withdrawn card's link). */
  openCard?: (commentId: string) => void;
  /** Surface an ask-answer refusal to an outer container (e.g. For you) so it survives drawer dismissal. */
  onAnswerError?: (message: string | null) => void;
}) {
  const ask = c.ask;
  const errCtx = useCommentErrorCtx();
  const errCtxRef = useRef(errCtx);
  errCtxRef.current = errCtx;
  const onAnswerErrorRef = useRef(onAnswerError);
  onAnswerErrorRef.current = onAnswerError;
  const plain = useAnswerAsk(artifactId, {
    onError: (e) => {
      onAnswerErrorRef.current?.(answerError(e, errCtxRef.current));
    },
  });
  const takeBack = useTakeBackAsk(artifactId);
  const askCardsV2 = useFlag("comments.ask_cards_v2");
  const memoryEnabled = useFlag("memory.enabled");
  // #2864: no ask needs a passkey. A pick is one plain answer, even when an old
  // server still marks the ask `confirm: "passkey"`.
  const answer = plain;
  const [err, setErr] = useState<unknown>(null);
  const [open, setOpen] = useState(false);
  const [changing, setChanging] = useState(false);
  const [showUnpicked, setShowUnpicked] = useState(false);
  // the own-words box under "Something else".
  const [ownOpen, setOwnOpen] = useState(false);
  const [addendum, setAddendum] = useState<{ at: string; text: string } | null>(
    null,
  );
  const [ownText, setOwnText] = useState("");
  const qid = useId();
  // #2381: what the viewer's own controls show: their weigh-in, or the decision.
  const myPick = ask ? myPickOf(ask) : undefined;
  const picked =
    ask?.role === "weigh" ? optionIdOf(myPick) : optionIdOf(ask?.answer);
  const opts = useRef<HTMLUListElement>(null);
  const mutSeqRef = useRef(0);
  const rollbackPickedRef = useRef<string | undefined>(undefined);
  const [refocus, setRefocus] = useState<string | null>(null);
  // Once the failed pick is rolled back and its option is enabled again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `picked` changes when the rollback lands
  useEffect(() => {
    if (!refocus || answer.isPending) return;
    const el = opts.current?.querySelector<HTMLButtonElement>(
      `[data-option="${CSS.escape(refocus)}"]`,
    );
    if (!el || el.disabled) return;
    el.focus({ preventScroll: true });
    setRefocus(null);
  }, [refocus, answer.isPending, picked]);
  // A later answer, even one made elsewhere, ends the old failure and the Change mode.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `picked` is the trigger.
  useEffect(() => {
    // The rollback after a failed pick (or a 409's refetch) returns to unanswered
    // or to the previously confirmed pick: keep that failure visible. A new answer ends it.
    if (picked === undefined) {
      rollbackPickedRef.current = undefined;
      return;
    }
    if (
      rollbackPickedRef.current !== undefined &&
      picked === rollbackPickedRef.current
    ) {
      rollbackPickedRef.current = undefined;
      return;
    }
    rollbackPickedRef.current = undefined;
    setErr(null);
    setChanging(false);
    setShowUnpicked(false);
  }, [picked]);
  // #4335: an open always-on memory proposal measures against the live Global
  // Always-on budget (the Memory root's folder detail), not the chars stored
  // when the card was made.
  const qcAsk = useQueryClient();
  const memoryLive = useLiveAlwaysOnBudget(
    artifactId,
    Boolean(
      memoryEnabled &&
        ask?.memoryProposal &&
        isAlwaysOnMemoryAsk(ask) &&
        !ask.closed &&
        !ask.withdrawn &&
        !ask.replacedBy,
    ),
  );
  if (!ask) return null;
  // #2511: a withdrawn card (or one a newer card replaced) has no buttons and takes no picks.
  if (ask.withdrawn || ask.replacedBy) {
    const to = ask.withdrawn?.replacedBy;
    return (
      <div className="flex flex-col gap-1">
        <div
          className={`flex flex-col gap-1.5 rounded-md ${boxed ? "p-2 ring-1 ring-border" : ""}`}
          data-ask=""
          data-ask-withdrawn=""
        >
          {from && <AskHeader c={c} />}
          <div
            className={`${TXT} font-semibold break-words ${MUTED} line-through`}
          >
            <Markdown body={ask.question} />
          </div>
          {body && <AskContext c={c} body={body} />}
          <p data-ask-withdrawn-line="" className={`m-0 ${TXT} ${MUTED}`}>
            {to ? (
              to.title ? (
                <>
                  Withdrawn. Replaced by a card on{" "}
                  <AppLink
                    href={viewerPath(to.artifactId)}
                    className="underline underline-offset-2"
                  >
                    {to.title}
                  </AppLink>
                  .
                </>
              ) : (
                "Withdrawn. Replaced by a card on another page."
              )
            ) : ask.replacedBy ? (
              <>
                Withdrawn. See{" "}
                {openCard ? (
                  <a
                    href={`#${ask.replacedBy}`}
                    data-ask-new-card=""
                    className="underline underline-offset-2"
                    onClick={(e) => {
                      e.preventDefault();
                      if (ask.replacedBy) openCard(ask.replacedBy);
                    }}
                  >
                    the new card
                  </a>
                ) : (
                  "the new card"
                )}
                .
              </>
            ) : (
              "Withdrawn"
            )}
          </p>
        </div>
      </div>
    );
  }
  if (ask.shape === "signoff")
    return (
      <section
        data-ask=""
        className={`flex flex-col gap-2 rounded-md ${boxed ? "p-2 ring-1 ring-border" : ""}`}
      >
        {from && <AskHeader c={c} />}
        <div id={qid} className={`${TXT} font-semibold break-words`}>
          <Markdown body={ask.question} />
        </div>
        {body && <AskContext c={c} body={body} />}
        {askCardsV2 ? (
          ask.signoffState === "ready" ? (
            <SignoffSummary ask={ask} />
          ) : (
            <SignoffRows
              ask={ask}
              reask={
                ask.canReask && (
                  <ReaskSplit
                    inline
                    artifactId={artifactId}
                    thread={thread.id}
                    comment={c.id}
                  />
                )
              }
            />
          )
        ) : (
          <>
            <SignoffSummary ask={ask} />
            {ask.canReask && (
              <ReaskSplit
                artifactId={artifactId}
                thread={thread.id}
                comment={c.id}
              />
            )}
          </>
        )}
        {ask.canSignOff && (
          <div
            className={
              askCardsV2 ? "mt-0.5 flex flex-col gap-2" : "flex flex-col gap-2"
            }
            {...(askCardsV2 ? { "data-signoff-actions": "" } : {})}
          >
            <div className="flex gap-2">
              <Button
                size="sm"
                disabled={myPickOf(ask)?.optionId === "ready"}
                onClick={() => {
                  setErr(null);
                  onAnswerError?.(null);
                  setOwnOpen(false);
                  const seq = ++mutSeqRef.current;
                  answer.mutate(
                    { thread: thread.id, comment: c.id, optionId: "ready" },
                    {
                      onError: (e) => {
                        if (seq !== mutSeqRef.current) return;
                        setErr(e);
                      },
                    },
                  );
                }}
              >
                Ready
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setOwnText(myPickOf(ask)?.reason ?? "");
                  setOwnOpen(true);
                }}
              >
                Not yet
              </Button>
            </div>
            {ownOpen && (
              <form
                className="flex flex-col gap-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  const reason = ownText.trim();
                  if (!reason) return;
                  setErr(null);
                  onAnswerError?.(null);
                  setOwnOpen(false);
                  const seq = ++mutSeqRef.current;
                  answer.mutate(
                    {
                      thread: thread.id,
                      comment: c.id,
                      optionId: "not_yet",
                      reason,
                    },
                    {
                      onError: (e) => {
                        if (seq !== mutSeqRef.current) return;
                        setOwnOpen(true);
                        setErr(e);
                      },
                      onSuccess: () => {
                        if (seq !== mutSeqRef.current) return;
                        setOwnOpen(false);
                      },
                    },
                  );
                }}
              >
                <label>
                  What needs to change?
                  <input
                    className="block w-full rounded border p-1"
                    maxLength={280}
                    required
                    value={ownText}
                    onChange={(e) => setOwnText(e.target.value)}
                  />
                </label>
                <div className="flex gap-2">
                  <Button size="xs" type="submit" disabled={!ownText.trim()}>
                    Send reason
                  </Button>
                  <Button
                    size="xs"
                    variant="link"
                    type="button"
                    onClick={() => setOwnOpen(false)}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            )}
          </div>
        )}
        {err != null && <p role="alert">{answerError(err, errCtx)}</p>}
        {askCardsV2 ? (
          ask.signoffState !== "split" && (
            <p
              data-signoff-footnote=""
              className={`m-0 mt-0.5 text-[13px] ${MUTED}`}
            >
              {ask.signoffAction
                ? `Signing off is a record. It doesn't ${ask.signoffAction}.`
                : "Sign-off records readiness. Actions need a separate ask."}
            </p>
          )
        ) : (
          <small>
            Sign-off records readiness. Actions need a separate ask.
          </small>
        )}
      </section>
    );
  if (memoryEnabled && isAlwaysOnMemoryAsk(ask) && ask.memoryProposal) {
    const proposal = ask.memoryProposal;
    const optIds = resolveAlwaysOnProposalOptionIds(ask);
    const unavailableChoices = ALWAYS_ON_CHOICES.filter(
      (choice) => optIds[choice] === undefined,
    );
    const initialPick: AlwaysOnProposalChoice | null =
      picked !== undefined && picked === optIds.always
        ? "always"
        : picked !== undefined && picked === optIds.regular
          ? "regular"
          : picked !== undefined && picked === optIds.discard
            ? "discard"
            : null;
    const canAnswerProposal =
      (ask.to.some((a) => a.me) || ask.role !== undefined) && !ask.closed;
    return (
      <MemoryAlwaysOnAskCard
        agentName={c.author.name}
        author={guest ? undefined : c.author}
        from={from}
        boxed={boxed}
        when={relativeTime(c.createdAt) || "just now"}
        decidedWhen={ask.answer ? clockTime(ask.answer.at) : undefined}
        question={ask.question}
        ruleText={proposal.ruleText}
        ruleChars={proposal.ruleChars}
        currentAlwaysOnChars={proposal.currentAlwaysOnChars}
        maxAlwaysOnChars={proposal.maxAlwaysOnChars}
        liveAlwaysOnChars={memoryLive.live?.currentAlwaysOnChars}
        liveMaxAlwaysOnChars={memoryLive.live?.maxAlwaysOnChars}
        scope={memoryLive.scope}
        initialPick={initialPick}
        disabled={!canAnswerProposal}
        sending={answer.isPending || isSendingAnswer(ask.answer)}
        unavailableChoices={unavailableChoices}
        onPick={async (choice) => {
          if (choice === null) return;
          const optionId = optIds[choice];
          if (!optionId) {
            throw new Error("This option is no longer available.");
          }
          onAnswerErrorRef.current?.(null);
          try {
            await answer.mutateAsync({
              thread: thread.id,
              comment: c.id,
              optionId,
            });
          } catch (e) {
            throw new Error(answerError(e, errCtxRef.current));
          }
          // #4335: a decision changes Global Always-on memory; refetch the
          // live budget so every other open proposal card recomputes now.
          void memoryLive.invalidate();
          // #4383: the Memory rail badge reads the sealed folder detail.
          void qcAsk.invalidateQueries({ queryKey: fk.all });
        }}
      />
    );
  }
  const mine = ask.to.some((a) => a.me) || ask.role !== undefined;
  // Addressed agents with identity fields; legacy ones add no line, and the
  // server sends none to a signed-out, guest or restricted viewer (#1890).
  const asked = ask.to.filter(
    (a) => a.kind === "agent" && a.linked !== undefined,
  );
  const canAnswer = mine && !ask.closed;
  // "Something else", always drawn last; an agent's own "Other" stays a normal option.
  const ownId = OWN_ID;
  // #3796 (mock 72J9, "Only the decider gets them"): only the decider is
  // offered "Something else": role "decide", or a personal ask the viewer was
  // asked and decides. Weighers, unaddressed readers (role absent), the
  // asker's user when not the decider, guests and signed-out get no row. A
  // recorded own-words decision still draws its row to show the decision.
  const isDecider =
    ask.role === "decide" ||
    (ask.role === undefined &&
      ask.to.some((a) => a.me) &&
      (!ask.decider || !!ask.decider.me));
  // Never on a risky ask, and not once an option is the decision (Change
  // reopens the options, and the row with them).
  const offerOwn = isDecider && !isRiskyAsk(ask) && (!ask.answer || changing);
  const options =
    offerOwn ||
    textOf(ask.answer) !== undefined ||
    (ask.picks ?? []).some((p) => textOf(p))
      ? optionsWithOwn(ask)
      : ask.options;
  const pickedIdx = options.findIndex((o) => o.id === picked);
  const pickedOpt = options[pickedIdx];
  // The decision itself (the decider's pick), for the closed line and the tick.
  const decisionIdx = options.findIndex((o) => o.id === optionIdOf(ask.answer));
  const decisionOpt = options[decisionIdx];
  const answerWords = textOf(ask.answer);
  const startingOption = ask.options.find(
    (o) => o.id === ask.answer?.startedFromOptionId,
  );
  const remaining = OWN_WORDS_MAX - (answerWords ? answerWords.length + 1 : 0);
  const weighing = ask.role === "weigh";
  const decider = ask.decider;
  const latestMove = ask.handoffs?.at(-1);
  const passed =
    !ask.closed && !ask.answer && latestMove && !latestMove.takeBack
      ? latestMove
      : undefined;
  // A risky ask (an action option) shows no one else: no who-line,
  // weigh-ins or take back. It is the asker's own user's call.
  const risky = isRiskyAsk(ask);
  const deciderLine0 =
    decider && !decider.me && ask.role !== "decide" && !risky
      ? `${decider.name} decides${!askCardsV2 && weighing && !ask.closed && !myPick ? "; you can weigh in" : ""}`
      : null;
  // #3801: who named the decider, shown only behind comments.ask_cards_v2 when
  // someone other than the asker's own user was chosen (the server sets
  // chosenBy only then).
  const chosenBy = ask.chosenBy;
  const chosenWho = chosenBy
    ? chosenBy.me
      ? chosenBy.kind === "agent"
        ? `Your ${ownAgentLabel(chosenBy)}`
        : "You"
      : chosenBy.name
    : "";
  const viewerDecides = !!decider?.me || ask.role === "decide";
  const chosenLine =
    askCardsV2 &&
    chosenBy &&
    decider &&
    !risky &&
    (deciderLine0 || viewerDecides)
      ? chosenWho
      : null;
  // #3801/#3869: why the asker named this decider, shown directly beneath the
  // who-decides box only when both chosenLine and a non-empty chosenReason exist.
  const chosenReason =
    chosenLine && typeof ask.chosenReason === "string"
      ? ask.chosenReason.trim() || null
      : null;
  // One who-decides line: the chosen line replaces the plain one (the mock).
  const deciderLine = chosenLine ? null : deciderLine0;
  // Who was asked to weigh in (people, not the decider), shown before anyone picks.
  // Under v2 (or with the chosen line), the viewer is named in the weigh-in span,
  // as in the mock ("You and Priya weigh in"); in legacy mode deciderLine says so.
  const weighers = ask.to
    .filter(
      (p) =>
        p.kind !== "agent" &&
        p.id !== decider?.id &&
        !(weighing && p.me && !chosenLine && !askCardsV2),
    )
    .sort((x, y) => Number(y.me) - Number(x.me));
  const names = weighers.map((p) => (p.me ? "You" : p.name));
  const weighersText =
    names.length <= 1
      ? (names[0] ?? "")
      : names.length <= 3
        ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
        : `${names.slice(0, 2).join(", ")} and ${names.length - 2} others`;
  // Weighing in: everyone's latest view but the decider's own pick (that is the decision).
  const views = (ask.picks ?? []).filter((p) => p.by.id !== decider?.id);
  // Someone asked through their agent, or a pick kept from someone no longer
  // asked, still counts: never "5 of 3 weighed in".
  const people = Math.max(
    ask.to.filter((p) => p.kind !== "agent" && p.id !== decider?.id).length,
    views.length,
  );
  const bars = people >= 4;
  const letters = showLetters(ask.options);
  // the decider's own words are the decision: one green card, the options folded.
  const ownDecided =
    !!ask.answer &&
    optionIdOf(ask.answer) === ownId &&
    !!answerWords &&
    !changing;
  const sendOwn = () => {
    const words = ownText.trim();
    if (!words) return;
    const wasChanging = changing;
    const priorPicked = picked;
    rollbackPickedRef.current = undefined;
    setErr(null);
    onAnswerError?.(null);
    setOwnOpen(false);
    setChanging(false);
    setShowUnpicked(false);
    const seq = ++mutSeqRef.current;
    answer.mutate(
      { thread: thread.id, comment: c.id, ownWords: { text: words } },
      {
        onError: (e) => {
          if (seq !== mutSeqRef.current) return;
          if (priorPicked !== undefined)
            rollbackPickedRef.current = priorPicked;
          if (wasChanging) setChanging(true);
          setOwnOpen(true);
          setErr(e);
        },
        onSuccess: () => {
          if (seq !== mutSeqRef.current) return;
          setOwnOpen(false);
          setChanging(false);
          setShowUnpicked(false);
        },
      },
    );
  };
  const submitOption = (optionId: string) => {
    const priorPicked = picked;
    rollbackPickedRef.current = undefined;
    setErr(null);
    onAnswerError?.(null);
    setRefocus(null);
    setChanging(false);
    setShowUnpicked(false);
    const seq = ++mutSeqRef.current;
    const v = {
      thread: thread.id,
      comment: c.id,
      optionId,
    };
    const failed = (e: unknown) => {
      if (seq !== mutSeqRef.current) return;
      if (priorPicked !== undefined) rollbackPickedRef.current = priorPicked;
      setErr(e);
      // Back to unanswered: focus returns to the option.
      setRefocus(optionId);
    };
    answer.mutate(v, {
      onError: failed,
      onSuccess: () => {
        if (seq !== mutSeqRef.current) return;
        setChanging(false);
        setShowUnpicked(false);
      },
    });
  };
  const sendingPick = isSendingAsk(ask) || answer.isPending;
  const locked = !!pickedOpt && !changing;
  // Amber while it waits for this reader, as asksForMe counts it: a weigh-in
  // waits no longer once the decider has answered (#2503 review).
  const waiting = canAnswer && needsMe(ask);
  const picturedDecision =
    decisionOpt &&
    !ownDecided &&
    !changing &&
    !risky &&
    !ask.confirm &&
    ask.options.some((o) => o.picture);
  const decidedFold =
    !askCardsV2 && ask.closed && decisionOpt && !picturedDecision;
  // #3797 (behind comments.ask_cards_v2): a decided ask stays a card: no summary bar, no "weigh in" prompt, no "Something else" row.
  // A pictured decision (#3804) keeps its own card and footer.
  const decidedCard =
    askCardsV2 &&
    !!decisionOpt &&
    !!ask.answer &&
    !changing &&
    !picturedDecision;
  // The decided footer carries Change and Add to your answer inline for the decider (#3797).
  const inFoot = decidedCard && !risky;
  const v2Bars = askCardsV2 && bars && !risky;
  const showV2OpenFoot =
    askCardsV2 && canAnswer && !locked && !decidedCard && !picturedDecision;
  const showV2WeighedFoot =
    askCardsV2 && weighing && !!myPick && !changing && !ask.answer;
  const passInFoot =
    showV2OpenFoot && !weighing && !!ask.canPass && !risky && !ownDecided;
  const v2DecideBtnCls =
    "inline-flex cursor-pointer items-center justify-center rounded-lg border border-[var(--oa-accent)] bg-[var(--oa-accent)] px-3 py-1.5 text-[13.5px] font-semibold leading-snug text-white transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-50 dark:text-[#0d1220]";
  const v2QuietBtnCls =
    "inline-flex cursor-pointer items-center justify-center rounded-lg border border-[var(--oa-border)] bg-[var(--oa-surface)] px-3 py-1.5 text-[13.5px] font-medium leading-snug text-foreground transition-colors hover:bg-muted disabled:cursor-default disabled:opacity-70";
  const v2LinkCls =
    "inline-flex cursor-pointer items-center border-0 bg-transparent p-0 font-[inherit] text-[13px] font-normal text-[var(--oa-accent-fg)] underline hover:opacity-80 disabled:opacity-50";
  const takeBackControl =
    askCardsV2 && ask.canTakeBack && !risky ? (
      <button
        type="button"
        className={v2LinkCls}
        disabled={takeBack.isPending}
        onClick={() => {
          setErr(null);
          takeBack.mutate(
            { thread: thread.id, comment: c.id },
            { onError: setErr },
          );
        }}
      >
        I'll decide this
      </button>
    ) : null;
  const canWithdraw =
    c.author.me &&
    !ask.closed &&
    !ask.withdrawn &&
    !ask.replacedBy &&
    !ask.answer &&
    !ask.memoryProposal;
  const withdrawControl = canWithdraw ? (
    <WithdrawAskControl
      artifactId={artifactId}
      threadId={thread.id}
      commentId={c.id}
    />
  ) : null;
  const v2TallyNote =
    v2Bars && !decidedCard ? (
      <span data-ask-tally="" className="text-[13px] text-[var(--oa-text-2)]">
        The tally decides nothing.
        {decider
          ? ` ${viewerDecides ? "You pick." : `${decider.name} picks.`}`
          : ""}
      </span>
    ) : null;
  const hasV2OpenFoot =
    showV2OpenFoot &&
    ((risky && !weighing) ||
      (changing && !!(myPick || ask.answer)) ||
      passInFoot ||
      !!takeBackControl ||
      !!withdrawControl ||
      !!v2TallyNote);
  const allWeighersPicked =
    weighers.length > 0 &&
    weighers.every((w) => views.some((v) => v.by.id === w.id));
  // A team ask keeps its options, weigh-ins inside, above the green box (the mock's Try it); a personal ask folds them.
  const teamOwn =
    askCardsV2 &&
    ownDecided &&
    !risky &&
    (ask.to.filter((p) => p.kind !== "agent").length > 1 ||
      (!!decider && people > 0));
  const askerAgentName =
    c.author.kind === "agent"
      ? c.author.me
        ? `Your ${ownAgentLabel(c.author)}`
        : (c.author.name ?? "").trim()
      : "";
  const ownBox =
    ownDecided && ask.answer ? (
      <div
        data-own-decided=""
        className={
          askCardsV2
            ? "flex flex-col gap-0.5 rounded-[9px] border border-[var(--oa-success-fg)] bg-[var(--oa-success-soft)] px-[11px] py-[9px] text-[14px]"
            : `flex flex-col gap-0.5 rounded-md bg-[var(--oa-success-soft)] p-2 ring-2 ring-[var(--oa-success-fg)] ${TXT}`
        }
      >
        {askCardsV2 ? (
          <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span
              data-own-words-text=""
              className="font-semibold whitespace-pre-wrap [overflow-wrap:anywhere]"
            >
              {answerWords}
            </span>
            <DecidedTag by={actor(ask.answer.by, "You")} />
          </span>
        ) : (
          <>
            <span
              data-own-words-text=""
              className="font-semibold whitespace-pre-wrap [overflow-wrap:anywhere]"
            >
              {answerWords}
            </span>
            <span className="font-medium text-[var(--oa-success-fg)]">
              ✓ {actor(ask.answer.by, "You")} decided
            </span>
          </>
        )}
        <span className={MUTED}>
          {startingOption
            ? `Started from: ${startingOption.label}`
            : ask.answer.by.me
              ? "Your own words, not one of the options."
              : `${ask.answer.by.name}'s own words, not one of the options.`}
        </span>
      </div>
    ) : null;
  // Weigh-ins in own words keep their author and quote beside the written decision (#3796 review).
  const ownWeighIns = ownDecided ? (
    <OptionWeighIns
      views={views.filter((p) => optionIdOf(p) === ownId && textOf(p))}
      decided
    />
  ) : null;
  const addBlock =
    ask.canAddToAnswer &&
    ask.answer &&
    locked &&
    remaining > 0 &&
    (addendum && addendum.at === ask.answer.at ? (
      <form
        className="flex flex-col gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = addendum.text.trim();
          if (!trimmed || answer.isPending) return;
          const saved = addendum;
          const seq = ++mutSeqRef.current;
          setErr(null);
          onAnswerError?.(null);
          setAddendum(null);
          answer.mutate(
            {
              thread: thread.id,
              comment: c.id,
              addToAnswer: saved.at,
              ownWords: { text: trimmed },
            },
            {
              onError: (errVal) => {
                if (seq !== mutSeqRef.current) return;
                setAddendum(saved);
                setErr(errVal);
              },
              onSuccess: () => {
                if (seq !== mutSeqRef.current) return;
                setAddendum(null);
              },
            },
          );
        }}
      >
        <textarea
          // biome-ignore lint/a11y/noAutofocus: the decider opened the field
          autoFocus
          aria-label="Add to your answer"
          rows={3}
          className={`w-full rounded-md border border-border bg-background px-2 py-1 ${TXT}`}
          maxLength={remaining}
          value={addendum.text}
          disabled={answer.isPending}
          onChange={(e) => setAddendum({ ...addendum, text: e.target.value })}
        />
        <div className="flex gap-2">
          <Button
            size="xs"
            type="submit"
            disabled={!addendum.text.trim() || answer.isPending}
          >
            Add to my answer
          </Button>
          <Button
            size="xs"
            variant="link"
            type="button"
            disabled={answer.isPending}
            onClick={() => setAddendum(null)}
          >
            Cancel
          </Button>
        </div>
      </form>
    ) : (
      <Button
        size="xs"
        variant="link"
        className={
          askCardsV2
            ? "h-auto w-fit p-0 text-[length:var(--oa-text-xs)] font-normal text-[var(--oa-accent-fg)] underline hover:opacity-80"
            : "h-auto w-fit p-0"
        }
        disabled={isSendingAnswer(ask.answer)}
        onClick={() => setAddendum({ at: ask.answer?.at ?? "", text: "" })}
      >
        Add to your answer
      </Button>
    ));
  // #3804: in an ask with pictures, every option is a box (the mock's "po" row).
  const optBox = !ask.confirm && !risky && ask.options.some((o) => o.picture);
  // The "Not picked" line names the asked options; the own-words row is an affordance, not one of them.
  const notPicked = options.flatMap((o) =>
    o.id === decisionOpt?.id || o.id === ownId
      ? []
      : [`${letters ? `${letter(options.indexOf(o))} ` : ""}${o.label}`],
  );
  const line = decidedFold && (
    <>
      <button
        type="button"
        data-ask-decided=""
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-[var(--oa-success-soft)] px-2 py-1 text-left font-medium text-[var(--oa-success-fg)] ${TXT}`}
      >
        <span className="min-w-0 flex-1 break-words">
          {!open &&
            (ask.question.trimEnd().endsWith("?")
              ? `${ask.question} `
              : `${ask.question}: `)}
          {answerWords
            ? `"${answerWords}"`
            : `${letters && decisionIdx < ask.options.length ? `${letter(decisionIdx)}, ` : ""}${decisionOpt.label}`}{" "}
          · {ask.answer ? actor(ask.answer.by, "you") : ""},{" "}
          {versionDate(ask.answer?.at ?? "")}
        </span>
        <span className="shrink-0 font-semibold">
          {open ? "Hide" : "Show"}{" "}
          <span aria-hidden="true">{open ? "▴" : "▾"}</span>
        </span>
      </button>
      {reply && (
        <Button
          size="xs"
          variant="link"
          className="h-auto self-start p-0"
          onClick={reply}
        >
          Reply to ask for a change
        </Button>
      )}
    </>
  );
  return (
    <div className="flex flex-col gap-1">
      {line}
      {(!decidedFold || open) && (
        <div
          // Amber only while it needs this reader: an ask for you with no pick yet.
          className={`flex flex-col gap-2 rounded-md ${
            !boxed
              ? ""
              : waiting
                ? "p-2 ring-1 ring-[var(--oa-warning)]"
                : "p-2 ring-1 ring-border"
          }`}
          data-ask=""
          data-needs-you={waiting ? "" : undefined}
        >
          {from && <AskHeader c={c} />}
          <div id={qid} className={`${TXT} font-semibold break-words`}>
            <Markdown body={ask.question} />
          </div>
          {body && <AskContext c={c} body={body} />}
          {passed && decider && !risky && (
            <div className="pass-who" data-ask-decider="">
              <span>
                <PassFace person={decider} small />
                <strong className="truncate" title={decider.name}>
                  {decider.name}
                </strong>{" "}
                decides
              </span>
              <span>
                <PassFace person={passed.from} small />
                <span className="truncate" title={passed.from.name}>
                  {passed.from.name}
                </span>{" "}
                can weigh in
              </span>
            </div>
          )}
          {!passed &&
            decider &&
            !risky &&
            (askCardsV2
              ? !!chosenLine || !decidedCard
              : !!(deciderLine || chosenLine || weighers.length > 0)) && (
              <div
                data-ask-decider=""
                className={
                  askCardsV2
                    ? `flex flex-wrap items-center gap-x-[10px] gap-y-[6px] rounded-lg bg-[var(--oa-chrome)] px-[9px] py-[7px] ${TXT} text-[var(--oa-text-2)]`
                    : `flex flex-col gap-1 rounded-md bg-muted px-2 py-1.5 ${TXT}`
                }
              >
                {askCardsV2
                  ? !chosenLine && (
                      <span className="inline-flex items-center gap-[5px]">
                        <FaceStack
                          faces={[
                            {
                              key: decider.id ?? decider.name,
                              round: decider.kind !== "agent",
                              el: <AuthorFace a={decider} small />,
                            },
                          ]}
                        />
                        <span>
                          <b className="font-semibold text-foreground">
                            {viewerDecides ? "You" : decider.name}
                          </b>{" "}
                          {viewerDecides ? "decide" : "decides"}
                        </span>
                      </span>
                    )
                  : deciderLine && (
                      <span className="flex flex-wrap items-center gap-1.5">
                        <FaceStack
                          faces={[
                            {
                              key: decider.id ?? decider.name,
                              round: decider.kind !== "agent",
                              el: <AuthorFace a={decider} small />,
                            },
                          ]}
                        />
                        <span className="font-medium text-foreground">
                          {deciderLine}
                        </span>
                      </span>
                    )}
                {chosenLine && decider && (
                  <span
                    data-ask-chosen=""
                    className="flex items-center gap-1.5"
                  >
                    <FaceStack
                      faces={[
                        {
                          key: `chosen-${decider.id ?? decider.name}`,
                          round: decider.kind !== "agent",
                          el: <AuthorFace a={decider} small />,
                        },
                      ]}
                    />
                    <span className="min-w-0">
                      {chosenLine} asked{"\u00a0"}
                      {viewerDecides ? (
                        <b className="font-semibold text-foreground">you</b>
                      ) : (
                        <b className="font-semibold text-foreground">
                          {decider.name}
                        </b>
                      )}
                      {"\u00a0"}to decide
                    </span>
                  </span>
                )}
                {v2Bars && !decidedCard ? (
                  <span data-ask-bars-count="">
                    {views.length} of {people} weighed in
                  </span>
                ) : (
                  weighers.length > 0 &&
                  !(askCardsV2 && decidedCard) && (
                    <span
                      data-ask-weighers=""
                      className={`inline-flex flex-wrap items-center gap-[5px] ${MUTED}`}
                    >
                      <FaceStack
                        faces={weighers.map((p, i) => ({
                          key: `${p.id ?? p.name}-${i}`,
                          round: true,
                          el: <AuthorFace a={p} small />,
                        }))}
                      />
                      <span>
                        {weighersText}{" "}
                        {askCardsV2 && allWeighersPicked
                          ? "weighed"
                          : names.length === 1 && !weighers[0]?.me
                            ? "weighs"
                            : "weigh"}{" "}
                        in
                      </span>
                    </span>
                  )
                )}
              </div>
            )}
          {chosenReason && (
            <p
              data-ask-chosen-reason=""
              className={`m-0 ${askCardsV2 ? "-mt-1" : ""} ${TXT} ${MUTED} break-words`}
            >
              {chosenReason}
            </p>
          )}
          {!askCardsV2 && ask.canTakeBack && !risky && (
            <p className={TXT}>
              <Button
                size="xs"
                variant="link"
                className="h-auto p-0 font-normal text-primary underline"
                disabled={takeBack.isPending}
                onClick={() => {
                  setErr(null);
                  takeBack.mutate(
                    { thread: thread.id, comment: c.id },
                    { onError: setErr },
                  );
                }}
              >
                I'll decide this
              </Button>
            </p>
          )}
          {bars && !risky && !v2Bars && (
            <p data-ask-tally="" className={`${TXT} ${MUTED}`}>
              {views.length} of {people} weighed in. The tally decides nothing.
            </p>
          )}
          {!teamOwn && ownBox}
          {!teamOwn && ownWeighIns}
          <Fold on={ownDecided && !teamOwn} n={ask.options.length}>
            <ul
              ref={opts}
              aria-labelledby={qid}
              aria-busy={sendingPick || undefined}
              data-sending={sendingPick ? "" : undefined}
              className={`m-0 flex list-none flex-col p-0 ${optBox ? "gap-[7px]" : askCardsV2 ? "gap-1.5" : "gap-1"}`}
            >
              {options.map((o, i) => {
                if (
                  picturedDecision &&
                  !showUnpicked &&
                  o.id !== decisionOpt.id
                )
                  return null;
                const isOwn = o.id === ownId;
                // The green box above is the written decision; the fold lists only the original options.
                if (isOwn && ownDecided) return null;
                // Not offered here (#3796), but weigh-ins in own words keep their author rows (#3794).
                if (isOwn && !offerOwn && textOf(ask.answer) === undefined) {
                  const typed = views.filter(
                    (p) => optionIdOf(p) === o.id && textOf(p),
                  );
                  return typed.length === 0 ? null : (
                    <li key={o.id}>
                      <OptionWeighIns views={typed} decided={!!ask.answer} />
                    </li>
                  );
                }
                // A decided card draws no greyed "Something else" row (#3797).
                if (isOwn && decidedCard) return null;
                const rec = ask.recommended?.optionId === o.id;
                const why =
                  rec && !decidedCard
                    ? ask.recommended?.why?.trim() || undefined
                    : undefined;
                const whyId = why ? `${qid}-why` : undefined;
                const sel = picked === o.id;
                const isSelected = askCardsV2
                  ? isOwn
                    ? ownOpen
                    : locked && sel
                  : sel;
                // The decision keeps full strength in green; only unpicked options fade.
                const isDecision = optionIdOf(ask.answer) === o.id;
                // The pick's tag already says who decided: no "weighed in" beside it,
                // in the faces and names (OptionWeighIns) or in OptionViews.
                const isOwnDecisionPick = (
                  p: NonNullable<AskT["picks"]>[number],
                ) =>
                  !!(
                    optBox &&
                    isDecision &&
                    ask.answer?.by.me &&
                    (p.by.id ?? p.by.name) ===
                      (ask.answer.by.id ?? ask.answer.by.name)
                  );
                const optViews = views.filter(
                  (p) => optionIdOf(p) === o.id && !isOwnDecisionPick(p),
                );
                const handleOptionClick = () => {
                  // "Something else" opens its box; its submit button records it.
                  if (isOwn) {
                    if (!ownOpen) {
                      if (ownText === "" && sel && answerWords)
                        setOwnText(answerWords);
                    }
                    setOwnOpen((v) => !v);
                    return;
                  }
                  if (askCardsV2) setOwnOpen(false);
                  submitOption(o.id);
                };
                const optionDisabled = askCardsV2
                  ? !canAnswer || locked
                  : !canAnswer ||
                    // Own words can be sent again once Change reopens the options.
                    (isOwn ? locked : sel || (locked && !sel));

                // #3800 (behind comments.ask_cards_v2): 4+ people ask renders bar rows
                // with faces under each bar, replacing full option buttons.
                if (v2Bars && !isOwn) {
                  const pct = views.length
                    ? (optViews.length / views.length) * 100
                    : 0;
                  const barTone = isDecision
                    ? "border-[var(--oa-success-fg)] bg-[var(--oa-success-soft)]"
                    : isSelected
                      ? "border-[var(--oa-accent)] bg-[var(--oa-surface)] shadow-[inset_0_0_0_1px_var(--oa-accent)]"
                      : "border-transparent bg-transparent hover:bg-[var(--oa-chrome)]/40";
                  const barContent = (
                    <>
                      <span className="flex w-full items-baseline justify-between gap-2">
                        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 [overflow-wrap:anywhere]">
                          {letters && (
                            <span
                              data-option-key=""
                              className="shrink-0 rounded bg-[var(--oa-accent-soft)] px-1.5 py-px font-mono text-[length:var(--oa-text-xs)] font-semibold text-[var(--oa-accent-fg)]"
                            >
                              {letter(i)}
                            </span>
                          )}
                          <b className="font-semibold text-foreground">
                            {o.label}
                          </b>
                          {optBox && isDecision && ask.answer?.by.me ? (
                            <span
                              data-option-pick=""
                              className="shrink-0 text-[11.5px] font-semibold text-[var(--oa-accent-fg)]"
                            >
                              ✓ Your pick
                            </span>
                          ) : (
                            !risky &&
                            ask.answer &&
                            optionIdOf(ask.answer) === o.id && (
                              <DecidedTag by={actor(ask.answer.by, "You")} />
                            )
                          )}
                          {rec && !decidedCard && (
                            <span className="shrink-0 rounded-full bg-[var(--oa-success-soft)] px-1.5 py-px font-mono text-[11px] font-medium text-[var(--oa-success-fg)]">
                              Recommended
                            </span>
                          )}
                        </span>
                        <span
                          data-option-count=""
                          className="shrink-0 font-normal text-[var(--oa-text-2)]"
                        >
                          {optViews.length}
                        </span>
                      </span>
                      {o.detail && !decidedCard && (
                        <span
                          className={`mt-0.5 block text-[13px] font-normal ${MUTED}`}
                        >
                          <MarkdownInline body={o.detail} links={false} />
                        </span>
                      )}
                      {why && (
                        <span
                          id={whyId}
                          aria-hidden="true"
                          className={`mt-0.5 block text-[13px] font-normal ${MUTED}`}
                        >
                          Why: {why}
                        </span>
                      )}
                      <span
                        data-option-bar=""
                        className="mt-1 block h-1.5 w-full overflow-hidden rounded-[3px] bg-[var(--oa-chrome)]"
                      >
                        <span
                          aria-hidden="true"
                          data-option-meter=""
                          className="block h-full rounded-[3px] bg-[var(--oa-accent)]"
                          style={{ width: `${pct}%` }}
                        />
                      </span>
                      {optViews.length > 0 && (
                        <span
                          data-option-faces=""
                          className="mt-1.5 flex flex-wrap items-center gap-1"
                        >
                          <span className="sr-only">
                            Picked by{" "}
                            {optViews
                              .map(
                                (p) =>
                                  `${p.by.name}${p.guest ? " (guest)" : ""}`,
                              )
                              .join(", ")}
                          </span>
                          {optViews.map((p, idx) => (
                            <OptionFace
                              // biome-ignore lint/suspicious/noArrayIndexKey: two guests can share a name and have no id
                              key={`${p.by.id ?? p.by.name}-${idx}`}
                              a={p.by}
                              guest={!!p.guest}
                            />
                          ))}
                        </span>
                      )}
                    </>
                  );
                  const barPicture = !ask.confirm && !risky ? o.picture : null;
                  return (
                    <li key={o.id}>
                      {barPicture ? (
                        <div
                          data-option-box=""
                          className={`relative flex items-start gap-2.5 rounded-[9px] border px-2 py-1.5 transition-colors ${barTone}`}
                        >
                          <OptionPicture
                            artifactId={artifactId}
                            pictureId={barPicture.pictureId}
                            description={o.detail || o.label}
                            who={{
                              name: c.author.name,
                              when: versionDate(c.createdAt),
                            }}
                          />
                          <button
                            type="button"
                            data-option={o.id}
                            data-option-barrow=""
                            aria-describedby={whyId}
                            aria-pressed={isSelected}
                            disabled={optionDisabled}
                            onClick={handleOptionClick}
                            className="static block min-w-0 flex-1 cursor-pointer border-0 bg-transparent p-0 text-left text-[14px] before:absolute before:inset-0 before:rounded-[9px] before:content-[''] disabled:cursor-default"
                          >
                            {barContent}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          data-option={o.id}
                          data-option-barrow=""
                          aria-describedby={whyId}
                          aria-pressed={isSelected}
                          disabled={optionDisabled}
                          onClick={handleOptionClick}
                          className={`block w-full cursor-pointer rounded-[9px] border px-2 py-1.5 text-left text-[14px] transition-colors disabled:cursor-default ${barTone}`}
                        >
                          {barContent}
                        </button>
                      )}
                    </li>
                  );
                }

                // #3803 + #3795 (behind comments.ask_cards_v2): "Something else…" is a
                // clean plain row when closed, and an active `.opt.sel` box with the
                // textarea and "Decide: my own answer" submit button inside when open.
                if (askCardsV2 && isOwn) {
                  return (
                    <li key={o.id}>
                      {ownOpen && canAnswer && !locked ? (
                        <div
                          data-own-words-box=""
                          data-option-box={optBox ? "" : undefined}
                          className="rounded-[9px] border border-[var(--oa-accent)] bg-[var(--oa-surface)] px-[11px] py-[9px] shadow-[inset_0_0_0_1px_var(--oa-accent)]"
                        >
                          <button
                            type="button"
                            data-option={o.id}
                            data-own-words=""
                            aria-pressed={true}
                            aria-expanded={true}
                            disabled={optionDisabled}
                            onClick={handleOptionClick}
                            className="block w-full cursor-pointer border-0 bg-transparent p-0 text-left text-[14px] font-semibold text-foreground"
                          >
                            {o.label}…
                          </button>
                          <textarea
                            // biome-ignore lint/a11y/noAutofocus: the box opens on the person's own click
                            autoFocus
                            aria-label={OWN_PLACEHOLDER}
                            placeholder={OWN_PLACEHOLDER}
                            maxLength={OWN_WORDS_MAX}
                            rows={3}
                            value={ownText}
                            disabled={answer.isPending}
                            onChange={(e) => setOwnText(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                e.preventDefault();
                                e.stopPropagation();
                                setOwnOpen(false);
                                setRefocus(o.id);
                              } else if (
                                e.key === "Enter" &&
                                (e.metaKey || e.ctrlKey)
                              ) {
                                e.preventDefault();
                                sendOwn();
                              }
                            }}
                            className="mt-1.5 block w-full resize-y rounded-lg border border-[var(--oa-border)] bg-[var(--oa-surface)] px-[9px] py-[7px] text-[14px] text-foreground"
                          />
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              data-ask-confirm=""
                              disabled={!ownText.trim() || answer.isPending}
                              onClick={sendOwn}
                              className={v2DecideBtnCls}
                            >
                              Decide: my own answer
                            </button>
                            {ownText.length >= OWN_WORDS_COUNT_FROM && (
                              <span
                                data-own-words-count=""
                                className={`${TXT} ${MUTED}`}
                              >
                                {ownText.length} / {OWN_WORDS_MAX}
                              </span>
                            )}
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          data-option={o.id}
                          data-option-box={optBox ? "" : undefined}
                          data-own-words=""
                          aria-pressed={false}
                          aria-expanded={false}
                          disabled={optionDisabled}
                          onClick={handleOptionClick}
                          className="block w-full cursor-pointer rounded-[9px] border border-[var(--oa-border)] bg-[var(--oa-surface)] px-[11px] py-[9px] text-left text-[14px] font-normal text-muted-foreground transition-colors hover:border-[var(--oa-text-2)] hover:text-foreground disabled:cursor-default disabled:opacity-60"
                        >
                          {o.label}…
                        </button>
                      )}
                    </li>
                  );
                }

                return (
                  <li key={o.id}>
                    <div
                      data-option-box={optBox ? "" : undefined}
                      className={
                        optBox
                          ? `relative flex items-start gap-2.5 rounded-[9px] border p-2 ${
                              isDecision || isSelected
                                ? "border-[var(--oa-accent)] bg-[var(--oa-accent-soft)]"
                                : "border-[var(--oa-border)]"
                            }${o.picture ? "" : " items-center px-[11px] py-[9px]"}`
                          : undefined
                      }
                    >
                      {o.picture && !ask.confirm && !risky && (
                        <OptionPicture
                          artifactId={artifactId}
                          pictureId={o.picture.pictureId}
                          description={o.detail || o.label}
                          who={{
                            name: c.author.name,
                            when: versionDate(c.createdAt),
                          }}
                        />
                      )}
                      <Button
                        variant={optBox ? "ghost" : "outline"}
                        size="sm"
                        className={
                          optBox
                            ? `static h-auto min-h-0 min-w-0 flex-1 items-start justify-start gap-2 p-0 text-left whitespace-normal before:absolute before:inset-0 before:rounded-[9px] before:content-[''] hover:bg-transparent dark:hover:bg-transparent ${
                                isDecision || isSelected
                                  ? "disabled:opacity-100"
                                  : ""
                              }`
                            : askCardsV2
                              ? `h-auto min-h-10 w-full items-start justify-start gap-2 rounded-[9px] px-[11px] py-[9px] text-left text-[14px] whitespace-normal ${
                                  isDecision
                                    ? "border-[var(--oa-success-fg)] bg-[var(--oa-success-soft)] hover:bg-[var(--oa-success-soft)] dark:bg-[var(--oa-success-soft)] dark:hover:bg-[var(--oa-success-soft)] disabled:opacity-100"
                                    : isSelected
                                      ? "border-[var(--oa-accent)] bg-[var(--oa-surface)] dark:bg-[var(--oa-surface)] shadow-[inset_0_0_0_1px_var(--oa-accent)] disabled:opacity-100"
                                      : "border-[var(--oa-border)] bg-[var(--oa-surface)] dark:bg-[var(--oa-surface)] disabled:opacity-100"
                                }`
                              : `h-auto min-h-10 w-full items-center justify-start gap-2 py-1 text-left whitespace-normal ${
                                  !sel && !isDecision
                                    ? "disabled:opacity-100"
                                    : isDecision
                                      ? "bg-[var(--oa-success-soft)] ring-2 ring-[var(--oa-success-fg)] disabled:opacity-100"
                                      : sel
                                        ? "bg-[var(--oa-accent-soft)] ring-2 ring-[var(--oa-accent)] disabled:opacity-100"
                                        : ""
                                }`
                        }
                        disabled={optionDisabled}
                        aria-describedby={whyId}
                        aria-pressed={isSelected}
                        aria-expanded={isOwn ? ownOpen : undefined}
                        data-option={o.id}
                        data-own-words={isOwn ? "" : undefined}
                        onClick={handleOptionClick}
                      >
                        {!isOwn && !optBox && (
                          <span
                            data-option-key=""
                            className="mt-0.5 shrink-0 rounded bg-[var(--oa-accent-soft)] px-1.5 font-mono text-[length:var(--oa-text-xs)] font-semibold"
                          >
                            {letter(i)}
                          </span>
                        )}
                        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                          <span
                            className={`flex flex-wrap items-center gap-y-0.5 ${optBox ? "gap-x-[7px] text-[14.5px]" : "gap-x-2"}`}
                          >
                            {!isOwn && optBox && (
                              <span
                                data-option-key=""
                                className="shrink-0 rounded bg-[var(--oa-accent-soft)] px-1.5 py-px font-mono text-[11.5px] leading-normal font-semibold text-[var(--oa-accent-fg)]"
                              >
                                {letter(i)}
                              </span>
                            )}
                            <b>{isOwn ? `${o.label}…` : o.label}</b>
                            {optBox && isDecision && ask.answer?.by.me ? (
                              <span
                                data-option-pick=""
                                className="shrink-0 text-[11.5px] font-semibold text-[var(--oa-accent-fg)]"
                              >
                                ✓ Your pick
                              </span>
                            ) : (
                              !risky &&
                              ask.answer &&
                              optionIdOf(ask.answer) === o.id && (
                                <DecidedTag by={actor(ask.answer.by, "You")} />
                              )
                            )}
                            {rec && !decidedCard && (
                              <span
                                className={`shrink-0 ${
                                  askCardsV2
                                    ? "rounded-full bg-[var(--oa-success-soft)] px-1.5 py-px font-mono text-[11px] font-medium text-[var(--oa-success-fg)]"
                                    : `rounded bg-[var(--oa-success-soft)] px-1.5 ${TXT} font-semibold text-[var(--oa-success-fg)]`
                                }`}
                              >
                                Recommended
                              </span>
                            )}
                          </span>
                          {o.detail && !decidedCard && (
                            <span
                              className={`block font-normal ${MUTED} ${optBox ? "text-[13.5px]" : askCardsV2 ? "mt-px text-[13px]" : ""}`}
                            >
                              <MarkdownInline body={o.detail} links={false} />
                            </span>
                          )}
                          {why && (
                            <span
                              id={whyId}
                              aria-hidden="true"
                              className={`mt-1 block font-normal ${MUTED} ${askCardsV2 ? "text-[13px]" : ""}`}
                            >
                              Why: {why}
                            </span>
                          )}
                          {!bars && (
                            <OptionWeighIns
                              views={optViews}
                              decided={!!ask.answer}
                            />
                          )}
                        </span>
                      </Button>
                    </div>
                    {!askCardsV2 && isOwn && ownOpen && canAnswer && (
                      <form
                        data-own-words-box=""
                        className="mt-1 flex flex-col gap-1 px-2"
                        onSubmit={(e) => {
                          e.preventDefault();
                          sendOwn();
                        }}
                      >
                        <textarea
                          // biome-ignore lint/a11y/noAutofocus: the box opens on the person's own click
                          autoFocus
                          aria-label={OWN_PLACEHOLDER}
                          placeholder={OWN_PLACEHOLDER}
                          maxLength={OWN_WORDS_MAX}
                          rows={3}
                          value={ownText}
                          disabled={answer.isPending}
                          onChange={(e) => setOwnText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.preventDefault();
                              e.stopPropagation();
                              setOwnOpen(false);
                              setRefocus(o.id);
                            }
                          }}
                          className={`w-full resize-y rounded-md border border-border bg-background px-2 py-1 ${TXT}`}
                        />
                        <span className="flex items-center gap-2">
                          <Button
                            type="submit"
                            size="xs"
                            disabled={!ownText.trim() || answer.isPending}
                          >
                            Send
                          </Button>
                          {ownText.length >= OWN_WORDS_COUNT_FROM && (
                            <span
                              data-own-words-count=""
                              className={`${TXT} ${MUTED}`}
                            >
                              {ownText.length} / {OWN_WORDS_MAX}
                            </span>
                          )}
                        </span>
                      </form>
                    )}
                    {!v2Bars &&
                      (!isOwn ||
                        views.some((p) => optionIdOf(p) === o.id) ||
                        (!askCardsV2 && optionIdOf(ask.answer) === o.id)) && (
                        <OptionViews
                          views={optViews}
                          total={views.length}
                          bars={bars}
                          showFaces={askCardsV2}
                        />
                      )}
                  </li>
                );
              })}
            </ul>
          </Fold>
          {teamOwn && ownBox}
          {teamOwn && ownWeighIns}
          {picturedDecision && (
            <p
              data-ask-not-picked=""
              className="m-0 mt-0.5 text-[12.5px] text-muted-foreground"
            >
              Not picked: {notPicked.join(" · ")}{" "}
              {!showUnpicked && (
                <button
                  type="button"
                  aria-label="Show other options"
                  className="inline cursor-pointer border-0 bg-transparent p-0 text-inherit underline"
                  onClick={() => setShowUnpicked(true)}
                >
                  Show
                </button>
              )}
            </p>
          )}
          {hasV2OpenFoot && (
            <div
              data-ask-foot=""
              className="mt-1 flex flex-wrap items-center gap-2 text-[13px] text-[var(--oa-text-2)]"
            >
              {risky && !weighing && (
                <span>Only you can approve this for your agent.</span>
              )}
              {changing && (myPick || ask.answer) && (
                <button
                  type="button"
                  onClick={() => {
                    setChanging(false);
                    setOwnOpen(false);
                  }}
                  className={v2QuietBtnCls}
                >
                  Cancel
                </button>
              )}
              {passInFoot && (
                <PassAsk
                  key={ask.handoffs?.length ?? 0}
                  artifactId={artifactId}
                  threadId={thread.id}
                  commentId={c.id}
                  ask={ask}
                />
              )}
              {takeBackControl}
              {withdrawControl}
              {v2TallyNote}
            </div>
          )}
          {askCardsV2 &&
            !hasV2OpenFoot &&
            !showV2WeighedFoot &&
            (takeBackControl || withdrawControl || v2TallyNote) && (
              <div
                data-ask-foot=""
                className="mt-1 flex flex-wrap items-center gap-2 text-[13px] text-[var(--oa-text-2)]"
              >
                {v2TallyNote}
                {takeBackControl}
                {withdrawControl}
              </div>
            )}
          {decidedCard && ask.answer && !risky && (
            <div className="mt-1 flex flex-col gap-1.5">
              {addendum && addendum.at === ask.answer.at ? (
                addBlock
              ) : (
                <div
                  data-ask-decided-links=""
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-[var(--oa-text-2)]"
                >
                  <span data-ask-decided-foot="">
                    Decided {clockTime(ask.answer.at)}.
                    {ask.answerDelivery?.state === "delivered" && askerAgentName
                      ? ownDecided
                        ? ` ${askerAgentName} was told and reads the text.`
                        : ` ${askerAgentName} was told.`
                      : ""}
                  </span>
                  {inFoot && canAnswer && locked && !weighing && (
                    <Button
                      size="xs"
                      variant="link"
                      className="h-auto w-fit p-0 text-[13px] font-normal text-[var(--oa-accent-fg)] underline hover:opacity-80"
                      onClick={() => setChanging(true)}
                    >
                      Change
                    </Button>
                  )}
                  {inFoot && addBlock}
                </div>
              )}
            </div>
          )}
          {ask.canPass &&
            !risky &&
            !passInFoot &&
            !(askCardsV2 && ownDecided) && (
              <PassAsk
                key={ask.handoffs?.length ?? 0}
                artifactId={artifactId}
                threadId={thread.id}
                commentId={c.id}
                ask={ask}
              />
            )}
          {weighing &&
            myPick &&
            (!askCardsV2 || (!ask.answer && !changing)) &&
            (askCardsV2 ? (
              <div
                className="mt-1 flex flex-wrap items-center gap-2 text-[13px] text-[var(--oa-text-2)]"
                data-ask-answer=""
              >
                <span>
                  Your view is in.{decider ? ` ${decider.name} decides.` : ""}
                  {outsider
                    ? " As a guest you weigh in; you don't decide."
                    : ""}
                </span>
                {canAnswer && locked && (
                  <Button
                    size="xs"
                    variant="link"
                    className="h-auto p-0 text-[length:inherit] font-normal text-[var(--oa-accent-fg)] underline"
                    onClick={() => setChanging(true)}
                  >
                    Change
                  </Button>
                )}
                {takeBackControl}
                {withdrawControl}
                {v2TallyNote}
              </div>
            ) : (
              <p className={TXT} data-ask-answer="">
                Your view is in.
                {canAnswer && locked && (
                  <>
                    {" · "}
                    <Button
                      size="xs"
                      variant="link"
                      className="h-auto p-0"
                      onClick={() => setChanging(true)}
                    >
                      Change
                    </Button>
                  </>
                )}
              </p>
            ))}
          {!weighing && ask.answer && pickedOpt && (
            <>
              {picturedDecision && canAnswer && locked ? (
                <Button
                  variant="outline"
                  size="sm"
                  data-ask-answer=""
                  className="h-auto self-start rounded-lg px-3 py-1.5 text-[13.5px] font-medium"
                  onClick={() => setChanging(true)}
                >
                  Change my answer
                </Button>
              ) : !inFoot &&
                !(askCardsV2 && ownDecided && !ask.answer.by.me) ? (
                <p className={`${TXT} font-medium`} data-ask-answer="">
                  {answerWords && optionIdOf(ask.answer) === ownId
                    ? ask.answer.by.me
                      ? "You answered in your own words"
                      : `${actor(ask.answer.by, "You")} answered in their own words`
                    : `${actor(ask.answer.by, "You")} ${ask.decider && !risky ? "decided" : "picked"} ${letters && pickedIdx < ask.options.length ? letter(pickedIdx) : pickedOpt.label}`}{" "}
                  · {versionDate(ask.answer.at)}
                  {ask.closed ? " · closed" : ""}
                  {canAnswer && locked && (
                    <>
                      {" · "}
                      <Button
                        size="xs"
                        variant="link"
                        className={
                          askCardsV2
                            ? "h-auto p-0 font-normal text-[var(--oa-accent-fg)] underline hover:opacity-80"
                            : "h-auto p-0"
                        }
                        onClick={() => setChanging(true)}
                      >
                        Change
                      </Button>
                    </>
                  )}
                </p>
              ) : null}
              {ask.answer.verified === "passkey" && (
                <span
                  data-ask-verified=""
                  className={`inline-flex w-fit items-center gap-1 rounded bg-[var(--oa-success-soft)] px-1.5 ${TXT} font-semibold text-[var(--oa-success-fg)]`}
                >
                  <ShieldCheck aria-hidden="true" className="size-3" />
                  Verified with passkey
                </span>
              )}
            </>
          )}
          {!inFoot && addBlock}
          {asked.length > 0 && (
            <p
              data-ask-to=""
              className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${TXT} ${MUTED}`}
            >
              To
              {asked.map((a, i) => (
                <span
                  key={a.id ?? `${a.name}-${i}`}
                  className="inline-flex items-center gap-1"
                >
                  <PartyFace p={a} />
                  {a.name}
                </span>
              ))}
            </p>
          )}
          {!mine && !ask.closed && !ask.role && (
            <p className={`${TXT} ${MUTED}`}>
              Only the people asked can answer.
            </p>
          )}
          {err != null && (
            <p role="alert" className={`${TXT} text-destructive`}>
              {answerError(err, errCtx)}
            </p>
          )}
          <div className="flex gap-2">
            {next && canAnswer && (
              <Button size="xs" variant="outline" onClick={next}>
                Next ask ↓
              </Button>
            )}
          </div>
        </div>
      )}
      {ask.handoffs?.map((move) => (
        <div
          className="pass-history"
          key={`${move.from.id ?? move.from.name}:${move.to.id ?? move.to.name}:${move.at}`}
        >
          <div className="pass-event">
            <PassFace person={move.takeBack ? move.to : move.from} small />
            <span>
              {move.takeBack
                ? `${move.to.name} took the decision back`
                : `${move.from.name} passed this to ${move.to.name}`}{" "}
              ·{" "}
              <time dateTime={move.at} title={exactDate(move.at)}>
                {clockTime(move.at)}
              </time>
            </span>
          </div>
          {move.reason && <p>{move.reason}</p>}
        </div>
      ))}
    </div>
  );
}

/** The active `@`-mention token before the caret (`start` is the `@` offset), or null when none is being typed. */
export function mentionToken(
  before: string,
): { query: string; start: number } | null {
  // A trailing "-" or "." is punctuation after the name ("@Bob-"), not part of it.
  // Also allow an email address after "@" ("@pablo.reyes@mit.edu") without swallowing prior "@Name " tokens.
  const m = /(?:^|\s)@((?:[\w.+-]+@[\w.-]+|[\w .-]{0,40}?))[.-]*$/.exec(before);
  if (!m) return null;
  const query = m[1] ?? "";
  if (query.length > 40) return null;
  const start = m.index + (m[0].startsWith("@") ? 0 : 1);
  return { query, start };
}

/** The @ picker's matches for the text before the caret, or null when no mention is being typed. */
export function mentionQuery(before: string): string | null {
  return mentionToken(before)?.query ?? null;
}

/**
 * Agents the picker offers for a query; null (no picker) once the query has run past a
 * whole agent name plus a space ("@OA Design " is a finished mention).
 */
export function matchAgents(
  agents: readonly ArtifactAgent[],
  query: string,
): ArtifactAgent[] | null {
  const q = query.toLowerCase();
  // A finished mention, unless a longer name still fits ("@OA " with "OA Design").
  const done = agents.filter((a) => q.startsWith(`${a.name.toLowerCase()} `));
  if (
    done.length &&
    !agents.some(
      (a) =>
        a.name.toLowerCase().startsWith(q) &&
        !done.some((d) => d.key === a.key),
    )
  )
    return null;
  return sortAgents(agents.filter((a) => a.name.toLowerCase().includes(q)));
}

const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const MENTION_END = "(?=$|[\\s.,;:!?)\\]]|-(?=$|\\s)|['\u2019]s(?!\\w))";

/**
 * Keys of the agents named as "@Name" in the text: after the start or
 * whitespace (so not in an email), before the end, whitespace or punctuation.
 * Longest names first, and a matched span is used up, so "@Bob" is not also "Bo".
 */
export function mentionedKeys(
  text: string,
  agents: readonly ArtifactAgent[],
): string[] {
  return mentionSpans(text, agents).map((s) => s.key);
}

/** Where each counted `@name` sits in the text (`start` at the "@", `end`
    after the name), in the order `mentionedKeys` lists them. */
export function mentionSpans(
  text: string,
  agents: readonly ArtifactAgent[],
): { key: string; start: number; end: number }[] {
  let rest = text;
  const out: { key: string; start: number; end: number }[] = [];
  for (const a of [...agents].sort((x, y) => y.name.length - x.name.length)) {
    const re = new RegExp(`(^|\\s)@${esc(a.name)}${MENTION_END}`, "i");
    const m = re.exec(rest);
    if (!m) continue;
    const at = m.index + (m[1]?.length ?? 0);
    out.push({ key: a.key, start: at, end: at + a.name.length + 1 });
    rest =
      rest.slice(0, at) +
      " ".repeat(a.name.length + 1) +
      rest.slice(at + a.name.length + 1);
  }
  return out;
}

/** #2317: split the text into plain runs and counted mentions (the pills),
    in text order. Joining the `text` of every segment gives the input back. */
export function mentionSegments(
  text: string,
  agents: readonly ArtifactAgent[],
): { text: string; key?: string }[] {
  const spans = mentionSpans(text, agents).sort((x, y) => x.start - y.start);
  const out: { text: string; key?: string }[] = [];
  let last = 0;
  for (const s of spans) {
    if (s.start > last) out.push({ text: text.slice(last, s.start) });
    out.push({ text: text.slice(s.start, s.end), key: s.key });
    last = s.end;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** #2317: Backspace with the caret right after a pill: the range of the whole
    `@name`, to select so the native delete removes it (and stays in the undo
    stack). Null when the key should act normally. */
export function atomicBackspace(
  text: string,
  start: number,
  end: number,
  agents: readonly ArtifactAgent[],
): { start: number; end: number } | null {
  if (start !== end) return null;
  const s = mentionSpans(text, agents).find((m) => m.end === start);
  return s ? { start: s.start, end: s.end } : null;
}

/** The text with code spans and every matched `@name` masked by spaces, keeping positions. */
function maskedRest(text: string, agents: readonly ArtifactAgent[]): string {
  let rest = text.replace(/```[\s\S]*?```|`[^`\n]*`/g, (m) =>
    " ".repeat(m.length),
  );
  for (const a of [...agents].sort((x, y) => y.name.length - x.name.length)) {
    const re = new RegExp(`(^|\\s)@${esc(a.name)}${MENTION_END}`, "i");
    for (;;) {
      const m = re.exec(rest);
      if (!m) break;
      const at = m.index + (m[1]?.length ?? 0);
      rest =
        rest.slice(0, at) +
        " ".repeat(a.name.length + 1) +
        rest.slice(at + a.name.length + 1);
    }
  }
  return rest;
}

/**
 * #2306: the `@Name` tokens in the text that name no listed agent. A token is
 * `@` at the start or after whitespace, then capitalised words ("@OA Platform
 * how" is "OA Platform"). Lower-case words, emails, "@ 5pm" and code never
 * count, so the warning stays rare and right.
 */
export function unmatchedMentions(
  text: string,
  agents: readonly ArtifactAgent[],
): string[] {
  const rest = maskedRest(text, agents);
  const out: string[] = [];
  const re = /(^|\s)@([A-Z][\w]*(?:[ \t]+[A-Z][\w]*)*)(?!\.\w|[\w@/])/g;
  for (let m = re.exec(rest); m; m = re.exec(rest)) {
    const name = m[2] ?? "";
    if (!out.some((n) => n.toLowerCase() === name.toLowerCase()))
      out.push(name);
  }
  return out;
}

/** #3942: the spans of unmatched `@Name` tokens, for the composer mirror's dashed pills. */
export function unmatchedMentionSpans(
  text: string,
  agents: readonly ArtifactAgent[],
): { name: string; start: number; end: number }[] {
  const rest = maskedRest(text, agents);
  const out: { name: string; start: number; end: number }[] = [];
  const re = /(^|\s)@([A-Z][\w]*(?:[ \t]+[A-Z][\w]*)*)(?!\.\w|[\w@/])/g;
  for (let m = re.exec(rest); m; m = re.exec(rest)) {
    const start = m.index + (m[1]?.length ?? 0);
    const name = m[2] ?? "";
    out.push({ name, start, end: start + name.length + 1 });
  }
  return out;
}

/** #2306: inline status line for `@Name` tokens that match no listed agent or picked person. */
export function unmatchedMessage(names: readonly string[]): string {
  const tail =
    "won't be notified. To notify someone, pick them from the @ list.";
  const [a, b] = names;
  if (a && names.length === 1) return `@${a} ${tail}`;
  if (a && b && names.length === 2) return `@${a} and @${b} ${tail}`;
  return `@${a}, @${b} and ${names.length - 2} more ${tail}`;
}

/** Drops every `@name` that `mentionedKeys` would count (same boundary), with a
    trailing `'s` and the space before it. An `@name` that is the start of a longer agent's
    name is left alone. */
export function removeMention(
  text: string,
  name: string,
  agents: readonly ArtifactAgent[] = [],
): string {
  const longer = agents
    .filter(
      (a) =>
        a.name.length > name.length &&
        a.name.toLowerCase().startsWith(name.toLowerCase()),
    )
    .map((a) => new RegExp(`^@${esc(a.name)}${MENTION_END}`, "i"));
  const re = new RegExp(
    `(^|\\s)@${esc(name)}${MENTION_END}(?:['\u2019]s)?`,
    "gi",
  );
  let atStart = false;
  const out = text.replace(re, (m, lead: string, at: number) => {
    if (longer.some((l) => l.test(text.slice(at + lead.length)))) return m;
    if (at === 0) atStart = true;
    // The space before it goes too, so "hi @Bob." leaves "hi." and
    // "a @Bob b" leaves "a b"; the space after stays for the next match. A
    // line break before it stays, so lines are not joined.
    return /[\r\n]/.test(lead) ? lead : "";
  });
  return atStart ? out.trimStart() : out;
}

/** A posted body as the safe markdown subset (#2338), with each `@name` from its
    mentions as a chip in its text. Text spans and elements only, never HTML. */
export function MentionedText(props: MentionedProps) {
  return (
    <Markdown body={props.body} text={(s) => <>{mentioned(s, props)}</>} />
  );
}

type MentionedProps = {
  body: string;
  mentions?: readonly (Parameters<typeof PartyFace>[0]["p"] & {
    key: string;
    name: string;
    for?: string;
    product?: string;
    appKind?: string;
    delivery?: DState;
    busy?: boolean;
    busySince?: string;
    /** A mentioned person, shown with their initials. */
    person?: CommentAuthor;
  })[];
  /** #2577: per-target request facts on the sender's own comment. */
  requestFacts?: readonly RequestFact[];
  guest?: boolean;
  /** #2229: show each mention's delivery in its chip. */
  marks?: boolean;
  /** The comment's createdAt, for "sending" before a queued notice is held. */
  createdAt?: string;
};

/** One run of plain text with its mention chips. Links were cut out by the parser. */
function mentioned(
  body: string,
  { mentions, requestFacts, guest = false, marks, createdAt }: MentionedProps,
): React.ReactNode[] {
  if (!mentions?.length) return [body];
  const facts = factMap(requestFacts);
  const names = [...new Set(mentions.map((m) => m.name))]
    .sort((x, y) => y.length - x.length)
    .map(esc);
  const re = new RegExp(`(^|\\s)@(${names.join("|")})${MENTION_END}`, "gi");
  const out: React.ReactNode[] = [];
  let last = 0;
  for (const m of body.matchAll(re)) {
    const at = m.index + (m[1]?.length ?? 0);
    const end = at + 1 + (m[2]?.length ?? 0);
    // The chip is text, so it has only a name: two agents sharing it are
    // ambiguous and get no face rather than the wrong one.
    const same = mentions.filter(
      (x) => x.name.toLowerCase() === (m[2] ?? "").toLowerCase(),
    );
    const face = same.length === 1 ? same[0] : undefined;
    if (at > last) out.push(body.slice(last, at));
    if (face && !guest) {
      out.push(
        <MentionToken
          key={at}
          text={body.slice(at, end)}
          face={face}
          guest={guest}
          marks={marks}
          createdAt={createdAt}
          fact={facts.get(face.key)}
        />,
      );
    } else {
      // A guest, or two agents sharing a name: no face, no card, just the plain token.
      out.push(
        <span
          key={at}
          data-mention-chip=""
          className="inline-flex items-center rounded-[4px] bg-[var(--oa-accent-soft)] px-[3px] font-semibold text-[var(--oa-accent-fg)]"
        >
          {body.slice(at, end)}
        </span>,
      );
    }
    last = end;
  }
  if (last === 0) return [body];
  if (last < body.length) out.push(body.slice(last));
  return out;
}

/** Who gets notified: the mentioned agents and readable signed-in people (invitees have their own note). */
export function notifyNames(
  text: string,
  agents: readonly (ArtifactAgent & { canRead?: boolean; invited?: boolean })[],
): string[] {
  const keys = new Set(mentionedKeys(text, agents));
  return agents
    .filter((a) => keys.has(a.key) && a.canRead !== false && !a.invited)
    .map((a) => a.name);
}

/** The picked mentions as removable chips, and the "Will notify" line. */
export function MentionChips({
  text,
  agents,
  onRemove,
}: {
  text: string;
  agents: readonly (ArtifactAgent & { canRead?: boolean; invited?: boolean })[];
  onRemove: (a: ArtifactAgent) => void;
}) {
  const keys = mentionedKeys(text, agents);
  const chips = agents.filter((a) => keys.includes(a.key));
  const names = notifyNames(text, agents);
  return (
    <div aria-live="polite" className={`flex flex-col gap-1 ${TXT}`}>
      {chips.length > 0 && (
        <ul className="m-0 flex list-none flex-wrap gap-1 p-0">
          {chips.map((a) => (
            <li
              key={a.key}
              data-chip={a.key}
              data-invited={a.invited ? "true" : undefined}
              className={`inline-flex items-center gap-1 rounded-full py-0.5 pr-1 pl-2 ${
                a.invited
                  ? "bg-[var(--oa-warning-soft)] text-[var(--oa-warning)]"
                  : "bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)]"
              }`}
            >
              {a.invited && (
                <span
                  aria-hidden="true"
                  data-invited-dot=""
                  className="size-1.5 shrink-0 rounded-full border-[1.5px] border-dashed border-current"
                />
              )}
              @{a.name}
              <button
                type="button"
                aria-label={`Remove mention of ${a.name}`}
                className="inline-flex min-h-6 min-w-6 items-center justify-center rounded-full leading-none hover:bg-background/60"
                onClick={() => onRemove(a)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {names.length > 0 && (
        <p className={`m-0 ${MUTED}`}>Will notify {names.join(", ")}</p>
      )}
    </div>
  );
}

const isOnline = (a: ArtifactAgent) =>
  a.state === "online" || (a.state === undefined && a.online);

/** A role row's status for the @ picker (#3933): live, away, or vacant (no holder). */
export function roleStatus(a: ArtifactAgent): "live" | "away" | "vacant" {
  if (isOnline(a)) return "live";
  if (a.vacant === true) return "vacant";
  if (a.vacant === false) return "away";
  if (
    a.session ||
    a.lastActiveAt ||
    a.machine ||
    a.product ||
    a.appKind ||
    a.startedAt
  ) {
    return "away";
  }
  return "vacant";
}

const isUnknown = (a: ArtifactAgent) => a.state === undefined && !a.online;
const rankOf = (a: ArtifactAgent) => (isOnline(a) ? 0 : isUnknown(a) ? 2 : 1);

/** The viewer's own agents first, then teammates' (#2577); within each: online, then away, then agents with no state (the bus did not answer); each alphabetical. */
export function sortAgents(agents: readonly ArtifactAgent[]): ArtifactAgent[] {
  return [...agents].sort(
    (x, y) =>
      Number(!!x.owner) - Number(!!y.owner) ||
      rankOf(x) - rankOf(y) ||
      x.name.localeCompare(y.name, "en", { sensitivity: "base" }),
  );
}

/** "OA Manager-2" and "OA Manager (Sam)" both have the stem "oa manager". */
/** "19h", "5m", "3d": how long ago an away session was last active. */
function ago(iso: string | null | undefined, now = Date.now()): string {
  const t = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(t)) return "";
  const m = Math.max(0, Math.round((now - t) / 60_000));
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.floor(m / 60)}h`;
  return `${Math.floor(m / 1440)}d`;
}

export type MentionMenuPos = {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
};

/**
 * Computes fixed-position coordinates for MentionMenu next to `anchor`, kept
 * inside the visible area (`visualViewport` when present, so iOS keyboard
 * shrink/pan never pushes the menu off-screen or behind the keyboard, #3426).
 * Opening above anchors `bottom` to `anchor.top - 4` so short menus hug the
 * composer instead of floating at the top of the viewport. Horizontally the
 * menu starts at `anchor.left`, clamped inside `[vvLeft + 12, vvRight - width
 * - 12]` (#4309).
 */
export function mentionMenuPos(
  anchor: { top: number; bottom: number; left: number },
  vp: {
    innerWidth: number;
    innerHeight: number;
    vvTop?: number;
    vvLeft?: number;
    vvWidth?: number;
    vvHeight?: number;
  },
): MentionMenuPos {
  const GAP = 4;
  const PAD = 8;
  const MAX_H = 460;
  const MIN_H = 48;
  const vvTop = Math.max(0, vp.vvTop ?? 0);
  const vvLeft = Math.max(0, vp.vvLeft ?? 0);
  const vvWidth = vp.vvWidth ?? vp.innerWidth;
  const vvHeight = vp.vvHeight ?? vp.innerHeight;
  const vvBottom = vvTop + vvHeight;
  const vvRight = vvLeft + vvWidth;

  const width = Math.min(400, vvWidth - 24);
  // #4309: left-align to the composer so a wide composer keeps the menu under
  // the typed `@`; a narrow right-docked rail (#3143) still shifts left just
  // enough to stay inside `vvRight - 12`.
  const left = Math.max(
    vvLeft + 12,
    Math.min(anchor.left, vvRight - width - 12),
  );

  const below = vvBottom - (anchor.bottom + GAP) - PAD;
  const above = anchor.top - GAP - (vvTop + PAD);

  if (below >= 220 || below >= above) {
    const top = Math.max(vvTop + PAD, anchor.bottom + GAP);
    const maxHeight = Math.min(MAX_H, Math.max(MIN_H, vvBottom - top - PAD));
    return { top, left, width, maxHeight };
  }
  const bottomEdge = Math.min(vvBottom - PAD, anchor.top - GAP);
  const maxHeight = Math.min(
    MAX_H,
    Math.max(MIN_H, bottomEdge - (vvTop + PAD)),
  );
  return {
    bottom: vp.innerHeight - bottomEdge,
    left,
    width,
    maxHeight,
  };
}

export function MentionMenu({
  id,
  matches,
  all = matches,
  recentCount = 0,
  active,
  query,
  loading = false,
  onPick,
  onMentionOwner,
  unnamedCount = 0,
  anchorRef,
}: {
  id: string;
  matches: readonly ArtifactAgent[];
  /** Kept for caller compatibility; every own row with a machine now shows it (#3143). */
  all?: readonly ArtifactAgent[];
  /** #3999: leading promoted entries rendered under a dedicated `Recent` group so remaining People/Roles/Sessions runs stay contiguous. */
  recentCount?: number;
  active: number;
  /** The typed query after `@`, for the empty-match message (#3376). */
  query?: string;
  /** #3855: true while agents or people are still loading, so the empty state never flashes "No one called …". */
  loading?: boolean;
  onPick: (a: ArtifactAgent) => void;
  /** #2577 gap 5: fallback when clicking "Mention <owner> instead" if the person isn't in `all`/`matches`. */
  onMentionOwner?: (owner: string) => void;
  /** #3143: live unnamed agents of the viewer hidden from @; shows "N agents not named yet · Name them" when > 0. */
  unnamedCount?: number;
  /** #3143: composer field ref so the menu can float at ~360px wide without clipping in the narrow comments column. */
  anchorRef?: { current: HTMLElement | null };
}) {
  const [pos, setPos] = useState<MentionMenuPos | null>(null);
  useLayoutEffect(() => {
    const el = anchorRef?.current;
    if (!el) return;
    const place = () => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return;
      const vv = window.visualViewport;
      setPos(
        mentionMenuPos(r, {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          vvTop: vv?.offsetTop,
          vvLeft: vv?.offsetLeft,
          vvWidth: vv?.width,
          vvHeight: vv?.height,
        }),
      );
    };
    place();
    const offViewport = onViewport(place);
    const sheet = el.closest("[data-sheet-height]");
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver(place);
      ro.observe(el);
      if (sheet) ro.observe(sheet);
    }
    sheet?.addEventListener("transitionend", place);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      offViewport();
      ro?.disconnect();
      sheet?.removeEventListener("transitionend", place);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchorRef]);
  // #3939: one line a row — face (presence on the agent), `@handle`, then the
  // name (people) or the app and machine (agents). People first, then agents.
  const pickerMeta = (
    a: ArtifactAgent & {
      personName?: string;
      canRead?: boolean;
      invited?: boolean;
    },
  ) => {
    const isPerson = isPersonKey(a.key);
    if (isPerson) {
      if (a.invited) {
        return a.canRead === false
          ? "Hasn't signed in · can't see this page"
          : "Hasn't signed in · gets an email";
      }
      if (a.canRead === false) return "Can't see this page";
      return a.personName ?? a.name;
    }
    // #3933: a role row shows its holder in grey (or "vacant" when nobody
    // holds it); when the holder has a private routing name, `session` is
    // omitted so we fall back to its app or a generic "active session" label.
    if (isRoleKey(a.key)) {
      const status = roleStatus(a);
      if (status === "vacant") {
        return "vacant: saved until someone holds it";
      }
      const parts: ReactNode[] = [];
      if (a.product || a.appKind) {
        const label = appName({ kind: a.appKind ?? "", product: a.product });
        parts.push(
          <span key="app" className="whitespace-nowrap">
            <AppMark
              product={a.product}
              kind={a.appKind}
              name={label}
              className="me-[3px] size-[12px] align-[-2px]"
            />
            {label}
          </span>,
        );
      }
      const baseRoleName =
        a.owner && a.name.endsWith(` (${a.owner})`)
          ? a.name.slice(0, -(a.owner.length + 3))
          : a.name;
      const sessionKey = a.session?.trim().toLowerCase();
      const distinctSession =
        a.session &&
        sessionKey !== a.name.trim().toLowerCase() &&
        sessionKey !== baseRoleName.trim().toLowerCase()
          ? a.session
          : null;
      if (distinctSession) {
        parts.push(
          <span key="s" className="whitespace-nowrap">
            {distinctSession}
          </span>,
        );
      } else if (!(a.product || a.appKind) && status === "live") {
        parts.push(
          <span key="s" className="whitespace-nowrap">
            active session
          </span>,
        );
      }
      if (a.machine) parts.push(<span key="m">{a.machine}</span>);
      if (a.owner) parts.push(<span key="o">for {a.owner}</span>);
      if (status === "away") {
        const when = ago(a.lastActiveAt);
        parts.push(<span key="a">away{when ? ` ${when}` : ""}</span>);
      }
      return (
        <>
          {parts.map((p, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: fixed ordered metadata parts
            <span key={i} className="whitespace-nowrap">
              {i > 0 && <span aria-hidden="true">{" \u00b7 "}</span>}
              {p}
            </span>
          ))}
        </>
      );
    }
    const parts: ReactNode[] = [];
    if (a.product || a.appKind) {
      const label = appName({ kind: a.appKind ?? "", product: a.product });
      parts.push(
        <span key="app" className="whitespace-nowrap">
          <AppMark
            product={a.product}
            kind={a.appKind}
            name={label}
            className="me-[3px] size-[12px] align-[-2px]"
          />
          {label}
        </span>,
      );
    }
    if (a.machine) parts.push(<span key="m">{a.machine}</span>);
    if (a.owner) parts.push(<span key="o">for {a.owner}</span>);
    if (a.state === "away") {
      const when = ago(a.lastActiveAt);
      parts.push(<span key="a">away{when ? ` ${when}` : ""}</span>);
    }
    if (parts.length === 0) return isUnknown(a) ? "unknown" : null;
    // #3942: inline spans, not `inline-flex`, so the row's `truncate` ellipsizes
    // the whole meta line instead of hard-clipping its last part.
    return (
      <>
        {parts.map((p, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed ordered metadata parts
          <span key={i} className="whitespace-nowrap">
            {i > 0 && <span aria-hidden="true">{" \u00b7 "}</span>}
            {p}
          </span>
        ))}
      </>
    );
  };
  const row = (
    a: ArtifactAgent & {
      personName?: string;
      canRead?: boolean;
      invited?: boolean;
    },
    i: number,
  ) => {
    const isPerson = isPersonKey(a.key);
    const isInvited = isPerson && a.invited === true;
    return (
      <div
        key={a.key}
        id={`${id}-${i}`}
        role="option"
        tabIndex={-1}
        aria-selected={i === active}
        aria-disabled={a.askState === "off" ? true : undefined}
        className={`flex w-full cursor-pointer items-center gap-2 px-2.5 py-1 text-left ${TXT} hover:bg-muted aria-selected:bg-[var(--oa-accent-soft)] ${a.askState === "off" ? "opacity-60" : ""}`}
        // Picked on mouse down so the textarea keeps focus; the keys are on the textarea.
        onMouseDown={(e) => {
          e.preventDefault();
          // Asking is off for this agent's person: it can't be picked.
          if (a.askState !== "off") onPick(a);
        }}
      >
        {isPerson ? (
          <AuthorFace
            a={{
              kind: "user",
              name: a.personName ?? a.name,
              me: false,
              ...(isInvited ? { invited: true } : {}),
            }}
            medium
          />
        ) : isRoleKey(a.key) ? (
          (() => {
            const status = roleStatus(a);
            return (
              <span className="relative inline-flex shrink-0">
                <PartyFace p={a} medium robot />
                <span
                  aria-hidden="true"
                  data-role-status={status}
                  data-presence={status === "live" ? "on" : "off"}
                  className={`absolute -right-0.5 -bottom-0.5 size-2 rounded-full border-2 border-background ${
                    status === "live"
                      ? "bg-[var(--oa-success-fg,#157a3a)]"
                      : status === "away"
                        ? "shadow-[inset_0_0_0_1.5px_var(--oa-warning)]"
                        : "shadow-[inset_0_0_0_1.5px_var(--oa-border)]"
                  }`}
                />
                <span className="sr-only"> ({status})</span>
              </span>
            );
          })()
        ) : (
          <span className="relative inline-flex shrink-0">
            <PartyFace p={a} medium robot />
            {!isUnknown(a) && <PresenceDot on={isOnline(a)} />}
          </span>
        )}
        <b className="shrink-0 font-semibold whitespace-nowrap">@{a.name}</b>
        <span
          className={`min-w-0 flex-1 truncate text-[length:var(--oa-text-xs)] ${MUTED}`}
        >
          {pickerMeta(a)}
        </span>
        {a.askState === "off" && a.owner && (
          <button
            type="button"
            data-mention-instead=""
            className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-[length:var(--oa-text-xs)] font-medium text-[var(--oa-accent-fg)] underline hover:opacity-80"
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const owner = a.owner;
              if (!owner) return;
              const person = [...matches, ...all].find(
                (p) =>
                  isPersonKey(p.key) &&
                  (p.name === owner || firstName(p.name) === firstName(owner)),
              );
              if (person) onPick(person);
              else onMentionOwner?.(owner);
            }}
          >
            {`Mention ${a.owner} instead`}
          </button>
        )}
      </div>
    );
  };
  const group = (label: string, from: number, to: number) => (
    <fieldset key={label} className="m-0 min-w-0 border-0 p-0">
      <legend className="sr-only">{label}</legend>
      <p
        aria-hidden="true"
        className={`m-0 px-2.5 pt-1.5 pb-0.5 font-[family-name:var(--oa-font-mono)] text-[11px] tracking-[.06em] uppercase ${MUTED}`}
      >
        {label}
      </p>
      {matches.slice(from, to).map((a, j) => row(a, from + j))}
    </fieldset>
  );
  // #3999: promoted recent entries sit in a leading `Recent` group; the
  // remaining slice keeps contiguous People -> Roles -> Sessions runs (#3933).
  const recentEnd = Math.max(0, Math.min(recentCount, matches.length));
  const rest = matches.slice(recentEnd);
  const agentOffset = rest.findIndex((a) => !isPersonKey(a.key));
  const peopleEnd = recentEnd + (agentOffset < 0 ? rest.length : agentOffset);
  const roleOffset = rest.findIndex((a) => isRoleKey(a.key));
  const roleFrom = recentEnd + (roleOffset < 0 ? rest.length : roleOffset);
  const sessionOffset = rest.findIndex(
    (a) => !isPersonKey(a.key) && !isRoleKey(a.key),
  );
  const sessionFrom =
    recentEnd + (sessionOffset < 0 ? rest.length : sessionOffset);
  const isLoading = matches.length === 0 && loading;
  const menuClassName = pos
    ? "fixed z-50 overflow-y-auto rounded-md border border-border bg-background shadow-md"
    : anchorRef
      ? "fixed invisible z-50 overflow-y-auto rounded-md border border-border bg-background shadow-md"
      : "rounded-md border border-border bg-background";
  const menuStyle = pos
    ? {
        ...(pos.top !== undefined ? { top: pos.top } : {}),
        ...(pos.bottom !== undefined ? { bottom: pos.bottom } : {}),
        left: pos.left,
        width: pos.width,
        maxHeight: pos.maxHeight,
      }
    : undefined;
  if (isLoading) {
    return (
      <div
        id={id}
        aria-live="polite"
        aria-busy="true"
        data-oa-picker-loading=""
        className={menuClassName}
        style={menuStyle}
      >
        <p className={`p-2 ${TXT} ${MUTED}`}>Loading…</p>
      </div>
    );
  }
  return (
    <div
      id={id}
      role="listbox"
      aria-label={
        matches.some((a) => isPersonKey(a.key))
          ? "Agents and people"
          : "Agents on this page"
      }
      className={menuClassName}
      style={menuStyle}
    >
      {matches.length === 0 ? (
        <p className={`p-2 ${TXT} ${MUTED}`}>
          {query?.trim()
            ? `No one called "${query.trim()}" here`
            : "No agent works on this page with that name."}
        </p>
      ) : (
        <>
          {recentEnd > 0 && group("Recent", 0, recentEnd)}
          {peopleEnd > recentEnd && group("People", recentEnd, peopleEnd)}
          {roleFrom < sessionFrom && group("Roles", roleFrom, sessionFrom)}
          {sessionFrom < matches.length &&
            group("Sessions", sessionFrom, matches.length)}
        </>
      )}
      {unnamedCount > 0 && (
        <div
          className={`border-t border-border bg-background px-2 py-1.5 text-[length:var(--oa-text-xs)] ${MUTED}`}
        >
          {unnamedCount === 1
            ? "1 agent not named yet"
            : `${unnamedCount} agents not named yet`}
          {" \u00b7 "}
          <a
            href="/agents"
            className="text-[var(--oa-accent-fg)] hover:underline"
            onMouseDown={(e) => e.stopPropagation()}
          >
            Name them
          </a>
        </div>
      )}
      {matches.length > 0 && (
        <div
          data-oa-picker-keys=""
          className={`mt-1 flex items-center gap-1.5 border-t border-border bg-[var(--oa-surface-2)] px-2.5 py-1.5 text-[11px] ${MUTED}`}
        >
          <kbd className="rounded-[4px] border border-[var(--oa-border-strong)] border-b-2 bg-background px-1 text-foreground">
            {"\u2191"}
          </kbd>
          <kbd className="rounded-[4px] border border-[var(--oa-border-strong)] border-b-2 bg-background px-1 text-foreground">
            {"\u2193"}
          </kbd>
          move
          <kbd className="rounded-[4px] border border-[var(--oa-border-strong)] border-b-2 bg-background px-1 text-foreground">
            {"\u21b5"}
          </kbd>
          pick
          <kbd className="rounded-[4px] border border-[var(--oa-border-strong)] border-b-2 bg-background px-1 text-foreground">
            Esc
          </kbd>
          close
        </div>
      )}
    </div>
  );
}
