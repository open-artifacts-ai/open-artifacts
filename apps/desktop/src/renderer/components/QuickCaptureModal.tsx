import {
  MAX_QUICK_CAPTURE_IMAGE_BYTES,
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
type ViewState = "form" | "defaults" | "busy" | "saved" | "signed-out";

export interface QuickCaptureFolderOption {
  readonly id: string;
  readonly name: string;
  readonly depth?: number;
  readonly path?: string;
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
  shortcutLabel?: string;
  clipboardPreview?: QuickCapturePayload | null;
  folders?: readonly QuickCaptureFolderOption[];
  foldersLoading?: boolean;
  foldersError?: string;
  onRetryFolders?: () => void;
  defaultFolderId?: string | null;
  onSaveDefaultFolder?: (folderId: string | null | undefined) => void;
  onSave: (payload: QuickCapturePayload) => Promise<QuickCaptureSaveResult>;
  onOpenArtifact?: (url: string) => void;
  onEditDefaults?: () => void;
  onSignIn?: () => void;
  onClose: () => void;
}

const DEFAULT_CAPTURES_VALUE = "__captures__";
const ROOT_VALUE = "__root__";
const EMPTY_FOLDERS: readonly QuickCaptureFolderOption[] = [];
const AUTH_ERROR_RE =
  /\b401\b|unauthorized|authentication required|token expired|sign in again/i;

function isUnauthorizedError(err: unknown): boolean {
  const status = (err as { status?: unknown })?.status;
  if (status === 401) return true;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return AUTH_ERROR_RE.test(msg);
}

function defaultShortcutText(os: DesktopOs): string {
  if (os === "win") return "Ctrl+Shift+O";
  if (typeof navigator !== "undefined" && /Linux/i.test(navigator.platform)) {
    return "Ctrl+Shift+O";
  }
  return "⌘ ⇧ O";
}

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

function folderOptionValueFromDefault(
  defaultFolderId: string | null | undefined,
): string {
  if (defaultFolderId === null) return ROOT_VALUE;
  if (defaultFolderId === undefined) return DEFAULT_CAPTURES_VALUE;
  return defaultFolderId;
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
 * matching approved DoR v6 (`#desktop` & Capture destinations).
 */
export function QuickCaptureModal({
  os,
  open,
  signedIn = true,
  workspaceName = "Workspace",
  shortcutLabel,
  clipboardPreview,
  folders = EMPTY_FOLDERS,
  foldersLoading = false,
  foldersError = "",
  onRetryFolders,
  defaultFolderId,
  onSaveDefaultFolder,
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
  const sessionRef = useRef(0);
  const attemptRef = useRef(0);
  const userOverrodeFolderRef = useRef(false);

  const [view, setView] = useState<ViewState>(signedIn ? "form" : "signed-out");
  const [authExpired, setAuthExpired] = useState(false);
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
  const [folderMenuUp, setFolderMenuUp] = useState(false);
  const [savedDefaultValue, setSavedDefaultValue] = useState(() =>
    folderOptionValueFromDefault(defaultFolderId),
  );
  const [draftDefaultValue, setDraftDefaultValue] = useState(() =>
    folderOptionValueFromDefault(defaultFolderId),
  );
  const [selectedFolderValue, setSelectedFolderValue] = useState(() =>
    folderOptionValueFromDefault(defaultFolderId),
  );

  const folderOptions = useMemo(() => {
    const base: Array<{
      value: string;
      label: string;
      depth: number;
      path: string;
      isRoot?: boolean;
      isDefaultCaptures?: boolean;
    }> = [
      {
        value: ROOT_VALUE,
        label: "None (Library root)",
        depth: 0,
        path: "Library",
        isRoot: true,
      },
    ];
    const existingCaptures = folders.find(
      (f) =>
        f.name.trim().toLowerCase() === QUICK_CAPTURE_FOLDER_NAME.toLowerCase(),
    );
    if (!existingCaptures) {
      base.push({
        value: DEFAULT_CAPTURES_VALUE,
        label: QUICK_CAPTURE_FOLDER_NAME,
        depth: 0,
        path: QUICK_CAPTURE_FOLDER_NAME,
        isDefaultCaptures: true,
      });
    }
    for (const f of folders) {
      base.push({
        value: f.id,
        label: f.name,
        depth: Math.max(0, Math.min(f.depth ?? 0, 6)),
        path: f.path || f.name,
        isDefaultCaptures: existingCaptures?.id === f.id,
      });
    }
    return base;
  }, [folders]);

  const effectiveDefaultValue = useMemo(() => {
    if (savedDefaultValue === ROOT_VALUE) {
      return ROOT_VALUE;
    }
    if (savedDefaultValue === DEFAULT_CAPTURES_VALUE) {
      return (
        folderOptions.find((f) => f.isDefaultCaptures)?.value ??
        DEFAULT_CAPTURES_VALUE
      );
    }
    if (folderOptions.some((f) => f.value === savedDefaultValue)) {
      return savedDefaultValue;
    }
    return (
      folderOptions.find((f) => f.isDefaultCaptures)?.value ??
      DEFAULT_CAPTURES_VALUE
    );
  }, [savedDefaultValue, folderOptions]);

  const selectedFolder = folderOptions.find(
    (f) => f.value === selectedFolderValue,
  ) ??
    folderOptions.find((f) => f.value === effectiveDefaultValue) ??
    folderOptions.find((f) => f.isDefaultCaptures) ??
    folderOptions[0] ?? {
      value: DEFAULT_CAPTURES_VALUE,
      label: QUICK_CAPTURE_FOLDER_NAME,
      depth: 0,
      path: QUICK_CAPTURE_FOLDER_NAME,
      isDefaultCaptures: true,
    };

  const destinationName = selectedFolder.isRoot
    ? "Library"
    : selectedFolder.label;

  const defaultFolderIdRef = useRef(defaultFolderId);
  defaultFolderIdRef.current = defaultFolderId;
  const folderOptionsRef = useRef(folderOptions);
  folderOptionsRef.current = folderOptions;

  useEffect(() => {
    if (!open) return;
    sessionRef.current += 1;
    attemptRef.current += 1;
    userOverrodeFolderRef.current = false;
    setError("");
    setSavedResult(null);
    setAuthExpired(false);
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
    const rawDef = defaultFolderIdRef.current;
    const mapped =
      rawDef === null
        ? ROOT_VALUE
        : rawDef !== undefined
          ? rawDef
          : (folderOptionsRef.current.find((f) => f.isDefaultCaptures)?.value ??
            DEFAULT_CAPTURES_VALUE);
    setSavedDefaultValue(mapped);
    setDraftDefaultValue(mapped);
    setSelectedFolderValue(mapped);
  }, [open, signedIn, clipboardPreview]);

  useEffect(() => {
    if (defaultFolderId !== undefined) {
      const mapped = folderOptionValueFromDefault(defaultFolderId);
      setSavedDefaultValue(mapped);
      setDraftDefaultValue(mapped);
    }
  }, [defaultFolderId]);

  useEffect(() => {
    if (!open || userOverrodeFolderRef.current) return;
    setSelectedFolderValue(effectiveDefaultValue);
  }, [open, effectiveDefaultValue]);

  useEffect(() => {
    if (open && foldersError && isUnauthorizedError(foldersError)) {
      setAuthExpired(true);
      setView("signed-out");
    }
  }, [open, foldersError]);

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
    const btnRect = folderBtnRef.current?.getBoundingClientRect();
    if (btnRect) {
      const containerBottom = Math.min(
        window.innerHeight,
        dialogRef.current?.getBoundingClientRect().bottom ?? window.innerHeight,
      );
      setFolderMenuUp(containerBottom - btnRect.bottom - 12 < 200);
    }
    const selectedOpt =
      folderMenuRef.current?.querySelector<HTMLElement>(
        '[aria-selected="true"]',
      ) ?? folderMenuRef.current?.querySelector<HTMLElement>('[role="option"]');
    selectedOpt?.focus();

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

  const folderMenuOpenRef = useRef(folderMenuOpen);
  folderMenuOpenRef.current = folderMenuOpen;
  const viewRef = useRef(view);
  viewRef.current = view;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const handleEscape = useCallback(() => {
    if (folderMenuOpenRef.current) {
      setFolderMenuOpen(false);
      folderBtnRef.current?.focus();
      return;
    }
    if (viewRef.current === "defaults") {
      setView("form");
      return;
    }
    onCloseRef.current();
  }, []);

  useDialogFocusTrap(dialogRef, open, handleEscape);

  const handleSave = useCallback(async () => {
    if (!signedIn) {
      setView("signed-out");
      return;
    }
    if (foldersLoading) {
      return;
    }
    setError("");
    const folderId =
      selectedFolder.value === DEFAULT_CAPTURES_VALUE
        ? undefined
        : selectedFolder.value === ROOT_VALUE || selectedFolder.value === ""
          ? null
          : selectedFolder.value;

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
      if (isUnauthorizedError(err)) {
        setAuthExpired(true);
        setView("signed-out");
        return;
      }
      setView("form");
      setError(
        err instanceof Error
          ? err.message
          : "Could not save. Check the destination and try again.",
      );
    }
  }, [
    signedIn,
    foldersLoading,
    selectedFolder.value,
    tab,
    urlValue,
    clipboardText,
    noteText,
    screenDataUrl,
    onSave,
  ]);

  const handlePasteText = useCallback(async () => {
    const session = sessionRef.current;
    setError("");
    try {
      const text = await navigator.clipboard?.readText?.();
      if (sessionRef.current !== session) return;
      if (text?.trim()) {
        setClipboardText(text);
      } else {
        setError("Clipboard text is empty.");
      }
    } catch {
      if (sessionRef.current !== session) return;
      setError("Could not read clipboard. Paste text directly into the box.");
    }
  }, []);

  const handlePasteImage = useCallback(async () => {
    const session = sessionRef.current;
    setError("");
    try {
      if (!navigator.clipboard?.read) {
        setError("Choose a PNG file to attach a screenshot.");
        return;
      }
      const items = await navigator.clipboard.read();
      if (sessionRef.current !== session) return;
      for (const item of items) {
        if (item.types.includes("image/png")) {
          const blob = await item.getType("image/png");
          if (sessionRef.current !== session) return;
          if (blob.size > MAX_QUICK_CAPTURE_IMAGE_BYTES) {
            setError("Screenshot exceeds the 10 MB limit.");
            return;
          }
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result ?? ""));
            reader.onerror = () => reject(new Error("Read failed"));
            reader.readAsDataURL(blob);
          });
          if (sessionRef.current !== session) return;
          if (dataUrl.startsWith("data:image/png;base64,")) {
            setScreenDataUrl(dataUrl);
            return;
          }
        }
      }
      setError("No PNG image found on clipboard.");
    } catch {
      if (sessionRef.current !== session) return;
      setError("Could not read clipboard image. Choose a PNG file instead.");
    }
  }, []);

  const handleChoosePngFile = useCallback(
    (ev: ChangeEvent<HTMLInputElement>) => {
      const file = ev.target.files?.[0];
      ev.target.value = "";
      if (!file) return;
      if (file.type !== "image/png") {
        setError("Choose a PNG screenshot image.");
        return;
      }
      if (file.size > MAX_QUICK_CAPTURE_IMAGE_BYTES) {
        setError("Screenshot exceeds the 10 MB limit.");
        return;
      }
      const session = sessionRef.current;
      setError("");
      const reader = new FileReader();
      reader.onload = () => {
        if (sessionRef.current !== session) return;
        const result = String(reader.result ?? "");
        if (result.startsWith("data:image/png;base64,")) {
          setScreenDataUrl(result);
        } else {
          setError("Could not read that PNG file.");
        }
      };
      reader.onerror = () => {
        if (sessionRef.current !== session) return;
        setError("Could not read that PNG file.");
      };
      reader.readAsDataURL(file);
    },
    [],
  );

  const handleFieldKeyDown = useCallback(
    (ev: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (ev.key === "Enter" && !ev.shiftKey && !ev.nativeEvent.isComposing) {
        ev.preventDefault();
        void handleSave();
      }
    },
    [handleSave],
  );

  const handleFolderBtnKeyDown = useCallback(
    (ev: KeyboardEvent<HTMLButtonElement>) => {
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        if (!folderMenuOpenRef.current) setFolderMenuOpen(true);
      }
    },
    [],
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
          userOverrodeFolderRef.current = true;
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

  const handleSaveDefaults = useCallback(() => {
    setSavedDefaultValue(draftDefaultValue);
    setSelectedFolderValue(draftDefaultValue);
    const toPersist =
      draftDefaultValue === DEFAULT_CAPTURES_VALUE
        ? undefined
        : draftDefaultValue === ROOT_VALUE
          ? null
          : draftDefaultValue;
    onSaveDefaultFolder?.(toPersist);
    setView("form");
  }, [draftDefaultValue, onSaveDefaultFolder]);

  if (!open) return null;

  const shortcutText = shortcutLabel ?? defaultShortcutText(os);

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
                {authExpired ? "Sign in again" : "Sign in to save"}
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

        {view === "defaults" && (
          <>
            <div className="oa-qc-line">
              <h2 id="oa-qc-title">
                <i className="oa-qc-seal">
                  <FolderIcon />
                </i>
                Capture destinations
              </h2>
              <button
                type="button"
                className="oa-qc-btn ghost close"
                aria-label="Close"
                onClick={() => setView("form")}
              >
                <CloseIcon />
              </button>
            </div>
            <p className="oa-qc-block">
              Choose where new captures go in {workspaceName}. Existing items
              stay where they are.
            </p>
            <div className="oa-qc-hint">
              <div className="oa-qc-line oa-qc-pick-head">
                <label htmlFor="oa-qc-default-folder">Default folder</label>
                <LockBadge />
              </div>
              <select
                id="oa-qc-default-folder"
                className="oa-qc-select"
                style={{ width: "100%", maxWidth: "100%" }}
                value={draftDefaultValue}
                onChange={(ev) => setDraftDefaultValue(ev.target.value)}
                disabled={foldersLoading}
              >
                {folderOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.path}
                  </option>
                ))}
              </select>
              {foldersLoading && (
                <p className="oa-qc-folder-meta">Loading folders...</p>
              )}
              {foldersError && (
                <div className="oa-qc-failure" role="alert">
                  {foldersError}
                </div>
              )}
            </div>
            <div className="oa-qc-line oa-qc-rule">
              <button
                type="button"
                className="oa-qc-btn ghost"
                onClick={() => setView("form")}
              >
                Back
              </button>
              <button
                type="button"
                className="oa-qc-btn go"
                onClick={handleSaveDefaults}
                disabled={draftDefaultValue === effectiveDefaultValue}
              >
                Save changes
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
              <p>{destinationName} · Only me</p>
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
                Saved to {destinationName}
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
                {workspaceName} · {destinationName}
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
                    onKeyDown={handleFolderBtnKeyDown}
                    disabled={foldersLoading}
                    title={selectedFolder.path}
                  >
                    <FolderIcon isRoot={selectedFolder.isRoot} />
                    <span>
                      {foldersLoading
                        ? "Loading folders..."
                        : selectedFolder.label}
                    </span>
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
                      className={
                        folderMenuUp
                          ? "oa-qc-folder-list open-up"
                          : "oa-qc-folder-list"
                      }
                      role="listbox"
                      aria-label="Folder"
                      onKeyDown={handleFolderKeyDown}
                    >
                      {folderOptions.map((opt) => {
                        const selected = opt.value === selectedFolder.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            role="option"
                            tabIndex={-1}
                            aria-selected={selected}
                            data-value={opt.value}
                            title={opt.path}
                            style={
                              opt.depth > 0
                                ? { paddingLeft: 10 + opt.depth * 14 }
                                : undefined
                            }
                            className={
                              opt.isRoot
                                ? "oa-qc-folder-opt root"
                                : "oa-qc-folder-opt"
                            }
                            onClick={() => {
                              userOverrodeFolderRef.current = true;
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
                {foldersError && (
                  <div className="oa-qc-line oa-qc-folder-meta" role="alert">
                    <span>{foldersError}</span>
                    {onRetryFolders && (
                      <button
                        type="button"
                        className="oa-qc-btn ghost link"
                        onClick={onRetryFolders}
                      >
                        Retry
                      </button>
                    )}
                  </div>
                )}
                <div className="oa-qc-footroute">
                  <small>
                    {selectedFolder.value === effectiveDefaultValue
                      ? "Default folder"
                      : "This capture only"}
                  </small>
                  <button
                    type="button"
                    className="oa-qc-btn ghost link"
                    onClick={() => {
                      setDraftDefaultValue(effectiveDefaultValue);
                      setFolderMenuOpen(false);
                      onEditDefaults?.();
                      setView("defaults");
                    }}
                  >
                    Edit defaults
                  </button>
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
                disabled={
                  foldersLoading || (tab === "screen" && !screenDataUrl)
                }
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
