import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useOnboardingEvents } from "../api/onboardingEvents";
import { effectiveTheme } from "../theme";
import { useTheme } from "../viewer/useTheme";
import runtimeUrl from "./exampleRuntime.js?url&no-inline";
import { buildExampleHtml } from "./exampleTemplate";
import { type ExampleDef, exampleLabel } from "./inspirationData";

// Only explicit preview selections. The sandboxed example keeps its contents
// and input values private, including when copied into a member's Library.
export function useExamplePreview() {
  const [example, setExample] = useState<ExampleDef | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const track = useOnboardingEvents();
  useLayoutEffect(() => {
    if (!example) {
      opener.current?.focus({ preventScroll: true });
      opener.current = null;
    }
  }, [example]);
  function select(next: ExampleDef | null, trigger?: HTMLButtonElement) {
    // Clicks don't always focus buttons in WebKit. Only a card sets the
    // opener, so switching examples inside the dialog keeps the same target.
    if (trigger) opener.current = trigger;
    if (next && next.id !== example?.id)
      track?.({
        event: "onboarding_demo_interacted",
        demo: next.thumb === "calc" ? "calculator" : "example_preview",
      });
    setExample(next);
  }
  return [example, select] as const;
}

function PreviewContent({
  example,
  onClose,
}: {
  example: ExampleDef;
  onClose: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const theme = useTheme();
  // srcdoc inherits the dashboard's script-src. Keep the opaque sandbox and
  // load a same-origin asset even if the script is below Vite's inline limit.
  // Sample the initial theme only. Replacing srcDoc resets the user's inputs.
  const srcDoc = useMemo(
    () => buildExampleHtml(example, runtimeUrl, effectiveTheme()),
    [example],
  );
  const syncTheme = useCallback(() => {
    // Opaque frames require "*". Send only the appearance, including when
    // the preference changed while the script was loading.
    frame.current?.contentWindow?.postMessage(
      { oa: 1, type: "theme", theme },
      "*",
    );
  }, [theme]);
  useEffect(syncTheme, [syncTheme]);
  useEffect(() => {
    // The sandbox has an opaque origin. Only the live preview may dismiss it.
    const handleMessage = ({ source, data }: MessageEvent) => {
      if (
        source &&
        source === frame.current?.contentWindow &&
        data?.oa === 1 &&
        data.type === "example-escape"
      )
        onClose();
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [onClose]);
  return (
    <iframe
      ref={frame}
      onLoad={syncTheme}
      title={`Live preview: ${example.title}`}
      srcDoc={srcDoc}
      sandbox="allow-scripts"
      style={{
        width: "100%",
        height: "100%",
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
  const closeRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);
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
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="preview-sheet">
        <div className="preview-header">
          <h2 className="preview-title">{example.title}</h2>
          <span className={`ex-format ${example.pillClass}`}>
            {exampleLabel(example)}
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
            ref={closeRef}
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
          <PreviewContent example={example} onClose={onClose} />
        </div>
      </div>
    </div>
  );
}
