import { useEffect, useMemo, useRef, useState } from "react";
import { useOnboardingEvents } from "../api/onboardingEvents";
import { buildExampleHtml, type ExampleDef } from "./inspirationData";

// Only explicit preview selections. The sandboxed example keeps its contents
// and input values private, including when copied into a member's Library.
export function useExamplePreview() {
  const [example, setExample] = useState<ExampleDef | null>(null);
  const track = useOnboardingEvents();
  function select(next: ExampleDef | null) {
    if (next && next.id !== example?.id)
      track?.({
        event: "onboarding_demo_interacted",
        demo: next.thumb === "calc" ? "calculator" : "example_preview",
      });
    setExample(next);
  }
  return [example, select] as const;
}

function PreviewContent({ example }: { example: ExampleDef }) {
  const srcDoc = useMemo(() => buildExampleHtml(example), [example]);
  return (
    <iframe
      title={`Live preview: ${example.title}`}
      srcDoc={srcDoc}
      sandbox="allow-scripts"
      style={{
        width: "100%",
        height: "100%",
        minHeight: 420,
        border: 0,
        display: "block",
        background: "var(--oa-bg, var(--oa-surface))",
      }}
    />
  );
}

export function PreviewModal({
  example,
  examples,
  copied,
  onSelect,
  onCopy,
  onClose,
}: {
  example: ExampleDef;
  examples: ExampleDef[];
  copied: boolean;
  onSelect: (ex: ExampleDef) => void;
  onCopy: () => void;
  onClose: () => void;
}) {
  const overlayRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [onClose]);

  return (
    <div
      className="preview-overlay"
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Preview: ${example.title}`}
      data-testid="preview-modal"
      onClick={(e) => {
        if (e.target === overlayRef.current) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className="preview-sheet">
        <div className="preview-header">
          <h2 className="preview-title">{example.title}</h2>
          <span className={`ex-format ${example.pillClass}`}>
            {example.format}
          </span>
          <button
            type="button"
            className={`btn sm${copied ? "" : " accent"}`}
            onClick={onCopy}
            disabled={copied}
          >
            {copied ? (
              <>
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="20 6 9 17 4 12" />
                </svg>
                Added
              </>
            ) : (
              "Copy to my Library"
            )}
          </button>
          <button
            type="button"
            className="btn sm icon-only"
            aria-label="Close preview"
            onClick={onClose}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="preview-tabs" role="tablist">
          {examples.map((ex) => (
            <button
              key={ex.id}
              type="button"
              role="tab"
              className="preview-tab"
              aria-selected={ex.id === example.id}
              onClick={() => onSelect(ex)}
            >
              {ex.title}
            </button>
          ))}
        </div>

        <div className="preview-body">
          <PreviewContent example={example} />
        </div>
      </div>
    </div>
  );
}
