import { type ArtifactSummary, DOCS_UNIFY_MARKDOWN_FLAG } from "@oa/shared";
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
import { SpaceMarker } from "../spaces/SpaceMarker";
import { ReadOnlyPill } from "../viewer/ReadOnlyMarkdownBanner";
import { AppLink } from "./AppLink";
import { Snippet } from "./Snippet";
import { relativeTime } from "./time";
import { META, STRETCH, TITLE_LINK } from "./ui";
import { WhoCanSeeBadge } from "./whoCanSee";

export type ControlsSlot = "icon" | "button" | "none" | "pins";

function desktopGrid(showSpace: boolean, controlsSlot: ControlsSlot): string {
  if (showSpace) {
    if (controlsSlot === "pins") {
      return "min-[601px]:grid min-[601px]:grid-cols-[minmax(0,1fr)_minmax(112px,220px)_minmax(84px,124px)_minmax(72px,104px)_60px] min-[601px]:items-center";
    }
    if (controlsSlot === "button") {
      return "min-[601px]:grid min-[601px]:grid-cols-[minmax(0,1fr)_minmax(160px,260px)_minmax(84px,124px)_minmax(72px,104px)_92px] min-[601px]:items-center";
    }
    if (controlsSlot === "icon") {
      return "min-[601px]:grid min-[601px]:grid-cols-[minmax(0,1fr)_minmax(160px,260px)_minmax(84px,124px)_minmax(72px,104px)_32px] min-[601px]:items-center";
    }
    return "min-[601px]:grid min-[601px]:grid-cols-[minmax(0,1fr)_minmax(160px,260px)_minmax(84px,124px)_minmax(72px,104px)] min-[601px]:items-center";
  }
  if (controlsSlot === "pins") {
    return "min-[601px]:grid min-[601px]:grid-cols-[minmax(0,1fr)_minmax(112px,220px)_minmax(72px,104px)_60px] min-[601px]:items-center";
  }
  if (controlsSlot === "button") {
    return "min-[601px]:grid min-[601px]:grid-cols-[minmax(0,1fr)_minmax(160px,260px)_minmax(72px,104px)_92px] min-[601px]:items-center";
  }
  if (controlsSlot === "icon") {
    return "min-[601px]:grid min-[601px]:grid-cols-[minmax(0,1fr)_minmax(160px,260px)_minmax(72px,104px)_32px] min-[601px]:items-center";
  }
  return "min-[601px]:grid min-[601px]:grid-cols-[minmax(0,1fr)_minmax(160px,260px)_minmax(72px,104px)] min-[601px]:items-center";
}

const ROW_BASE = `lib-row ${STRETCH} flex flex-wrap items-center gap-x-[var(--oa-space-3)] gap-y-[var(--oa-space-1)] rounded-md bg-card px-[var(--oa-space-3)] py-[var(--oa-space-2)] text-card-foreground shadow-[var(--oa-shadow-1)] transition-colors duration-(--oa-duration-fast) ease-(--oa-ease) hover:bg-[var(--oa-surface-2)] has-[a:focus-visible]:outline-offset-[-2px] active:bg-[var(--oa-sunken)]`;

/** Desktop column header matching ArtifactRow's grid tracks; hidden on phones. */
export function LibraryListHeader({
  showSpace = true,
  controlsSlot = "icon",
}: {
  showSpace?: boolean;
  controlsSlot?: ControlsSlot;
}) {
  return (
    <div
      data-library-list-header=""
      className={`max-[600px]:hidden ${desktopGrid(showSpace, controlsSlot)} gap-x-[var(--oa-space-3)] px-[var(--oa-space-3)] text-[length:var(--oa-text-xs)] font-medium text-muted-foreground`}
    >
      <span>Name</span>
      <span>Who can see</span>
      {showSpace && <span>Folder</span>}
      <span>Changed</span>
      {controlsSlot !== "none" && <span aria-hidden="true" />}
    </div>
  );
}

