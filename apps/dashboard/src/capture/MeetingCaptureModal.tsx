// #5723: Zero-Bot Meeting Transcript Capture modal (DoR W8eHSutmuhEdyLae v6, #meeting).
// Strictly gated behind `capture.meetings`. Off, nothing mounts and zero requests fire.
import {
  CAPTURE_MEETING_LIMITS,
  CAPTURE_MEETINGS_FLAG,
  DEFAULT_MEETINGS_FOLDER_NAME,
  isAllowedTranscriptFilename,
  MEETING_TRANSCRIPT_ACCEPT,
  type Me,
  type MeetingCaptureResult,
  SAMPLE_MEETING_FILENAME,
  SAMPLE_MEETING_TRANSCRIPT,
} from "@oa/shared";
import { useNavigate } from "@tanstack/react-router";
import {
  AudioLines,
  Bookmark,
  Check,
  ChevronDown,
  CircleCheck,
  FileText,
  Folder as FolderIcon,
  LayoutGrid,
  Lock,
  Upload,
  X,
} from "lucide-react";
import {
  type DragEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { ApiClientError } from "../api/client";
import { useFolderPickerOptions } from "../api/folders";
import { useCaptureMeeting } from "../api/meetingCapture";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import {
  dismissMeetingCapture,
  mountMeetingCaptureHost,
  useMeetingCaptureState,
} from "./meetingCaptureStore";
import "./meetingCapture.css";

const WAVE_BARS = Array.from({ length: 60 }, (_, i) => ({
  id: `wave-${i}`,
  height: Math.round(4 + 18 * Math.abs(Math.sin(i * 17) * Math.cos(i / 6))),
}));

const DEFAULT_FOLDER_VALUE = "__default_meetings__";
const ROOT_FOLDER_VALUE = "__root__";

function isEligibleMember(me: Me): boolean {
  return me.user.role !== "guest" && me.auth?.cap == null;
}

/** Flag gate: renders nothing when `capture.meetings` is off or caller is ineligible. */
export function MeetingCaptureHost() {
  const flagOn = useFlag(CAPTURE_MEETINGS_FLAG);
  const state = useMe();
  if (!flagOn || state.status !== "authed" || !isEligibleMember(state.me)) {
    return null;
  }
  return <MeetingCaptureRoot me={state.me} />;
}

function MeetingCaptureRoot({ me }: { me: Me }) {
  const { open } = useMeetingCaptureState();
  useEffect(() => mountMeetingCaptureHost(), []);
  if (!open) return null;
  return createPortal(<MeetingCaptureDialog me={me} />, document.body);
}

type ModalMode = "form" | "busy" | "saved";

type FolderChoice = {
  value: string;
  label: string;
  indent: number;
  isRoot?: boolean;
  /** Value sent in POST body: undefined = auto Meetings folder, null = Library root, string = folder id. */
  folderId: string | null | undefined;
};

function MeetingCaptureDialog({ me }: { me: Me }) {
  const navigate = useNavigate();
  const { capture } = useCaptureMeeting();
  const personalSpaceId = me.personalSpaceId ?? me.user.id;
  const { options: rawFolders } = useFolderPickerOptions(personalSpaceId, {
    enabled: true,
  });

  const headingId = useId();
  const textareaId = useId();
  const folderLabelId = useId();
  const folderListId = useId();

  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const folderBtnRef = useRef<HTMLButtonElement>(null);
  const folderWrapRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [mode, setMode] = useState<ModalMode>("form");
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState("");
  const [folderValue, setFolderValue] = useState<string>(DEFAULT_FOLDER_VALUE);
  const [folderOpen, setFolderOpen] = useState(false);
  const [saved, setSaved] = useState<MeetingCaptureResult | null>(null);

  const existingMeetingsFolder = useMemo(
    () =>
      rawFolders.find(
        (f) =>
          f.indent === 0 &&
          f.name.toLowerCase() === DEFAULT_MEETINGS_FOLDER_NAME.toLowerCase(),
      ),
    [rawFolders],
  );

  const folderChoices = useMemo<FolderChoice[]>(() => {
    const list: FolderChoice[] = [
      {
        value: ROOT_FOLDER_VALUE,
        label: "None (Library root)",
        indent: 0,
        isRoot: true,
        folderId: null,
      },
    ];
    if (!existingMeetingsFolder) {
      list.push({
        value: DEFAULT_FOLDER_VALUE,
        label: DEFAULT_MEETINGS_FOLDER_NAME,
        indent: 0,
        folderId: undefined,
      });
    }
    for (const f of rawFolders) {
      const isDefault = existingMeetingsFolder?.id === f.id;
      list.push({
        value: isDefault ? DEFAULT_FOLDER_VALUE : f.id,
        label: f.name,
        indent: f.indent,
        folderId: isDefault ? f.id : f.id,
      });
    }
    return list;
  }, [existingMeetingsFolder, rawFolders]);

  const selectedFolder =
    folderChoices.find((c) => c.value === folderValue) ??
    folderChoices.find((c) => c.value === DEFAULT_FOLDER_VALUE) ??
    folderChoices[0];

  const isDefaultSelection = folderValue === DEFAULT_FOLDER_VALUE;

  useEffect(() => {
    textareaRef.current?.focus({ preventScroll: true });
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (folderOpen) {
          e.preventDefault();
          e.stopPropagation();
          setFolderOpen(false);
          folderBtnRef.current?.focus({ preventScroll: true });
          return;
        }
        e.preventDefault();
        abortRef.current?.abort();
        dismissMeetingCapture();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [folderOpen]);

  useEffect(() => {
    if (!folderOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        folderWrapRef.current &&
        !folderWrapRef.current.contains(e.target as Node)
      ) {
        setFolderOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [folderOpen]);

  const loadFile = async (file: File | undefined) => {
    if (!file) return;
    if (!isAllowedTranscriptFilename(file.name)) {
      setError("Choose a .vtt, .srt, .md or .txt transcript.");
      return;
    }
    if (file.size > CAPTURE_MEETING_LIMITS.maxBytes) {
      setError("File is too large. Choose a transcript up to 1 MB.");
      return;
    }
    try {
      const content = await file.text();
      if (content.length > CAPTURE_MEETING_LIMITS.maxChars) {
        setError("Transcript is too long. Choose up to 500,000 characters.");
        return;
      }
      if (
        new TextEncoder().encode(content).byteLength >
        CAPTURE_MEETING_LIMITS.maxBytes
      ) {
        setError("File is too large. Choose a transcript up to 1 MB.");
        return;
      }
      setFileName(file.name);
      setText(content);
      setError("");
    } catch {
      setError("Couldn't read that file. Try pasting the transcript instead.");
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    void loadFile(e.dataTransfer.files[0]);
  };

  const handleSave = async () => {
    if (!text.trim()) {
      setError("Add some text before saving.");
      textareaRef.current?.focus();
      return;
    }
    if (text.length > CAPTURE_MEETING_LIMITS.maxChars) {
      setError("Transcript is too long. Choose up to 500,000 characters.");
      return;
    }
    if (
      new TextEncoder().encode(text).byteLength >
      CAPTURE_MEETING_LIMITS.maxBytes
    ) {
      setError("Transcript is too large. Choose a file up to 1 MB.");
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setError("You're offline. Your draft is here. Reconnect and try again.");
      return;
    }

    setError("");
    setMode("busy");
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const result = await capture(
        {
          transcript: text,
          ...(fileName ? { filename: fileName } : {}),
          ...(selectedFolder?.folderId !== undefined
            ? { folderId: selectedFolder.folderId }
            : {}),
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setSaved(result);
      setMode("saved");
    } catch (err) {
      if (controller.signal.aborted) {
        setMode("form");
        return;
      }
      setMode("form");
      if (
        err instanceof ApiClientError &&
        (err.status === 400 ||
          err.status === 403 ||
          err.status === 413 ||
          err.status === 429)
      ) {
        setError(err.message);
      } else {
        setError("Couldn't save. Check the destination and try again.");
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const handleCancelBusy = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setMode("form");
  };

  const handleClose = () => {
    abortRef.current?.abort();
    dismissMeetingCapture();
  };

  const handleOpenSaved = () => {
    if (!saved) return;
    dismissMeetingCapture();
    void navigate({ to: `/a/${saved.id}` } as never);
  };

  const lockBadge = (
    <span className="oa-mc-private">
      <Lock size={13} strokeWidth={1.75} aria-hidden="true" />
      Only me
    </span>
  );

  const savedFolderLabel = saved?.folderName ?? "Library";
  const selectedLabel = selectedFolder?.label ?? DEFAULT_MEETINGS_FOLDER_NAME;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: backdrop scrim closes modal on click; Escape key also closes
    <div
      className="oa-mc-shade"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        className="oa-mc-card"
        data-meeting-capture-dialog=""
      >
        {mode === "busy" && (
          <div className="oa-mc-busy">
            <div className="oa-mc-head">
              <h2 id={headingId} className="oa-mc-title">
                <span className="oa-mc-seal" aria-hidden="true">
                  <AudioLines size={17} strokeWidth={1.75} />
                </span>
                Saving privately...
              </h2>
              <button
                type="button"
                className="oa-mc-btn is-ghost is-close"
                aria-label="Close"
                onClick={handleClose}
              >
                <X size={15} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
            <div className="oa-mc-block" role="status">
              <progress aria-label="Working" />
              <p className="oa-mc-meta-copy">{selectedLabel} · Only me</p>
            </div>
            <button
              type="button"
              className="oa-mc-btn"
              onClick={handleCancelBusy}
            >
              Cancel
            </button>
          </div>
        )}

        {mode === "saved" && saved && (
          <div>
            <div className="oa-mc-head">
              <h2 id={headingId} className="oa-mc-title">
                <span className="oa-mc-seal is-saved" aria-hidden="true">
                  <CircleCheck size={17} strokeWidth={1.75} />
                </span>
                Saved to {savedFolderLabel}
              </h2>
              <button
                type="button"
                className="oa-mc-btn is-ghost is-close"
                aria-label="Close"
                onClick={handleClose}
              >
                <X size={15} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
            <div className="oa-mc-block">
              {lockBadge}
              <p className="oa-mc-meta-copy">
                {saved.title} · {savedFolderLabel}
              </p>
              <p className="oa-mc-meta-copy">
                {saved.participants.length > 0
                  ? `${saved.participants.length} ${saved.participants.length === 1 ? "attendee" : "attendees"} · `
                  : ""}
                No AI credits used.
              </p>
            </div>
            <div className="oa-mc-end oa-mc-rule">
              <button
                type="button"
                className="oa-mc-btn is-ghost"
                onClick={handleClose}
              >
                Close
              </button>
              <button
                type="button"
                className="oa-mc-btn is-primary"
                onClick={handleOpenSaved}
              >
                Open page
              </button>
            </div>
          </div>
        )}

        {mode === "form" && (
          <div>
            <div className="oa-mc-head">
              <h2 id={headingId} className="oa-mc-title">
                <span className="oa-mc-seal" aria-hidden="true">
                  <AudioLines size={17} strokeWidth={1.75} />
                </span>
                Save meeting transcript
              </h2>
              <button
                type="button"
                className="oa-mc-btn is-ghost is-close"
                aria-label="Close"
                onClick={handleClose}
              >
                <X size={15} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
            <p className="oa-mc-intro">
              Use an existing transcript. No recording or meeting bot.
            </p>

            {/* Dropzone */}
            {/* biome-ignore lint/a11y/noStaticElementInteractions: dropzone wraps interactive file picker button */}
            <div
              className={`oa-mc-drop oa-mc-block${dragOver ? " is-over" : ""}`}
              data-meeting-dropzone=""
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
            >
              <div className="oa-mc-wave" aria-hidden="true">
                {fileName ? (
                  <FileText size={22} strokeWidth={1.75} />
                ) : (
                  <Upload size={22} strokeWidth={1.75} />
                )}
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept={MEETING_TRANSCRIPT_ACCEPT}
                className="oa-mc-file-input"
                aria-label="Transcript file"
                onChange={(e) => {
                  const chosen = e.target.files?.[0];
                  e.target.value = "";
                  void loadFile(chosen);
                }}
              />
              <div className="oa-mc-row">
                <button
                  type="button"
                  className="oa-mc-btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={14} strokeWidth={1.75} aria-hidden="true" />
                  Choose transcript
                </button>
                <button
                  type="button"
                  className="oa-mc-btn is-ghost is-compact"
                  onClick={() => {
                    setText(SAMPLE_MEETING_TRANSCRIPT);
                    setFileName(SAMPLE_MEETING_FILENAME);
                    setError("");
                  }}
                >
                  Try sample
                </button>
              </div>
              <p className="oa-mc-drop-caption">
                {fileName || "Drop .vtt, .srt, .md or .txt here"}
              </p>
              {fileName && (
                <div className="oa-mc-ribbon" aria-hidden="true">
                  {WAVE_BARS.map((bar) => (
                    <i key={bar.id} style={{ height: `${bar.height}px` }} />
                  ))}
                </div>
              )}
            </div>

            {/* Transcript textarea */}
            <div className="oa-mc-block">
              <label htmlFor={textareaId} className="oa-mc-label">
                Transcript
              </label>
              <textarea
                ref={textareaRef}
                id={textareaId}
                className="oa-mc-textarea"
                placeholder="Paste a transcript here"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </div>

            {/* Destination folder picker */}
            <section className="oa-mc-pick">
              <div className="oa-mc-line">
                <span id={folderLabelId} className="oa-mc-label">
                  Folder
                </span>
                {lockBadge}
              </div>
              <div ref={folderWrapRef} className="oa-mc-folder-wrap">
                <button
                  ref={folderBtnRef}
                  type="button"
                  className="oa-mc-folder-btn"
                  aria-haspopup="listbox"
                  aria-expanded={folderOpen}
                  aria-controls={folderListId}
                  aria-labelledby={`${folderLabelId} ${folderListId}-val`}
                  onClick={() => setFolderOpen((v) => !v)}
                >
                  {selectedFolder?.isRoot ? (
                    <LayoutGrid
                      size={15}
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  ) : (
                    <FolderIcon
                      size={15}
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  )}
                  <span
                    id={`${folderListId}-val`}
                    className="oa-mc-folder-btn-label"
                  >
                    {selectedLabel}
                  </span>
                  <ChevronDown
                    size={14}
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                </button>
                {folderOpen && (
                  <div
                    id={folderListId}
                    role="listbox"
                    aria-label="Folder"
                    className="oa-mc-folder-list"
                  >
                    {folderChoices.map((choice, idx) => {
                      const active = choice.value === selectedFolder?.value;
                      return (
                        <div key={choice.value}>
                          <button
                            type="button"
                            role="option"
                            aria-selected={active}
                            className="oa-mc-folder-opt oa-touch-hit"
                            style={{
                              paddingLeft: choice.indent
                                ? `${10 + choice.indent * 14}px`
                                : "8px",
                            }}
                            onClick={() => {
                              setFolderValue(choice.value);
                              setFolderOpen(false);
                              folderBtnRef.current?.focus({
                                preventScroll: true,
                              });
                            }}
                          >
                            {choice.isRoot ? (
                              <LayoutGrid
                                size={15}
                                strokeWidth={1.75}
                                aria-hidden="true"
                              />
                            ) : (
                              <FolderIcon
                                size={15}
                                strokeWidth={1.75}
                                aria-hidden="true"
                              />
                            )}
                            <span className="oa-mc-folder-opt-label">
                              {choice.label}
                            </span>
                            {active && (
                              <Check
                                size={14}
                                strokeWidth={1.75}
                                aria-hidden="true"
                              />
                            )}
                          </button>
                          {idx === 0 && folderChoices.length > 1 && (
                            <div className="oa-mc-folder-sep" />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="oa-mc-footroute">
                <span>
                  {isDefaultSelection ? "Default folder" : "This capture only"}
                </span>
              </div>
            </section>

            {error && (
              <div role="alert" className="oa-mc-failure">
                {error}
              </div>
            )}

            <div className="oa-mc-line oa-mc-rule">
              <span className="oa-mc-credit-note">
                Saving uses no AI credits.
              </span>
              <button
                type="button"
                className="oa-mc-btn is-primary"
                onClick={() => void handleSave()}
              >
                <Bookmark size={14} strokeWidth={1.75} aria-hidden="true" />
                Save
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
