import {
  QUICK_CAPTURE_FOLDER_NAME,
  type QuickCapturePayload,
} from "@oa/desktop-core";
import {
  type ChangeEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDialogFocusTrap } from "../hooks/useDialogFocusTrap.ts";
import type { DesktopOs } from "../types.ts";
import "./quick-capture.css";

export type QuickCaptureTab = "url" | "clipboard" | "note" | "screen";
type ViewState = "form" | "busy" | "saved" | "signed-out";

export interface QuickCaptureFolderOption {
  readonly id: string;
  readonly name: string;
}

export interface QuickCaptureSaveResult {
  readonly id: string;
  readonly version?: number;
  readonly url: string;
  readonly title?: string;
}

export interface QuickCaptureModalProps {
  os: DesktopOs;
  open: boolean;
  signedIn?: boolean;
  workspaceName?: string;
  clipboardPreview?: QuickCapturePayload | null;
  folders?: readonly QuickCaptureFolderOption[];
  onSave: (payload: QuickCapturePayload) => Promise<QuickCaptureSaveResult>;
  onOpenArtifact?: (url: string) => void;
  onEditDefaults?: () => void;
  onSignIn?: () => void;
  onClose: () => void;
}

const DEFAULT_CAPTURES_VALUE = "__captures__";
const EMPTY_FOLDERS: readonly QuickCaptureFolderOption[] = [];

function initialTabFromPreview(
  preview: QuickCapturePayload | null | undefined,
): QuickCaptureTab {
  if (!preview) return "url";
  if (preview.kind === "image") return "screen";
  if (preview.kind === "text") return "clipboard";
  if (preview.kind === "note") return "note";
  return "url";
}

function isSafeHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function LockBadge() {
  return (
    <span className="oa-qc-private">
      <svg
        width="13"
        height="13"
        viewBox="0 0 16 16"
        stroke="currentColor"
        fill="none"
        strokeWidth="1.5"
        aria-hidden="true"
      >
        <rect x="3" y="7" width="10" height="7" rx="2" />
        <path d="M5 7V5a3 3 0 016 0v2" />
      </svg>
      Only me
    </span>
  );
}

function CloseIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function MonitorIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect width="20" height="14" x="2" y="3" rx="2" />
      <line x1="8" x2="16" y1="21" y2="21" />
      <line x1="12" x2="12" y1="17" y2="21" />
    </svg>
  );
}

function CheckCircleIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
      <path d="m16 9-5.5 5.5L8 12" />
    </svg>
  );
}

function FolderIcon({ isRoot }: { isRoot?: boolean }) {
  if (isRoot) {
    return (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect width="7" height="7" x="3" y="3" rx="1" />
        <rect width="7" height="7" x="14" y="3" rx="1" />
        <rect width="7" height="7" x="14" y="14" rx="1" />
        <rect width="7" height="7" x="3" y="14" rx="1" />
      </svg>
    );
  }
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </svg>
  );
}

/**
 * Desktop Quick Capture popover modal (`Cmd+Shift+O` / `Ctrl+Shift+O`)
 * matching approved DoR v6 (`#desktop`).
 */
