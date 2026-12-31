import { randomUUID } from "node:crypto";
import {
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { MemoryScanDays, MemoryScanHarnessId } from "@oa/desktop-core";
import {
  type MemoryPacket,
  type MemoryScanOptions,
  type MemoryScanReport,
  type SourceReadStatus,
  scanMemoriesWithReport,
} from "@oa/local-scan";
import {
  DistillReceiptIdSchema,
  MEMORY_PROPOSAL_LIMITS,
  MemoryDistillPacketSchema,
  type MemoryDistillReceipt,
  R,
  type StageMemoryProposalsOutput,
} from "@oa/shared";

const MAX_WALK_ENTRIES = 20_000;
const MAX_DETECT_FILES = 400;
const MAX_EXCERPT_CHUNK_CHARS = 600;
const DISTILL_TIMEOUT_MS = 60_000;
const RECEIPT_TIMEOUT_MS = 15_000;

export const CORE_DISPLAY_HARNESSES: readonly MemoryScanHarnessId[] = [
  "claude-code",
  "codex",
  "antigravity",
  "opencode",
  "cursor",
  "gemini-cli",
];

const EXTRA_DISPLAY_HARNESSES: readonly MemoryScanHarnessId[] = [
  "pi",
  "kimi-code",
  "opentraces",
];

const HARNESS_DISPLAY_NAMES: Record<MemoryScanHarnessId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  cursor: "Cursor",
  "gemini-cli": "Gemini CLI",
  pi: "Pi",
  "kimi-code": "Kimi Code",
  opentraces: "OpenTraces",
};

export function displayHarnessName(harness: string): string {
  return (
    HARNESS_DISPLAY_NAMES[harness as MemoryScanHarnessId] ??
    harness
      .split("-")
      .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ""))
      .join(" ")
  );
}

export interface DetectedMemorySource {
  readonly harness: MemoryScanHarnessId;
  readonly displayName: string;
  readonly sessions: number;
  readonly status: SourceReadStatus;
  readonly core: boolean;
}

export type MemoryScanDetectResponse =
  | {
      readonly ok: true;
      readonly sinceDays: MemoryScanDays;
      readonly matchedApps: number;
      readonly totalSessions: number;
      readonly sources: readonly DetectedMemorySource[];
    }
  | {
      readonly ok: false;
      readonly code: "disabled" | "not_signed_in" | "error";
      readonly error: string;
    };

export interface MemoryPreviewItem {
  readonly id: string;
  readonly title: string;
  readonly sourceLabel: string;
  readonly quote: string;
  readonly project?: string;
  readonly masked: boolean;
  readonly signalIndices: readonly number[];
  readonly excerptCount: number;
  readonly serializedBytes: number;
}

export interface MemoryScannedHarness {
  readonly harness: MemoryScanHarnessId;
  readonly displayName: string;
  readonly sessions: number;
  readonly files: number;
}

export type MemoryScanRunResponse =
  | {
      readonly ok: true;
      readonly scanId: string;
      readonly sinceDays: MemoryScanDays;
      readonly transcriptsOnly: boolean;
      readonly items: readonly MemoryPreviewItem[];
      readonly baseEnvelopeBytes: number;
      readonly totalSignals: number;
      readonly serializedBytes: number;
      readonly maxBytes: number;
      readonly maxSignals: number;
      readonly redactionCount: number;
      readonly scannedSessions: number;
      readonly truncatedCount: number;
      readonly harnesses: readonly MemoryScannedHarness[];
    }
  | {
      readonly ok: false;
      readonly code:
        | "disabled"
        | "not_signed_in"
        | "cancelled"
        | "redaction_unverified"
        | "no_signals"
        | "error";
      readonly error: string;
    };

export type MemoryScanSubmitResponse =
  | {
      readonly ok: true;
      readonly receiptId: string;
      readonly pending: number;
      readonly stagedCount: number;
      readonly skippedCount: number;
      readonly replayed: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | "disabled"
        | "not_signed_in"
        | "processing_unavailable"
        | "invalid_scan"
        | "empty_selection"
        | "packet_too_large"
        | "too_many_signals"
        | "redaction_unverified"
        | "batch_full"
        | "receipt_pending"
        | "cancelled"
        | "server_error";
      readonly error: string;
      readonly receiptId?: string;
    };

export type MemoryScanReceiptResponse =
  | {
      readonly ok: true;
      readonly receiptId: string;
      readonly status: "pending" | "completed" | "failed" | "unknown";
      readonly pending?: number;
      readonly errorMessage?: string;
    }
  | {
      readonly ok: false;
      readonly code: "disabled" | "not_signed_in" | "not_found" | "unavailable";
      readonly error: string;
    };

