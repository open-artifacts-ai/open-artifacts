import { type ExampleDef, exampleLabel } from "./inspirationData";

function ExampleThumb({ example }: { example: ExampleDef }) {
  if (example.thumb === "checklist") {
    return (
      <>
        {example.tasks.slice(0, 3).map(([task, owner], index) => (
          <div className="m-row" key={task}>
            <span className="m-row-main">
              <span
                className={index === 0 ? "m-chk on" : "m-chk"}
                aria-hidden="true"
              >
                {index === 0 && "✓"}
              </span>
              {task}
            </span>
            <span className="m-row-muted">{owner}</span>
          </div>
        ))}
      </>
    );
  }
  if (example.thumb === "doc") {
    return (
      <>
        <div className="m-doc-h">For review</div>
        <div className="m-doc-p">{example.questions[0]}</div>
        <div className="m-row m-row-bottom">
          <span className="m-row-accent">Open questions</span>
          <span className="m-row-muted">{example.questions.length}</span>
        </div>
      </>
    );
  }
  if (example.thumb === "slides") {
    return (
      <div className="m-slide">
        <div className="m-slide-top">
          <span>REVIEW</span>
          <span>Slide 2 / {example.slides.length}</span>
        </div>
        <div className="m-slide-h">{example.slides[1][0]}</div>
        <div className="m-bars" aria-hidden="true">
          <i style={{ height: "36%" }} />
          <i style={{ height: "54%" }} />
          <i style={{ height: "72%" }} />
          <i className="hi" style={{ height: "96%" }} />
        </div>
      </div>
    );
  }
  return (
    <>
      <div className="m-calc-top">
        <strong className="m-calc-val">{example.metric}</strong>
      </div>
      {example.sliders.map(([label, value, min, max]) => (
        <div className="m-calc-row" key={label}>
          <div className="m-calc-lbl">
            {label} · {value.toLocaleString("en-US")}
          </div>
          <div className="m-slider-bar">
            <div
              className="m-slider-fill"
              style={{ width: `${(100 * (value - min)) / (max - min)}%` }}
            />
          </div>
        </div>
      ))}
    </>
  );
}

export function ExampleCard({
  example,
  copied,
  onPreview,
  onCopy,
}: {
  example: ExampleDef;
  copied: boolean;
  onPreview: (example: ExampleDef, trigger: HTMLButtonElement) => void;
  onCopy: () => void;
}) {
  return (
    <div className="ex-card" data-testid={`example-card-${example.id}`}>
      <button
        type="button"
        className="ex-thumb"
        aria-label={`Preview ${example.title}`}
        onClick={(event) => onPreview(example, event.currentTarget)}
      >
        <ExampleThumb example={example} />
      </button>
      <div className="ex-body">
        <span className={`ex-format ${example.pillClass}`}>
          {exampleLabel(example)}
        </span>
        <h3 className="ex-title">{example.title}</h3>
        <p className="ex-desc">{example.desc}</p>
        <div className="ex-actions">
          <button
            type="button"
            className="btn xs"
            onClick={(event) => onPreview(example, event.currentTarget)}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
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
