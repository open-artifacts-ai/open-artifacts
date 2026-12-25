import type { MemoryScanDays, MemoryScanHarnessId } from "@oa/desktop-core";
import { MEMORY_PROPOSAL_LIMITS } from "@oa/shared";
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  DetectedMemorySource,
  MemoryPreviewItem,
  MemoryScanDetectResponse,
  MemoryScanReceiptResponse,
  MemoryScanRunResponse,
  MemoryScanSubmitResponse,
  PendingDistillReceipt,
} from "../../main/memory-bootstrap.ts";
import type { ChromeDesktopApi } from "../../preload/chrome-bridge.ts";
import type { BusState, DesktopOs, DesktopTheme } from "../types.ts";
import { SoloShell } from "./SoloShell.tsx";
import "./memory-bootstrap.css";

type Step =
  | "start"
  | "scan"
  | "preview"
  | "distill"
  | "ready"
  | "blocked"
  | "limited"
  | "none";

const PHASES = [
  "Scanning conversations",
  "Masking sensitive text",
  "Creating suggestions",
  "Ready to review",
] as const;

const DAY_OPTIONS: readonly MemoryScanDays[] = [7, 30, 90];

function pluralMemory(n: number): string {
  return n === 1 ? "memory" : "memories";
}

function pluralSession(n: number): string {
  return n === 1 ? "session" : "sessions";
}

function createClientReceiptId(): string {
  const rand = crypto.randomUUID().replaceAll("-", "");
  return `rec_${rand.slice(0, 24)}`;
}

function displayReceiptId(receiptId: string): string {
  return receiptId.length > 16 ? receiptId.slice(0, 12) : receiptId;
}

function SparklesIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
      <path d="M20 3v4" />
      <path d="M22 5h-4" />
      <path d="M4 17v2" />
      <path d="M5 18H3" />
    </svg>
  );
}

function ShieldCheckIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

