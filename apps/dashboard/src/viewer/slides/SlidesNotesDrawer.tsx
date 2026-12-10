import { PRESENTER_NOTES_LIMITS } from "@oa/shared";

export interface SlidesNotesDrawerProps {
  open: boolean;
  slideIndex: number;
  slideId: string;
  slideTitle: string;
  value: string;
  onChange: (slideId: string, value: string) => void;
}

/**
 * Collapsible Speaker Notes drawer toggled via "Notes" in the Slides floating
 * bottom pill (`Bms6qWKRAGGem2U9` v3, #4232).
 * Edits editor-only `presenterNotes` per slide via silent auto-save (#4139).
 */
export function SlidesNotesDrawer({
  open,
  slideIndex,
  slideId,
  slideTitle,
  value,
  onChange,
}: SlidesNotesDrawerProps) {
  if (!open) return null;

  const cleanTitle = slideTitle.trim();
  return (
    <section
      className="oa-slides-notes-drawer"
      data-slides-notes-drawer=""
      aria-label="Speaker notes"
    >
      <div className="oa-slides-notes-head">
        <span data-slides-notes-label="">
          Speaker Notes · Slide {slideIndex + 1}
          {cleanTitle ? ` (${cleanTitle})` : ""}
        </span>
        <span className="oa-slides-notes-meta">
          Editor-only · Presenter Console
        </span>
      </div>
      <textarea
        className="oa-slides-notes-input"
        data-slides-notes-input=""
        aria-label={`Speaker notes for slide ${slideIndex + 1}`}
        placeholder="Add private speaker notes for Presenter Console…"
        value={value}
        maxLength={PRESENTER_NOTES_LIMITS.perSlideChars}
        onChange={(e) => onChange(slideId, e.target.value)}
      />
    </section>
  );
}
