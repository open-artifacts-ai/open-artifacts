import type { ReactNode } from "react";
import type { ExampleDef } from "./inspirationData";

export function ExampleThumb({ type }: { type: ExampleDef["thumb"] }) {
  if (type === "checklist") {
    return (
      <>
        <div className="m-row">
          <span className="m-row-main">
            <span className="m-chk on" aria-hidden="true">
              &#10003;
            </span>
            Launch announcement
          </span>
          <span className="m-row-muted">Maya</span>
        </div>
        <div className="m-row">
          <span className="m-row-main">
            <span className="m-chk on" aria-hidden="true">
              &#10003;
            </span>
            Pricing FAQ links
          </span>
          <span className="m-row-muted">Leo</span>
        </div>
        <div className="m-row">
          <span className="m-row-main">
            <span className="m-chk" aria-hidden="true" />
            Approve hero visual
          </span>
          <span className="m-row-accent">Vote (4)</span>
        </div>
      </>
    );
  }
  if (type === "doc") {
    return (
      <>
        <div className="m-doc-h">Executive Summary</div>
        <div className="m-doc-p">
          Delivering a 6-week onboarding rollout with{" "}
          <span className="m-hl">dedicated weekly reviews</span> and live team
          sign-off.
        </div>
        <div className="m-row m-row-bottom">
          <span className="m-row-accent">@Agent</span>
          <span className="m-row-muted">Updated timeline table</span>
        </div>
      </>
    );
  }
  if (type === "slides") {
    return (
      <div className="m-slide">
        <div className="m-slide-top">
          <span>Q3 REVIEW</span>
          <span>Slide 2 / 5</span>
        </div>
        <div className="m-slide-h">Net retention reached 124%</div>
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
        <span className="m-row-muted">Est. Annual Savings</span>
        <strong className="m-calc-val">$48,200</strong>
      </div>
      <div className="m-calc-row">
        <div className="m-calc-lbl">Team seats (25)</div>
        <div className="m-slider-bar">
          <div className="m-slider-fill" style={{ width: "68%" }} />
        </div>
      </div>
      <div className="m-calc-row">
        <div className="m-calc-lbl">Hours saved / wk (4h)</div>
        <div className="m-slider-bar">
          <div className="m-slider-fill" style={{ width: "52%" }} />
        </div>
      </div>
    </>
  );
}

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
  thumb?: ReactNode;
}) {
  return (
    <div className="ex-card" data-testid={`example-card-${example.id}`}>
      <button
        type="button"
        className="ex-thumb"
        aria-label={`Preview ${example.title}`}
        onClick={onPreview}
      >
        {thumb ?? <ExampleThumb type={example.thumb} />}
      </button>
      <div className="ex-body">
        <span className={`ex-format ${example.pillClass}`}>
          {example.format}
        </span>
        <h3 className="ex-title">{example.title}</h3>
        <p className="ex-desc">{example.desc}</p>
        <div className="ex-actions">
          <button type="button" className="btn xs" onClick={onPreview}>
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
