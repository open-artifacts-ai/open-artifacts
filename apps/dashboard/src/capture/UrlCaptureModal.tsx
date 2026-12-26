// #5722: URL Quick Capture dialog (Design of Record v6: W8eHSutmuhEdyLae #url).
// Strictly gated behind Quonfig flag `capture.url` (default false): when off,
// UrlCaptureModalHost renders null and runs zero queries or listeners.
import {
  CAPTURE_URL_FLAG,
  CHROME_EXTENSION_STORE_URL,
  DEFAULT_CAPTURE_FOLDER_NAME,
  R,
  type UrlCapturePreview,
  UrlCapturePreviewSchema,
  type UrlCaptureResult,
  UrlCaptureResultSchema,
} from "@oa/shared";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRight,
  Bookmark,
  CircleCheck,
  FileText,
  Folder as FolderIcon,
  LayoutGrid,
  Link2,
  Lock,
  X,
} from "lucide-react";
import {
  type FormEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  useCanUseChromeExtensionStatus,
  useChromeExtensionStatus,
  useUpdateChromeExtensionStatus,
} from "../api/chromeExtension";
import { ApiClientError, api } from "../api/client";
import { errorCopy } from "../api/errorCopy";
import { fk, useFolderPickerOptions } from "../api/folders";
import { useFlag } from "../api/useFlag";
import { toast } from "../layout/toast";
import { ExternalLinkIcon } from "./ChromeExtensionIcons";
import { canRunChromeExtension } from "./chromeExtensionBrowser";
import { closeUrlCapture, useUrlCaptureState } from "./store";
import "./urlCaptureModal.css";

const ROOT_VALUE = "__root__";
const AUTO_CAPTURES_VALUE = "__captures__";
export const PREVIEW_DEBOUNCE_MS = 450;

function isClientValidUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}

const SIGN_IN_REQUIRED_SHORT = "Sign-in required to read this page.";
const SIGN_IN_REQUIRED_FALLBACK =
  "Sign-in required to read this page. Try pasting the text instead.";

function isSignInRequiredError(err: unknown): boolean {
  if (!(err instanceof ApiClientError)) return false;
  if (
    err.details &&
    typeof err.details === "object" &&
    "reason" in err.details &&
    (err.details as { reason?: unknown }).reason === "sign_in_required"
  ) {
    return true;
  }
  return (
    err.code === "bad_request" &&
    /^Sign-in required to read this page/i.test(err.message)
  );
}

function friendlyErrorMessage(err: unknown): string {
  if (err instanceof ApiClientError) {
    if (err.code === "ssrf_blocked") {
      return "This address cannot be fetched. Choose a public HTTP or HTTPS page.";
    }
    if (err.code === "too_large") {
      return "This page is too large to capture.";
    }
    if (err.code === "rate_limited") {
      return err.message || "Capture limit reached. Try again later.";
    }
    if (err.message) return err.message;
  }
  if (err instanceof TypeError) {
    return "You appear to be offline. Check your connection and try again.";
  }
  return "Couldn't save this URL. Check the link and try again.";
}

/** Mounted once in AppLayout beside PaletteHost. Renders nothing when flag is off. */
export function UrlCaptureModalHost() {
  const enabled = useFlag(CAPTURE_URL_FLAG);
  const { open, initialFolderId } = useUrlCaptureState();
  if (!enabled || !open) return null;
  return (
    <UrlCaptureDialog
      key={initialFolderId ?? AUTO_CAPTURES_VALUE}
      initialFolderId={initialFolderId}
      onClose={closeUrlCapture}
    />
  );
}

type ModalMode = "form" | "busy" | "saved";

