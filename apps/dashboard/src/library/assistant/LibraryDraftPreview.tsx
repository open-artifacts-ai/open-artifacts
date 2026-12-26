import type { LibraryDraft, LibraryDraftFormat } from "@oa/shared";
import { type Ref, useState } from "react";
import { Markdown } from "../../viewer/comments/Markdown";

export const FORMAT_LABEL: Record<LibraryDraftFormat, string> = {
  doc: "Doc",
  html: "HTML",
  slides: "Slides",
};

const two = (n: number) => String(n).padStart(2, "0");

/** The unsaved page, as it will be saved. */
export function LibraryDraftPreview({
  draft,
  formats,
  disabled,
  selected,
  selectRef,
  onFormat,
}: {
  draft: LibraryDraft;
  formats: readonly LibraryDraftFormat[];
  disabled: boolean;
  /** The format in the picker: the draft's, or one not yet asked for. */
  selected: LibraryDraftFormat;
  selectRef: Ref<HTMLSelectElement>;
  onFormat: (format: LibraryDraftFormat) => void;
}) {
  return (
    <div className="oa-lib-preview">
      <div className="oa-lib-row">
        <b>Preview</b>
        <select
          ref={selectRef}
          className="oa-lib-btn oa-lib-push"
          aria-label="Format"
          value={selected}
          disabled={disabled}
          onChange={(e) => onFormat(e.target.value as LibraryDraftFormat)}
        >
          {formats.map((f) => (
            <option key={f} value={f}>
              {FORMAT_LABEL[f]}
            </option>
          ))}
        </select>
      </div>
      <DraftBody draft={draft} />
    </div>
  );
}

/** The page itself, as both the preview and the thread's draft card show it. */
export function DraftBody({
  draft,
}: {
  draft: Pick<LibraryDraft, "format" | "title" | "content" | "slides">;
}) {
  const [page, setPage] = useState(0);
  const slides = draft.slides ?? [];
  const slide = slides[Math.min(page, slides.length - 1)];
  return (
    <>
      <div className="oa-lib-slide">
        {draft.format === "slides" && slide ? (
          <>
            <small>
              {draft.title} {" / "}
              {two(page + 1)} OF {two(slides.length)}
            </small>
            <b>{slide.title}</b>
            <p>{slide.text}</p>
          </>
        ) : draft.format === "html" ? (
          <>
            <small>{draft.title}</small>
            {/* No scripts and no same origin: this is model-written HTML. */}
            <iframe
              title={`Preview of ${draft.title}`}
              sandbox=""
              srcDoc={draft.content}
            />
          </>
        ) : (
          <>
            <b>{draft.title}</b>
            <Markdown body={draft.content ?? ""} />
          </>
        )}
      </div>
      {draft.format === "slides" && slides.length > 1 && (
        <div className="oa-lib-row">
          {page > 0 && (
            <button
              type="button"
              className="oa-lib-btn"
              onClick={() => setPage(page - 1)}
            >
              ← Previous slide
            </button>
          )}
          {page < slides.length - 1 && (
            <button
              type="button"
              className="oa-lib-btn"
              onClick={() => setPage(page + 1)}
            >
              Next slide →
            </button>
          )}
        </div>
      )}
    </>
  );
}
