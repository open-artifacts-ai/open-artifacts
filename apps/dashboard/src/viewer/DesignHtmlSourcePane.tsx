import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CodeMirrorEditor } from "./source/CodeMirrorEditor";

// Keep this lazy chunk free of runtime `@oa/shared` imports (see EditSourcePane):
// the host passes the byte cap and the preview in.

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * Edit source for one HTML Artboard (#4539): Live Preview of the saved board on
 * the left, a CodeMirror pane on the right. Saves are explicit (Apply to
 * artboard or Cmd/Ctrl+S), one version each. The draft is only ever text in
 * the editor; it is never rendered on the app origin.
 */
export default function DesignHtmlSourcePane({
  src,
  version,
  maxBytes,
  loadKey,
  load,
  preview,
  previewSize,
  previewLabel,
  canApply,
  saving,
  onApply,
  onClose,
  onDirtyChange,
  closeRequest,
}: {
  /** The board's path inside the Design, such as artboards/checkout.html. */
  src: string;
  /** The version a save would build on; the foot says Saves as v{version + 1}. */
  version: number;
  maxBytes: number;
  /** Changes when the saved file does, so the pane reads the new bytes. */
  loadKey: string;
  load: (signal: AbortSignal) => Promise<string>;
  /** The saved board, rendered by the host. */
  preview: ReactNode;
  previewSize: { width: number; height: number };
  previewLabel: string;
  canApply: boolean;
  saving: boolean;
  /** Resolves true when the save landed. */
  onApply: (text: string) => Promise<boolean>;
  onClose: () => void;
  /** Tells the host whether closing would lose typing, so it can ask first. */
  onDirtyChange?: (dirty: boolean) => void;
  /** A new value asks to close: the pane confirms first when it holds unsaved typing. */
  closeRequest?: number;
}) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [loadError, setLoadError] = useState("");
  const [baseline, setBaseline] = useState("");
  const [draft, setDraft] = useState("");
  const [confirming, setConfirming] = useState(false);
  // Newer saved text that arrived while the draft held unsaved typing.
  const [incoming, setIncoming] = useState<string>();
  const [scale, setScale] = useState(1);
  const room = useRef<HTMLDivElement>(null);
  const baselineRef = useRef("");
  const draftRef = useRef("");
  const dirty = status === "ready" && draft !== baseline;
  const bytes = useMemo(() => utf8Bytes(draft), [draft]);
  const tooLarge = bytes > maxBytes;
  const empty = draft.length === 0;
  // A collaborator's text must never be overwritten silently: Apply waits until
  // the user reloads the latest file (which replaces the draft).
  const stale = incoming !== undefined;
  const canSave = dirty && !tooLarge && !empty && canApply && !saving && !stale;
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);
  const lastClose = useRef(closeRequest);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `load` is rebuilt each render; the file key drives the read.
  useEffect(() => {
    const ctrl = new AbortController();
    void load(ctrl.signal)
      .then((text) => {
        if (ctrl.signal.aborted) return;
        // A clean buffer follows the new file. Unsaved typing keeps its own
        // baseline: a different file means someone else saved, and the user
        // decides (Reload latest) before anything can be applied over it.
        const untouched = draftRef.current === baselineRef.current;
        if (untouched) {
          baselineRef.current = text;
          draftRef.current = text;
          setBaseline(text);
          setDraft(text);
          setIncoming(undefined);
        } else if (text !== baselineRef.current) {
          setIncoming(text);
        } else {
          setIncoming(undefined);
        }
        setStatus("ready");
      })
      .catch((failure: unknown) => {
        if (ctrl.signal.aborted) return;
        setLoadError(
          failure instanceof Error ? failure.message : "Couldn't load source.",
        );
        setStatus("error");
      });
    return () => ctrl.abort();
  }, [loadKey]);

  useEffect(() => {
    const node = room.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const measure = () =>
      setScale(
        Math.min(1, Math.max(0.1, node.clientWidth / previewSize.width)),
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [previewSize.width]);

  const apply = () => {
    if (!canSave) return;
    const text = draftRef.current;
    void onApply(text).then((saved) => {
      if (!saved) return;
      baselineRef.current = text;
      setBaseline(text);
    });
  };
  const close = () => {
    if (dirty) setConfirming(true);
    else onClose();
  };
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (closeRequest === lastClose.current) return;
    lastClose.current = closeRequest;
    closeRef.current();
  }, [closeRequest]);
  const reloadLatest = () => {
    if (incoming === undefined) return;
    baselineRef.current = incoming;
    draftRef.current = incoming;
    setBaseline(incoming);
    setDraft(incoming);
    setIncoming(undefined);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // The Canvas owns single-key shortcuts; nothing typed here may reach them.
    event.stopPropagation();
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (confirming) setConfirming(false);
    else close();
  };

  return (
    <section
      className="oa-design-source"
      data-design-source-pane=""
      aria-label={`Edit source for ${src}`}
      onKeyDown={onKeyDown}
    >
      <div className="oa-design-source-preview">
        <div className="oa-design-source-head">
          <span>
            Live Preview <span className="oa-design-source-kind">HTML</span>
          </span>
          <span>Sibling boards untouched</span>
        </div>
        <div ref={room} className="oa-design-source-room">
          <div
            className="oa-design-source-ring"
            data-design-source-preview=""
            style={{
              width: previewSize.width * scale,
              height: previewSize.height * scale,
            }}
          >
            <div
              style={{
                width: previewSize.width,
                height: previewSize.height,
                transform: `scale(${scale})`,
                transformOrigin: "top left",
              }}
            >
              {preview}
            </div>
          </div>
          <span className="sr-only">{previewLabel}</span>
        </div>
      </div>
      <div className="oa-design-source-cm">
        <div className="oa-design-source-bar">
          <span data-design-source-file="">{src}</span>
          <span className="oa-design-source-tag">CodeMirror 6 · Scoped</span>
        </div>
        <div className="oa-design-source-body">
          {status === "ready" ? (
            <CodeMirrorEditor
              fileKey={src}
              value={draft}
              language="html"
              ariaLabel={`Source of ${src}`}
              onChange={(next) => {
                draftRef.current = next;
                setDraft(next);
              }}
              onSaveShortcut={apply}
            />
          ) : status === "loading" ? (
            <p className="oa-design-source-note" role="status">
              Loading source
            </p>
          ) : (
            <p className="oa-design-source-note" role="alert">
              {loadError}
            </p>
          )}
        </div>
        {(tooLarge || empty) && dirty && (
          <p
            className="oa-design-source-note oa-design-source-warn"
            role="alert"
            data-design-source-limit=""
          >
            {tooLarge
              ? `This file is ${bytes.toLocaleString()} bytes. An HTML Artboard can hold at most ${maxBytes.toLocaleString()} bytes.`
              : "An HTML Artboard file cannot be empty."}
          </p>
        )}
        {stale && (
          <div
            className="oa-design-source-confirm"
            role="alert"
            data-design-source-stale=""
          >
            <span>
              {src} changed since you started editing. Reloading replaces your
              unsaved changes.
            </span>
            <div className="oa-design-source-acts">
              <button
                type="button"
                className="oa-design-source-btn"
                data-design-source-reload=""
                onClick={reloadLatest}
              >
                Reload latest
              </button>
            </div>
          </div>
        )}
        {confirming && (
          <div
            className="oa-design-source-confirm"
            role="alertdialog"
            aria-label="Discard unsaved changes"
            data-design-source-confirm=""
          >
            <span>Discard your unsaved changes to {src}?</span>
            <div className="oa-design-source-acts">
              <button
                type="button"
                className="oa-design-source-btn"
                data-design-source-keep=""
                onClick={() => setConfirming(false)}
              >
                Keep editing
              </button>
              <button
                type="button"
                className="oa-design-source-btn"
                data-design-source-discard=""
                onClick={onClose}
              >
                Discard
              </button>
            </div>
          </div>
        )}
        <div className="oa-design-source-foot">
          <span className="oa-design-source-meta">Saves as v{version + 1}</span>
          <div className="oa-design-source-acts">
            <button
              type="button"
              className="oa-design-source-btn"
              data-design-source-close=""
              onClick={close}
            >
              Close
            </button>
            <button
              type="button"
              className="oa-design-source-btn oa-design-source-primary"
              data-design-source-apply=""
              disabled={!canSave}
              onClick={apply}
            >
              Apply to artboard
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
