/**
 * #2610 part 1: the publisher beside the title, for the version on screen,
 * and the one sheet it opens (who can open the page, who published it, See
 * all versions). Design's tab 2 ("beside the title, collapsing to the
 * picture"). A signed-out visitor gets the person only, and no button.
 *
 * #4286: when the relink flag is on and the user is an editor, the popover
 * shows relink controls instead of the read-only version info.
 */
import type { ArtifactAgent, ArtifactSummary, PageAgent } from "@oa/shared";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  Button as ShButton,
} from "@oa/ui/shadcn";
import { ArrowLeft, Link2Off, Loader2 } from "lucide-react";
import {
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useArtifactAgents } from "../api/comments";
import { useRelinkAgent } from "../api/queries";
import { personName } from "../layout/person";
import { AuthorFace } from "./comments/AuthorFace";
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

function StatusPill({ online }: { online: boolean }) {
  return online ? (
    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--oa-success-soft)] px-1.5 py-px text-[10.5px] font-semibold text-[var(--oa-success)]">
      <StatusDot state="online" />
      Online
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--oa-warning-soft)] px-1.5 py-px text-[10.5px] font-semibold text-[var(--oa-warning)]">
      <StatusDot state="offline" />
      Offline
    </span>
  );
}

function AgentFace({
  agent,
  small = true,
}: {
  agent: {
    name: string;
    linked?: boolean;
    product?: string;
    appKind?: string;
    animal?: { id: string; color: number };
  };
  small?: boolean;
}) {
  return (
    <AuthorFace
      small={small}
      a={{
        kind: "agent",
        name: agent.name,
        linked: agent.linked ?? false,
        animal: agent.animal,
        me: false,
      }}
    />
  );
}

const PICKER_SEARCH_MIN = 5;

function RelinkPopoverContent({
  artifact,
  pageAgent,
  onClose,
  publishedSection,
}: {
  artifact: ArtifactSummary;
  pageAgent: PageAgent | null;
  onClose: () => void;
  publishedSection?: React.ReactNode;
}) {
  const [view, setView] = useState<"info" | "picker">("info");
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState<string | null>(null);
  const relink = useRelinkAgent(artifact.id);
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
    setSaving(agentKey);
    relink.mutate(
      { agentKey },
      {
        onSettled: () => {
          setSaving(null);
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
                disabled={saving !== null}
                onClick={() => doRelink(a.key)}
                className={`flex w-full cursor-pointer items-center gap-2.5 rounded-[7px] border-0 bg-transparent px-2 py-[7px] text-left disabled:cursor-wait disabled:opacity-65 ${
                  pageAgent?.key === a.key
                    ? "bg-[var(--oa-accent-soft)]"
                    : "hover:bg-muted/50"
                }`}
              >
                <AgentFace agent={a} />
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
        {pageAgent && (
          <div className="flex items-center justify-between border-t border-border bg-muted/50 px-3 py-2">
            <button
              type="button"
              disabled={saving !== null}
              onClick={() => doRelink(null)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1 py-0.5 text-[12px] text-[var(--oa-danger)] hover:bg-[var(--oa-danger-soft)] disabled:cursor-wait disabled:opacity-55"
            >
              <Link2Off className="size-3" />
              Unlink agent
              {saving === null && relink.isPending && (
                <Loader2 className="size-3 animate-spin" />
              )}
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
  const isOnline = liveMatch
    ? liveMatch.state === "online" || liveMatch.online === true
    : false;
  return (
    <div className="flex flex-col">
      <div className="flex flex-col gap-2 p-3">
        <span className="text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
          Linked agent
        </span>
        {pageAgent ? (
          <div className="flex items-start justify-between gap-2.5">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <AgentFace agent={pageAgent} small={false} />
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                  {pageAgent.name}
                  <StatusPill online={isOnline} />
                </div>
                <div className="text-[11.5px] leading-snug text-muted-foreground">
                  {pageAgent.me ? "Your agent" : `${pageAgent.for}'s agent`}
                </div>
              </div>
            </div>
            <ShButton
              variant={isOnline ? "outline" : "default"}
              size="sm"
              className="h-7 shrink-0 px-2.5 text-[12px]"
              onClick={() => setView("picker")}
            >
              {isOnline ? "Change" : "Relink"}
            </ShButton>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] text-muted-foreground">
              No agent linked
            </span>
            <ShButton
              variant="default"
              size="sm"
              className="h-7 px-2.5 text-[12px]"
              onClick={() => setView("picker")}
            >
              Link agent
            </ShButton>
          </div>
        )}
      </div>
      {publishedSection && (
        <div className="border-t border-border p-3">{publishedSection}</div>
      )}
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
          {canRelink && (
            <span className="mb-1.5 block text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
              Published by
            </span>
          )}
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
          onClick={() => {
            onOpenChange(false);
            onVersions();
          }}
        >
          See all versions
        </ShButton>
      )}
    </>
  );
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor asChild>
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
        collisionPadding={8}
        aria-label={
          canRelink
            ? `Linked agent for ${artifact.title}`
            : `About ${artifact.title}`
        }
        data-publisher-sheet=""
        data-publisher-mode={phone ? "phone" : "desktop"}
        className={
          canRelink
            ? "z-[120] w-[332px] max-w-[calc(100vw-16px)] overflow-hidden p-0"
            : "z-[120] w-[300px] max-w-[calc(100vw-16px)] p-3"
        }
      >
        {canRelink ? (
          <RelinkPopoverContent
            artifact={artifact}
            pageAgent={artifact.pageAgent ?? null}
            onClose={() => onOpenChange(false)}
            publishedSection={publishedDetails}
          />
        ) : (
          publishedDetails
        )}
      </PopoverContent>
    </Popover>
  );
}

export { publisherName };
