import { useEffect, useMemo, useState } from "react";
import type { LoadedSourceFile, SourceFileMeta } from "../useEditSource";
import { CodeMirrorEditor } from "./CodeMirrorEditor";
import { buildHtmlPreviewDoc, buildMarkdownPreviewDoc } from "./preview";

const PREVIEW_DEBOUNCE_MS = 180;
const MOBILE_PREVIEW_QUERY = "(max-width: 860px)";
// Keep this lazy chunk free of runtime `@oa/shared` / `../frame` imports so the
// bundler never hoists `@oa/shared` + Zod schemas into a shared chunk evaluated
// before `main.tsx`'s `import "./zod-config"` (`config({ jitless: true })`).
const DEFAULT_SANDBOX_ATTR =
  "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads";

function safePreviewUrl(u: string | null): string | null {
  if (!u) return null;
  try {
    const p = new URL(u);
    return (p.protocol === "https:" || p.protocol === "http:") &&
      p.origin !== location.origin
      ? u
      : null;
  } catch {
    return null;
  }
}

function defaultVersionFileUrl(
  artifactId: string,
  version: number,
  path: string,
): string {
  const encodedPath = path
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
  return `/api/v1/artifacts/${encodeURIComponent(artifactId)}/versions/${version}/files/${encodedPath}`;
}

const LANGUAGE_LABELS: Record<string, string> = {
  html: "HTML",
  css: "CSS",
  scss: "SCSS",
  js: "JavaScript",
  jsx: "JSX",
  ts: "TypeScript",
  tsx: "TSX",
  md: "Markdown",
  mdx: "MDX",
  json: "JSON",
  jsonc: "JSONC",
  py: "Python",
  xml: "XML",
  sql: "SQL",
  yaml: "YAML",
  sh: "Shell",
  go: "Go",
  rs: "Rust",
  toml: "TOML",
  text: "Plain Text",
};

