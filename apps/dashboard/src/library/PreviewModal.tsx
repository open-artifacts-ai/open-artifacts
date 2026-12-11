import { useEffect, useRef } from "react";
import type { ExampleDef } from "./inspirationData";

function PreviewContent({ example }: { example: ExampleDef }) {
  const content: Record<string, { emoji: string; body: string }> = {
    checklist: {
      emoji: "☑️",
      body: "Interactive checklist with live checkboxes, owner filters, and a team decision poll. Try checking items off and voting.",
    },
    doc: {
      emoji: "📝",
      body: "Collaborative document with real-time editing, Suggesting mode, highlight-to-comment, and inline agent mentions.",
    },
    slides: {
      emoji: "📊",
      body: "Presentation slides with crisp visuals, speaker notes, Presenter Mode, and slide-level team comments.",
    },
    calc: {
      emoji: "🧮",
      body: "Interactive calculator with live sliders, instant chart updates, and 1-click PDF export.",
    },
  };
  const c = content[example.thumb] ?? content.checklist;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 16,
        padding: "40px 24px",
        textAlign: "center",
      }}
    >
      <span style={{ fontSize: 48 }} aria-hidden="true">
        {c.emoji}
      </span>
      <h3
        style={{
          margin: 0,
          fontSize: 18,
          fontWeight: 650,
          color: "var(--oa-text)",
        }}
      >
        {example.title}
      </h3>
      <p
        style={{
          margin: 0,
          fontSize: 13.5,
          color: "var(--oa-text-2)",
          maxWidth: 480,
          lineHeight: 1.55,
        }}
      >
        {c.body}
      </p>
      <p
        style={{
          margin: 0,
          fontSize: 12,
          color: "var(--oa-text-muted)",
          fontStyle: "italic",
        }}
      >
        Copy this template to your Library to interact with the full version.
      </p>
    </div>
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
