import type { ArtifactSummary } from "@oa/shared";
import { FormatIcon } from "@oa/ui";
import type {
  DragEvent,
  KeyboardEvent,
  MouseEvent,
  PointerEvent,
  ReactNode,
} from "react";
import { useFlag } from "../api/useFlag";
import { LibraryAsks } from "../foryou/waiting";
import { SyncedPill } from "../layout/DesktopWorkspace";
import { UserAvatar } from "../layout/UserAvatar";
import { SpaceMarker } from "../spaces/SpaceMarker";
import { AppLink } from "./AppLink";
import { relativeTime } from "./time";
import { META, STRETCH, TITLE_LINK } from "./ui";
import { WhoCanSeeBadge } from "./whoCanSee";

export type CardProps = {
  artifact: ArtifactSummary;
  controls?: ReactNode;
  meId?: string;
  /** The cross-space Library: show which space each artifact is in. */
  showSpace?: boolean;
  pinFolder?: string;
  pinRank?: number;
  /** When true, clicking the card/title toggles selection instead of navigating. */
  selecting?: boolean;
  /** Renders the selected accent outline (Section 5 DoR). */
  selected?: boolean;
  /** Root Library DoR v7 Phone 2 styling: trailing mobile checkbox and mobile "Selected" cue underneath the title row. */
  showSelectedCue?: boolean;
  /** Called when the card/title is clicked while selecting. */
  onToggleSelect?: (range: boolean) => void;
  /** #4194: drag-and-drop & context menu interaction props (only active when library.dnd_context_menu is ON). */
  draggable?: boolean;
  dragging?: boolean;
  contextMenuOpen?: boolean;
  onDragStart?: (e: DragEvent<HTMLElement>) => void;
  onDragEnd?: () => void;
  onContextMenu?: (e: MouseEvent<HTMLElement>) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void;
  onPointerDown?: (e: PointerEvent<HTMLElement>) => void;
  onPointerMove?: (e: PointerEvent<HTMLElement>) => void;
  onPointerUp?: () => void;
  onPointerCancel?: () => void;
  onClickCapture?: (e: MouseEvent<HTMLElement>) => void;
};

function Meta({
  artifact: a,
  meId,
  showSpace,
  pinFolder,
  selecting,
  slidesOn,
  hideFormatIcon = false,
}: CardProps & { slidesOn: boolean; hideFormatIcon?: boolean }) {
  const isSlides = a.format === "slides" && slidesOn;
  const displayFormat = a.format === "slides" && !slidesOn ? "html" : a.format;
  return (
    <div
      className={`flex flex-wrap items-center gap-[var(--oa-space-2)] ${META}`}
    >
      {!hideFormatIcon && (
        <FormatIcon format={displayFormat} size={14} decorative={isSlides} />
      )}
      {isSlides && <span>Slides</span>}
      {!selecting && <SyncedPill artifactId={a.id} />}
      <WhoCanSeeBadge artifact={a} meId={meId} />
      {pinFolder && (
        <span className="pin-folder" title={pinFolder}>
          {pinFolder}
        </span>
      )}
      {showSpace && <SpaceMarker space={a.space} />}
      <LibraryAsks a={a} />
      {a.lastAgent && <span>{a.lastAgent.name}</span>}
      {a.owner.id !== meId && (
        <UserAvatar
          name={a.owner.name ?? undefined}
          email={a.owner.email ?? a.owner.name ?? "Unknown"}
        />
      )}
      <time dateTime={a.updatedAt}>{relativeTime(a.updatedAt)}</time>
    </div>
  );
}

/** Lifts 1px with the stronger shadow on hover and keyboard focus; presses
    back down. The 1px edge is the ring in --oa-shadow-1/-2. */
const CARD = `lib-card ${STRETCH} flex min-w-0 flex-col gap-[var(--oa-space-2)] rounded-lg bg-card p-[var(--oa-space-3)] text-card-foreground shadow-[var(--oa-shadow-1)] transition-[box-shadow,transform] duration-(--oa-duration-fast) ease-(--oa-ease) hover:-translate-y-px hover:shadow-[var(--oa-shadow-2)] has-[a:focus-visible]:-translate-y-px has-[a:focus-visible]:shadow-[var(--oa-shadow-2)] has-[a:focus-visible]:outline-offset-2 active:translate-y-0 active:bg-[var(--oa-surface-2)] active:shadow-[var(--oa-shadow-1)] motion-reduce:hover:translate-y-0 motion-reduce:has-[a:focus-visible]:translate-y-0`;

