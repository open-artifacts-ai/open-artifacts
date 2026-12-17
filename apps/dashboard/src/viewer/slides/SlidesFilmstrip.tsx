import { SLIDES_LIMITS, type SlidesManifest } from "@oa/shared";
import { ChevronDown, ChevronUp, Copy, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { extractSlideMiniStyles } from "./slideDeckHtml";

export interface SlidesFilmstripProps {
  slides: SlidesManifest["slides"];
  /** Current deck HTML used to extract each slide's miniature background & contrast colors. */
  deckHtml?: string | null;
  currentIndex: number;
  /** True when in Editing mode for an owner/editor (enables add/duplicate/reorder/delete). */
  canMutate: boolean;
  /** True while deck HTML is still loading before mutations can commit. */
  disabled?: boolean;
  onSelect: (index: number) => void;
  onAdd: () => void;
  onDuplicate: (index: number) => void;
  onReorder: (fromIndex: number, toIndex: number) => void;
  onDelete: (index: number) => void;
}

/**
 * Edit-only left filmstrip ported from locked Design of Record
 * (`Bms6qWKRAGGem2U9` v3, #4232).
 * - Hidden in Viewing and Present modes.
 * - Desktop: 158px vertical rail on the left.
 * - <=1040px / 390px: collapses into a horizontal scrollable strip above the stage (0px overflow).
 */
export function SlidesFilmstrip({
  slides,
  deckHtml,
  currentIndex,
  canMutate,
  disabled = false,
  onSelect,
  onAdd,
  onDuplicate,
  onReorder,
  onDelete,
}: SlidesFilmstripProps) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const miniStyles = useMemo(
    () => extractSlideMiniStyles(slides, deckHtml),
    [slides, deckHtml],
  );
  const atSlideLimit = slides.length >= SLIDES_LIMITS.slides;
  const canDelete = canMutate && !disabled && slides.length > 1;

  return (
    <aside
      className="oa-slides-filmstrip"
      data-slides-filmstrip=""
      data-dragging={dragIndex !== null ? "" : undefined}
      aria-label="Slide filmstrip"
    >
      <div className="oa-slides-film-head">
        <span>Slides</span>
        <span data-slides-film-count="">{slides.length}</span>
      </div>
      <ol className="oa-slides-film-list">
        {slides.map((slide, index) => {
          const isActive = index === currentIndex;
          const isDropTarget =
            dragIndex !== null && dropIndex === index && dragIndex !== index;
          const slideNum = String(index + 1).padStart(2, "0");
          const label = slide.title.trim() || `Slide ${index + 1}`;
          const miniStyle = miniStyles[slide.id];

          return (
            <li
              key={slide.id}
              className={`oa-slides-film-item${isActive ? " active" : ""}${isDropTarget ? " is-drop-target" : ""}`}
              data-slide-film-item={slide.id}
              data-slide-index={index}
              data-active={isActive ? "true" : undefined}
              draggable={canMutate && !disabled}
              onDragStart={(e) => {
                if (!canMutate || disabled) return;
                setDragIndex(index);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", String(index));
              }}
              onDragOver={(e) => {
                if (!canMutate || disabled || dragIndex === null) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (dropIndex !== index) setDropIndex(index);
              }}
              onDragLeave={() => {
                if (dropIndex === index) setDropIndex(null);
              }}
              onDrop={(e) => {
                if (!canMutate || disabled) return;
                e.preventDefault();
                const from =
                  dragIndex ??
                  Number.parseInt(e.dataTransfer.getData("text/plain"), 10);
                setDragIndex(null);
                setDropIndex(null);
                if (Number.isInteger(from) && from !== index) {
                  onReorder(from, index);
                }
              }}
              onDragEnd={() => {
                setDragIndex(null);
                setDropIndex(null);
              }}
            >
              <button
                type="button"
                className="oa-slides-film-mini"
                style={
                  miniStyle
                    ? {
                        background: miniStyle.background,
                        color: miniStyle.color,
                      }
                    : undefined
                }
                aria-current={isActive ? "true" : undefined}
                aria-label={`Select slide ${index + 1}: ${label}`}
                data-slide-select={index}
                onClick={() => onSelect(index)}
              >
                <span
                  className="oa-slides-film-mini-tag"
                  style={miniStyle ? { color: miniStyle.tagColor } : undefined}
                >
                  {slideNum} · {slide.id}
                </span>
                <span className="oa-slides-film-mini-title">{label}</span>
              </button>
              <div className="oa-slides-film-meta">
                <span>#{index + 1}</span>
                {canMutate && (
                  <div className="oa-slides-film-acts">
                    <button
                      type="button"
                      className="oa-slides-film-btn"
                      title="Move slide up"
                      aria-label={`Move slide ${index + 1} up`}
                      data-slide-move-up={index}
                      disabled={disabled || index === 0}
                      onClick={(e) => {
                        e.stopPropagation();
                        onReorder(index, index - 1);
                      }}
                    >
                      <ChevronUp className="size-3" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="oa-slides-film-btn"
                      title="Move slide down"
                      aria-label={`Move slide ${index + 1} down`}
                      data-slide-move-down={index}
                      disabled={disabled || index === slides.length - 1}
                      onClick={(e) => {
                        e.stopPropagation();
                        onReorder(index, index + 1);
                      }}
                    >
                      <ChevronDown className="size-3" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="oa-slides-film-btn"
                      title="Duplicate slide"
                      aria-label={`Duplicate slide ${index + 1}`}
                      data-slide-duplicate={index}
                      disabled={disabled || atSlideLimit}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDuplicate(index);
                      }}
                    >
                      <Copy className="size-3" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="oa-slides-film-btn is-danger"
                      title={
                        slides.length <= 1
                          ? "A deck must keep at least one slide"
                          : "Delete slide"
                      }
                      aria-label={`Delete slide ${index + 1}`}
                      data-slide-delete={index}
                      disabled={!canDelete}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDelete(index);
                      }}
                    >
                      <Trash2 className="size-3" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {canMutate && (
        <button
          type="button"
          className="oa-slides-add-btn"
          data-slides-add-btn=""
          disabled={disabled || atSlideLimit}
          onClick={onAdd}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          <span>Add slide</span>
        </button>
      )}
    </aside>
  );
}