export function QuickCaptureModal({
  os,
  open,
  signedIn = true,
  workspaceName = "Workspace",
  clipboardPreview,
  folders = EMPTY_FOLDERS,
  onSave,
  onOpenArtifact,
  onEditDefaults,
  onSignIn,
  onClose,
}: QuickCaptureModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const folderBtnRef = useRef<HTMLButtonElement | null>(null);
  const folderMenuRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attemptRef = useRef(0);

  const [view, setView] = useState<ViewState>(signedIn ? "form" : "signed-out");
  const [tab, setTab] = useState<QuickCaptureTab>(() =>
    initialTabFromPreview(clipboardPreview),
  );
  const [urlValue, setUrlValue] = useState("");
  const [clipboardText, setClipboardText] = useState("");
  const [noteText, setNoteText] = useState("");
  const [screenDataUrl, setScreenDataUrl] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [savedResult, setSavedResult] = useState<QuickCaptureSaveResult | null>(
    null,
  );
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [selectedFolderValue, setSelectedFolderValue] = useState(
    DEFAULT_CAPTURES_VALUE,
  );

  const folderOptions = useMemo(() => {
    const base: Array<{
      value: string;
      label: string;
      isRoot?: boolean;
      isDefaultCaptures?: boolean;
    }> = [{ value: "", label: "None (Library root)", isRoot: true }];
    const existingCaptures = folders.find(
      (f) =>
        f.name.trim().toLowerCase() === QUICK_CAPTURE_FOLDER_NAME.toLowerCase(),
    );
    if (!existingCaptures) {
      base.push({
        value: DEFAULT_CAPTURES_VALUE,
        label: QUICK_CAPTURE_FOLDER_NAME,
        isDefaultCaptures: true,
      });
    }
    for (const f of folders) {
      base.push({
        value: f.id,
        label: f.name,
        isDefaultCaptures: existingCaptures?.id === f.id,
      });
    }
    return base;
  }, [folders]);

  const selectedFolder = folderOptions.find(
    (f) => f.value === selectedFolderValue,
  ) ??
    folderOptions.find((f) => f.isDefaultCaptures) ??
    folderOptions[0] ?? {
      value: DEFAULT_CAPTURES_VALUE,
      label: QUICK_CAPTURE_FOLDER_NAME,
      isDefaultCaptures: true,
    };

  const folderOptionsRef = useRef(folderOptions);
  folderOptionsRef.current = folderOptions;

  useEffect(() => {
    if (!open) return;
    attemptRef.current += 1;
    setError("");
    setSavedResult(null);
    setFolderMenuOpen(false);
    setView(signedIn ? "form" : "signed-out");
    setTab(initialTabFromPreview(clipboardPreview));
    setUrlValue(
      clipboardPreview?.kind === "url" ? clipboardPreview.content : "",
    );
    setClipboardText(
      clipboardPreview?.kind === "text" ? clipboardPreview.content : "",
    );
    setNoteText(
      clipboardPreview?.kind === "note" ? clipboardPreview.content : "",
    );
    setScreenDataUrl(
      clipboardPreview?.kind === "image" ? clipboardPreview.imageDataUrl : null,
    );
    const defaultOpt = folderOptionsRef.current.find(
      (f) => f.isDefaultCaptures,
    );
    setSelectedFolderValue(defaultOpt?.value ?? DEFAULT_CAPTURES_VALUE);
  }, [open, signedIn, clipboardPreview]);

  useEffect(() => {
    if (!open || view !== "form") return;
    if (tab === "url") {
      urlInputRef.current?.focus();
    } else if (tab === "clipboard" || tab === "note") {
      textareaRef.current?.focus();
    }
  }, [open, view, tab]);

  useEffect(() => {
    if (!folderMenuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (
        target &&
        !folderBtnRef.current?.contains(target) &&
        !folderMenuRef.current?.contains(target)
      ) {
        setFolderMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [folderMenuOpen]);

  const handleEscape = useCallback(() => {
    if (folderMenuOpen) {
      setFolderMenuOpen(false);
      folderBtnRef.current?.focus();
      return;
    }
    onClose();
  }, [folderMenuOpen, onClose]);

  useDialogFocusTrap(dialogRef, open, handleEscape);

  const handleSave = useCallback(async () => {
    if (!signedIn) {
      setView("signed-out");
      return;
    }
    setError("");
    const folderId =
      selectedFolderValue === DEFAULT_CAPTURES_VALUE
        ? undefined
        : selectedFolderValue === ""
          ? null
          : selectedFolderValue;

    let payload: QuickCapturePayload;
    if (tab === "url") {
      const trimmed = urlValue.trim();
      if (!isSafeHttpUrl(trimmed)) {
        setError("Enter a complete http:// or https:// link.");
        return;
      }
      payload = { kind: "url", content: trimmed, folderId };
    } else if (tab === "clipboard") {
      const trimmed = clipboardText.trim();
      if (!trimmed) {
        setError("Add some text before saving.");
        return;
      }
      payload = { kind: "text", content: trimmed, folderId };
    } else if (tab === "note") {
      const trimmed = noteText.trim();
      if (!trimmed) {
        setError("Add some text before saving.");
        return;
      }
      payload = { kind: "note", content: trimmed, folderId };
    } else {
      if (!screenDataUrl) {
        setError("Attach or paste a screenshot before saving.");
        return;
      }
      payload = { kind: "image", imageDataUrl: screenDataUrl, folderId };
    }

    const attempt = ++attemptRef.current;
    setView("busy");
    try {
      const result = await onSave(payload);
      if (attemptRef.current !== attempt) return;
      setSavedResult(result);
      setView("saved");
    } catch (err) {
      if (attemptRef.current !== attempt) return;
      setView("form");
      setError(
        err instanceof Error
          ? err.message
          : "Could not save. Check the destination and try again.",
      );
    }
  }, [
    signedIn,
    selectedFolderValue,
    tab,
    urlValue,
    clipboardText,
    noteText,
    screenDataUrl,
    onSave,
  ]);

  const handlePasteText = useCallback(async () => {
    setError("");
    try {
      const text = await navigator.clipboard?.readText?.();
      if (text?.trim()) {
        setClipboardText(text);
      } else {
        setError("Clipboard text is empty.");
      }
    } catch {
      setError("Could not read clipboard. Paste text directly into the box.");
    }
  }, []);

  const handlePasteImage = useCallback(async () => {
    setError("");
    try {
      if (!navigator.clipboard?.read) {
        setError("Choose a PNG file to attach a screenshot.");
        return;
      }
      const items = await navigator.clipboard.read();
      for (const item of items) {
        if (item.types.includes("image/png")) {
          const blob = await item.getType("image/png");
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result ?? ""));
            reader.onerror = () => reject(new Error("Read failed"));
            reader.readAsDataURL(blob);
          });
          if (dataUrl.startsWith("data:image/png;base64,")) {
            setScreenDataUrl(dataUrl);
            return;
          }
        }
      }
      setError("No PNG image found on clipboard.");
    } catch {
      setError("Could not read clipboard image. Choose a PNG file instead.");
    }
  }, []);

  const handleChoosePngFile = useCallback(
    (ev: ChangeEvent<HTMLInputElement>) => {
      const file = ev.target.files?.[0];
      if (!file) return;
      if (file.type !== "image/png") {
        setError("Choose a PNG screenshot image.");
        return;
      }
      setError("");
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result ?? "");
        if (result.startsWith("data:image/png;base64,")) {
          setScreenDataUrl(result);
        } else {
          setError("Could not read that PNG file.");
        }
      };
      reader.onerror = () => setError("Could not read that PNG file.");
      reader.readAsDataURL(file);
    },
    [],
  );

  const handleFieldKeyDown = useCallback(
    (ev: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        void handleSave();
      }
    },
    [handleSave],
  );

  const handleFolderKeyDown = useCallback(
    (ev: KeyboardEvent<HTMLDivElement>) => {
      const opts = Array.from(
        folderMenuRef.current?.querySelectorAll<HTMLElement>(
          '[role="option"]',
        ) ?? [],
      );
      if (opts.length === 0) return;
      const idx = Math.max(
        0,
        opts.indexOf(document.activeElement as HTMLElement),
      );
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        opts[(idx + 1) % opts.length]?.focus();
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        opts[(idx - 1 + opts.length) % opts.length]?.focus();
      } else if (ev.key === "Home") {
        ev.preventDefault();
        opts[0]?.focus();
      } else if (ev.key === "End") {
        ev.preventDefault();
        opts[opts.length - 1]?.focus();
      } else if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        const val = opts[idx]?.dataset.value;
        if (val !== undefined) {
          setSelectedFolderValue(val);
          setFolderMenuOpen(false);
          folderBtnRef.current?.focus();
        }
      } else if (ev.key === "Tab") {
        setFolderMenuOpen(false);
      }
    },
    [],
  );

  if (!open) return null;

  const shortcutText = os === "mac" ? "⌘ ⇧ O" : "Ctrl+Shift+O";

  return (
    <div
      className="oa-qc-scrim"
      onPointerDown={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="oa-qc-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="oa-qc-title"
      >
        {view === "signed-out" && (
          <>
            <div className="oa-qc-line">
              <h2 id="oa-qc-title">
                <i className="oa-qc-seal">
                  <MonitorIcon />
                </i>
                Sign in to save
              </h2>
              <button
                type="button"
                className="oa-qc-btn ghost close"
                aria-label="Close"
                onClick={onClose}
              >
                <CloseIcon />
              </button>
            </div>
            <p className="oa-qc-block">
              Sign in to {workspaceName} to continue. Review the destination
              before saving.
            </p>
            <div className="oa-qc-quickresume">
              <button
                type="button"
                className="oa-qc-btn go"
                onClick={() => {
                  onClose();
                  onSignIn?.();
                }}
              >
                Sign in
              </button>
            </div>
          </>
        )}

        {view === "busy" && (
          <>
            <div className="oa-qc-line">
              <h2 id="oa-qc-title">
                <i className="oa-qc-seal">
                  <MonitorIcon />
                </i>
                Saving privately...
              </h2>
              <button
                type="button"
                className="oa-qc-btn ghost close"
                aria-label="Close"
                onClick={onClose}
              >
                <CloseIcon />
              </button>
            </div>
            <div className="oa-qc-block" role="status">
              <progress className="oa-qc-progress" aria-label="Working" />
              <p>{selectedFolder.label} · Only me</p>
            </div>
            <div className="oa-qc-end">
              <button
                type="button"
                className="oa-qc-btn"
                onClick={() => {
                  attemptRef.current += 1;
                  setView("form");
                }}
              >
                Cancel
              </button>
            </div>
          </>
        )}

        {view === "saved" && (
          <>
            <div className="oa-qc-line">
              <h2 id="oa-qc-title">
                <i className="oa-qc-seal">
                  <CheckCircleIcon />
                </i>
                Saved to {selectedFolder.label}
              </h2>
              <button
                type="button"
                className="oa-qc-btn ghost close"
                aria-label="Close"
                onClick={onClose}
              >
                <CloseIcon />
              </button>
            </div>
            <div className="oa-qc-block oa-qc-saved-body">
              <LockBadge />
              <p>
                {workspaceName} · {selectedFolder.label}
              </p>
              <p>No AI credits used.</p>
            </div>
            <div className="oa-qc-end">
              <button
                type="button"
                className="oa-qc-btn go"
                onClick={() => {
                  if (savedResult?.url) onOpenArtifact?.(savedResult.url);
                  onClose();
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M5 12h14" />
                  <path d="m12 5 7 7-7 7" />
                </svg>
                Open page
              </button>
            </div>
          </>
        )}

        {view === "form" && (
          <>
            <div className="oa-qc-line">
              <h2 id="oa-qc-title">
                <i className="oa-qc-seal">
                  <MonitorIcon />
                </i>
                Quick capture
                <kbd>{shortcutText}</kbd>
              </h2>
              <button
                type="button"
                className="oa-qc-btn ghost close"
                aria-label="Close"
                onClick={onClose}
              >
                <CloseIcon />
              </button>
            </div>

            <fieldset className="oa-qc-seg" aria-label="Capture type">
              {(
                [
                  ["url", "URL"],
                  ["clipboard", "Clipboard"],
                  ["note", "Note"],
                  ["screen", "Screen"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={tab === key}
                  onClick={() => {
                    setTab(key);
                    setError("");
                  }}
                >
                  {label}
                </button>
              ))}
            </fieldset>

            {tab === "url" && (
              <div className="oa-qc-block">
                <label htmlFor="oa-qc-url">Page URL</label>
                <div className="oa-qc-input-wrap">
                  <span className="oa-qc-anchor" aria-hidden="true">
                    <svg
                      width="15"
                      height="15"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                    </svg>
                  </span>
                  <input
                    ref={urlInputRef}
                    id="oa-qc-url"
                    type="url"
                    className="oa-qc-input with-icon"
                    value={urlValue}
                    placeholder="https://example.org/article"
                    onChange={(ev) => {
                      setUrlValue(ev.target.value);
                      if (error) setError("");
                    }}
                    onKeyDown={handleFieldKeyDown}
                  />
                </div>
                <p>Public pages and PDFs</p>
              </div>
            )}

            {tab === "clipboard" && (
              <div className="oa-qc-block">
                <label htmlFor="oa-qc-clipboard">Clipboard text</label>
                <textarea
                  ref={textareaRef}
                  id="oa-qc-clipboard"
                  className="oa-qc-textarea"
                  value={clipboardText}
                  placeholder="Paste text here"
                  onChange={(ev) => {
                    setClipboardText(ev.target.value);
                    if (error) setError("");
                  }}
                  onKeyDown={handleFieldKeyDown}
                />
                <button
                  type="button"
                  className="oa-qc-btn ghost inline-action"
                  onClick={() => void handlePasteText()}
                >
                  Paste from clipboard
                </button>
              </div>
            )}

            {tab === "note" && (
              <div className="oa-qc-block">
                <label htmlFor="oa-qc-note">Quick note</label>
                <textarea
                  ref={textareaRef}
                  id="oa-qc-note"
                  className="oa-qc-textarea"
                  value={noteText}
                  placeholder="What would you like to remember?"
                  onChange={(ev) => {
                    setNoteText(ev.target.value);
                    if (error) setError("");
                  }}
                  onKeyDown={handleFieldKeyDown}
                />
              </div>
            )}

            {tab === "screen" && (
              <div className="oa-qc-block">
                <div className="oa-qc-sample">
                  <div className="oa-qc-thumb">
                    {screenDataUrl ? (
                      <img src={screenDataUrl} alt="Screenshot preview" />
                    ) : (
                      <svg
                        width="20"
                        height="20"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <rect
                          width="18"
                          height="18"
                          x="3"
                          y="3"
                          rx="2"
                          ry="2"
                        />
                        <circle cx="9" cy="9" r="2" />
                        <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
                      </svg>
                    )}
                  </div>
                  <div className="oa-qc-sample-body">
                    <b>Current screen</b>
                    <p>
                      {screenDataUrl
                        ? "Review before saving"
                        : "Paste a screenshot or choose a PNG file"}
                    </p>
                  </div>
                </div>
                <div className="oa-qc-screen-actions">
                  <button
                    type="button"
                    className="oa-qc-btn ghost inline-action"
                    onClick={() => void handlePasteImage()}
                  >
                    Paste from clipboard
                  </button>
                  <button
                    type="button"
                    className="oa-qc-btn ghost inline-action"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    Choose PNG
                  </button>
                  <input
                    ref={fileInputRef}
                    className="oa-qc-file-input"
                    type="file"
                    accept="image/png"
                    onChange={handleChoosePngFile}
                  />
                </div>
              </div>
            )}

            <div className="oa-qc-hint">
              <div className="oa-qc-line">
                <label htmlFor="oa-qc-workspace" className="oa-qc-plain-label">
                  Workspace
                </label>
                <select
                  id="oa-qc-workspace"
                  className="oa-qc-select"
                  value={workspaceName}
                  disabled
                  aria-label="Workspace"
                >
                  <option value={workspaceName}>{workspaceName}</option>
                </select>
              </div>

              <section className="oa-qc-pick">
                <div className="oa-qc-line oa-qc-pick-head">
                  <label id="oa-qc-folder-label" htmlFor="oa-qc-folder-btn">
                    Folder
                  </label>
                  <LockBadge />
                </div>
                <div className="oa-qc-folder-wrap">
                  <button
                    ref={folderBtnRef}
                    id="oa-qc-folder-btn"
                    type="button"
                    className="oa-qc-btn oa-qc-folder-btn"
                    aria-haspopup="listbox"
                    aria-expanded={folderMenuOpen}
                    aria-labelledby="oa-qc-folder-label oa-qc-folder-btn"
                    onClick={() => {
                      setFolderMenuOpen((prev) => !prev);
                    }}
                  >
                    <FolderIcon isRoot={selectedFolder.isRoot} />
                    <span>{selectedFolder.label}</span>
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.75"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                  </button>
                  {folderMenuOpen && (
                    <div
                      ref={folderMenuRef}
                      className="oa-qc-folder-list"
                      role="listbox"
                      aria-label="Folder"
                      onKeyDown={handleFolderKeyDown}
                    >
                      {folderOptions.map((opt) => {
                        const selected = opt.value === selectedFolderValue;
                        return (
                          <button
                            key={opt.value || "root"}
                            type="button"
                            role="option"
                            tabIndex={-1}
                            aria-selected={selected}
                            data-value={opt.value}
                            className={
                              opt.isRoot
                                ? "oa-qc-folder-opt root"
                                : "oa-qc-folder-opt"
                            }
                            onClick={() => {
                              setSelectedFolderValue(opt.value);
                              setFolderMenuOpen(false);
                              folderBtnRef.current?.focus();
                            }}
                          >
                            <FolderIcon isRoot={opt.isRoot} />
                            <span>{opt.label}</span>
                            {selected && (
                              <svg
                                width="14"
                                height="14"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.75"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden="true"
                              >
                                <path d="M20 6 9 17l-5-5" />
                              </svg>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
                <div className="oa-qc-footroute">
                  <small>
                    {selectedFolder.isDefaultCaptures
                      ? "Default folder"
                      : "This capture only"}
                  </small>
                  {onEditDefaults && (
                    <button
                      type="button"
                      className="oa-qc-btn ghost link"
                      onClick={() => {
                        onClose();
                        onEditDefaults();
                      }}
                    >
                      Edit defaults
                    </button>
                  )}
                </div>
              </section>
            </div>

            {error && (
              <div className="oa-qc-failure" role="alert">
                {error}
              </div>
            )}

            <div className="oa-qc-line oa-qc-rule">
              <small>Saving uses no AI credits.</small>
              <button
                type="button"
                className="oa-qc-btn go"
                onClick={() => void handleSave()}
                disabled={tab === "screen" && !screenDataUrl}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z" />
                </svg>
                Save ↵
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