export function ArtifactCard(p: CardProps) {
  const a = p.artifact;
  const slidesOn = useFlag("slides.enabled");
  const isSlides = a.format === "slides" && slidesOn;
  const displayFormat = a.format === "slides" && !slidesOn ? "html" : a.format;
  const extraClass =
    (p.draggable ? " oa-dnd-draggable" : "") +
    (p.dragging ? " oa-dnd-dragging-src" : "") +
    (p.contextMenuOpen ? " oa-ctx-target" : "");
  return (
    <article
      className={`${p.pinRank ? `pin-cap-row ${STRETCH}` : CARD}${extraClass}`}
      data-artifact-id={a.id}
      data-selected={p.selected ? "true" : undefined}
      data-dragging={p.dragging ? "true" : undefined}
      data-ctx-open={p.contextMenuOpen ? "true" : undefined}
      draggable={p.draggable}
      onDragStart={p.onDragStart}
      onDragEnd={p.onDragEnd}
      onContextMenu={p.onContextMenu}
      onKeyDown={p.onKeyDown}
      onPointerDown={p.onPointerDown}
      onPointerMove={p.onPointerMove}
      onPointerUp={p.onPointerUp}
      onPointerCancel={p.onPointerCancel}
      onClickCapture={p.onClickCapture}
    >
      {/* The format tile is always there; a thumbnail covers it, so a missing,
          broken or blank one never leaves an empty block. 4:3 on phones. */}
      {p.pinRank ? (
        <span className="pin-cap-rank">
          {String(p.pinRank).padStart(2, "0")}
        </span>
      ) : (
        <div className="lib-thumb relative aspect-[16/10] overflow-hidden rounded-md bg-background max-[600px]:aspect-[4/3]">
          <div
            className="flex h-full flex-col gap-[var(--oa-space-2)] overflow-hidden p-[var(--oa-space-3)] text-muted-foreground"
            aria-hidden={a.thumbnailUrl ? true : undefined}
          >
            <FormatIcon format={displayFormat} size={20} decorative />
            <span className="line-clamp-3 text-[length:var(--oa-text-md)] leading-[1.3] font-semibold [overflow-wrap:anywhere] text-foreground">
              {a.title}
            </span>
          </div>
          {a.thumbnailUrl && (
            <img
              src={a.thumbnailUrl}
              alt=""
              loading="lazy"
              draggable={p.draggable ? false : undefined}
              className="absolute inset-0 block size-full object-cover"
              onError={(e) => {
                e.currentTarget.hidden = true;
              }}
            />
          )}
        </div>
      )}
      {p.selecting ? (
        <div className="flex min-w-0 flex-col gap-1">
          <div className="libv2-card-title-row" data-card-title-row="">
            {p.controls && (
              <span
                className={`flex flex-none items-center${p.showSelectedCue ? " max-[600px]:order-last max-[600px]:ml-auto" : ""}`}
                data-card-select-control=""
              >
                {p.controls}
              </span>
            )}
            <FormatIcon
              format={displayFormat}
              size={14}
              decorative={isSlides}
            />
            <h3 className="min-w-0 flex-1 overflow-hidden text-[length:var(--oa-text-sm)] font-semibold">
              <AppLink
                className={`${TITLE_LINK} block min-w-0 truncate [overflow-wrap:anywhere] max-[600px]:line-clamp-2 max-[600px]:whitespace-normal`}
                href={`/a/${a.id}`}
                draggable={p.draggable ? false : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  p.onToggleSelect?.(e.shiftKey);
                }}
              >
                {a.title}
              </AppLink>
            </h3>
          </div>
          {p.selected && p.showSelectedCue && (
            <span className="libv2-card-selected-cue" data-card-selected-cue="">
              Selected
            </span>
          )}
        </div>
      ) : (
        <h3 className="min-w-0 overflow-hidden text-[length:var(--oa-text-sm)] font-semibold">
          <AppLink
            className={`${TITLE_LINK} block min-w-0 overflow-hidden [overflow-wrap:anywhere] max-[600px]:line-clamp-2`}
            href={`/a/${a.id}`}
            draggable={p.draggable ? false : undefined}
          >
            {a.title}
          </AppLink>
        </h3>
      )}
      {!p.pinRank && (
        <Meta
          {...p}
          slidesOn={slidesOn}
          hideFormatIcon={Boolean(p.selecting)}
        />
      )}
      {!p.selecting && p.controls && (
        <div
          className={
            p.pinRank
              ? "relative z-[1] ml-auto"
              : "absolute top-2 right-2 z-[1]"
          }
        >
          {p.controls}
        </div>
      )}
    </article>
  );
}
