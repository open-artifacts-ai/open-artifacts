import type { LibraryView } from "./viewPreference";
import "./libraryHeaderV2.css";

const GridIcon = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    aria-hidden="true"
  >
    <rect x="2.2" y="2.2" width="4.8" height="4.8" rx="1" />
    <rect x="9" y="2.2" width="4.8" height="4.8" rx="1" />
    <rect x="2.2" y="9" width="4.8" height="4.8" rx="1" />
    <rect x="9" y="9" width="4.8" height="4.8" rx="1" />
  </svg>
);

const ListIcon = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01" />
  </svg>
);

/** Segmented Grid / List view toggle shared by LibraryToolbarV2 and FolderView (DoR Section 5). */
export function ViewToggle({
  view,
  onView,
  label = "View layout",
  showLabels = false,
  size = "xs",
}: {
  view: LibraryView;
  onView: (v: LibraryView) => void;
  label?: string;
  /** When true, shows "Grid" / "List" labels on desktop and collapses to icons on phone (<=520px). */
  showLabels?: boolean;
  /** "xs" matches 26px toolbar buttons; "sm" matches 32px header buttons beside + New. */
  size?: "xs" | "sm";
}) {
  return (
    <fieldset
      className={`libv2-seg${size === "sm" ? " libv2-seg-sm" : ""} m-0`}
      aria-label={label}
    >
      <button
        type="button"
        className="libv2-seg-btn"
        data-view-option="grid"
        aria-label="Grid view"
        aria-pressed={view === "grid"}
        onClick={() => onView("grid")}
      >
        <GridIcon />
        {showLabels && <span className="libv2-mob-hide">Grid</span>}
      </button>
      <button
        type="button"
        className="libv2-seg-btn"
        data-view-option="list"
        aria-label="List view"
        aria-pressed={view === "list"}
        onClick={() => onView("list")}
      >
        <ListIcon />
        {showLabels && <span className="libv2-mob-hide">List</span>}
      </button>
    </fieldset>
  );
}