export function ArtifactRow({
  artifact: a,
  controls,
  controlsSlot = "icon",
  snippet,
  showSpace = false,
  meId,
  selecting = false,
  showSync = false,
  selected = false,
  onToggleSelect,
  draggable,
  dragging = false,
  contextMenuOpen = false,
  onDragStart,
  onDragEnd,
  onContextMenu,
  onKeyDown,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onClickCapture,
}: {
  artifact: ArtifactSummary;
  controls?: ReactNode;
  controlsSlot?: ControlsSlot;
  snippet?: string;
  /** The cross-space Library: show which space each artifact is in. */
  showSpace?: boolean;
  meId?: string;
  /** When true, clicking the row/title toggles selection instead of navigating. */
  selecting?: boolean;
  showSync?: boolean;
  /** Renders the selected accent outline (Section 5 DoR). */
  selected?: boolean;
  /** Called when the row/title is clicked while selecting. */
  onToggleSelect?: (range: boolean) => void;
  /** #4194: drag-and-drop & context menu interaction props. */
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
}) {
  const unifyMarkdown = useFlag(DOCS_UNIFY_MARKDOWN_FLAG);
  const isSlides = a.format === "slides";
  const displayFormat =
    unifyMarkdown && a.format === "markdown" ? "doc" : a.format;
  const extraClass =
    (draggable ? " oa-dnd-draggable" : "") +
    (dragging ? " oa-dnd-dragging-src" : "") +
    (contextMenuOpen ? " oa-ctx-target" : "");
  const hasSubtitle = Boolean(
    (a.asksForYou ?? 0) > 0 ||
      (a.waiting && a.waiting.count > 0 && a.waiting.oldestSince) ||
      a.lastAgent,
  );
  return (
    <article
      className={`${ROW_BASE} ${desktopGrid(showSpace, controlsSlot)}${extraClass}`}
      data-artifact-id={a.id}
      data-selected={selected ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      data-ctx-open={contextMenuOpen ? "true" : undefined}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onClickCapture={onClickCapture}
    >
      {selecting ? (
        <div
          className="flex min-w-0 flex-col gap-[2px] overflow-hidden max-[600px]:order-1 max-[600px]:flex-1"
          data-row-title-cell=""
        >
          <div
            className="flex min-w-0 items-center gap-[7px]"
            data-row-title-line=""
          >
            {controls}
            <FormatIcon format={displayFormat} decorative={isSlides} />
            {isSlides && <span className="shrink-0">Slides</span>}
            {unifyMarkdown && a.markdownReadOnly && <ReadOnlyPill />}
            <AppLink
              className={`${TITLE_LINK} min-w-0 max-w-full truncate`}
              href={`/a/${a.id}`}
              draggable={draggable ? false : undefined}
              onClick={(e) => {
                e.preventDefault();
                onToggleSelect?.(e.shiftKey);
              }}
            >
              {a.title}
            </AppLink>
          </div>
          {hasSubtitle && (
            <div
              className="flex min-w-0 flex-wrap items-center gap-x-[var(--oa-space-2)] gap-y-[2px] pl-[calc(16px+7px+16px+7px)]"
              data-row-subtitle-line=""
            >
              <LibraryAsks a={a} />
              {a.lastAgent && (
                <span className={`truncate ${META}`}>{a.lastAgent.name}</span>
              )}
            </div>
          )}
          {snippet && (
            <p className="mt-[var(--oa-space-1)] mb-0 pl-[calc(16px+7px+16px+7px)] text-muted-foreground">
              <Snippet text={snippet} />
            </p>
          )}
        </div>
      ) : (
        <div
          className="flex min-w-0 items-center gap-[var(--oa-space-3)] max-[600px]:order-1 max-[600px]:flex-1"
          data-row-title-cell=""
        >
          <FormatIcon format={displayFormat} decorative={isSlides} />
          {isSlides && <span>Slides</span>}
          <div className="min-w-0 flex-1 overflow-hidden">
            <div className="flex min-w-0 flex-wrap items-center gap-x-[var(--oa-space-2)] gap-y-[2px]">
              <AppLink
                className={`${TITLE_LINK} min-w-0 max-w-full truncate`}
                href={`/a/${a.id}`}
                draggable={draggable ? false : undefined}
              >
                {a.title}
              </AppLink>
              {unifyMarkdown && a.markdownReadOnly && <ReadOnlyPill />}
              {showSync && <SyncedPill artifactId={a.id} />}
              <LibraryAsks a={a} />
              {a.lastAgent && (
                <span className={`truncate ${META}`}>{a.lastAgent.name}</span>
              )}
            </div>
            {snippet && (
              <p className="mt-[var(--oa-space-1)] mb-0 text-muted-foreground">
                <Snippet text={snippet} />
              </p>
            )}
          </div>
        </div>
      )}
      {/* Who can see column; on phones sits directly beneath the title on its own line. */}
      <div className="min-w-0 max-[600px]:order-3 max-[600px]:basis-full max-[600px]:pl-[calc(16px+var(--oa-space-3))]">
        <WhoCanSeeBadge artifact={a} meId={meId} />
      </div>
      {/* Folder and Changed: separate grid columns on desktop, compact sub-line on phones. */}
      <div className="min-[601px]:contents max-[600px]:order-4 max-[600px]:flex max-[600px]:basis-full max-[600px]:flex-wrap max-[600px]:items-center max-[600px]:gap-[var(--oa-space-2)] max-[600px]:pl-[calc(16px+var(--oa-space-3))]">
        {showSpace && (
          <div className="min-w-0">
            <SpaceMarker space={a.space} />
          </div>
        )}
        <time className={`whitespace-nowrap ${META}`} dateTime={a.updatedAt}>
          {relativeTime(a.updatedAt)}
        </time>
      </div>
      {controlsSlot !== "none" &&
        (selecting ? (
          <div
            className="hidden min-[601px]:block min-[601px]:min-h-8"
            aria-hidden="true"
          />
        ) : (
          <div className="flex items-center justify-end min-[601px]:min-h-8 max-[600px]:order-2">
            {controls}
          </div>
        ))}
    </article>
  );
}
