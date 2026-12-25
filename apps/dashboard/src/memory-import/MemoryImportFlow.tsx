import {
  ExportArchiveError,
  parseConversationExportJson,
  parseExportZip,
  redactText,
} from "@oa/local-scan/browser";
import type { MemoryDistillPacket } from "@oa/shared";
import { Link, useNavigate } from "@tanstack/react-router";
import { Copy, RefreshCw, Sparkles } from "lucide-react";
import {
  type DragEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ApiClientError } from "../api/client";
import { useMe } from "../auth/useMe";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import {
  canAccessMemoryProposals,
  canDistillMemories,
  clearPendingReceipt,
  createDistillReceiptId,
  fetchDistillReceipt,
  flattenPendingProposals,
  friendlyErrorMessage,
  isUnknownNetworkError,
  MEMORY_ENTRY_MAX_BYTES,
  MEMORY_PACKET_MAX_BYTES,
  MEMORY_PACKET_MAX_SIGNALS,
  pluralMemory,
  readPendingReceipt,
  useDistillMemoryProposals,
  useMemoryProposals,
  utf8Bytes,
  writePendingReceipt,
} from "./api";
import "./memoryImport.css";

type WebChannel = "ChatGPT" | "Claude" | "Gemini";
type WebMode = "prompt" | "zip";
type Step = "web" | "preview" | "distill" | "ready" | "receipt" | "limited";

type PreviewItem = {
  id: string;
  title: string;
  source: string;
  quote: string;
  project?: string;
  masked: boolean;
  signalIndices?: number[];
  isRuleGroup?: boolean;
  excerptCount: number;
};

type ExportStats = {
  conversationsParsed: number;
  signalsExcluded: number;
};

const WEB_CHANNELS: readonly WebChannel[] = ["ChatGPT", "Claude", "Gemini"];

const IN_APP_PROMPT =
  "Using only conversations available here, identify recurring preferences and corrections in my own words. Omit sensitive details. Show a short summary for review. If I explicitly approve and you have an authorized Memory connection (MCP), stage only those approved notes as private suggestions. Otherwise give me the summary to paste. Do not save memories directly.";

const SAMPLE_SUMMARY =
  "Keep release notes short and lead with the user-visible change. Review narrow layouts at 390px before opening a pull request. Email me at sample@example.org.";

const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_JSON_BYTES = 32 * 1024 * 1024;
const MAX_EXCERPT_CHUNK_CHARS = 600;

/**
 * Splits a multi-paragraph source cleanly on newline or word boundaries at
 * <= 600 chars without cutting UTF-16 surrogate pairs (DoR v14 parts14).
 */
export function splitSourceParts(text: string): string[] {
  const parts: string[] = [];
  let remaining = text;
  while (remaining.length > MAX_EXCERPT_CHUNK_CHARS) {
    let cut = remaining.lastIndexOf("\n", MAX_EXCERPT_CHUNK_CHARS - 1) + 1;
    if (cut < 240) {
      cut = remaining.lastIndexOf(" ", MAX_EXCERPT_CHUNK_CHARS - 1) + 1;
    }
    if (!cut) cut = MAX_EXCERPT_CHUNK_CHARS;
    if (/[\uD800-\uDBFF]/.test(remaining[cut - 1] ?? "")) cut--;
    parts.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining) parts.push(remaining);
  return parts;
}

