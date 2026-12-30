/**
 * #2610 part 1: the publisher beside the title, for the version on screen,
 * and the one sheet it opens (who can open the page, who published it, See
 * all versions). Design's tab 2 ("beside the title, collapsing to the
 * picture"). A signed-out visitor gets the person only, and no button.
 *
 * #4286: when the relink flag is on and the user is an editor, the popover
 * shows relink controls instead of the read-only version info.
 */
import {
  type ArtifactAgent,
  type ArtifactSummary,
  type AssistantAvatar,
  HOSTED_AI_AGENT_KEY,
  type PageAgent,
} from "@oa/shared";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  Button as ShButton,
} from "@oa/ui/shadcn";
import { ArrowLeft, CircleQuestionMark, Link2Off, Loader2 } from "lucide-react";
import {
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { HostedAiMark } from "../ai/HostedAiBits";
import { useArtifactAgents } from "../api/comments";
import { useRelinkAgent } from "../api/queries";
import { AppMark, tidyToken } from "../bus/AgentApp";
import { shortDate } from "../bus/format";
import { personName } from "../layout/person";
import { relativeTime } from "../library/time";
import { AgentTile, AuthorFace, PartyFace } from "./comments/AuthorFace";
import { ACCESS } from "./panels/Share";
import {
  cardLines,
  type FirstPublisher,
  fullLine,
  lineParts,
  type Publisher,
  publisherName,
  sheetLines,
} from "./publisher";
import { TXT, VisibilityBadge } from "./ui";

/**
 * The picture only under 960px: under 900px as Design drew it, and from 900
 * to 960px too, where the one-row bar (#2503) already gives way in stages and
 * the title keeps its room.
 */
export const PICTURE_ONLY = "(width < 960px)";
const pictureOnlyStore = {
  subscribe: (cb: () => void) => {
    const m = window.matchMedia?.(PICTURE_ONLY);
    m?.addEventListener?.("change", cb);
    return () => m?.removeEventListener?.("change", cb);
  },
  get: () => window.matchMedia?.(PICTURE_ONLY).matches ?? false,
};
export const usePictureOnly = () =>
  useSyncExternalStore(
    pictureOnlyStore.subscribe,
    pictureOnlyStore.get,
    () => false,
  );

/**
 * How far the line has given way (0 full ... 3 picture only). From 960px it
 * drops a part each time the title row is too tight: the title truncates, the
 * row overflows, or the buttons wrap below it. A new width or new content
 * starts again from 0; every step runs before paint.
 */
export function usePublisherStage(
  row: RefObject<HTMLElement | null>,
  title: RefObject<HTMLElement | null>,
  buttons: RefObject<HTMLElement | null>,
  pictureOnly: boolean,
  content: string,
): 0 | 1 | 2 | 3 {
  const [stage, setStage] = useState<0 | 1 | 2 | 3>(0);
  const [width, setWidth] = useState(0);
  const key = `${content}|${width}|${pictureOnly}`;
  const was = useRef(key);
  // Even the picture alone didn't make the row fit (the buttons wrap below the
  // title anyway): then the title's line has room, so the line stays whole.
  const gaveUp = useRef(false);
  useLayoutEffect(() => {
    const el = row.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [row]);
  useLayoutEffect(() => {
    if (was.current !== key) {
      was.current = key;
      gaveUp.current = false;
      if (stage !== 0) {
        setStage(0);
        return;
      }
    }
    if (pictureOnly || gaveUp.current) return;
    const el = row.current;
    const t = title.current;
    const h = (t?.querySelector("h1 button") ??
      t?.querySelector("h1")) as HTMLElement | null;
    const b = buttons.current;
    if (!el) return;
    const wrapped = b !== null && t !== null && b.offsetTop > t.offsetTop + 4;
    const tight =
      el.scrollWidth > el.clientWidth + 1 ||
      (t !== null && t.scrollWidth > t.clientWidth + 1) ||
      (h !== null && h.scrollWidth > h.clientWidth + 1) ||
      wrapped;
    if (!tight) return;
    if (stage < 3) setStage((stage + 1) as 1 | 2 | 3);
    else if (wrapped) {
      gaveUp.current = true;
      setStage(0);
    }
  });
  return pictureOnly ? 3 : stage;
}

/** On a phone the picture is 18px, a person's initials and an agent's tile alike (Design). */
const PHONE_18 =
  "contents max-[600px]:[&>[data-avatar]]:size-[18px] max-[600px]:[&>[data-avatar]]:text-[8.5px]";

function Face({ p, card = false }: { p: Publisher; card?: boolean }) {
  return card ? (
    face(p, false)
  ) : (
    <span className={PHONE_18}>{face(p, true)}</span>
  );
}

function face(p: Publisher, small: boolean) {
  return p.agent ? (
    <AuthorFace
      small={small}
      a={{
        kind: "agent",
        name: p.agent.name,
        hosted: p.agent.hosted,
        linked: p.agent.linked,
        animal: p.agent.animal,
        me: false,
      }}
    />
  ) : (
    <AuthorFace
      small={small}
      a={{
        kind: "user",
        id: p.person.id,
        name: personName(p.person),
        me: false,
      }}
    />
  );
}

/** The words beside the picture, by stage (none at stage 3). */
function Words({ p, stage }: { p: Publisher; stage: 0 | 1 | 2 | 3 }) {
  const parts = lineParts(p, stage);
  if (parts.length === 0) return null;
  return (
    <>
      <span className="font-medium text-[var(--oa-text-2)]">{parts[0]}</span>
      {parts.slice(1).map((x) => ` · ${x}`)}
    </>
  );
}

const LINE =
  "inline-flex min-w-0 max-w-[44ch] flex-none items-center gap-1.5 whitespace-nowrap text-[length:var(--oa-text-sm)] text-muted-foreground";

// ——— #4286 Relink Agent UI ———

function StatusDot({ state }: { state?: string }) {
  const cls =
    state === "online"
      ? "bg-[var(--oa-success)]"
      : state === "away"
        ? "bg-[var(--oa-border-strong)]"
        : "bg-[var(--oa-warning)]";
  return (
    <span
      className={`inline-block size-[7px] shrink-0 rounded-full ${cls}`}
      aria-hidden="true"
    />
  );
}

const KICKER =
  "flex flex-wrap items-center text-[10.5px] font-semibold tracking-[0.04em] text-[var(--oa-text-muted)] uppercase";
const SECTION = "flex flex-col gap-2 px-[13px] py-3";
const SUB = "text-[11.5px] leading-[1.4] text-[var(--oa-text-muted)]";
const PILL =
  "rounded-full px-1.5 py-px text-[10.5px] font-semibold whitespace-nowrap";
const HELP =
  "The linked agent receives new comments, feedback and Ask Agent requests on this page. Changing it leaves the publisher of each version unchanged.";

function LinkedHeading() {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const [shown, setShown] = useState<"hover" | "focus" | "pinned" | null>(null);
  useEffect(() => {
    if (!shown) return;
    const dismiss = (e: PointerEvent) => {
      if (!button.current?.contains(e.target as Node)) setShown(null);
    };
    // Escape dismisses the explanation before Radix closes the whole popover.
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setShown(null);
      }
    };
    window.addEventListener("keydown", onEscape, true);
    document.addEventListener("pointerdown", dismiss, true);
    return () => {
      window.removeEventListener("keydown", onEscape, true);
      document.removeEventListener("pointerdown", dismiss, true);
    };
  }, [shown]);
  return (
    <div className={KICKER}>
      <span className="inline-flex items-center gap-px">
        Linked agent
        <button
          ref={button}
          type="button"
          className="-my-[5px] grid size-7 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-[var(--oa-text-muted)] hover:bg-[var(--oa-sunken)] hover:text-[var(--oa-text)] focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)] aria-expanded:bg-[var(--oa-sunken)] aria-expanded:text-[var(--oa-text)]"
          aria-label="What does linked agent mean?"
          aria-expanded={!!shown}
          aria-controls={id}
          aria-describedby={id}
          onPointerEnter={(e) => {
            if (e.pointerType === "mouse") setShown((v) => v ?? "hover");
          }}
          onPointerLeave={() => setShown((v) => (v === "hover" ? null : v))}
          onFocus={() => setShown((v) => (v === "pinned" ? v : "focus"))}
          onBlur={() => setShown(null)}
          onClick={() => setShown((v) => (v === "pinned" ? null : "pinned"))}
        >
          <CircleQuestionMark size={14} aria-hidden="true" />
        </button>
      </span>
      <span
        id={id}
        role="tooltip"
        hidden={!shown}
        className="relative z-[5] mt-2 flex-[1_0_100%] rounded-[7px] bg-[var(--oa-text)] px-3 py-2.5 text-[12px] leading-[1.5] font-normal tracking-normal text-[var(--oa-surface)] normal-case shadow-[0_4px_12px_#0002]"
      >
        {HELP}
      </span>
    </div>
  );
}

