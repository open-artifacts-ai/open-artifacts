// #3929 · Studio v3 SfVZrNEeCdcWjEp9, tinted-icon treatment.
import { MAX_PINS_PER_FOLDER } from "@oa/shared";
import { Button, DropdownMenuItem, DropdownMenuSeparator } from "@oa/ui/shadcn";
import { OFFLINE_PINS, type PinAction } from "../api/pins";
import type { ContextMenuItemDef } from "./ContextMenu";
import { NEEDS_MY_ANSWER } from "./NeedsMyAnswer";
import type { LibraryPins } from "./useLibraryPins";
import "./pins.css";

export function PinGlyph({ outline = false }: { outline?: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill={outline ? "none" : "currentColor"}
      aria-hidden="true"
      className="pin-glyph"
    >
      {outline ? (
        <path
          stroke="currentColor"
          strokeWidth="1.5"
          d="M9.8 2.4 13.6 6.2l-2.2.9-1.7 1.7.3 2.2L7.7 8.7 3 13.4M7.7 8.7 5.2 6.2l2.2.3 1.7-1.7.7-2.4Z"
        />
      ) : (
        <path d="M9.8 2.2a.75.75 0 0 1 1.06 0l2.94 2.94a.75.75 0 0 1-.27 1.24l-2.28.86-1.8 1.8.32 2.24a.75.75 0 0 1-1.27.64L6.3 9.72 3.18 12.84a.75.75 0 1 1-1.06-1.06L5.24 8.66 3.04 6.46a.75.75 0 0 1 .64-1.27l2.24.32 1.8-1.8.86-2.28a.75.75 0 0 1 1.22-.23Z" />
      )}
    </svg>
  );
}

export function PinButton({ pin }: { pin: PinAction }) {
  const title = pin.limited
    ? "Folder pin limit reached (10/10)"
    : pin.pinned
      ? "Unpin"
      : "Pin to top";
  return (
    <button
      type="button"
      className="pin-btn"
      title={title}
      aria-label={title}
      aria-pressed={pin.pinned}
      disabled={pin.limited || pin.pending}
      onClick={pin.toggle}
    >
      <PinGlyph outline={!pin.pinned} />
    </button>
  );
}

export function pinMenuAction(pin: PinAction): ContextMenuItemDef {
  const { count } = pin.location;
  return {
    id: "pin",
    label: pin.limited
      ? "Pin to top (limit)"
      : pin.pinned
        ? "Unpin from top"
        : "Pin to top",
    icon: <PinGlyph />,
    detail:
      count === undefined ? undefined : (
        <span className="pin-menu-count">
          {count} / {MAX_PINS_PER_FOLDER}
        </span>
      ),
    disabled: pin.pending || pin.limited,
    onSelect: pin.toggle,
  };
}

export function PinMenuItem({
  pin,
  viewer = false,
}: {
  pin: PinAction;
  viewer?: boolean;
}) {
  const action = pinMenuAction(pin);
  const label =
    viewer && !pin.limited
      ? `${pin.pinned ? "Unpin from" : "Pin to top of"} ${pin.location.name}`
      : action.label;
  return (
    <>
      <DropdownMenuItem
        disabled={action.disabled}
        onSelect={action.onSelect}
        className="pin-menu-action"
      >
        {action.icon}
        <span className="min-w-0 truncate" title={label}>
          {label}
        </span>
        {(!viewer || !pin.pinned) && action.detail}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
    </>
  );
}

export function PinnedBadge() {
  return (
    <span className="pin-viewer-badge">
      <PinGlyph />
      Pinned
    </span>
  );
}

export function PinFilters({
  pins,
  asks,
  needsCount,
  onAsks,
}: {
  pins: NonNullable<LibraryPins["toolbar"]>;
  asks?: boolean;
  needsCount?: string;
  onAsks?: () => void;
}) {
  return (
    <div className="pin-quick-pills">
      {onAsks && (
        <button
          type="button"
          className="pin-pill"
          aria-pressed={!!asks}
          onClick={onAsks}
        >
          {NEEDS_MY_ANSWER}{" "}
          {needsCount !== undefined && (
            <span className="pin-pill-count">{needsCount}</span>
          )}
        </button>
      )}
      <button
        type="button"
        className="pin-pill"
        aria-pressed={pins.active}
        onClick={pins.toggle}
      >
        <PinGlyph /> Pinned{" "}
        {pins.count !== undefined && (
          <span className="pin-pill-count">{pins.count}</span>
        )}
      </button>
    </div>
  );
}

export function PinHeading({
  count,
  regular = false,
  global = false,
  full = false,
}: {
  count?: number;
  regular?: boolean;
  global?: boolean;
  full?: boolean;
}) {
  return (
    <div className="pin-sec-head">
      <h2 className={regular ? "pin-sec-label" : "pin-sec-label is-pinned"}>
        {!regular && <PinGlyph />}
        {regular ? "Artifacts" : "Pinned"}{" "}
        {count === undefined && full && !regular && (
          <span className="pin-cap is-full">Limit reached</span>
        )}
        {count !== undefined && (
          <span className={full && !regular ? "pin-cap is-full" : "pin-cap"}>
            {count}
            {!regular && !global && ` / ${MAX_PINS_PER_FOLDER}`}
            {full && !regular && " · Limit reached"}
          </span>
        )}
      </h2>
      {!global && (!regular || full) && (
        <span className="pin-hint">
          {regular
            ? "Pin action disabled until under 10"
            : full
              ? "Unpin any item to free a slot"
              : "Most recently pinned first"}
        </span>
      )}
    </div>
  );
}

export function PinReadError({
  error,
  offline,
  retry,
}: Pick<LibraryPins, "error" | "offline" | "retry">) {
  if (!error) return null;
  return (
    <div role="alert" className="flex items-center gap-3">
      <span>Couldn’t load pins</span>
      {offline && <span>{OFFLINE_PINS}</span>}
      <Button type="button" variant="outline" size="sm" onClick={retry}>
        Retry
      </Button>
    </div>
  );
}

export function PinStatus({ pins }: { pins: LibraryPins }) {
  if (pins.error) return <PinReadError {...pins} />;
  if (!pins.only || pins.loading || pins.items.length || pins.more) return null;
  return (
    <div className="pin-empty-card">
      <div className="pin-empty-icon">
        <PinGlyph outline />
      </div>
      <h2>No pinned artifacts yet</h2>
      <p>
        Pin artifacts from any card or row, the right-click menu, or the viewer
        ••• menu to keep them anchored at the top of their folder and here.
      </p>
      <button
        type="button"
        className="libv2-btn"
        onClick={pins.toolbar?.toggle}
      >
        Show all artifacts
      </button>
    </div>
  );
}

export function MorePins({ pins }: { pins: LibraryPins }) {
  return pins.more && !pins.error ? (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="self-start"
      disabled={pins.loadingMore}
      onClick={pins.loadMore}
    >
      {pins.loadingMore ? "Loading…" : "Load more pins"}
    </Button>
  ) : null;
}