function UrlCaptureDialog({
  initialFolderId,
  onClose,
}: {
  initialFolderId?: string;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const folderLabelId = useId();
  const urlInputId = useId();

  const folderQuery = useFolderPickerOptions(undefined);
  const options = folderQuery.options;

  // Match an existing top-level Captures folder case-insensitively so we don't duplicate it.
  const existingCaptures = useMemo(
    () =>
      options.find(
        (o) =>
          o.indent === 0 &&
          o.name.toLowerCase() === DEFAULT_CAPTURE_FOLDER_NAME.toLowerCase(),
      ),
    [options],
  );

  const [url, setUrl] = useState("");
  const [selectedFolder, setSelectedFolder] = useState<string>(() => {
    if (initialFolderId) return initialFolderId;
    return AUTO_CAPTURES_VALUE;
  });
  const [mode, setMode] = useState<ModalMode>("form");
  const [error, setError] = useState<{
    message: string;
    signInRequired: boolean;
  } | null>(null);
  const [saved, setSaved] = useState<UrlCaptureResult | null>(null);
  const [preview, setPreview] = useState<UrlCapturePreview | null>(null);

  const canUseExt = useCanUseChromeExtensionStatus();
  const isChromeDesktop = useMemo(() => canRunChromeExtension(), []);
  const extEligible = canUseExt && isChromeDesktop;
  const extStatusQuery = useChromeExtensionStatus(extEligible);
  const updateExtStatus = useUpdateChromeExtensionStatus();

  const extensionOfferState: "none" | "offer" | "added" =
    !error?.signInRequired || !extEligible || !extStatusQuery.data
      ? "none"
      : extStatusQuery.data.connected
        ? "added"
        : extStatusQuery.data.offerDismissed
          ? "none"
          : "offer";

  const failureText = !error
    ? null
    : error.signInRequired
      ? extensionOfferState === "none"
        ? SIGN_IN_REQUIRED_FALLBACK
        : SIGN_IN_REQUIRED_SHORT
      : error.message;

  const handleDismissExtensionOffer = () => {
    if (updateExtStatus.isPending) return;
    updateExtStatus.mutate(
      { offerDismissed: true },
      {
        onError: (err) => {
          toast({
            title: errorCopy(err, "Couldn't save that preference. Try again."),
            tone: "danger",
          });
        },
      },
    );
  };

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // Fetch a lightweight SSRF-hardened preview card (title, site, author, kind)
  // when a valid public URL is entered. Fails silently so saving still works.
  useEffect(() => {
    if (mode !== "form") return;
    const trimmed = url.trim();
    if (!isClientValidUrl(trimmed)) {
      setPreview(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api
        .send(
          "POST",
          R.captureUrlPreview,
          { url: trimmed },
          UrlCapturePreviewSchema,
          controller.signal,
        )
        .then((res) => {
          if (!controller.signal.aborted) setPreview(res);
        })
        .catch(() => {
          if (!controller.signal.aborted) setPreview(null);
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [mode, url]);

  // Reconcile virtual Captures selection to real folder ID once loaded.
  const resolvedValue = useMemo(() => {
    if (selectedFolder === ROOT_VALUE) return ROOT_VALUE;
    if (selectedFolder === AUTO_CAPTURES_VALUE) {
      return existingCaptures ? existingCaptures.id : AUTO_CAPTURES_VALUE;
    }
    return options.some((o) => o.id === selectedFolder)
      ? selectedFolder
      : existingCaptures
        ? existingCaptures.id
        : AUTO_CAPTURES_VALUE;
  }, [existingCaptures, options, selectedFolder]);

  const activeFolderLabel = useMemo(() => {
    if (resolvedValue === ROOT_VALUE) return "Library";
    if (resolvedValue === AUTO_CAPTURES_VALUE)
      return DEFAULT_CAPTURE_FOLDER_NAME;
    return (
      options.find((o) => o.id === resolvedValue)?.name ??
      DEFAULT_CAPTURE_FOLDER_NAME
    );
  }, [options, resolvedValue]);

  const activeFolderHint =
    resolvedValue === ROOT_VALUE
      ? "Saves at the root of your Library."
      : resolvedValue === AUTO_CAPTURES_VALUE && !existingCaptures
        ? `Creates the private ${DEFAULT_CAPTURE_FOLDER_NAME} folder automatically.`
        : "Private to your account.";

  const handleCancelBusy = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setMode("form");
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (mode !== "form") return;
    const trimmed = url.trim();
    if (!isClientValidUrl(trimmed)) {
      setError({
        message: "Enter a complete public HTTP or HTTPS link.",
        signInRequired: false,
      });
      inputRef.current?.focus();
      return;
    }

    setError(null);
    setMode("busy");
    const controller = new AbortController();
    abortRef.current = controller;

    // Omitted folderId -> server resolves/auto-creates `Captures`; null -> Library root.
    const folderPayload: { folderId?: string | null } =
      resolvedValue === ROOT_VALUE
        ? { folderId: null }
        : resolvedValue === AUTO_CAPTURES_VALUE ||
            resolvedValue === existingCaptures?.id
          ? {}
          : { folderId: resolvedValue };

    try {
      const result = await api.send(
        "POST",
        R.captureUrl,
        { url: trimmed, ...folderPayload },
        UrlCaptureResultSchema,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setSaved(result);
      setMode("saved");
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void qc.invalidateQueries({ queryKey: fk.all });
    } catch (err) {
      if (controller.signal.aborted) return;
      setMode("form");
      setError({
        message: friendlyErrorMessage(err),
        signInRequired: isSignInRequiredError(err),
      });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const handleOpenSaved = () => {
    if (!saved) return;
    const id = saved.id;
    onClose();
    void navigate({ to: `/a/${id}` } as never);
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={false}
        className="oa-uc-dialog max-[640px]:top-auto max-[640px]:right-0 max-[640px]:bottom-0 max-[640px]:left-0 max-[640px]:w-full max-[640px]:max-w-full max-[640px]:translate-x-0 max-[640px]:translate-y-0 max-[640px]:rounded-b-none"
        data-testid="url-capture-dialog"
        onOpenAutoFocus={(ev) => {
          if (mode === "form") {
            ev.preventDefault();
            inputRef.current?.focus();
          }
        }}
      >
        {mode === "busy" ? (
          <>
            <div className="oa-uc-line">
              <DialogTitle className="oa-uc-title">
                <i className="oa-uc-seal" aria-hidden="true">
                  <Link2 size={17} strokeWidth={1.75} />
                </i>
                Fetching page...
              </DialogTitle>
              <button
                type="button"
                className="oa-uc-close oa-touch-hit"
                aria-label="Close"
                onClick={() => {
                  handleCancelBusy();
                  onClose();
                }}
              >
                <X size={16} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
            <div className="oa-uc-block" role="status" aria-live="polite">
              <div
                className="oa-uc-progress"
                role="progressbar"
                aria-label="Fetching page"
              >
                <div className="oa-uc-progress-bar" />
              </div>
              <p className="oa-uc-help">{activeFolderLabel} · Only me</p>
            </div>
            <div className="oa-uc-end">
              <button
                type="button"
                className="oa-uc-btn oa-touch-hit"
                onClick={handleCancelBusy}
              >
                Cancel
              </button>
            </div>
          </>
        ) : mode === "saved" && saved ? (
          <>
            <div className="oa-uc-line">
              <DialogTitle className="oa-uc-title">
                <i className="oa-uc-seal saved" aria-hidden="true">
                  <CircleCheck size={17} strokeWidth={1.75} />
                </i>
                Saved to {saved.folderName}
              </DialogTitle>
              <button
                type="button"
                className="oa-uc-close oa-touch-hit"
                aria-label="Close"
                onClick={onClose}
              >
                <X size={16} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
            <div className="oa-uc-summary" data-testid="url-capture-saved">
              <span className="oa-uc-private">
                <Lock size={13} strokeWidth={1.6} aria-hidden="true" />
                Only me
              </span>
              <span className="oa-uc-summary-title">{saved.title}</span>
              <span className="oa-uc-summary-meta">
                {saved.sourceDomain} · {saved.folderName} · No AI credits used.
              </span>
            </div>
            <div className="oa-uc-end">
              <button
                type="button"
                className="oa-uc-btn ghost oa-touch-hit"
                onClick={onClose}
              >
                Close
              </button>
              <button
                type="button"
                className="oa-uc-btn go oa-touch-hit"
                onClick={handleOpenSaved}
              >
                <ArrowRight size={15} strokeWidth={1.75} aria-hidden="true" />
                Open page
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} noValidate>
            <div className="oa-uc-line">
              <DialogTitle className="oa-uc-title">
                <i className="oa-uc-seal" aria-hidden="true">
                  <Link2 size={17} strokeWidth={1.75} />
                </i>
                Save from URL
              </DialogTitle>
              <button
                type="button"
                className="oa-uc-close oa-touch-hit"
                aria-label="Close"
                onClick={onClose}
              >
                <X size={16} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
            <p className="oa-uc-intro">
              Keep a readable copy with a link back to the original.
            </p>

            <div className="oa-uc-block">
              <label htmlFor={urlInputId} className="oa-uc-label">
                Page URL
              </label>
              <div className="oa-uc-input-wrap">
                <span className="oa-uc-anchor" aria-hidden="true">
                  <Link2 size={15} strokeWidth={1.75} />
                </span>
                <input
                  ref={inputRef}
                  id={urlInputId}
                  type="url"
                  inputMode="url"
                  autoComplete="url"
                  spellCheck={false}
                  className="oa-uc-input"
                  placeholder="https://example.org/article"
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value);
                    setPreview(null);
                    if (error) setError(null);
                  }}
                />
              </div>
              <p className="oa-uc-help">Public pages and PDFs.</p>
              {preview && (
                <div
                  className="oa-uc-preview"
                  data-testid="url-capture-preview"
                >
                  <div
                    className={`oa-uc-preview-thumb${preview.kind === "pdf" ? " pdf" : ""}`}
                    aria-hidden="true"
                  >
                    {preview.kind === "pdf" ? (
                      <FileText size={20} strokeWidth={1.6} />
                    ) : (
                      <Link2 size={20} strokeWidth={1.6} />
                    )}
                  </div>
                  <div className="oa-uc-preview-body">
                    <b className="oa-uc-preview-title">{preview.title}</b>
                    <p className="oa-uc-preview-meta">
                      {[
                        preview.sourceDomain,
                        preview.kind === "pdf" ? "PDF" : preview.author,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                </div>
              )}
            </div>

            <section className="oa-uc-pick">
              <div className="oa-uc-pick-head">
                <span id={folderLabelId} className="oa-uc-pick-lbl">
                  Folder
                </span>
                <span className="oa-uc-private">
                  <Lock size={13} strokeWidth={1.6} aria-hidden="true" />
                  Only me
                </span>
              </div>
              <Select
                value={resolvedValue}
                onValueChange={(v) => setSelectedFolder(v)}
              >
                <SelectTrigger
                  aria-labelledby={folderLabelId}
                  className="oa-uc-folder-trigger oa-touch-hit"
                  data-testid="url-capture-folder-trigger"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent
                  position="popper"
                  className="max-h-[224px] w-[var(--radix-select-trigger-width)] max-w-[var(--radix-select-trigger-width)]"
                >
                  <SelectItem
                    value={ROOT_VALUE}
                    textValue="None (Library root)"
                    className="oa-uc-folder-item"
                  >
                    <LayoutGrid
                      size={15}
                      strokeWidth={1.6}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 truncate">
                      None (Library root)
                    </span>
                  </SelectItem>
                  <SelectSeparator className="mx-1 my-[3px]" />
                  {!existingCaptures && (
                    <SelectItem
                      value={AUTO_CAPTURES_VALUE}
                      textValue={DEFAULT_CAPTURE_FOLDER_NAME}
                      className="oa-uc-folder-item"
                    >
                      <FolderIcon
                        size={15}
                        strokeWidth={1.6}
                        aria-hidden="true"
                      />
                      <span className="min-w-0 truncate">
                        {DEFAULT_CAPTURE_FOLDER_NAME}
                      </span>
                    </SelectItem>
                  )}
                  {options.map((o) => (
                    <SelectItem
                      key={o.id}
                      value={o.id}
                      textValue={o.name}
                      title={o.path}
                      className="oa-uc-folder-item"
                      style={{
                        paddingLeft: `${o.indent ? 10 + o.indent * 14 : 8}px`,
                      }}
                    >
                      <FolderIcon
                        size={15}
                        strokeWidth={1.6}
                        aria-hidden="true"
                      />
                      <span className="min-w-0 truncate">{o.name}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="oa-uc-folder-foot">{activeFolderHint}</div>
            </section>

            {failureText && (
              <div>
                <div className="oa-uc-failure" role="alert">
                  {failureText}
                </div>
                {extensionOfferState === "offer" && (
                  <div
                    className="oa-uc-ext-offer"
                    data-testid="url-capture-extension-offer"
                  >
                    <p>
                      The Chrome extension can save it from the tab where you
                      are signed in.
                    </p>
                    <div className="oa-uc-ext-offer-row">
                      <a
                        href={CHROME_EXTENSION_STORE_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="oa-uc-btn oa-touch-hit"
                      >
                        <ExternalLinkIcon size={14} />
                        Get the extension
                      </a>
                      <button
                        type="button"
                        className="oa-uc-btn ghost oa-touch-hit"
                        disabled={updateExtStatus.isPending}
                        onClick={handleDismissExtensionOffer}
                      >
                        Don't show again
                      </button>
                    </div>
                  </div>
                )}
                {extensionOfferState === "added" && (
                  <div
                    className="oa-uc-ext-offer"
                    data-testid="url-capture-extension-added"
                  >
                    <p className="oa-uc-ext-offer-note">
                      Open the page in Chrome and use the extension to save it
                      (Alt+Shift+O).
                    </p>
                  </div>
                )}
              </div>
            )}

            <div className="oa-uc-rule">
              <small>Saving uses no AI credits.</small>
              <button type="submit" className="oa-uc-btn go oa-touch-hit">
                <Bookmark size={14} strokeWidth={1.75} aria-hidden="true" />
                Save
              </button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