function summarizeTitle(text: string, fallback: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*#+\s*/, "").trim())
    .find(Boolean);
  if (!firstLine) return fallback;
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

function LongSourceDisclosure({
  item,
  defaultOpen,
}: {
  item: PreviewItem;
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
      className="oa-mi-long14"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        {item.title}
        <small className="oa-mi-long14-meta">
          {item.quote.length.toLocaleString("en-US")} characters ·{" "}
          {item.excerptCount} {item.excerptCount === 1 ? "excerpt" : "excerpts"}{" "}
          sent together
        </small>
      </summary>
      <section
        ref={bodyRef}
        className="oa-mi-long14-body"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable source reader must be keyboard-focusable (WCAG 2.1.1)
        tabIndex={0}
        aria-label="Full source text"
        onScroll={() => syncScrollStatus(true)}
      >
        {item.quote}
      </section>
      <small className="oa-mi-long14-status" aria-live="polite">
        {status}
      </small>
    </details>
  );
}

const RECEIPT_409_REASONS = new Set([
  "receipt_in_flight",
  "receipt_uncertain",
  "idempotency_conflict",
]);

function readErrorReason(err: ApiClientError): string | undefined {
  if (
    err.details &&
    typeof err.details === "object" &&
    "reason" in err.details
  ) {
    const r = (err.details as { reason?: unknown }).reason;
    return typeof r === "string" ? r : undefined;
  }
  return undefined;
}

const PHASES = [
  "Scanning conversations",
  "Masking sensitive text",
  "Creating suggestions",
  "Ready to review",
] as const;

function channelHint(channel: WebChannel): string {
  if (channel === "ChatGPT") {
    return "ChatGPT · Prompt or summary · conversations.json supported";
  }
  return `${channel} · Prompt or summary · Compatible exports only`;
}

function buildFilteredPacket(
  basePacket: MemoryDistillPacket,
  keptItems: PreviewItem[],
): MemoryDistillPacket {
  const keptIndices = new Set<number>();
  for (const item of keptItems) {
    if (!item.signalIndices) continue;
    for (const idx of item.signalIndices) keptIndices.add(idx);
  }
  return {
    ...basePacket,
    signals: basePacket.signals.filter((_, idx) => keptIndices.has(idx)),
  };
}

export function MemoryImportFlow() {
  useDocumentTitle("Import memories from conversations");
  const navigate = useNavigate();
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const ownerId = me?.user.id;
  const host = typeof window !== "undefined" ? window.location.host : "";
  const hosted = Boolean(me?.instance.hosted);
  const accessAllowed = canAccessMemoryProposals(me);
  const distillAllowed = canDistillMemories(me);

  const proposalsQ = useMemoryProposals(accessAllowed);
  const distillMut = useDistillMemoryProposals();

  const [step, setStep] = useState<Step>("web");
  const [channel, setChannel] = useState<WebChannel>("ChatGPT");
  const [mode, setMode] = useState<WebMode>("prompt");
  const [summaryText, setSummaryText] = useState("");
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "error">(
    "idle",
  );
  const [notice, setNotice] = useState<{
    text: string;
    isError?: boolean;
  } | null>(null);
  const [dragOver, setDragOver] = useState(false);

  // Parsed preview state (lives only in memory on this device)
  const [sourcePacket, setSourcePacket] = useState<MemoryDistillPacket | null>(
    null,
  );
  const [pasteMode, setPasteMode] = useState(false);
  const [maskedPasteText, setMaskedPasteText] = useState("");
  const [previewItems, setPreviewItems] = useState<PreviewItem[]>([]);
  const [excludedItems, setExcludedItems] = useState<PreviewItem[]>([]);
  const [exportStats, setExportStats] = useState<ExportStats | null>(null);
  const [readyCount, setReadyCount] = useState(0);

  // Idempotent receipt tracking
  const [receiptId, setReceiptId] = useState<string | null>(null);
  const [receiptUnknown, setReceiptUnknown] = useState(false);
  const [checkingReceipt, setCheckingReceipt] = useState(false);
  const [parsingFile, setParsingFile] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const stored = readPendingReceipt(ownerId);
    if (stored) {
      setReceiptId(stored.receiptId);
      setStep("receipt");
    }
  }, [ownerId]);

  const pendingProposals = flattenPendingProposals(proposalsQ.data);

  const handleCopyPrompt = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(IN_APP_PROMPT);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("error");
    }
  }, []);

  const handleMaskAndPreview = useCallback(() => {
    setNotice(null);
    const trimmed = summaryText.trim();
    if (!trimmed) {
      setNotice({
        text: "Paste a short summary before previewing.",
        isError: true,
      });
      return;
    }
    if (utf8Bytes(trimmed) > MEMORY_ENTRY_MAX_BYTES) {
      setNotice({
        text: "Use a shorter summary. The full entry must fit within 16 KiB.",
        isError: true,
      });
      return;
    }
    const masked = redactText(trimmed, { pii: true });
    const redactionCount = masked.count;
    if (utf8Bytes(masked.text) > MEMORY_ENTRY_MAX_BYTES) {
      setNotice({
        text: "The masked entry exceeds 16 KiB.",
        isError: true,
      });
      return;
    }
    setPasteMode(true);
    setSourcePacket(null);
    setExportStats(null);
    setMaskedPasteText(masked.text);
    setExcludedItems([]);
    const parts = splitSourceParts(masked.text);
    setPreviewItems([
      {
        id: "paste-0",
        title: summarizeTitle(masked.text, "Pasted summary"),
        source: `${channel} · Pasted summary`,
        quote: masked.text,
        masked: redactionCount > 0,
        excerptCount: parts.length,
      },
    ]);
    if (redactionCount > 0) {
      setNotice({
        text: `Masked ${redactionCount} sensitive ${redactionCount === 1 ? "item" : "items"} on this device.`,
      });
    }
    setStep("preview");
  }, [summaryText, channel]);

  const handleExportFile = useCallback(async (file: File) => {
    setNotice(null);
    setParsingFile(true);
    try {
      const lower = file.name.toLowerCase();
      let parsed: Awaited<ReturnType<typeof parseExportZip>>;
      if (lower.endsWith(".zip")) {
        if (file.size > MAX_ZIP_BYTES) {
          setNotice({
            text: "That export archive is too large to read in the browser (max 64 MiB). Paste a short summary instead.",
            isError: true,
          });
          return;
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        parsed = await parseExportZip(bytes);
      } else if (lower.endsWith(".json")) {
        if (file.size > MAX_JSON_BYTES) {
          setNotice({
            text: "That export file is too large to read in the browser (max 32 MiB). Paste a short summary instead.",
            isError: true,
          });
          return;
        }
        const text = await file.text();
        parsed = parseConversationExportJson(text);
      } else {
        setNotice({
          text: "Unsupported export. Choose a .zip or .json conversation export, or paste a summary instead.",
          isError: true,
        });
        return;
      }

      if (parsed.packet.signals.length === 0) {
        setNotice({
          text: "No preference or correction signals were found in that export.",
          isError: true,
        });
        return;
      }

      const items: PreviewItem[] = [];
      for (let idx = 0; idx < parsed.packet.signals.length; idx++) {
        const sig = parsed.packet.signals[idx];
        if (!sig) continue;
        const sourceLabel =
          sig.harnesses && sig.harnesses.length > 0
            ? sig.harnesses.join(", ")
            : parsed.provider;
        const prev = items[items.length - 1];
        if (
          sig.kind === "rule" &&
          prev?.isRuleGroup &&
          prev.source === sourceLabel &&
          prev.project === sig.project &&
          prev.signalIndices
        ) {
          prev.quote = `${prev.quote}\n\n${sig.text}`;
          prev.signalIndices.push(idx);
          prev.excerptCount = prev.signalIndices.length;
        } else {
          const parts = splitSourceParts(sig.text);
          items.push({
            id: `sig-${idx}`,
            title: summarizeTitle(sig.text, sourceLabel),
            source: sourceLabel,
            quote: sig.text,
            ...(sig.project ? { project: sig.project } : {}),
            masked: parsed.packet.redaction.count > 0,
            signalIndices: [idx],
            isRuleGroup: sig.kind === "rule",
            excerptCount: parts.length,
          });
        }
      }

      setPasteMode(false);
      setSourcePacket(parsed.packet);
      setExportStats({
        conversationsParsed: parsed.stats.conversationsParsed,
        signalsExcluded: parsed.stats.signalsExcluded,
      });
      setPreviewItems(items);
      setExcludedItems([]);
      setNotice({
        text: `${parsed.provider} export · ${parsed.stats.conversationsParsed} ${parsed.stats.conversationsParsed === 1 ? "conversation" : "conversations"} read and masked on this device.`,
      });
      setStep("preview");
    } catch (err) {
      if (err instanceof ExportArchiveError) {
        setNotice({
          text:
            err.code === "archive_too_large" ||
            err.code === "expanded_too_large" ||
            err.code === "entry_too_large"
              ? "That export archive is too large to read in the browser. Paste a short summary instead."
              : "Unsupported export. No conversation records were read. Paste a summary instead.",
          isError: true,
        });
      } else {
        setNotice({
          text: "Unsupported export. No conversation records were read. Paste a summary instead.",
          isError: true,
        });
      }
    } finally {
      setParsingFile(false);
    }
  }, []);

  const onDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragOver(false);
      const file = e.dataTransfer.files[0];
      if (file) void handleExportFile(file);
    },
    [handleExportFile],
  );

  const removePreviewItem = useCallback((id: string) => {
    setPreviewItems((prev) => {
      const target = prev.find((i) => i.id === id);
      if (!target) return prev;
      setExcludedItems((ex) => [...ex, target]);
      return prev.filter((i) => i.id !== id);
    });
  }, []);

  const restorePreviewItem = useCallback(() => {
    setExcludedItems((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      if (last) setPreviewItems((cur) => [...cur, last]);
      return prev.slice(0, -1);
    });
  }, []);

  const totalSignalCount = pasteMode
    ? previewItems.reduce((sum, item) => sum + item.excerptCount, 0)
    : previewItems.reduce(
        (sum, item) => sum + (item.signalIndices?.length ?? 1),
        0,
      );

  const serializedBytes = pasteMode
    ? utf8Bytes(previewItems[0]?.quote ?? "")
    : sourcePacket
      ? utf8Bytes(
          JSON.stringify(buildFilteredPacket(sourcePacket, previewItems)),
        )
      : 0;

  const handleSendOnePacket = useCallback(async () => {
    if (!distillAllowed) {
      setStep("limited");
      return;
    }
    if (
      proposalsQ.isPending ||
      proposalsQ.isError ||
      pendingProposals.length > 0
    ) {
      setStep("web");
      setNotice({
        text: "Finish your current import first before sending another packet.",
        isError: true,
      });
      return;
    }
    if (previewItems.length === 0) return;

    const newReceiptId = createDistillReceiptId();
    writePendingReceipt(ownerId, newReceiptId);
    setReceiptId(newReceiptId);
    setReceiptUnknown(false);
    setNotice(null);
    setStep("distill");

    try {
      const payload = pasteMode
        ? {
            version: 1 as const,
            source: "paste" as const,
            text: maskedPasteText,
          }
        : sourcePacket
          ? buildFilteredPacket(sourcePacket, previewItems)
          : null;

      if (!payload) {
        setStep("web");
        clearPendingReceipt(ownerId);
        setReceiptId(null);
        return;
      }

      const out = await distillMut.mutateAsync({
        input: payload,
        receiptId: newReceiptId,
      });
      clearPendingReceipt(ownerId);
      setReceiptId(null);
      setReceiptUnknown(false);
      setPreviewItems([]);
      setExcludedItems([]);
      setSourcePacket(null);
      setExportStats(null);
      setSummaryText("");
      setMaskedPasteText("");
      setReadyCount(out.pending);
      if (out.pending > 0) {
        setNotice({
          text: `Receipt ${out.receiptId ?? newReceiptId} · Confirmed by ${host}`,
        });
        setStep("ready");
      } else {
        setNotice({
          text: "No new suggestions were found after checking existing memories.",
        });
        setStep("web");
      }
    } catch (err) {
      if (isUnknownNetworkError(err)) {
        setStep("receipt");
        setNotice({
          text: "Connection dropped after upload. Check the receipt status before sending again.",
          isError: true,
        });
        return;
      }
      if (err instanceof ApiClientError && err.status === 409) {
        const reason = readErrorReason(err);
        if (reason && RECEIPT_409_REASONS.has(reason)) {
          setStep("receipt");
          setNotice({
            text: friendlyErrorMessage(
              err,
              "This import is already being processed. Check its status.",
            ),
            isError: true,
          });
          return;
        }
        clearPendingReceipt(ownerId);
        setReceiptId(null);
        setReceiptUnknown(false);
        void proposalsQ.refetch();
        setStep("web");
        setNotice({
          text:
            reason === "batch_full"
              ? "Your review queue already has 15 pending suggestions. Review them before starting another import."
              : friendlyErrorMessage(
                  err,
                  "Couldn't start this import right now. Check your pending review.",
                ),
          isError: true,
        });
        return;
      }
      clearPendingReceipt(ownerId);
      setReceiptId(null);
      setReceiptUnknown(false);
      setStep("preview");
      setNotice({
        text: friendlyErrorMessage(
          err,
          "Couldn't create suggestions right now. Try again.",
        ),
        isError: true,
      });
    }
  }, [
    distillAllowed,
    proposalsQ,
    pendingProposals.length,
    previewItems,
    ownerId,
    pasteMode,
    maskedPasteText,
    sourcePacket,
    distillMut,
    host,
  ]);

  const handleCheckReceipt = useCallback(async () => {
    if (!receiptId) return;
    setCheckingReceipt(true);
    setNotice(null);
    try {
      const receipt = await fetchDistillReceipt(receiptId);
      if (receipt.status === "completed") {
        clearPendingReceipt(ownerId);
        setReceiptId(null);
        setReceiptUnknown(false);
        await proposalsQ.refetch();
        const count = receipt.result?.pending ?? 0;
        setReadyCount(count);
        if (count > 0) {
          setNotice({
            text: `Receipt ${receipt.receiptId} · Confirmed by ${host}`,
          });
          setStep("ready");
        } else {
          setNotice({
            text: `Receipt ${receipt.receiptId} completed with no new suggestions.`,
          });
          setStep("web");
        }
      } else if (receipt.status === "failed") {
        clearPendingReceipt(ownerId);
        setReceiptId(null);
        setReceiptUnknown(false);
        setNotice({
          text:
            receipt.errorMessage ??
            "This import failed before completing. You can start a new preview.",
          isError: true,
        });
        setStep("web");
      } else if (receipt.status === "pending") {
        setReceiptUnknown(false);
        setNotice({
          text: `Receipt ${receipt.receiptId} is still processing. Check again shortly.`,
        });
      } else if (receipt.status === "unknown") {
        setReceiptUnknown(true);
        void proposalsQ.refetch();
        setNotice({
          text:
            receipt.errorMessage ??
            "The outcome of this import could not be confirmed. Check Memory before starting a new one.",
          isError: true,
        });
      }
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 404) {
        clearPendingReceipt(ownerId);
        setReceiptId(null);
        setReceiptUnknown(false);
        setNotice({
          text: "That receipt expired or was not found. You can start a new import.",
          isError: true,
        });
        setStep("web");
      } else {
        setNotice({
          text: "Status unavailable. Check again later. No new request sent.",
          isError: true,
        });
      }
    } finally {
      setCheckingReceipt(false);
    }
  }, [receiptId, ownerId, proposalsQ, host]);

  const handleDismissReceipt = useCallback(() => {
    clearPendingReceipt(ownerId);
    setReceiptId(null);
    setReceiptUnknown(false);
    setNotice(null);
    setStep("web");
  }, [ownerId]);

  if (!accessAllowed) {
    return (
      <div className="oa-mi-shell" data-memory-import="restricted">
        <article className="oa-mi-trace">
          <div className="oa-mi-box is-alert">
            <b>Memory is unavailable for this account.</b>
            <p>
              Import requires private Memory access and an active browser
              session.
            </p>
          </div>
        </article>
      </div>
    );
  }

  return (
    <div className="oa-mi-shell" data-memory-import={step}>
      <article className="oa-mi-trace">
        {notice && (
          <div
            role={notice.isError ? "alert" : "status"}
            className={`oa-mi-strip${notice.isError ? " is-error" : ""}`}
          >
            {notice.text}
          </div>
        )}

        {/* Unresolved receipt card */}
        {step === "receipt" && receiptId && (
          <>
            <span className="oa-mi-tile">
              <Sparkles aria-hidden="true" />
            </span>
            <h1>Import from a web app</h1>
            <p className="oa-mi-lead">Finish your current import first.</p>
            <div className="oa-mi-box" data-memory-receipt-card="">
              <b>Check your import</b>
              <p>
                Receipt {receiptId} · {host}
              </p>
              <p>
                We haven't confirmed the result. Checking won't send the
                excerpts again or charge twice.
              </p>
              <div className="oa-mi-footer">
                {receiptUnknown && (
                  <button
                    type="button"
                    className="oa-mi-btn"
                    onClick={handleDismissReceipt}
                  >
                    Start over
                  </button>
                )}
                <button
                  type="button"
                  className="oa-mi-btn is-primary"
                  disabled={checkingReceipt}
                  onClick={() => void handleCheckReceipt()}
                >
                  <RefreshCw aria-hidden="true" />
                  {checkingReceipt ? "Checking..." : "Check status"}
                </button>
              </div>
            </div>
          </>
        )}

        {/* Pending review blocks new import (DoR v13: Finish your current import first) */}
        {step === "web" && proposalsQ.isPending && (
          <>
            <span className="oa-mi-tile">
              <Sparkles aria-hidden="true" />
            </span>
            <h1>Import from a web app</h1>
            <p className="oa-mi-lead">Checking your pending review...</p>
          </>
        )}

        {step === "web" && proposalsQ.isError && (
          <>
            <span className="oa-mi-tile">
              <Sparkles aria-hidden="true" />
            </span>
            <h1>Import from a web app</h1>
            <div className="oa-mi-box is-alert">
              <b>Couldn't check pending suggestions</b>
              <p>Try again before starting a new import.</p>
              <div className="oa-mi-footer">
                <button
                  type="button"
                  className="oa-mi-btn is-primary"
                  onClick={() => void proposalsQ.refetch()}
                >
                  Retry
                </button>
              </div>
            </div>
          </>
        )}

        {step === "web" &&
          !proposalsQ.isPending &&
          !proposalsQ.isError &&
          pendingProposals.length > 0 && (
            <>
              <span className="oa-mi-tile">
                <Sparkles aria-hidden="true" />
              </span>
              <h1>Import from a web app</h1>
              <p className="oa-mi-lead">Finish your current import first.</p>
              <div className="oa-mi-box" data-memory-pending-block="">
                <div className="oa-mi-row">
                  <div className="oa-mi-grow">
                    <b>
                      {pendingProposals.length} suggested{" "}
                      {pluralMemory(pendingProposals.length)}
                    </b>
                    <p>Only me · Review before starting another import</p>
                  </div>
                  <Link to="/memory/review" className="oa-mi-btn is-primary">
                    Review
                  </Link>
                </div>
              </div>
            </>
          )}

        {/* Limited / Processing unavailable */}
        {step === "limited" && (
          <div className="oa-mi-box is-alert">
            <b>Processing unavailable</b>
            <p>
              Nothing was sent. Try again when Assistant processing is enabled
              for this workspace.
            </p>
            <div className="oa-mi-footer">
              <button
                type="button"
                className="oa-mi-btn"
                onClick={() => setStep("preview")}
              >
                Back
              </button>
            </div>
          </div>
        )}

        {/* Web apps entry (DoR v13 webView) */}
        {step === "web" &&
          proposalsQ.isSuccess &&
          pendingProposals.length === 0 && (
            <>
              <span className="oa-mi-tile">
                <Sparkles aria-hidden="true" />
              </span>
              <h1>Import from a web app</h1>
              <p className="oa-mi-lead">
                Choose where your conversations live. This browser can't read
                your chat history.
              </p>

              <fieldset className="oa-mi-picks" aria-label="Web app">
                {WEB_CHANNELS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className="oa-mi-btn"
                    aria-pressed={channel === c}
                    onClick={() => {
                      setChannel(c);
                      setSummaryText("");
                      setNotice(null);
                      setCopyStatus("idle");
                    }}
                  >
                    {c}
                  </button>
                ))}
              </fieldset>

              <p className="oa-mi-cap">{channelHint(channel)}</p>

              <fieldset className="oa-mi-picks" aria-label="Import method">
                <button
                  type="button"
                  className="oa-mi-btn"
                  aria-pressed={mode === "prompt"}
                  onClick={() => setMode("prompt")}
                >
                  In-app prompt
                </button>
                <button
                  type="button"
                  className="oa-mi-btn"
                  aria-pressed={mode === "zip"}
                  onClick={() => setMode("zip")}
                >
                  Export ZIP
                </button>
              </fieldset>

              {mode === "prompt" ? (
                <>
                  <div className="oa-mi-box">
                    <b>Paste this in {channel}</b>
                    <p>{IN_APP_PROMPT}</p>
                    <div className="oa-mi-footer">
                      <button
                        type="button"
                        className="oa-mi-btn is-primary oa-mi-copy-prompt"
                        onClick={() => void handleCopyPrompt()}
                      >
                        <Copy aria-hidden="true" />
                        {copyStatus === "copied"
                          ? "Copied"
                          : copyStatus === "error"
                            ? "Select the prompt above"
                            : "Copy prompt"}
                      </button>
                    </div>
                  </div>

                  <p className="oa-mi-cap">
                    If the app has an authorized Memory connection (MCP),
                    approve staging there and review drafts in Memory or Inbox.
                    Otherwise paste the summary here.
                  </p>

                  <label
                    className="oa-mi-field-label"
                    htmlFor="oa-mi-summary-input"
                  >
                    Paste a summary
                  </label>
                  <textarea
                    id="oa-mi-summary-input"
                    className="oa-mi-textarea"
                    placeholder="Use a short summary without personal details."
                    value={summaryText}
                    onChange={(e) => setSummaryText(e.target.value)}
                  />

                  <div className="oa-mi-footer">
                    <button
                      type="button"
                      className="oa-mi-btn"
                      onClick={() => setSummaryText(SAMPLE_SUMMARY)}
                    >
                      Try sample
                    </button>
                    <button
                      type="button"
                      className="oa-mi-btn is-primary"
                      onClick={handleMaskAndPreview}
                    >
                      Mask &amp; preview
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <section
                    aria-label="Export file drop zone"
                    className={`oa-mi-drop${dragOver ? " is-dragover" : ""}`}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={onDrop}
                  >
                    <strong>Drop an export ZIP here</strong>
                    <p>
                      Conversation records only. The archive stays on this
                      device.
                    </p>
                    <div className="oa-mi-drop-actions">
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".zip,.json,application/zip,application/json"
                        className="sr-only"
                        aria-label="Choose export file"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) void handleExportFile(file);
                          e.target.value = "";
                        }}
                      />
                      <button
                        type="button"
                        className="oa-mi-btn is-primary"
                        disabled={parsingFile}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        {parsingFile
                          ? "Reading export..."
                          : "Choose export file"}
                      </button>
                    </div>
                  </section>
                  <p className="oa-mi-cap">
                    Supports ChatGPT conversations.json, Claude
                    conversations.json, and Gemini Takeout MyActivity.json
                    exports. Unsupported formats can use summary paste.
                  </p>
                </>
              )}
            </>
          )}

        {/* Private preview · 2 of 3 */}
        {step === "preview" && (
          <>
            <div className="oa-mi-kicker">
              <Sparkles aria-hidden="true" />
              Private preview · 2 of 3
            </div>
            <h1>Review what leaves this device</h1>
            <p className="oa-mi-lead">
              Only the selected excerpts and their labels will be sent to {host}
              .{" "}
              {hosted
                ? "Uses your Assistant credits."
                : "Subject to workspace usage limits."}
            </p>

            <div className="oa-mi-span">
              <b>
                {previewItems.length} selected · {excludedItems.length} excluded
              </b>
              <small>
                About{" "}
                {previewItems.length === 0
                  ? 0
                  : Math.max(1, Math.ceil(serializedBytes / 1024))}{" "}
                / {Math.round(MEMORY_PACKET_MAX_BYTES / 1024)} KiB
              </small>
            </div>

            {!pasteMode && exportStats && (
              <p className="oa-mi-cap">
                {exportStats.conversationsParsed}{" "}
                {exportStats.conversationsParsed === 1
                  ? "conversation"
                  : "conversations"}{" "}
                scanned · Balanced across selected sources
                {exportStats.signalsExcluded > 0
                  ? ` · ${exportStats.signalsExcluded} trimmed to fit`
                  : ""}
              </p>
            )}

            {previewItems.map((item, idx) => (
              <blockquote key={item.id} className="oa-mi-quote">
                <div className="oa-mi-excerpt-head">
                  <small>
                    {item.source}
                    {item.project
                      ? ` · Project ${item.project}`
                      : " · Personal"}
                    {item.masked ? " · Masked" : ""}
                  </small>
                  <button
                    type="button"
                    className="oa-mi-btn is-link"
                    onClick={() => removePreviewItem(item.id)}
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
                className="oa-mi-btn is-link"
                onClick={restorePreviewItem}
              >
                Undo removal
              </button>
            )}

            <p className="oa-mi-cap">
              {previewItems.length > 0
                ? "Check for sensitive details before sending. You'll review each suggestion before saving it."
                : "Nothing selected. Nothing will be sent or charged."}
            </p>

            <div className="oa-mi-footer">
              <button
                type="button"
                className="oa-mi-btn"
                onClick={() => setStep("web")}
              >
                Back
              </button>
              <button
                type="button"
                className="oa-mi-btn is-primary"
                disabled={
                  previewItems.length === 0 ||
                  totalSignalCount > MEMORY_PACKET_MAX_SIGNALS ||
                  serializedBytes > MEMORY_PACKET_MAX_BYTES ||
                  distillMut.isPending
                }
                onClick={() => void handleSendOnePacket()}
              >
                Suggest memories
              </button>
            </div>
          </>
        )}

        {/* Distill in progress */}
        {step === "distill" && (
          <>
            <div className="oa-mi-kicker">
              <Sparkles aria-hidden="true" />
              Memory · 2 of 3
            </div>
            <h1>Creating suggestions</h1>
            <p className="oa-mi-lead">
              Waiting for suggestions from {host}. You can close this page after
              upload. Check receipt {receiptId} in Memory or Inbox. You won't be
              charged twice.
            </p>

            {PHASES.map((phase, i) => (
              <div
                key={phase}
                className={`oa-mi-phase${i < 2 ? " is-done" : i === 2 ? " is-on" : ""}`}
              >
                <i>{i < 2 ? "✓" : i + 1}</i>
                <span>{phase}</span>
              </div>
            ))}

            <div className="oa-mi-footer">
              <button
                type="button"
                className="oa-mi-btn"
                onClick={() => {
                  setNotice({
                    text: "Stopped waiting. Already-sent excerpts cannot be recalled.",
                  });
                  setStep("receipt");
                }}
              >
                Stop waiting
              </button>
              <button
                type="button"
                className="oa-mi-btn is-primary"
                onClick={() => void navigate({ to: "/memory" })}
              >
                Leave &amp; check later
              </button>
            </div>
          </>
        )}

        {/* Ready to review · 3 of 3 */}
        {step === "ready" && (
          <>
            <div className="oa-mi-kicker">
              <Sparkles aria-hidden="true" />
              Memory · 3 of 3
            </div>
            <h1>
              {readyCount} suggested {pluralMemory(readyCount)}
            </h1>
            <p className="oa-mi-lead">
              Nothing saved yet. Review the suggestions now or return from
              Memory or Inbox.
            </p>
            <div className="oa-mi-footer">
              <Link to="/memory" className="oa-mi-btn">
                Later
              </Link>
              <Link to="/memory/review" className="oa-mi-btn is-primary">
                Review suggestions
              </Link>
            </div>
          </>
        )}
      </article>
    </div>
  );
}