export interface PendingDistillReceipt {
  readonly receiptId: string;
  readonly origin: string;
  readonly createdAt: string;
}

export interface PendingReceiptStore {
  read(): PendingDistillReceipt | null;
  write(receipt: PendingDistillReceipt): void;
  clear(): void;
}

function parsePendingDistillReceipt(
  raw: unknown,
): PendingDistillReceipt | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.receiptId !== "string" ||
    !DistillReceiptIdSchema.safeParse(obj.receiptId).success
  ) {
    return null;
  }
  if (typeof obj.origin !== "string" || !obj.origin.trim()) return null;
  let normalizedOrigin: string;
  try {
    const parsed = new URL(obj.origin);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    normalizedOrigin = parsed.origin;
  } catch {
    return null;
  }
  if (
    typeof obj.createdAt !== "string" ||
    !Number.isFinite(Date.parse(obj.createdAt))
  ) {
    return null;
  }
  return {
    receiptId: obj.receiptId,
    origin: normalizedOrigin,
    createdAt: obj.createdAt,
  };
}

/**
 * Durable disk store holding ONLY `{ receiptId, origin, createdAt }` (never
 * excerpts, transcripts, or auth tokens) so closing/reopening Desktop recovers
 * in-flight receipt status without double-charging.
 */
export function createFilePendingReceiptStore(
  filePath: string,
): PendingReceiptStore {
  return {
    read() {
      try {
        const text = readFileSync(filePath, "utf8");
        return parsePendingDistillReceipt(JSON.parse(text));
      } catch {
        return null;
      }
    },
    write(receipt) {
      const safe = parsePendingDistillReceipt(receipt);
      if (!safe) return;
      try {
        mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
        const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(safe)}\n`, { mode: 0o600 });
        renameSync(tmp, filePath);
      } catch {
        // Best-effort persistence: never crash main process on disk refusal.
      }
    },
    clear() {
      try {
        rmSync(filePath, { force: true });
      } catch {
        // Ignore missing/unremovable file on cleanup.
      }
    },
  };
}

const encoder = new TextEncoder();
const utf8Bytes = (text: string) => encoder.encode(text).length;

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

function shortProjectName(project: string | undefined): string | undefined {
  if (!project) return undefined;
  const parts = project.split("/").filter(Boolean);
  return parts.at(-1) ?? project;
}

function hasRedactionMarker(text: string): boolean {
  return /\[REDACTED(?::[a-z_]+)?\]/i.test(text);
}

type FileStoreSpec = {
  harness: Exclude<MemoryScanHarnessId, "opencode">;
  root: string;
  want: (path: string, name: string) => boolean;
  skipDirs?: ReadonlySet<string>;
};

function fileStoreSpecs(
  home: string,
  env: Record<string, string | undefined>,
): FileStoreSpec[] {
  const dir = (set: string | undefined, ...fallback: string[]) =>
    set?.trim() || join(home, ...fallback);
  const jsonl = (_: string, name: string) => name.endsWith(".jsonl");
  return [
    {
      harness: "claude-code",
      root: join(dir(env.CLAUDE_CONFIG_DIR, ".claude"), "projects"),
      want: jsonl,
      skipDirs: new Set(["subagents", "memory"]),
    },
    {
      harness: "codex",
      root: join(dir(env.CODEX_HOME, ".codex"), "sessions"),
      want: jsonl,
    },
    {
      harness: "antigravity",
      root: join(home, ".gemini", "antigravity-cli", "brain"),
      want: (_, name) => name === "transcript.jsonl",
    },
    {
      harness: "cursor",
      root: join(home, ".cursor", "projects"),
      want: (path, name) =>
        name.endsWith(".jsonl") && /[\\/]agent-transcripts[\\/]/.test(path),
    },
    {
      harness: "gemini-cli",
      root: join(home, ".gemini", "tmp"),
      want: (path, name) =>
        /^session-.*\.jsonl?$/.test(name) && /[\\/]chats[\\/]/.test(path),
    },
    {
      harness: "pi",
      root: join(home, ".pi", "agent", "sessions"),
      want: jsonl,
    },
    {
      harness: "kimi-code",
      root: join(dir(env.KIMI_CODE_HOME, ".kimi-code"), "sessions"),
      want: (path, name) =>
        name === "wire.jsonl" && /[\\/]agents[\\/]main[\\/]/.test(path),
    },
    {
      harness: "opentraces",
      root: join(home, ".opentraces"),
      want: jsonl,
    },
  ];
}

function countStoreSessionsMetadataOnly(
  spec: FileStoreSpec,
  sinceMs: number,
): { sessions: number; status: SourceReadStatus } {
  try {
    const rootStat = lstatSync(spec.root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return { sessions: 0, status: "missing" };
    }
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === "EACCES" || code === "EPERM") {
      return { sessions: 0, status: "denied" };
    }
    return { sessions: 0, status: "missing" };
  }

  let seen = 0;
  let matched = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 8 || seen >= MAX_WALK_ENTRIES || matched >= MAX_DETECT_FILES) {
      return;
    }
    let items: Dirent[];
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of items) {
      if (seen++ >= MAX_WALK_ENTRIES || matched >= MAX_DETECT_FILES) return;
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!spec.skipDirs?.has(entry.name)) walk(fullPath, depth + 1);
      } else if (entry.isFile() && spec.want(fullPath, entry.name)) {
        try {
          const st = lstatSync(fullPath);
          if (st.isFile() && st.mtimeMs >= sinceMs) {
            matched++;
          }
        } catch {
          // Ignore unreadable individual entries during metadata probe.
        }
      }
    }
  };
  walk(spec.root, 0);
  return { sessions: matched, status: matched > 0 ? "read" : "empty" };
}

type SqliteDb = {
  exec: (sql: string) => void;
  prepare: (sql: string) => { get: (...v: number[]) => unknown };
  close: () => void;
};

async function countOpenCodeSessionsMetadataOnly(
  home: string,
  env: Record<string, string | undefined>,
  sinceMs: number,
): Promise<{ sessions: number; status: SourceReadStatus }> {
  const data = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
  const dbPath = join(data, "opencode", "opencode.db");
  try {
    const dirStat = lstatSync(dirname(dbPath));
    const fileStat = lstatSync(dbPath);
    if (!dirStat.isDirectory() || !fileStat.isFile()) {
      return { sessions: 0, status: "missing" };
    }
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === "EACCES" || code === "EPERM") {
      return { sessions: 0, status: "denied" };
    }
    return { sessions: 0, status: "missing" };
  }

  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = await import("node:sqlite");
  } catch {
    return { sessions: 0, status: "unsupported" };
  }

  let db: SqliteDb | undefined;
  try {
    const openDb = new sqlite.DatabaseSync(dbPath, {
      readOnly: true,
    }) as unknown as SqliteDb;
    db = openDb;
    try {
      openDb.exec("PRAGMA busy_timeout = 0");
    } catch {
      // Ignore pragma refusal on read-only snapshots.
    }
    const row = openDb
      .prepare(
        "select count(distinct session_id) as n from session_message where type = 'user' and time_created >= ?",
      )
      .get(sinceMs) as { n?: unknown } | undefined;
    const count =
      typeof row?.n === "number" && Number.isFinite(row.n)
        ? Math.max(0, Math.floor(row.n))
        : 0;
    return { sessions: count, status: count > 0 ? "read" : "empty" };
  } catch (err) {
    const e = err as { code?: unknown; errcode?: unknown; message?: unknown };
    const errcode = typeof e?.errcode === "number" ? e.errcode & 0xff : -1;
    const msg = typeof e?.message === "string" ? e.message : "";
    if (errcode === 5 || errcode === 6 || /locked|busy/i.test(msg)) {
      return { sessions: 0, status: "locked" };
    }
    if (e?.code === "EACCES" || e?.code === "EPERM") {
      return { sessions: 0, status: "denied" };
    }
    return { sessions: 0, status: "error" };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failure.
    }
  }
}

/**
 * Metadata-only availability probe: checks which local AI apps have recent
 * session files on this computer BEFORE reading any conversation contents.
 */
export async function detectLocalMemorySources(
  options: {
    sinceDays?: MemoryScanDays;
    home?: string;
    env?: Record<string, string | undefined>;
    now?: Date;
  } = {},
): Promise<{
  sinceDays: MemoryScanDays;
  matchedApps: number;
  totalSessions: number;
  sources: DetectedMemorySource[];
}> {
  const sinceDays = options.sinceDays ?? 90;
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const sinceMs = now.getTime() - sinceDays * 86_400_000;

  const byHarness = new Map<
    MemoryScanHarnessId,
    { sessions: number; status: SourceReadStatus }
  >();
  for (const spec of fileStoreSpecs(home, env)) {
    byHarness.set(spec.harness, countStoreSessionsMetadataOnly(spec, sinceMs));
  }
  byHarness.set(
    "opencode",
    await countOpenCodeSessionsMetadataOnly(home, env, sinceMs),
  );

  const sources: DetectedMemorySource[] = [];
  for (const harness of CORE_DISPLAY_HARNESSES) {
    const info = byHarness.get(harness) ?? { sessions: 0, status: "missing" };
    sources.push({
      harness,
      displayName: displayHarnessName(harness),
      sessions: info.sessions,
      status: info.status,
      core: true,
    });
  }
  for (const harness of EXTRA_DISPLAY_HARNESSES) {
    const info = byHarness.get(harness);
    if (info && info.sessions > 0) {
      sources.push({
        harness,
        displayName: displayHarnessName(harness),
        sessions: info.sessions,
        status: info.status,
        core: false,
      });
    }
  }

  const matchedApps = sources.filter((s) => s.sessions > 0).length;
  const totalSessions = sources.reduce((sum, s) => sum + s.sessions, 0);
  return { sinceDays, matchedApps, totalSessions, sources };
}

export function buildPreviewItemsFromPacket(packet: MemoryPacket): {
  items: MemoryPreviewItem[];
  baseEnvelopeBytes: number;
  serializedBytes: number;
} {
  const baseEnvelopeBytes = utf8Bytes(
    JSON.stringify({ ...packet, signals: [] }),
  );
  const serializedBytes = utf8Bytes(JSON.stringify(packet));
  const items: Array<{
    id: string;
    title: string;
    sourceLabel: string;
    quote: string;
    project?: string;
    rawProject?: string;
    masked: boolean;
    signalIndices: number[];
    isRuleGroup: boolean;
    excerptCount: number;
    serializedBytes: number;
  }> = [];

  for (let idx = 0; idx < packet.signals.length; idx++) {
    const sig = packet.signals[idx];
    if (!sig) continue;
    const sigBytes = utf8Bytes(JSON.stringify(sig)) + 1;
    const harnessNames =
      sig.harnesses && sig.harnesses.length > 0
        ? sig.harnesses.map(displayHarnessName).join(", ")
        : "";
    const sourceLabel =
      sig.kind === "rule"
        ? harnessNames
          ? `${harnessNames} · Instructions`
          : "Instructions"
        : harnessNames
          ? `${harnessNames} · ${sig.occurrences ?? 1} ${(sig.occurrences ?? 1) === 1 ? "session" : "sessions"}`
          : "Recent conversations";
    const projectLabel = shortProjectName(sig.project);
    const sigMasked =
      packet.redaction.count > 0 && hasRedactionMarker(sig.text);
    const prev = items[items.length - 1];
    if (
      sig.kind === "rule" &&
      prev?.isRuleGroup &&
      prev.sourceLabel === sourceLabel &&
      prev.rawProject === sig.project
    ) {
      prev.quote = `${prev.quote}\n\n${sig.text}`;
      prev.signalIndices.push(idx);
      prev.excerptCount = prev.signalIndices.length;
      prev.masked = prev.masked || sigMasked;
      prev.serializedBytes += sigBytes;
    } else {
      const parts = splitSourceParts(sig.text);
      items.push({
        id: `sig-${idx}`,
        title: summarizeTitle(sig.text, sourceLabel),
        sourceLabel,
        quote: sig.text,
        ...(projectLabel ? { project: projectLabel } : {}),
        ...(sig.project ? { rawProject: sig.project } : {}),
        masked: sigMasked,
        signalIndices: [idx],
        isRuleGroup: sig.kind === "rule",
        excerptCount: parts.length,
        serializedBytes: sigBytes,
      });
    }
  }

  return {
    items: items.map(
      ({ isRuleGroup: _drop, rawProject: _raw, ...rest }) => rest,
    ),
    baseEnvelopeBytes,
    serializedBytes,
  };
}

export function createDistillReceiptId(): string {
  const rand = randomUUID().replaceAll("-", "");
  return `rec_${rand.slice(0, 24)}`;
}

const RECEIPT_409_REASONS = new Set([
  "receipt_in_flight",
  "receipt_uncertain",
  "idempotency_conflict",
]);

function isUnknownNetworkStatus(status: number, code?: string): boolean {
  if (status === 0 || status === 502 || status === 504) return true;
  return status === 503 && (code === "internal" || code === "cpu_limit");
}

export interface MemoryBootstrapControllerOptions {
  readonly isEnabled: () => boolean;
  readonly isDistillEnabled: () => boolean;
  readonly getOrigin: () => string | null;
  readonly getToken: () => Promise<string | null>;
  readonly getGeneration: () => number;
  readonly fetchFn?: typeof fetch;
  readonly home?: string;
  readonly env?: Record<string, string | undefined>;
  readonly now?: () => Date;
  readonly receiptStore?: PendingReceiptStore;
  readonly scanMemoriesFn?: (
    options: MemoryScanOptions,
  ) => Promise<MemoryScanReport>;
  readonly detectSourcesFn?: typeof detectLocalMemorySources;
  readonly onSuggestionsReady?: (info: {
    origin: string;
    receiptId: string;
    pending: number;
  }) => void;
  readonly onWizardBackgroundSubmitReady?: (info: {
    origin: string;
    generation: number;
    token: string;
    receiptId: string;
    pending: number;
  }) => void;
}

export interface MemoryBootstrapController {
  detect(sinceDays?: MemoryScanDays): Promise<MemoryScanDetectResponse>;
  run(input: {
    harnesses: readonly MemoryScanHarnessId[];
    sinceDays: MemoryScanDays;
    transcriptsOnly: boolean;
  }): Promise<MemoryScanRunResponse>;
  cancel(): { ok: true };
  submit(input: {
    scanId: string;
    keptSignalIndices: readonly number[];
    receiptId?: string;
    wizardBackgroundImport?: boolean;
  }): Promise<MemoryScanSubmitResponse>;
  checkReceipt(receiptId: string): Promise<MemoryScanReceiptResponse>;
  getPendingReceipt(): PendingDistillReceipt | null;
  clearPendingReceipt(): { ok: true };
  resetForSessionChange(): void;
  dispose(): void;
}

export function createMemoryBootstrapController(
  opts: MemoryBootstrapControllerOptions,
): MemoryBootstrapController {
  const scanImpl = opts.scanMemoriesFn ?? scanMemoriesWithReport;
  const detectImpl = opts.detectSourcesFn ?? detectLocalMemorySources;
  const fetchImpl = opts.fetchFn ?? fetch;

  let scanSeq = 0;
  let activeScan: {
    scanId: string;
    origin: string;
    generation: number;
    packet: MemoryPacket;
  } | null = null;
  let activeSubmitAbort: AbortController | null = null;
  let pendingReceipt: PendingDistillReceipt | null =
    opts.receiptStore?.read() ?? null;

  const setPendingReceipt = (next: PendingDistillReceipt | null): void => {
    pendingReceipt = next;
    if (next) {
      opts.receiptStore?.write(next);
    } else {
      opts.receiptStore?.clear();
    }
  };

  const failDisabled = () => ({
    ok: false as const,
    code: "disabled" as const,
    error: "Memory import is disabled for this workspace.",
  });

  const failSignedOut = () => ({
    ok: false as const,
    code: "not_signed_in" as const,
    error: "Sign in to a workspace first.",
  });

  const cancel = (): { ok: true } => {
    scanSeq += 1;
    activeScan = null;
    activeSubmitAbort?.abort();
    activeSubmitAbort = null;
    return { ok: true };
  };

  const resetForSessionChange = (): void => {
    cancel();
    setPendingReceipt(null);
  };

  // App shutdown/restart: stop in-flight local scans and network waits,
  // preserving any persisted pending receipt on disk for recovery on reopen.
  const dispose = (): void => {
    cancel();
  };

  const detect = async (
    sinceDays: MemoryScanDays = 90,
  ): Promise<MemoryScanDetectResponse> => {
    if (!opts.isEnabled()) return failDisabled();
    const origin = opts.getOrigin();
    if (!origin) return failSignedOut();
    try {
      const result = await detectImpl({
        sinceDays,
        home: opts.home,
        env: opts.env,
        now: opts.now?.(),
      });
      return { ok: true, ...result };
    } catch {
      return {
        ok: false,
        code: "error",
        error: "Could not inspect local AI apps on this computer.",
      };
    }
  };

  const run = async (input: {
    harnesses: readonly MemoryScanHarnessId[];
    sinceDays: MemoryScanDays;
    transcriptsOnly: boolean;
  }): Promise<MemoryScanRunResponse> => {
    if (!opts.isEnabled()) return failDisabled();
    const origin = opts.getOrigin();
    if (!origin) return failSignedOut();

    const mySeq = ++scanSeq;
    const generation = opts.getGeneration();
    activeScan = null;

    let report: MemoryScanReport;
    try {
      // Mandatory on-device redaction: `pii: true` is enforced unconditionally.
      report = await scanImpl({
        harnesses: [...input.harnesses],
        sinceDays: input.sinceDays,
        transcriptsOnly: input.transcriptsOnly,
        pii: true,
        maxBytes: MEMORY_PROPOSAL_LIMITS.packetBytes,
        maxSignals: MEMORY_PROPOSAL_LIMITS.packetSignals,
        home: opts.home,
        env: opts.env,
        now: opts.now?.(),
      });
    } catch {
      return {
        ok: false,
        code: "error",
        error: "Could not scan local conversations. Try again.",
      };
    }

    if (
      mySeq !== scanSeq ||
      generation !== opts.getGeneration() ||
      origin !== opts.getOrigin() ||
      !opts.isEnabled()
    ) {
      return {
        ok: false,
        code: "cancelled",
        error: "Scan stopped. Nothing sent.",
      };
    }

    if (report.packet.redaction?.applied !== true) {
      return {
        ok: false,
        code: "redaction_unverified",
        error: "Could not verify on-device redaction. Nothing was sent.",
      };
    }

    if (report.packet.signals.length === 0) {
      return {
        ok: false,
        code: "no_signals",
        error:
          "No reusable preferences or corrections were found in the selected sessions.",
      };
    }

    const scanId = `scan_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    activeScan = {
      scanId,
      origin,
      generation,
      packet: report.packet,
    };

    const { items, baseEnvelopeBytes, serializedBytes } =
      buildPreviewItemsFromPacket(report.packet);

    const harnesses: MemoryScannedHarness[] = report.packet.provenance.harnesses
      .filter((h) => h.sessions > 0 || h.files > 0)
      .map((h) => ({
        harness: h.harness as MemoryScanHarnessId,
        displayName: displayHarnessName(h.harness),
        sessions: h.sessions,
        files: h.files,
      }));

    return {
      ok: true,
      scanId,
      sinceDays: input.sinceDays,
      transcriptsOnly: input.transcriptsOnly,
      items,
      baseEnvelopeBytes,
      totalSignals: report.packet.signals.length,
      serializedBytes,
      maxBytes: MEMORY_PROPOSAL_LIMITS.packetBytes,
      maxSignals: MEMORY_PROPOSAL_LIMITS.packetSignals,
      redactionCount: report.packet.redaction.count,
      scannedSessions: report.packet.provenance.sessions,
      truncatedCount: report.stats.signalsExcluded,
      harnesses,
    };
  };

  const submit = async (input: {
    scanId: string;
    keptSignalIndices: readonly number[];
    receiptId?: string;
    wizardBackgroundImport?: boolean;
  }): Promise<MemoryScanSubmitResponse> => {
    if (!opts.isEnabled()) return failDisabled();
    const origin = opts.getOrigin();
    if (!origin) return failSignedOut();
    if (!opts.isDistillEnabled()) {
      return {
        ok: false,
        code: "processing_unavailable",
        error: "Processing unavailable. Nothing was sent.",
      };
    }

    const generation = opts.getGeneration();
    if (
      !activeScan ||
      activeScan.scanId !== input.scanId ||
      activeScan.origin !== origin ||
      activeScan.generation !== generation
    ) {
      return {
        ok: false,
        code: "invalid_scan",
        error: "This preview expired. Run a fresh scan before sending.",
      };
    }

    if (activeScan.packet.redaction?.applied !== true) {
      return {
        ok: false,
        code: "redaction_unverified",
        error: "Could not verify on-device redaction. Nothing was sent.",
      };
    }

    const keptSet = new Set(input.keptSignalIndices);
    const filteredSignals = activeScan.packet.signals.filter((_, idx) =>
      keptSet.has(idx),
    );
    if (filteredSignals.length === 0) {
      return {
        ok: false,
        code: "empty_selection",
        error: "Nothing selected. Nothing will be sent or charged.",
      };
    }
    if (filteredSignals.length > MEMORY_PROPOSAL_LIMITS.packetSignals) {
      return {
        ok: false,
        code: "too_many_signals",
        error: "Remove some excerpts to stay within 200 signals.",
      };
    }

    const candidatePacket: MemoryPacket = {
      ...activeScan.packet,
      signals: filteredSignals,
    };
    const parsedPacket = MemoryDistillPacketSchema.safeParse(candidatePacket);
    if (!parsedPacket.success) {
      return {
        ok: false,
        code: "invalid_scan",
        error: "The preview packet could not be verified. Nothing was sent.",
      };
    }
    const serialized = JSON.stringify(parsedPacket.data);
    if (utf8Bytes(serialized) > MEMORY_PROPOSAL_LIMITS.packetBytes) {
      return {
        ok: false,
        code: "packet_too_large",
        error: "Remove some excerpts to stay within 64 KiB.",
      };
    }

    const token = await opts.getToken();
    if (
      !token ||
      generation !== opts.getGeneration() ||
      origin !== opts.getOrigin()
    ) {
      return failSignedOut();
    }

    const receiptId =
      input.receiptId &&
      DistillReceiptIdSchema.safeParse(input.receiptId).success
        ? input.receiptId
        : createDistillReceiptId();

    setPendingReceipt({
      receiptId,
      origin,
      createdAt: (opts.now?.() ?? new Date()).toISOString(),
    });

    activeSubmitAbort?.abort();
    const controller = new AbortController();
    activeSubmitAbort = controller;
    const timeout = setTimeout(
      () => controller.abort("timeout"),
      DISTILL_TIMEOUT_MS,
    );

    try {
      const response = await fetchImpl(
        new URL(R.memoryProposalsDistill, origin).href,
        {
          method: "POST",
          redirect: "error",
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            "Idempotency-Key": receiptId,
          },
          body: serialized,
        },
      );

      if (generation !== opts.getGeneration() || origin !== opts.getOrigin()) {
        return {
          ok: false,
          code: "cancelled",
          error: "Workspace changed while waiting.",
        };
      }

      const body = (await response.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;

      if (generation !== opts.getGeneration() || origin !== opts.getOrigin()) {
        return {
          ok: false,
          code: "cancelled",
          error: "Workspace changed while waiting.",
        };
      }

      if (!response.ok) {
        const errObj =
          body && typeof body.error === "object" && body.error
            ? (body.error as Record<string, unknown>)
            : body;
        const code = typeof errObj?.code === "string" ? errObj.code : undefined;
        const message =
          typeof errObj?.message === "string" && errObj.message.trim()
            ? errObj.message.trim()
            : undefined;
        const details =
          errObj && typeof errObj.details === "object" && errObj.details
            ? (errObj.details as Record<string, unknown>)
            : undefined;
        const reason =
          typeof details?.reason === "string" ? details.reason : undefined;

        if (response.status === 503 && code === "ai_unavailable") {
          setPendingReceipt(null);
          return {
            ok: false,
            code: "processing_unavailable",
            error: "Processing unavailable. Nothing was sent.",
          };
        }

        if (isUnknownNetworkStatus(response.status, code)) {
          return {
            ok: false,
            code: "receipt_pending",
            receiptId,
            error:
              "Connection dropped after upload. Check the receipt status before sending again.",
          };
        }

        if (response.status === 409) {
          if (reason && RECEIPT_409_REASONS.has(reason)) {
            return {
              ok: false,
              code: "receipt_pending",
              receiptId,
              error:
                message ??
                "This import is already being processed. Check its status.",
            };
          }
          setPendingReceipt(null);
          if (reason === "batch_full") {
            return {
              ok: false,
              code: "batch_full",
              error:
                "Your review queue already has 15 pending suggestions. Review them before starting another import.",
            };
          }
          return {
            ok: false,
            code: "server_error",
            error:
              message ??
              "Could not start this import right now. Check your pending review.",
          };
        }

        // Preserve pendingReceipt on HTTP 5xx unless the server explicitly
        // confirmed receipt failure before/after claim (`reason === "receipt_failed"`).
        if (response.status >= 500 && reason !== "receipt_failed") {
          return {
            ok: false,
            code: "receipt_pending",
            receiptId,
            error:
              message ??
              "Could not confirm the import result. Check the receipt status before sending again.",
          };
        }

        setPendingReceipt(null);
        if (response.status === 404 || code === "not_found") {
          return {
            ok: false,
            code: "processing_unavailable",
            error: "Processing unavailable. Nothing was sent.",
          };
        }
        return {
          ok: false,
          code: "server_error",
          error:
            message ?? "Could not create suggestions right now. Try again.",
        };
      }

      const out = body as unknown as StageMemoryProposalsOutput;
      const confirmedReceiptId = out?.receiptId ?? receiptId;
      const pending = typeof out?.pending === "number" ? out.pending : 0;
      const stagedCount = Array.isArray(out?.staged) ? out.staged.length : 0;
      const skippedCount = Array.isArray(out?.skipped) ? out.skipped.length : 0;
      const replayed = out?.replayed === true;

      setPendingReceipt(null);
      activeScan = null;

      if (pending > 0) {
        opts.onSuggestionsReady?.({
          origin,
          receiptId: confirmedReceiptId,
          pending,
        });
        if (input.wizardBackgroundImport === true) {
          opts.onWizardBackgroundSubmitReady?.({
            origin,
            generation,
            token,
            receiptId: confirmedReceiptId,
            pending,
          });
        }
      }

      return {
        ok: true,
        receiptId: confirmedReceiptId,
        pending,
        stagedCount,
        skippedCount,
        replayed,
      };
    } catch {
      if (controller.signal.aborted && controller.signal.reason !== "timeout") {
        // User clicked "Stop waiting" - keep pendingReceipt so they can check status without double-charging.
        return {
          ok: false,
          code: "receipt_pending",
          receiptId,
          error: "Stopped waiting. Already-sent excerpts cannot be recalled.",
        };
      }
      return {
        ok: false,
        code: "receipt_pending",
        receiptId,
        error:
          "Connection dropped after upload. Check the receipt status before sending again.",
      };
    } finally {
      clearTimeout(timeout);
      if (activeSubmitAbort === controller) activeSubmitAbort = null;
    }
  };

  const checkReceipt = async (
    receiptId: string,
  ): Promise<MemoryScanReceiptResponse> => {
    if (!opts.isEnabled()) return failDisabled();
    const origin = opts.getOrigin();
    if (!origin) return failSignedOut();
    const generation = opts.getGeneration();
    const token = await opts.getToken();
    if (
      !token ||
      generation !== opts.getGeneration() ||
      origin !== opts.getOrigin()
    ) {
      return failSignedOut();
    }

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort("timeout"),
      RECEIPT_TIMEOUT_MS,
    );
    try {
      const response = await fetchImpl(
        new URL(R.memoryProposalsDistillReceipt(receiptId), origin).href,
        {
          method: "GET",
          redirect: "error",
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
        },
      );

      if (generation !== opts.getGeneration() || origin !== opts.getOrigin()) {
        return {
          ok: false,
          code: "unavailable",
          error: "Status unavailable. Check again later. No new request sent.",
        };
      }

      if (response.status === 404) {
        if (pendingReceipt?.receiptId === receiptId) setPendingReceipt(null);
        return {
          ok: false,
          code: "not_found",
          error:
            "That receipt expired or was not found. You can start a new import.",
        };
      }

      if (!response.ok) {
        return {
          ok: false,
          code: "unavailable",
          error: "Status unavailable. Check again later. No new request sent.",
        };
      }

      const receipt = (await response.json()) as MemoryDistillReceipt;
      if (generation !== opts.getGeneration() || origin !== opts.getOrigin()) {
        return {
          ok: false,
          code: "unavailable",
          error: "Status unavailable. Check again later. No new request sent.",
        };
      }
      if (receipt.status === "completed") {
        if (pendingReceipt?.receiptId === receiptId) setPendingReceipt(null);
        const pending = receipt.result?.pending ?? 0;
        if (pending > 0) {
          opts.onSuggestionsReady?.({
            origin,
            receiptId: receipt.receiptId,
            pending,
          });
        }
        return {
          ok: true,
          receiptId: receipt.receiptId,
          status: "completed",
          pending,
        };
      }
      if (receipt.status === "failed") {
        if (pendingReceipt?.receiptId === receiptId) setPendingReceipt(null);
        return {
          ok: true,
          receiptId: receipt.receiptId,
          status: "failed",
          errorMessage:
            receipt.errorMessage ??
            "This import failed before completing. You can start a new preview.",
        };
      }
      return {
        ok: true,
        receiptId: receipt.receiptId,
        status: receipt.status,
        ...(receipt.errorMessage ? { errorMessage: receipt.errorMessage } : {}),
      };
    } catch {
      return {
        ok: false,
        code: "unavailable",
        error: "Status unavailable. Check again later. No new request sent.",
      };
    } finally {
      clearTimeout(timeout);
    }
  };

  const getPendingReceipt = (): PendingDistillReceipt | null => {
    if (!opts.isEnabled()) return null;
    const origin = opts.getOrigin();
    if (!origin || !pendingReceipt || pendingReceipt.origin !== origin) {
      return null;
    }
    return pendingReceipt;
  };

  const clearPendingReceipt = (): { ok: true } => {
    setPendingReceipt(null);
    return { ok: true };
  };

  return {
    detect,
    run,
    cancel,
    submit,
    checkReceipt,
    getPendingReceipt,
    clearPendingReceipt,
    resetForSessionChange,
    dispose,
  };
}
