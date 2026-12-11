import type { ReactNode } from "react";
import type { ExampleDef } from "./inspirationData";

export function ExampleCard({
  example,
  copied,
  onPreview,
  onCopy,
  thumb,
}: {
  example: ExampleDef;
  copied: boolean;
  onPreview: () => void;
  onCopy: () => void;
  thumb: ReactNode;
}) {
  return (
    <div className="ex-card" data-testid={`example-card-${example.id}`}>
      <button
        type="button"
        className="ex-thumb"
        aria-label={`Preview ${example.title}`}
        onClick={onPreview}
      >
        {thumb}
      </button>
      <div className="ex-body">
        <span className={`ex-format ${example.pillClass}`}>
          {example.format}
        </span>
        <h3 className="ex-title">{example.title}</h3>
        <p className="ex-desc">{example.desc}</p>
        <div className="ex-actions">
          <button type="button" className="btn xs ghost" onClick={onPreview}>
            Preview
          </button>
          <button
            type="button"
            className={`btn xs${copied ? "" : " accent"}`}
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
              "Copy to Library"
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