function LongSourceDisclosure({
  item,
  defaultOpen,
}: {
  item: MemoryPreviewItem;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [status, setStatus] = useState("Scroll to read the full text");
  const bodyRef = useRef<HTMLElement>(null);

  const syncScrollStatus = useCallback((fromScroll = false) => {
    const el = bodyRef.current;
    if (!el) return;
    const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (remaining < 3) {
      setStatus("End of source");
    } else if (fromScroll || el.scrollTop > 0) {
      setStatus("More below");
    } else {
      setStatus("Scroll to read the full text");
    }
  }, []);

  const quoteLen = item.quote.length;
  useLayoutEffect(() => {
    if (!open) return;
    void quoteLen;
    syncScrollStatus(false);
    const raf = requestAnimationFrame(() => syncScrollStatus(false));
    return () => cancelAnimationFrame(raf);
  }, [open, quoteLen, syncScrollStatus]);

  useEffect(() => {
    if (!open) return;
    const onResize = () => syncScrollStatus(false);
    window.addEventListener("resize", onResize);
    const el = bodyRef.current;
    let observer: ResizeObserver | undefined;
    if (el && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(onResize);
      observer.observe(el);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      observer?.disconnect();
    };
  }, [open, syncScrollStatus]);

  return (
    <details
      className="oa-mb-long14"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        {item.title}
        <small className="oa-mb-long14-meta">
          {item.quote.length.toLocaleString("en-US")} characters ·{" "}
          {item.excerptCount} {item.excerptCount === 1 ? "excerpt" : "excerpts"}{" "}
          sent together
        </small>
      </summary>
      <section
        ref={bodyRef}
        className="oa-mb-long14-body"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable source reader must be keyboard-focusable (WCAG 2.1.1)
        tabIndex={0}
        aria-label="Full source text"
        onScroll={() => syncScrollStatus(true)}
      >
        {item.quote}
      </section>
      <small className="oa-mb-long14-status" aria-live="polite">
        {status}
      </small>
    </details>
  );
}

export interface MemoryBootstrapViewProps {
  os: DesktopOs;
  theme: DesktopTheme;
  workspaceHost: string;
  hosted: boolean;
  distillEnabled: boolean;
  memoryScan: NonNullable<ChromeDesktopApi["memoryScan"]>;
  busState?: BusState;
  offline?: boolean;
  helperOpen?: boolean;
  onHelper?: () => void;
  helperTriggerRef?: RefObject<HTMLButtonElement | null>;
  onSkip: () => void;
  onOpenWebImport: () => void;
  onOpenMemoryReview: () => void;
  onOpenMemory: () => void;
  onWindowMinimize?: () => void;
  onWindowMaximize?: () => void;
  onWindowClose?: () => void;
}

function sourceStatusLabel(source: DetectedMemorySource): string {
  if (source.sessions > 0) {
    return `${source.sessions} ${pluralSession(source.sessions)}`;
  }
  if (source.status === "locked") return "Locked";
  if (source.status === "denied") return "Access denied";
  return "None found";
}

/**
 * Desktop 1-Click Local-Scan & Redacted Preview flow for #5643.
 * Matches Design of Record v16 (`zTVFhZNWF8QypnMd`, decision `approve_trace_memory_v11`).
 */
export function MemoryBootstrapView({
  os,
  theme,
  workspaceHost,
  hosted,
  distillEnabled,
  memoryScan,
  busState,
  offline,
  helperOpen,
  onHelper,
  helperTriggerRef,
  onSkip,
  onOpenWebImport,
  onOpenMemoryReview,
  onOpenMemory,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
}: MemoryBootstrapViewProps) {
  const [step, setStep] = useState<Step>("start");
  const [days, setDays] = useState<MemoryScanDays>(90);
  const [transcriptsOnly, setTranscriptsOnly] = useState(true);
  const [detecting, setDetecting] = useState(true);
  const [sources, setSources] = useState<readonly DetectedMemorySource[]>([]);
  const [selectedHarnesses, setSelectedHarnesses] = useState<
    ReadonlySet<MemoryScanHarnessId>
  >(new Set());
  const [notice, setNotice] = useState<{
    text: string;
    isError?: boolean;
  } | null>(null);

  // Redacted scan preview state (never contains raw transcripts or secrets)
  const [scanId, setScanId] = useState<string | null>(null);
  const [baseEnvelopeBytes, setBaseEnvelopeBytes] = useState(0);
  const [scannedSessions, setScannedSessions] = useState(0);
  const [truncatedCount, setTruncatedCount] = useState(0);
  const [scannedHarnesses, setScannedHarnesses] = useState<
    readonly {
      harness: MemoryScanHarnessId;
      displayName: string;
      sessions: number;
    }[]
  >([]);
  const [previewItems, setPreviewItems] = useState<MemoryPreviewItem[]>([]);
  const [excludedItems, setExcludedItems] = useState<MemoryPreviewItem[]>([]);
  const [submitting, setSubmitting] = useState(false);

  // Receipt tracking (receiptId + workspace only, never excerpts)
  const [pendingReceipt, setPendingReceipt] =
    useState<PendingDistillReceipt | null>(null);
  const [receiptUnknown, setReceiptUnknown] = useState(false);
  const [checkingReceipt, setCheckingReceipt] = useState(false);
  const [activeReceiptId, setActiveReceiptId] = useState<string | null>(null);
  const [readyCount, setReadyCount] = useState(0);

  const detectReqRef = useRef(0);
  const scanReqRef = useRef(0);
  const submitReqRef = useRef(0);

  const loadSources = useCallback(
    async (sinceDays: MemoryScanDays) => {
      const reqId = ++detectReqRef.current;
      setDetecting(true);
      try {
        const [rawDetect, rawReceipt] = await Promise.all([
          memoryScan.detect(sinceDays),
          memoryScan.getReceipt().catch(() => null),
        ]);
        if (reqId !== detectReqRef.current) return;
        const detectRes = rawDetect as MemoryScanDetectResponse | null;
        if (detectRes?.ok) {
          setSources(detectRes.sources);
          setSelectedHarnesses(
            new Set(
              detectRes.sources
                .filter((s) => s.sessions > 0)
                .map((s) => s.harness),
            ),
          );
        } else {
          setSources([]);
          setSelectedHarnesses(new Set());
          if (detectRes && !detectRes.ok && detectRes.error) {
            setNotice({ text: detectRes.error, isError: true });
          }
        }
        const rec = rawReceipt as PendingDistillReceipt | null;
        setPendingReceipt(
          rec && typeof rec.receiptId === "string" ? rec : null,
        );
      } catch {
        if (reqId !== detectReqRef.current) return;
        setSources([]);
        setSelectedHarnesses(new Set());
        setNotice({
          text: "Could not check local AI apps on this computer.",
          isError: true,
        });
      } finally {
        if (reqId === detectReqRef.current) setDetecting(false);
      }
    },
    [memoryScan],
  );

  useEffect(() => {
    void loadSources(days);
  }, [days, loadSources]);

  const matchedApps = useMemo(
    () => sources.filter((s) => s.sessions > 0).length,
    [sources],
  );
  const totalMatchedSessions = useMemo(
    () => sources.reduce((sum, s) => sum + s.sessions, 0),
    [sources],
  );
  const selectedSources = useMemo(
    () =>
      sources.filter((s) => s.sessions > 0 && selectedHarnesses.has(s.harness)),
    [sources, selectedHarnesses],
  );
  const selectedSessionCount = useMemo(
    () => selectedSources.reduce((sum, s) => sum + s.sessions, 0),
    [selectedSources],
  );

  const keptSignalIndices = useMemo(
    () => previewItems.flatMap((item) => item.signalIndices),
    [previewItems],
  );
  const serializedBytes = useMemo(() => {
    if (previewItems.length === 0) return 0;
    return (
      baseEnvelopeBytes +
      previewItems.reduce((sum, item) => sum + item.serializedBytes, 0)
    );
  }, [baseEnvelopeBytes, previewItems]);

  const toggleHarness = (harness: MemoryScanHarnessId, checked: boolean) => {
    setSelectedHarnesses((prev) => {
      const next = new Set(prev);
      if (checked) next.add(harness);
      else next.delete(harness);
      return next;
    });
  };

  const handleScan = useCallback(async () => {
    if (selectedSources.length === 0 || pendingReceipt) return;
    const reqId = ++scanReqRef.current;
    setNotice(null);
    setStep("scan");
    setScannedHarnesses(
      selectedSources.map((s) => ({
        harness: s.harness,
        displayName: s.displayName,
        sessions: s.sessions,
      })),
    );
    try {
      const raw = (await memoryScan.run({
        harnesses: selectedSources.map((s) => s.harness),
        sinceDays: days,
        transcriptsOnly,
      })) as MemoryScanRunResponse | null;
      if (reqId !== scanReqRef.current) return;
      if (!raw?.ok) {
        if (raw?.code === "redaction_unverified") {
          setStep("blocked");
          return;
        }
        if (raw?.code === "cancelled") {
          setNotice({ text: "Scan stopped. Nothing sent." });
          setStep("start");
          return;
        }
        setNotice({
          text:
            raw?.error ??
            "No reusable preferences or corrections were found in the selected sessions.",
          isError: raw?.code !== "no_signals",
        });
        setStep("start");
        return;
      }
      setScanId(raw.scanId);
      setBaseEnvelopeBytes(raw.baseEnvelopeBytes);
      setScannedSessions(raw.scannedSessions);
      setTruncatedCount(raw.truncatedCount);
      setScannedHarnesses(
        raw.harnesses.length > 0
          ? raw.harnesses.map((h) => ({
              harness: h.harness,
              displayName: h.displayName,
              sessions: h.sessions,
            }))
          : selectedSources.map((s) => ({
              harness: s.harness,
              displayName: s.displayName,
              sessions: s.sessions,
            })),
      );
      setPreviewItems([...raw.items]);
      setExcludedItems([]);
      setStep("preview");
    } catch {
      if (reqId !== scanReqRef.current) return;
      setNotice({
        text: "Could not scan local conversations. Try again.",
        isError: true,
      });
      setStep("start");
    }
  }, [days, memoryScan, pendingReceipt, selectedSources, transcriptsOnly]);

  const handleStopScan = useCallback(() => {
    scanReqRef.current += 1;
    void memoryScan.cancel().catch(() => undefined);
    setNotice({ text: "Scan stopped. Nothing sent." });
    setStep("start");
  }, [memoryScan]);

  const handleRemoveExcerpt = useCallback((id: string) => {
    setPreviewItems((prev) => {
      const found = prev.find((item) => item.id === id);
      if (!found) return prev;
      setExcludedItems((ex) => [...ex, found]);
      return prev.filter((item) => item.id !== id);
    });
  }, []);

  const handleUndoRemoval = useCallback(() => {
    setExcludedItems((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      if (last) setPreviewItems((cur) => [...cur, last]);
      return prev.slice(0, -1);
    });
  }, []);

  const handleSubmit = useCallback(async () => {
    if (!distillEnabled) {
      setStep("limited");
      return;
    }
    if (!scanId || keptSignalIndices.length === 0 || submitting) return;
    const reqId = ++submitReqRef.current;
    setSubmitting(true);
    setNotice(null);
    const localReceipt = createClientReceiptId();
    setActiveReceiptId(localReceipt);
    setStep("distill");
    try {
      const raw = (await memoryScan.submit({
        scanId,
        keptSignalIndices,
        receiptId: localReceipt,
      })) as MemoryScanSubmitResponse | null;
      if (reqId !== submitReqRef.current) return;
      if (!raw?.ok) {
        if (raw?.code === "processing_unavailable") {
          setStep("limited");
          return;
        }
        if (raw?.code === "redaction_unverified") {
          setStep("blocked");
          return;
        }
        if (raw?.code === "receipt_pending") {
          const recId = raw.receiptId ?? localReceipt;
          setPendingReceipt({
            receiptId: recId,
            origin: workspaceHost,
            createdAt: new Date().toISOString(),
          });
          setReceiptUnknown(false);
          setNotice({ text: raw.error, isError: true });
          setStep("start");
          return;
        }
        if (raw?.code === "batch_full") {
          setNotice({ text: raw.error, isError: true });
          setStep("start");
          return;
        }
        setNotice({
          text:
            raw?.error ?? "Could not create suggestions right now. Try again.",
          isError: true,
        });
        setStep(raw?.code === "invalid_scan" ? "start" : "preview");
        return;
      }

      setPendingReceipt(null);
      setReceiptUnknown(false);
      setActiveReceiptId(raw.receiptId);
      setScanId(null);
      setPreviewItems([]);
      setExcludedItems([]);
      setReadyCount(raw.pending);
      if (raw.pending > 0) {
        setNotice({
          text: `Receipt ${displayReceiptId(raw.receiptId)} · Confirmed by ${workspaceHost}`,
        });
        setStep("ready");
      } else {
        setNotice({
          text: `Receipt ${displayReceiptId(raw.receiptId)} · Confirmed by ${workspaceHost}`,
        });
        setStep("none");
      }
    } catch {
      if (reqId !== submitReqRef.current) return;
      setPendingReceipt({
        receiptId: localReceipt,
        origin: workspaceHost,
        createdAt: new Date().toISOString(),
      });
      setNotice({
        text: "Connection dropped after upload. Check the receipt status before sending again.",
        isError: true,
      });
      setStep("start");
    } finally {
      if (reqId === submitReqRef.current) setSubmitting(false);
    }
  }, [
    distillEnabled,
    keptSignalIndices,
    memoryScan,
    scanId,
    submitting,
    workspaceHost,
  ]);

  const handleStopWaiting = useCallback(() => {
    submitReqRef.current += 1;
    setSubmitting(false);
    void memoryScan.cancel().catch(() => undefined);
    if (activeReceiptId) {
      setPendingReceipt({
        receiptId: activeReceiptId,
        origin: workspaceHost,
        createdAt: new Date().toISOString(),
      });
    }
    setNotice({
      text: "Stopped waiting. Already-sent excerpts cannot be recalled.",
    });
    setStep("start");
  }, [activeReceiptId, memoryScan, workspaceHost]);

  const handleCheckReceipt = useCallback(async () => {
    if (!pendingReceipt || checkingReceipt) return;
    setCheckingReceipt(true);
    setNotice(null);
    try {
      const res = (await memoryScan.checkReceipt(
        pendingReceipt.receiptId,
      )) as MemoryScanReceiptResponse | null;
      if (!res?.ok) {
        if (res?.code === "not_found") {
          setPendingReceipt(null);
          setReceiptUnknown(false);
          setNotice({ text: res.error, isError: true });
          return;
        }
        setNotice({
          text:
            res?.error ??
            "Status unavailable. Check again later. No new request sent.",
          isError: true,
        });
        return;
      }
      if (res.status === "completed") {
        setPendingReceipt(null);
        setReceiptUnknown(false);
        const count = res.pending ?? 0;
        setReadyCount(count);
        setNotice({
          text: `Receipt ${displayReceiptId(res.receiptId)} · Confirmed by ${workspaceHost}`,
        });
        setStep(count > 0 ? "ready" : "none");
      } else if (res.status === "failed") {
        setPendingReceipt(null);
        setReceiptUnknown(false);
        setNotice({
          text:
            res.errorMessage ??
            "This import failed before completing. You can start a new preview.",
          isError: true,
        });
      } else if (res.status === "pending") {
        setReceiptUnknown(false);
        setNotice({
          text: `Receipt ${displayReceiptId(res.receiptId)} is still processing. Check again shortly.`,
        });
      } else if (res.status === "unknown") {
        setReceiptUnknown(true);
        setNotice({
          text:
            res.errorMessage ??
            "The outcome of this import could not be confirmed. Check Memory before starting a new one.",
          isError: true,
        });
      }
    } catch {
      setNotice({
        text: "Status unavailable. Check again later. No new request sent.",
        isError: true,
      });
    } finally {
      setCheckingReceipt(false);
    }
  }, [checkingReceipt, memoryScan, pendingReceipt, workspaceHost]);

  const handleClearUnknownReceipt = useCallback(() => {
    void memoryScan.clearReceipt().catch(() => undefined);
    setPendingReceipt(null);
    setReceiptUnknown(false);
    setNotice(null);
  }, [memoryScan]);

  const ready = busState === "running" && !offline;
  const starting = busState === "starting" || busState === "restarting";
  const maxKiB = Math.round(MEMORY_PROPOSAL_LIMITS.packetBytes / 1024);
  const shownKiB =
    previewItems.length === 0
      ? 0
      : Math.max(1, Math.ceil(serializedBytes / 1024));
  const overBudget =
    keptSignalIndices.length > MEMORY_PROPOSAL_LIMITS.packetSignals ||
    serializedBytes > MEMORY_PROPOSAL_LIMITS.packetBytes;
  const zeroMatches = !detecting && totalMatchedSessions === 0;

  return (
    <SoloShell
      os={os}
      theme={theme}
      label="Import memories from conversations"
      className="onboard-wide oa-mb-shell"
      full
      onWindowMinimize={onWindowMinimize}
      onWindowMaximize={onWindowMaximize}
      onWindowClose={onWindowClose}
      titlebarAccessory={
        <>
          <span className="oa-mb-titlebar-host">{workspaceHost}</span>
          <button
            type="button"
            className={`oa-pill${ready ? " ok" : ""}`}
            ref={helperTriggerRef}
            title="Desktop helper"
            aria-haspopup="dialog"
            aria-expanded={helperOpen}
            onClick={onHelper}
          >
            <span className="oa-dot" />
            {offline
              ? "Offline"
              : ready
                ? "Helper ready"
                : starting
                  ? "Starting helper"
                  : busState === "offline" || !busState
                    ? "Checking helper"
                    : "Helper offline"}
          </button>
        </>
      }
    >
      <article className="oa-mb-trace" data-memory-bootstrap-step={step}>
        {notice && (
          <div
            role={notice.isError ? "alert" : "status"}
            className={`oa-mb-strip${notice.isError ? " is-error" : ""}`}
          >
            {notice.text}
          </div>
        )}

        {step === "start" && (
          <>
            <div className="oa-mb-kicker">
              <SparklesIcon />
              <span>Memory · 1 of 3</span>
            </div>
            <h1>Import memories from conversations</h1>
            <p className="oa-mb-lead">
              Choose apps on this computer before reading any conversations. No
              other devices are scanned.
            </p>

            {pendingReceipt && (
              <div className="oa-mb-box" data-memory-receipt-card="">
                <b>Check your import</b>
                <p title={pendingReceipt.receiptId}>
                  Receipt {displayReceiptId(pendingReceipt.receiptId)} ·{" "}
                  {workspaceHost}
                </p>
                <p>
                  We haven’t confirmed the result. Checking won’t send the
                  excerpts again or charge twice.
                </p>
                <div className="oa-mb-footer">
                  {receiptUnknown && (
                    <button
                      type="button"
                      className="oa-mb-btn"
                      onClick={handleClearUnknownReceipt}
                    >
                      Start over
                    </button>
                  )}
                  <button
                    type="button"
                    className="oa-mb-btn is-primary"
                    disabled={checkingReceipt}
                    onClick={() => void handleCheckReceipt()}
                  >
                    {checkingReceipt ? "Checking…" : "Check status"}
                  </button>
                </div>
              </div>
            )}

            <div className="oa-mb-span">
              <b>
                {detecting
                  ? "Checking apps on this computer…"
                  : `${matchedApps} ${matchedApps === 1 ? "app" : "apps"} matched`}
              </b>
              <select
                className="oa-mb-select"
                aria-label="Conversation history"
                value={days}
                disabled={detecting}
                onChange={(e) =>
                  setDays(Number(e.target.value) as MemoryScanDays)
                }
              >
                {DAY_OPTIONS.map((n) => (
                  <option key={n} value={n}>
                    Last {n} days
                  </option>
                ))}
              </select>
            </div>

            {sources.length > 0 && (
              <div className="oa-mb-sources">
                {sources.map((source) => {
                  const disabled = source.sessions === 0;
                  const checked =
                    !disabled && selectedHarnesses.has(source.harness);
                  return (
                    <label className="oa-mb-source" key={source.harness}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={(e) =>
                          toggleHarness(source.harness, e.target.checked)
                        }
                      />
                      <span>{source.displayName}</span>
                      <small>{sourceStatusLabel(source)}</small>
                    </label>
                  );
                })}
              </div>
            )}

            <label className="oa-mb-source is-filter">
              <input
                type="checkbox"
                checked={transcriptsOnly}
                onChange={(e) => setTranscriptsOnly(e.target.checked)}
              />
              <span>Transcripts only</span>
            </label>
            <small className="oa-mb-filter-note">
              {transcriptsOnly
                ? "Only your messages. Excludes personal instructions."
                : "Includes personal instructions for selected apps."}
            </small>

            {zeroMatches ? (
              <div className="oa-mb-empty">
                <b>No local conversations found</b>
                <p>Use a web app or a conversation export.</p>
              </div>
            ) : (
              <div className="oa-mb-info">
                <ShieldCheckIcon />
                <span>
                  {selectedSessionCount} {pluralSession(selectedSessionCount)}{" "}
                  selected. Scanning and secret masking run on this device.
                  Review excerpts before sending anything.
                </span>
              </div>
            )}

            <footer className="oa-mb-footer">
              {!zeroMatches && (
                <button
                  type="button"
                  className="oa-mb-btn is-link"
                  onClick={onOpenWebImport}
                >
                  Web apps
                </button>
              )}
              <button
                type="button"
                className="oa-mb-btn is-link"
                onClick={onSkip}
              >
                Skip
              </button>
              {zeroMatches ? (
                <button
                  type="button"
                  className="oa-mb-btn is-primary"
                  onClick={onOpenWebImport}
                >
                  Web apps
                </button>
              ) : (
                <button
                  type="button"
                  className="oa-mb-btn is-primary"
                  disabled={
                    detecting ||
                    selectedSessionCount === 0 ||
                    Boolean(pendingReceipt)
                  }
                  onClick={() => void handleScan()}
                >
                  Scan
                </button>
              )}
            </footer>
          </>
        )}

        {step === "scan" && (
          <>
            <div className="oa-mb-kicker">
              <SparklesIcon />
              <span>Memory · 2 of 3</span>
            </div>
            <h1>Scanning conversations</h1>
            <p className="oa-mb-lead">
              Keep Desktop open. Quitting stops the scan. Nothing has been sent.
            </p>

            <div className="oa-mb-sources">
              {scannedHarnesses.map((item, idx) => (
                <div className="oa-mb-source is-static" key={item.harness}>
                  <span>{item.displayName}</span>
                  <small>{idx === 0 ? "Scanning…" : "Waiting"}</small>
                </div>
              ))}
            </div>

            {PHASES.map((phase, idx) => (
              <div
                key={phase}
                className={`oa-mb-phase${idx === 0 ? " is-on" : ""}`}
              >
                <i>{idx + 1}</i>
                <span>{phase}</span>
              </div>
            ))}

            <footer className="oa-mb-footer">
              <button
                type="button"
                className="oa-mb-btn"
                onClick={handleStopScan}
              >
                Stop scan
              </button>
            </footer>
          </>
        )}

        {step === "preview" && (
          <>
            <div className="oa-mb-kicker">
              <SparklesIcon />
              <span>Private preview · 2 of 3</span>
            </div>
            <h1>Review what leaves this device</h1>
            <p className="oa-mb-lead">
              Only the selected excerpts and their labels will be sent to{" "}
              {workspaceHost}.{" "}
              {hosted
                ? "Uses your Assistant credits."
                : "Subject to workspace usage limits."}
            </p>

            <div className="oa-mb-span">
              <b>
                {previewItems.length} selected · {excludedItems.length} excluded
              </b>
              <small>
                About {shownKiB} / {maxKiB} KiB
              </small>
            </div>

            <p className="oa-mb-cap">
              {scannedSessions} {pluralSession(scannedSessions)} scanned ·
              Balanced across selected apps · {truncatedCount} truncated
            </p>

            {previewItems.map((item, idx) => (
              <blockquote key={item.id} className="oa-mb-quote">
                <div className="oa-mb-excerpt">
                  <small>
                    {item.sourceLabel}
                    {item.project
                      ? ` · Project ${item.project}`
                      : " · Personal"}
                    {item.masked ? " · Masked" : ""}
                  </small>
                  <button
                    type="button"
                    className="oa-mb-btn is-link"
                    onClick={() => handleRemoveExcerpt(item.id)}
                  >
                    Remove
                  </button>
                </div>
                {item.excerptCount > 1 ? (
                  <LongSourceDisclosure item={item} defaultOpen={idx === 0} />
                ) : (
                  item.quote
                )}
              </blockquote>
            ))}

            {excludedItems.length > 0 && (
              <button
                type="button"
                className="oa-mb-btn is-link"
                onClick={handleUndoRemoval}
              >
                Undo removal
              </button>
            )}

            {overBudget && (
              <p className="oa-mb-cap" role="alert">
                Remove some excerpts to stay within {maxKiB} KiB and{" "}
                {MEMORY_PROPOSAL_LIMITS.packetSignals} signals.
              </p>
            )}

            <p className="oa-mb-cap">
              {previewItems.length > 0
                ? "Check for sensitive details before sending. You’ll review each suggestion before saving it."
                : "Nothing selected. Nothing will be sent or charged."}
            </p>

            <footer className="oa-mb-footer">
              <button
                type="button"
                className="oa-mb-btn"
                onClick={() => {
                  setNotice(null);
                  setStep("start");
                }}
              >
                Back
              </button>
              <button
                type="button"
                className="oa-mb-btn is-primary"
                disabled={previewItems.length === 0 || overBudget || submitting}
                onClick={() => void handleSubmit()}
              >
                Suggest memories
              </button>
            </footer>
          </>
        )}

        {step === "distill" && (
          <>
            <div className="oa-mb-kicker">
              <SparklesIcon />
              <span>Memory · 2 of 3</span>
            </div>
            <h1>Creating suggestions</h1>
            <p className="oa-mb-lead" title={activeReceiptId ?? undefined}>
              Waiting for suggestions from {workspaceHost}. You can close the
              app after upload. Check receipt{" "}
              {activeReceiptId ? displayReceiptId(activeReceiptId) : ""} in
              Memory or Inbox. You won’t be charged twice.
            </p>

            <div className="oa-mb-sources">
              {scannedHarnesses.map((item) => (
                <div className="oa-mb-source is-static" key={item.harness}>
                  <span>{item.displayName}</span>
                  <small>{item.sessions} scanned</small>
                </div>
              ))}
            </div>

            {PHASES.map((phase, idx) => (
              <div
                key={phase}
                className={`oa-mb-phase${idx < 2 ? " is-done" : idx === 2 ? " is-on" : ""}`}
              >
                <i>{idx < 2 ? "✓" : idx + 1}</i>
                <span>{phase}</span>
              </div>
            ))}

            <footer className="oa-mb-footer">
              <button
                type="button"
                className="oa-mb-btn"
                onClick={handleStopWaiting}
              >
                Stop waiting
              </button>
              <button
                type="button"
                className="oa-mb-btn is-primary"
                onClick={onOpenMemory}
              >
                Leave &amp; check later
              </button>
            </footer>
          </>
        )}

        {step === "ready" && (
          <>
            <div className="oa-mb-kicker">
              <SparklesIcon />
              <span>Memory · 3 of 3</span>
            </div>
            <h1>
              {readyCount} suggested {pluralMemory(readyCount)}
            </h1>
            <p className="oa-mb-lead">
              Nothing saved yet. Review the suggestions now or return from
              Memory or Inbox.
            </p>
            <footer className="oa-mb-footer">
              <button
                type="button"
                className="oa-mb-btn"
                onClick={onOpenMemory}
              >
                Later
              </button>
              <button
                type="button"
                className="oa-mb-btn is-primary"
                onClick={onOpenMemoryReview}
              >
                Review suggestions
              </button>
            </footer>
          </>
        )}

        {step === "blocked" && (
          <div className="oa-mb-box">
            <b>Couldn’t verify redaction</b>
            <p>Nothing was sent. Try again when the issue is resolved.</p>
            <footer className="oa-mb-footer">
              <button
                type="button"
                className="oa-mb-btn"
                onClick={() => setStep("start")}
              >
                Back
              </button>
            </footer>
          </div>
        )}

        {step === "limited" && (
          <div className="oa-mb-box">
            <b>Processing unavailable</b>
            <p>Nothing was sent. Try again when the issue is resolved.</p>
            <footer className="oa-mb-footer">
              <button
                type="button"
                className="oa-mb-btn"
                onClick={() => setStep(scanId ? "preview" : "start")}
              >
                Back
              </button>
            </footer>
          </div>
        )}

        {step === "none" && (
          <div className="oa-mb-box">
            <b>No new suggestions</b>
            <p>Nothing new was found after checking for existing memories.</p>
            <footer className="oa-mb-footer">
              <button
                type="button"
                className="oa-mb-btn"
                onClick={() => setStep("start")}
              >
                Back
              </button>
              <button
                type="button"
                className="oa-mb-btn is-primary"
                onClick={onOpenMemory}
              >
                Open Memory
              </button>
            </footer>
          </div>
        )}
      </article>
    </SoloShell>
  );
}