function AgentIdentity({
  agent,
  machine,
  detail,
  online,
  published,
}: {
  agent: NonNullable<Publisher["agent"]> | PageAgent;
  machine?: string | null;
  detail: string;
  online?: boolean;
  published?: boolean;
}) {
  const isHosted =
    agent.hosted === true ||
    ("key" in agent && agent.key === HOSTED_AI_AGENT_KEY);
  const harness = agent.product || tidyToken(agent.appKind ?? "");
  const host = machine?.trim();
  return (
    <div className="flex min-w-0 flex-1 items-start gap-[9px]">
      <span className="relative shrink-0 [&>[data-avatar]]:rounded-lg">
        {isHosted ? (
          <HostedAiMark
            size="lg"
            avatar={
              "avatar" in agent
                ? (agent.avatar as AssistantAvatar | undefined)
                : undefined
            }
          />
        ) : (
          <AgentTile
            size={28}
            animal={agent.linked && agent.animal ? agent.animal : null}
          />
        )}
        {online && (
          <span
            aria-hidden="true"
            className="absolute -right-px -bottom-px size-2.5 rounded-full border-2 border-[var(--oa-surface)] bg-[var(--oa-success)]"
          />
        )}
      </span>
      <div className="grid min-w-0 gap-[3px] [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-semibold text-[var(--oa-text)]">
          <span data-published-by={published ? "" : undefined}>
            {agent.name}
          </span>
          {online !== undefined && (
            <span
              className={`${PILL} ${online ? "bg-[var(--oa-success-soft)] text-[var(--oa-success)]" : "bg-[var(--oa-warning-soft)] text-[var(--oa-warning)]"}`}
            >
              {online ? "Online" : "Offline"}
            </span>
          )}
        </div>
        {harness && (
          <div className="flex items-start gap-1 text-[12px] leading-4 text-[var(--oa-text-muted)]">
            {!isHosted && (
              <span aria-hidden="true" className="mt-0.5 flex shrink-0">
                <AppMark
                  product={agent.product}
                  kind={agent.appKind}
                  name={harness}
                  className="size-3"
                />
              </span>
            )}
            <span>
              {harness}
              {host ? ` · ${host}` : ""}
            </span>
          </div>
        )}
        <div className={SUB}>{detail}</div>
      </div>
    </div>
  );
}