function languageLabel(lang: string): string {
  return LANGUAGE_LABELS[lang.toLowerCase()] ?? lang.toUpperCase();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function LockIcon() {
  return (
    <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
      <rect
        x="3.5"
        y="7.5"
        width="9"
        height="6"
        rx="1.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        d="M5.5 7.5V5.3a2.5 2.5 0 0 1 5 0v2.2"
      />
    </svg>
  );
}

export interface EditSourcePaneProps {
  artifactId: string;
  version: number;
  format: "html" | "markdown" | "code";
  theme: "light" | "dark";
  /** Cross-origin signed/public content URL for clean initial sandboxed preview. */
  contentUrl: string | null;
  /** Optional sandbox attribute passed from Shell (`SANDBOX`). */
  sandboxAttr?: string;
  /** Optional version-file download URL builder passed from Shell (`R.versionFile`). */
  getFileUrl?: (path: string) => string;
  files: readonly SourceFileMeta[];
  activePath: string | null;
  loadedByPath: ReadonlyMap<string, LoadedSourceFile>;
  dirtyPaths: ReadonlySet<string>;
  hasLocalEdits: boolean;
  entryText: string | null;
  editedCssFiles: ReadonlyMap<string, string>;
  onSelectPath: (path: string) => void;
  onFileChange: (path: string, nextText: string) => void;
  onSaveShortcut: () => void;
  onReloadFile: (path: string) => void;
  /** Present on HTML & Markdown artifacts; absent on `code` artifacts. */
  onBackToInline?: () => void;
  /** Optional label for the back button (default "Back to inline edit"). */
  backLabel?: string;
  flushing?: boolean;
}

/**
 * Lazy-loaded CodeMirror 6 Edit Source workspace (#4143 Slice 4).
 * Ported directly from Design of Record (52wt4fx944mGy6Yd):
 * - Top bar (`.oa-src-bar`) with active file pill / multi-file switcher + language badge
 *   + Split preview toggle (desktop) / Preview toggle (mobile) + Back to inline edit.
 * - Split grid (`.oa-src-grid`): CodeMirror 6 editor left, sandboxed live preview right
 *   (strictly opaque origin `sandbox="allow-scripts"` for HTML, `sandbox=""` for Markdown,
 *   or verified cross-origin `contentUrl` with `sandbox={SANDBOX}` — NEVER `allow-same-origin`!).
 */
export default function EditSourcePane({
  artifactId,
  version,
  format,
  theme,
  contentUrl,
  sandboxAttr = DEFAULT_SANDBOX_ATTR,
  getFileUrl,
  files,
  activePath,
  loadedByPath,
  dirtyPaths,
  hasLocalEdits,
  entryText,
  editedCssFiles,
  onSelectPath,
  onFileChange,
  onSaveShortcut,
  onReloadFile,
  onBackToInline,
  backLabel = "Back to inline edit",
  flushing = false,
}: EditSourcePaneProps) {
  const supportsPreview = format === "html" || format === "markdown";
  const [splitPreview, setSplitPreview] = useState(supportsPreview);
  const [mobilePreview, setMobilePreview] = useState(false);
  const [isCompact, setIsCompact] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(MOBILE_PREVIEW_QUERY).matches
      : false,
  );

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mq = window.matchMedia(MOBILE_PREVIEW_QUERY);
    const onChange = () => setIsCompact(mq.matches);
    onChange();
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  // Debounce live srcdoc preview generation so rapid typing stays smooth.
  const [debouncedPreviewDoc, setDebouncedPreviewDoc] = useState<string | null>(
    null,
  );
  useEffect(() => {
    if (!supportsPreview || entryText === null) {
      setDebouncedPreviewDoc(null);
      return;
    }
    const build = () => {
      if (format === "html") {
        setDebouncedPreviewDoc(buildHtmlPreviewDoc(entryText, editedCssFiles));
      } else {
        setDebouncedPreviewDoc(buildMarkdownPreviewDoc(entryText, theme));
      }
    };
    if (!hasLocalEdits) {
      build();
      return;
    }
    const timer = setTimeout(build, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [
    supportsPreview,
    entryText,
    editedCssFiles,
    format,
    theme,
    hasLocalEdits,
  ]);

  const activeMeta = useMemo(
    () => files.find((f) => f.path === activePath) ?? files[0] ?? null,
    [files, activePath],
  );
  const activeState = activeMeta
    ? loadedByPath.get(activeMeta.path)
    : undefined;
  const isMultiFile = files.length > 1;
  const safeUrl = safePreviewUrl(contentUrl);
  const resolveFileUrl = (path: string) =>
    getFileUrl
      ? getFileUrl(path)
      : defaultVersionFileUrl(artifactId, version, path);
  // Use real content-origin URL before any local edits; switch to opaque srcdoc
  // the moment local edits begin (or when no cross-origin contentUrl is present).
  const useContentOriginPreview =
    supportsPreview && !hasLocalEdits && safeUrl !== null;

  const showPreviewPane =
    supportsPreview && (isCompact ? mobilePreview : splitPreview);
  const showCodePane = !isCompact || !mobilePreview;

  const metaLang = activeMeta ? languageLabel(activeMeta.language) : "Text";
  const isBinaryActive =
    activeState?.status === "binary" ||
    (activeMeta !== null && !activeMeta.editableByMeta);

  return (
    <div
      className="oa-src-stage"
      data-edit-source-pane=""
      data-source-format={format}
    >
      <div className="oa-src-bar" data-source-toolbar="">
        <div className="oa-src-bar-left">
          {isMultiFile ? (
            <div
              className="oa-src-files"
              role="tablist"
              aria-label="Artifact bundle files"
              data-source-file-switcher=""
            >
              {files.map((file) => {
                const isSelected = file.path === activeMeta?.path;
                const st = loadedByPath.get(file.path);
                const isBinary =
                  !file.editableByMeta || st?.status === "binary";
                const isDirty = dirtyPaths.has(file.path);
                return (
                  <button
                    key={file.path}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className={`oa-src-file-tab${isBinary ? " oa-src-file-binary" : ""}`}
                    data-source-file-tab={file.path}
                    data-binary={isBinary ? "true" : undefined}
                    title={
                      isBinary
                        ? `${file.path} (binary asset, read-only)`
                        : file.path
                    }
                    onClick={() => onSelectPath(file.path)}
                  >
                    {isBinary && <LockIcon />}
                    <span className="oa-src-file-name">{file.path}</span>
                    {isDirty && (
                      <span className="oa-src-dirty-dot" aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
            activeMeta && (
              <span
                className="oa-src-pill"
                data-source-active-file={activeMeta.path}
              >
                {activeMeta.path}
              </span>
            )
          )}
          <span className="oa-src-meta" data-source-meta="">
            {isBinaryActive
              ? "Read-only · Binary"
              : `CodeMirror 6 · ${metaLang} · UTF-8`}
          </span>
        </div>

        <div className="oa-src-bar-right">
          {supportsPreview &&
            (isCompact ? (
              <button
                type="button"
                className="oa-ie-btn"
                data-source-mobile-preview-toggle=""
                aria-pressed={mobilePreview}
                onClick={() => setMobilePreview((v) => !v)}
              >
                {mobilePreview ? "Code" : "Preview"}
              </button>
            ) : (
              <button
                type="button"
                className="oa-ie-btn"
                data-source-split-toggle=""
                aria-pressed={splitPreview}
                onClick={() => setSplitPreview((v) => !v)}
              >
                Split preview
              </button>
            ))}
          {onBackToInline && (
            <button
              type="button"
              className="oa-ie-btn oa-src-back-inline"
              data-source-back-inline=""
              disabled={flushing}
              onClick={onBackToInline}
            >
              {backLabel}
            </button>
          )}
        </div>
      </div>

      <div
        className={`oa-src-grid${showPreviewPane && showCodePane ? "" : " oa-src-grid-single"}`}
        data-source-grid=""
      >
        {showCodePane && (
          <section
            className="oa-src-code-pane"
            aria-label={
              activeMeta
                ? `Source code for ${activeMeta.path}`
                : "Artifact source code"
            }
            data-source-code-pane=""
          >
            {!activeMeta || !activeState || activeState.status === "loading" ? (
              <div className="oa-src-status" aria-busy="true">
                Loading source…
              </div>
            ) : activeState.status === "binary" ? (
              <div className="oa-src-readonly" data-source-binary-notice="">
                <div className="oa-src-readonly-badge">
                  <LockIcon />
                  <span>Binary asset · Read-only</span>
                </div>
                <p className="oa-src-readonly-title">{activeMeta.path}</p>
                <p className="oa-src-readonly-desc">
                  {activeState.reason}. Binary files cannot be edited as UTF-8
                  text in Edit Source.
                </p>
                <div className="oa-src-readonly-meta">
                  <span>{activeMeta.contentType}</span>
                  {activeMeta.size > 0 && (
                    <span>· {formatBytes(activeMeta.size)}</span>
                  )}
                </div>
                <a
                  className="oa-ie-btn"
                  href={resolveFileUrl(activeMeta.path)}
                  download
                >
                  Download file
                </a>
              </div>
            ) : activeState.status === "too_large" ? (
              <div className="oa-src-readonly" data-source-too-large-notice="">
                <div className="oa-src-readonly-badge">
                  <LockIcon />
                  <span>Too large for browser edit</span>
                </div>
                <p className="oa-src-readonly-title">{activeMeta.path}</p>
                <p className="oa-src-readonly-desc">
                  This file ({formatBytes(activeState.size)}) exceeds the 256 KB
                  Edit Source limit. Download it or update via publish/MCP.
                </p>
                <a
                  className="oa-ie-btn"
                  href={resolveFileUrl(activeMeta.path)}
                  download
                >
                  Download file
                </a>
              </div>
            ) : activeState.status === "error" ? (
              <div className="oa-src-readonly" role="alert">
                <p className="oa-src-readonly-title">Couldn't load file</p>
                <p className="oa-src-readonly-desc">{activeState.message}</p>
                <button
                  type="button"
                  className="oa-ie-btn"
                  onClick={() => onReloadFile(activeMeta.path)}
                >
                  Retry
                </button>
              </div>
            ) : (
              <CodeMirrorEditor
                fileKey={`${artifactId}:${version}:${activeMeta.path}`}
                value={activeState.text}
                language={activeMeta.language}
                ariaLabel={`Edit source for ${activeMeta.path}`}
                onChange={(next) => onFileChange(activeMeta.path, next)}
                onSaveShortcut={onSaveShortcut}
              />
            )}
          </section>
        )}

        {showPreviewPane && (
          <div className="oa-src-prev-pane" data-source-preview-pane="">
            <div className="oa-src-prev-head">
              <span>Live Sandboxed Preview</span>
              <span className="oa-src-prev-origin">
                {useContentOriginPreview
                  ? "Content origin"
                  : format === "markdown"
                    ? "Sandboxed · Scriptless"
                    : "Opaque origin"}
              </span>
            </div>
            <div className="oa-src-prev-body">
              {useContentOriginPreview ? (
                <iframe
                  key={`content:${safeUrl}`}
                  className="oa-src-prev-frame"
                  data-source-preview-frame=""
                  title="Live sandboxed preview"
                  src={safeUrl}
                  sandbox={sandboxAttr}
                  referrerPolicy="no-referrer"
                />
              ) : debouncedPreviewDoc !== null ? (
                <iframe
                  className="oa-src-prev-frame"
                  data-source-preview-frame=""
                  title="Live sandboxed preview"
                  srcDoc={debouncedPreviewDoc}
                  sandbox={format === "markdown" ? "" : "allow-scripts"}
                  referrerPolicy="no-referrer"
                />
              ) : (
                <div className="oa-src-status" aria-busy="true">
                  Preparing sandboxed preview…
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
