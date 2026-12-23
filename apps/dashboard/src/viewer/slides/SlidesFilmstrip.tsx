import { SLIDES_LIMITS, type SlidesManifest } from "@oa/shared";
import { ChevronDown, ChevronUp, Copy, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { SlideThumb } from "./useSlideThumbs";

export interface SlidesFilmstripProps {
  slides: SlidesManifest["slides"];
  /** #5257: the picture of a slide, or why there is none. */
  thumb?: (slideId: string) => SlideThumb;
  /** A tile scrolled into or out of view: pictures in view are drawn first. */
  onInView?: (slideId: string, visible: boolean) => void;
  currentIndex: number;
  /** True when in Editing mode for an owner/editor (enables add/duplicate/reorder/delete). */
  canMutate: boolean;
  /** True while deck HTML is still loading before mutations can commit. */
  disabled?: boolean;
  /** An unsaved change must be settled first: stay on this slide (#5257). */
  locked?: boolean;
  onSelect: (index: number) => void;
  onAdd: () => void;
  onDuplicate: (index: number) => void;
  onReorder: (fromIndex: number, toIndex: number) => void;
  onDelete: (index: number) => void;
}

const NO_THUMB: SlideThumb = { status: "none" };

/** The slide itself, small and still. Its title stands in when it cannot be drawn. */
function Mini({
  thumb,
  label,
  onInView,
}: {
  thumb: SlideThumb;
  label: string;
  onInView?: (visible: boolean) => void;
}) {
  const el = useRef<HTMLSpanElement>(null);
  const report = useRef(onInView);
  report.current = onInView;
  useEffect(() => {
    if (!el.current) return;
    if (typeof IntersectionObserver === "undefined") {
      report.current?.(true);
      return () => report.current?.(false);
    }
    const seen = new IntersectionObserver(
      (entries) => report.current?.(entries.at(-1)?.isIntersecting ?? false),
      { rootMargin: "80px" },
    );
    seen.observe(el.current);
    return () => {
      seen.disconnect();
      report.current?.(false);
    };
  }, []);
  const src = "src" in thumb ? thumb.src : undefined;
  return (
    <span ref={el} className="oa-slides-film-pic" data-thumb={thumb.status}>
      {src ? (
        <img src={src} alt="" draggable={false} />
      ) : thumb.status === "loading" ? (
        "Loading…"
      ) : (
        label
      )}
    </span>
  );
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
  thumb,
  onInView,
  currentIndex,
  canMutate,
  disabled: notReady = false,
  locked = false,
  onSelect,
  onAdd,
  onDuplicate,
  onReorder,
  onDelete,
}: SlidesFilmstripProps) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [moreId, setMoreId] = useState<string | null>(null);
  const more = useRef<HTMLDivElement>(null);
  const disabled = notReady || locked;
  const moreIndex = slides.findIndex((s) => s.id === moreId);
  useEffect(() => {
    if (moreId === null) return;
    more.current?.querySelector<HTMLElement>("button:enabled")?.focus();
  }, [moreId]);
  const activeId = slides[currentIndex]?.id;
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (activeId === undefined) return;
    list.current
      ?.querySelector(`[data-active="true"]`)
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeId]);
  const strip = useRef<HTMLElement>(null);
  /** After a slide action the slide it left you on takes the keyboard. */
  const acted = useRef(false);
  const stopWatching = useRef(() => {});
  useEffect(() => () => stopWatching.current(), []);
  const focusActive = () =>
    list.current
      ?.querySelector<HTMLElement>('[data-active="true"] [data-slide-select]')
      ?.focus({ preventScroll: true });
  const act = (change: () => void) => {
    stopWatching.current();
    acted.current = true;
    // Whatever the person does next decides where the keyboard is.
    const over = () => {
      acted.current = false;
      stopWatching.current = () => {};
      window.removeEventListener("pointerdown", over, true);
      window.removeEventListener("keydown", over, true);
    };
    stopWatching.current = over;
    window.addEventListener("pointerdown", over, true);
    window.addEventListener("keydown", over, true);
    setMoreId(null);
    if (moreId !== null) focusActive();
    change();
  };
  const order = slides.map((s) => s.id).join("\n");
  // biome-ignore lint/correctness/useExhaustiveDependencies: when the slides or the chosen one change
  useEffect(() => {
    if (!acted.current) return;
    const at = document.activeElement;
    if (at && at !== document.body && !strip.current?.contains(at)) {
      acted.current = false;
      return;
    }
    focusActive();
  }, [order, activeId]);
  const closeMore = () => {
    const opener = list.current?.querySelector<HTMLElement>(
      `[data-slide-more="${moreIndex}"]:enabled`,
    );
    if (opener) opener.focus({ preventScroll: true });
    else focusActive();
    setMoreId(null);
  };
  const atSlideLimit = slides.length >= SLIDES_LIMITS.slides;
  const canDelete = canMutate && !disabled && slides.length > 1;

  return (
    <aside
      ref={strip}
      className="oa-slides-filmstrip"
      data-slides-filmstrip=""
      data-dragging={dragIndex !== null ? "" : undefined}
      aria-label="Slide filmstrip"
    >
      <div className="oa-slides-film-head">
        <span>Slides</span>
        <span data-slides-film-count="">{slides.length}</span>
      </div>
      <ol ref={list} className="oa-slides-film-list">
        {slides.map((slide, index) => {
          const isActive = index === currentIndex;
          const isDropTarget =
            dragIndex !== null && dropIndex === index && dragIndex !== index;
          const label = slide.title.trim() || `Slide ${index + 1}`;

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
                aria-current={isActive ? "true" : undefined}
                aria-label={`Select slide ${index + 1} · ${label}`}
                data-slide-select={index}
                disabled={locked && !isActive}
                onClick={() => onSelect(index)}
              >
                <Mini
                  thumb={thumb?.(slide.id) ?? NO_THUMB}
                  label={label}
                  onInView={
                    onInView && ((visible) => onInView(slide.id, visible))
                  }
                />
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
                        act(() => onReorder(index, index - 1));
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
                        act(() => onReorder(index, index + 1));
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
                        act(() => onDuplicate(index));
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
                        act(() => onDelete(index));
                      }}
                    >
                      <Trash2 className="size-3" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="oa-slides-film-more"
                      aria-label={`Slide ${index + 1} actions`}
                      aria-expanded={moreId === slide.id}
                      data-slide-more={index}
                      disabled={disabled}
                      onClick={(e) => {
                        e.stopPropagation();
                        setMoreId((id) => (id === slide.id ? null : slide.id));
                      }}
                    >
                      •••
                    </button>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {canMutate && moreIndex >= 0 && (
        // biome-ignore lint/a11y/noStaticElementInteractions: Escape closes the menu from any of its buttons
        <div
          ref={more}
          className="oa-slide-menu oa-slides-film-menu"
          data-slide-more-menu=""
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            closeMore();
          }}
        >
          <b>Slide {moreIndex + 1}</b>
          {(
            [
              [
                "Move up",
                moreIndex === 0,
                () => onReorder(moreIndex, moreIndex - 1),
              ],
              [
                "Move down",
                moreIndex === slides.length - 1,
                () => onReorder(moreIndex, moreIndex + 1),
              ],
              ["Duplicate", atSlideLimit, () => onDuplicate(moreIndex)],
              ["Delete slide", !canDelete, () => onDelete(moreIndex)],
            ] as const
          ).map(([name, off, change]) => (
            <button
              key={name}
              type="button"
              disabled={disabled || off}
              onClick={() => act(change)}
            >
              {name}
            </button>
          ))}
          <button type="button" onClick={closeMore}>
            Close
          </button>
        </div>
      )}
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