const PICKER_SEARCH_MIN = 5;
const PRIMARY_ACTION =
  "border border-[var(--oa-accent)] bg-[var(--oa-accent)] font-semibold text-[var(--oa-accent-text)] hover:bg-[var(--oa-accent-fg)]";

function RelinkPopoverContent({
  artifact,
  pageAgent,
  onClose,
  publishedSection,
  accessHeader,
}: {
  artifact: ArtifactSummary;
  pageAgent: PageAgent | null;
  onClose: () => void;
  publishedSection: React.ReactNode;
  accessHeader: React.ReactNode;
}) {
  const [view, setView] = useState<"info" | "picker">("info");
  const [search, setSearch] = useState("");
  const relink = useRelinkAgent(artifact.id);
  // The optimistic unlink clears pageAgent before the PUT settles.
  const saving = relink.isPending ? relink.variables.agentKey : undefined;
  const agentsQ = useArtifactAgents(artifact.id, true, {
    livePollMs: 5000,
    refetchOnMountAlways: true,
  });
  const agents: ArtifactAgent[] = agentsQ.data ?? [];
  const ownAgents = useMemo(
    () => agents.filter((a) => a.owner === null),
    [agents],
  );
  const filtered = useMemo(() => {
    if (!search.trim()) return ownAgents;
    const q = search.trim().toLowerCase();
    return ownAgents.filter((a) => a.name.toLowerCase().includes(q));
  }, [ownAgents, search]);

  const doRelink = (agentKey: string | null) => {
    relink.mutate(
      { agentKey },
      {
        onSettled: () => {
          if (agentKey === null) setView("info");
          else onClose();
        },
      },
    );
  };

  if (view === "picker") {
    return (
      <div className="flex flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/50 px-3 py-2.5">
          <button
            type="button"
            disabled={relink.isPending}
            onClick={() => {
              setView("info");
              setSearch("");
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1 py-0.5 text-[12.5px] font-semibold text-foreground hover:bg-muted"
          >
            <ArrowLeft className="size-3.5" />
            Choose agent
          </button>
        </div>
        {ownAgents.length >= PICKER_SEARCH_MIN && (
          <div className="px-2.5 pt-2 pb-1">
            <input
              type="text"
              placeholder="Search agents..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-[30px] w-full rounded-md border border-border bg-background px-2.5 text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground focus:border-[var(--oa-focus)] focus:ring-2 focus:ring-[var(--oa-accent-soft)]"
              // biome-ignore lint/a11y/noAutofocus: focus the picker search when it opens
              autoFocus
            />
          </div>
        )}
        <div className="flex max-h-[256px] flex-col gap-0.5 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center gap-1.5 py-5 text-center">
              <strong className="text-[13px] text-foreground">
                {ownAgents.length === 0 ? "No live agents" : "No matches"}
              </strong>
              <p className="m-0 text-[12px] leading-snug text-muted-foreground">
                {ownAgents.length === 0
                  ? "Start an agent session on this page to link it here."
                  : "Try a different search term."}
              </p>
            </div>
          ) : (
            filtered.map((a) => (
              <button
                key={a.key}
                type="button"
                disabled={relink.isPending}
                onClick={() => doRelink(a.key)}
                className={`flex w-full cursor-pointer items-center gap-2.5 rounded-[7px] border-0 bg-transparent px-2 py-[7px] text-left disabled:cursor-wait disabled:opacity-65 ${
                  pageAgent?.key === a.key
                    ? "bg-[var(--oa-accent-soft)]"
                    : "hover:bg-muted/50"
                }`}
              >
                <PartyFace p={a} robot />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-foreground">
                    {a.name}
                    <StatusDot
                      state={a.state ?? (a.online ? "online" : undefined)}
                    />
                  </span>
                  {a.product && (
                    <span className="text-[11px] text-muted-foreground">
                      {a.product}
                    </span>
                  )}
                </div>
                {saving === a.key && (
                  <Loader2 className="size-3 shrink-0 animate-spin text-muted-foreground" />
                )}
              </button>
            ))
          )}
        </div>
        {(pageAgent || saving === null) && (
          <div className="flex items-center justify-between border-t border-border bg-muted/50 px-3 py-2">
            <button
              type="button"
              disabled={relink.isPending}
              onClick={() => doRelink(null)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1 py-0.5 text-[12px] text-[var(--oa-danger)] hover:bg-[var(--oa-danger-soft)] disabled:cursor-wait disabled:opacity-55"
            >
              <Link2Off className="size-3" />
              Unlink agent
              {saving === null && <Loader2 className="size-3 animate-spin" />}
            </button>
          </div>
        )}
      </div>
    );
  }

  // Info view: current agent or "no agent linked" + historical Published by provenance
  const liveMatch = pageAgent
    ? agents.find((a) => a.key === pageAgent.key)
    : undefined;
  // Keep presence neutral (no dot, no badge, outline Change) until a roster
  // read confirms availability or unavailability (#5424 / Design HOLD).
  const isOnline: boolean | undefined = liveMatch
    ? liveMatch.state === "online" || liveMatch.online === true
    : agentsQ.isSuccess
      ? false
      : undefined;
  const isConfirmedOffline = isOnline === false;
  const lastSeen =
    isConfirmedOffline && liveMatch?.lastActiveAt
      ? relativeTime(liveMatch.lastActiveAt)
      : null;
  return (
    <div className="flex flex-col text-[13.5px] leading-[1.45] text-[var(--oa-text)]">
      {accessHeader}
      <div className={SECTION}>
        <LinkedHeading />
        {pageAgent ? (
          <div className="flex items-start justify-between gap-2.5">
            <AgentIdentity
              agent={
                liveMatch?.product || liveMatch?.appKind
                  ? {
                      ...pageAgent,
                      ...(liveMatch.hosted ? { hosted: true } : {}),
                      product: liveMatch.product,
                      appKind: liveMatch.appKind,
                    }
                  : pageAgent
              }
              machine={liveMatch?.machine}
              online={isOnline}
              detail={`${pageAgent.me ? "Your agent" : `${pageAgent.for}’s agent`}${lastSeen ? ` · Last seen ${lastSeen}` : ""}`}
            />
            <ShButton
              variant={isConfirmedOffline ? "default" : "outline"}
              size="sm"
              className={`h-7 shrink-0 rounded-[6px] px-2.5 text-[12px] leading-none shadow-none ${isConfirmedOffline ? PRIMARY_ACTION : "border-[var(--oa-border)] bg-[var(--oa-surface)] text-[var(--oa-text)] hover:border-[var(--oa-border-strong)] hover:bg-[var(--oa-surface-2)] dark:bg-[var(--oa-surface)] dark:hover:bg-[var(--oa-surface-2)]"}`}
              onClick={() => setView("picker")}
            >
              {isConfirmedOffline ? "Relink" : "Change"}
            </ShButton>
          </div>
        ) : (
          <div className="flex items-start justify-between gap-2.5">
            <div>
              <b>No agent linked</b>
              <div className={SUB}>Choose a live agent for this page.</div>
            </div>
            <ShButton
              variant="default"
              size="sm"
              className={`h-7 px-2.5 text-[12px] ${PRIMARY_ACTION}`}
              onClick={() => setView("picker")}
            >
              Link agent
            </ShButton>
          </div>
        )}
      </div>
      <div className={`${SECTION} border-t border-[var(--oa-divider)]`}>
        {publishedSection}
      </div>
    </div>
  );
}

/**
 * The publisher beside the title. A button opening the sheet for anyone who
 * can open Versions (signed in); a plain line for a signed-out visitor.
 * `open`/`onOpenChange` let the title and the access chip open the same sheet.
 */
export function PublisherLine({
  p,
  first,
  phone,
  phoneAnchor,
  stage,
  signedIn,
  artifact,
  org,
  open,
  onOpenChange,
  onVersions,
  canSeeVersions,
  canRelink = false,
}: {
  /** Guests and signed-out visitors can't open Versions: no "See all versions". */
  canSeeVersions: boolean;
  p: Publisher;
  /** Who first published the page (version 1), shown on the desktop card. */
  first: FirstPublisher | null;
  /** Phone layout (<= 600px): shows the combined access-plus-publisher sheet. */
  phone: boolean;
  /** TopNavV2 renders its phone button outside the desktop bar. */
  phoneAnchor?: RefObject<HTMLButtonElement | null>;
  stage: 0 | 1 | 2 | 3;
  signedIn: boolean;
  artifact: ArtifactSummary;
  org: string;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onVersions: () => void;
  /** #4286: editor with relink flag on. */
  canRelink?: boolean;
}) {
  // #4286: reflect explicit linkedAgent override on the TitleBar trigger chip
  // while keeping `p` intact for historical "Published by" provenance.
  const triggerP: Publisher =
    p.current && artifact.linkedAgent !== undefined
      ? artifact.linkedAgent
        ? {
            ...p,
            agent: {
              name: artifact.linkedAgent.name,
              version: null,
              ...(artifact.linkedAgent.hosted ||
              artifact.linkedAgent.key === HOSTED_AI_AGENT_KEY
                ? { hosted: true }
                : {}),
              linked: artifact.linkedAgent.linked,
              product: artifact.linkedAgent.product,
              appKind: artifact.linkedAgent.appKind,
              animal: artifact.linkedAgent.animal,
            },
            mine: artifact.linkedAgent.me,
          }
        : { ...p, agent: null }
      : p;
  const label = fullLine(triggerP);
  // Radix normally aligns to the title chip. On phones the relink sheet
  // has equal gutters, with a minimum 8px inset on narrow screens.
  const gutter =
    phone && canRelink && open ? Math.max(8, (window.innerWidth - 332) / 2) : 8;
  if (!signedIn)
    return (
      <span
        data-publisher=""
        data-publisher-stage={stage}
        role="img"
        aria-label={label}
        title={label}
        className={LINE}
      >
        <Face p={triggerP} />
        <span className="min-w-0 truncate" aria-hidden="true">
          <Words p={triggerP} stage={stage} />
        </span>
      </span>
    );
  const [title, sub] = sheetLines(p);
  const card = cardLines(p, first);
  const [access, who] = ACCESS(artifact.visibility, org, artifact.space);
  const versions = () => {
    onOpenChange(false);
    onVersions();
  };
  const publishedDetails = (
    <>
      {phone ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <VisibilityBadge visibility={artifact.visibility} org={org} />
            <span className="sr-only">{access}. </span>
            <small className={`${TXT} m-0 text-muted-foreground`}>{who}</small>
          </div>
          <div className="mt-2.5 flex items-start gap-2.5 border-t border-border pt-2.5">
            <Face p={p} card />
            <div className="min-w-0">
              <b className={`${TXT} block font-semibold`} data-published-by="">
                {title}
              </b>
              <small className={`${TXT} block text-muted-foreground`}>
                {sub}
              </small>
            </div>
          </div>
        </>
      ) : (
        <>
          {canRelink && <div className={KICKER}>Published by</div>}
          <div className="flex items-start gap-2.5">
            <Face p={p} card />
            <div className="min-w-0">
              <b className={`${TXT} block font-semibold`} data-published-by="">
                {card.name}
              </b>
              {card.sub && (
                <small className={`${TXT} block text-muted-foreground`}>
                  {card.sub}
                </small>
              )}
            </div>
          </div>
          <div className="mt-2.5 flex flex-col gap-0.5 border-t border-border pt-2.5">
            <small className={`${TXT} block text-muted-foreground`}>
              {card.published}
            </small>
            {card.first && (
              <small
                className={`${TXT} block text-muted-foreground`}
                data-first-published=""
              >
                {card.first}
              </small>
            )}
          </div>
        </>
      )}
      {canSeeVersions && (
        <ShButton
          variant="link"
          size="sm"
          className="mt-2 h-auto p-0"
          onClick={versions}
        >
          See all versions
        </ShButton>
      )}
    </>
  );
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor
        key={phone ? "phone" : "desktop"}
        asChild
        virtualRef={phone ? phoneAnchor : undefined}
      >
        <span
          data-publisher=""
          data-publisher-stage={stage}
          // The tooltip: always the full line.
          title={label}
          className={LINE}
        >
          {/* The picture is the control, named by the full line; the
              short words beside it are the same target for a pointer. */}
          <span className="relative grid flex-none place-items-center">
            <Face p={triggerP} />
            {/* Over the picture, with no text of its own: its name is
                the full line, whatever the picture shows (initials). */}
            <button
              type="button"
              aria-label={label}
              aria-haspopup="dialog"
              aria-expanded={open}
              onClick={() => onOpenChange(!open)}
              className="absolute -inset-1 cursor-pointer rounded-sm border-0 bg-transparent p-0 outline-none focus-visible:ring-2 focus-visible:ring-[var(--oa-focus)]"
            />
          </span>
          {stage < 3 && (
            <span
              aria-hidden="true"
              onClick={() => onOpenChange(!open)}
              className="min-w-0 cursor-pointer truncate hover:text-foreground"
            >
              <Words p={triggerP} stage={stage} />
            </span>
          )}
        </span>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        collisionPadding={{ top: 8, bottom: 8, left: gutter, right: gutter }}
        aria-label={
          canRelink
            ? `Linked agent for ${artifact.title}`
            : `About ${artifact.title}`
        }
        onOpenAutoFocus={
          canRelink
            ? (e) => {
                // Don't open the first control's help just by opening the sheet.
                e.preventDefault();
                (e.target as HTMLElement).focus({ preventScroll: true });
              }
            : undefined
        }
        data-publisher-sheet=""
        data-publisher-mode={phone ? "phone" : "desktop"}
        className={
          canRelink
            ? "z-[120] max-h-[var(--radix-popover-content-available-height)] w-[332px] max-w-[calc(100vw-16px)] overflow-x-hidden overflow-y-auto rounded-[11px] border-0 bg-[var(--oa-surface)] p-0 shadow-[0_14px_38px_rgb(15_18_24/0.16),0_2px_8px_rgb(15_18_24/0.06),0_0_0_1px_var(--oa-border)] dark:shadow-[0_18px_46px_rgb(0_0_0/0.62),0_0_0_1px_var(--oa-border-strong)]"
            : "z-[120] w-[300px] max-w-[calc(100vw-16px)] p-3"
        }
      >
        {canRelink ? (
          <RelinkPopoverContent
            artifact={artifact}
            pageAgent={
              artifact.linkedAgent === undefined
                ? (artifact.pageAgent ?? null)
                : artifact.linkedAgent
            }
            onClose={() => onOpenChange(false)}
            accessHeader={
              phone &&
              p.agent && (
                <div className="flex items-center gap-1.5 border-b border-[var(--oa-divider)] bg-[var(--oa-surface-2)] px-[13px] py-[9px] text-[11.5px] text-[var(--oa-text-2)]">
                  <span className={`${PILL} bg-[var(--oa-sunken)]`}>
                    {artifact.visibility === "private" ? "Private" : access}
                  </span>
                  {artifact.visibility === "private" &&
                  artifact.space?.kind !== "shared"
                    ? "Only you and invited people"
                    : who}
                </div>
              )
            }
            publishedSection={
              p.agent ? (
                <>
                  <div className={KICKER}>Published by</div>
                  <AgentIdentity
                    published
                    agent={p.agent}
                    machine={p.agent.machine}
                    detail={[
                      p.agent.masked
                        ? null
                        : p.mine
                          ? "Your agent"
                          : `${personName(p.person)}’s agent`,
                      `v${p.version}`,
                      relativeTime(p.createdAt),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  />
                  <div className="grid gap-[5px] border-t border-[var(--oa-divider)] pt-[9px] text-[11.5px] text-[var(--oa-text-muted)]">
                    {first && (
                      <span data-first-published="">
                        First published {shortDate(first.createdAt)}
                      </span>
                    )}
                    {canSeeVersions && (
                      <button
                        type="button"
                        className="cursor-pointer justify-self-start border-0 bg-transparent p-0 text-[12px] font-medium text-[var(--oa-accent-fg)] hover:underline"
                        onClick={versions}
                      >
                        See all versions
                      </button>
                    )}
                  </div>
                </>
              ) : (
                publishedDetails
              )
            }
          />
        ) : (
          publishedDetails
        )}
      </PopoverContent>
    </Popover>
  );
}

export { publisherName };
