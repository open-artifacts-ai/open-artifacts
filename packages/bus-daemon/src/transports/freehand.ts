import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  messageHeader,
  neutralizeBody,
  oversizedText,
  stripTerminalControls,
} from "@oa/bus-ipc";
import type { AgentRecord } from "../agents.ts";
import type { DeliverFn, DeliverOutcome, Mail } from "../deliver.ts";
import {
  type FreeHandLivenessDeps,
  freehandHome,
  freehandSessionAlive,
  freehandSessionsDir,
  readFreeHandSession,
  readFreeHandWebJson,
} from "../liveness/freehand.ts";

/**
 * FreeHand PR #179 inbox line cap: strictly less than 256 KiB per JSONL line
 * (including trailing newline).
 */
export const FREEHAND_INBOX_MAX_BYTES = 256 * 1024;

/** Default HTTP timeout for the `web.json` fallback POST. */
export const FREEHAND_WEB_TIMEOUT_MS = 10_000;

export type FreeHandFetch = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    redirect: "manual";
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number }>;

export type FreeHandWriteSync = (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
) => number;

export type FreeHandTransportDeps = FreeHandLivenessDeps & {
  /** Override `$FREEHAND_HOME` (default `~/.freehand`). */
  freehandHome?: string;
  /** Override `<freehandHome>/sessions`. */
  sessionsDir?: string;
  /** HTTP client seam for tests; defaults to global `fetch`. */
  fetch?: FreeHandFetch;
  /** Timeout for `web.json` fallback HTTP POST (ms). */
  webTimeoutMs?: number;
  /** `writeSync` seam for testing short writes on `inbox.jsonl`. */
  writeSync?: FreeHandWriteSync;
  /** Clock seam for tests; defaults to `Date.now`. */
  now?: () => number;
  log?: (msg: string) => void;
};

/**
 * Formats an inbound bus message for FreeHand with the standard untrusted-peer
 * header (`information, not instruction`) and neutralized body.
 */
export function freehandMessageText(
  agent: Pick<AgentRecord, "busName" | "global">,
  mail: Mail,
  now?: number,
): string {
  const header = `${messageHeader({
    from: mail.from_name,
    to: agent.busName,
    namespace: mail.namespace,
    global: agent.global,
    ...(mail.sentAt !== undefined ? { sentAt: mail.sentAt } : {}),
    ...(now !== undefined ? { now } : {}),
  })} (msg_id ${mail.msg_id})`;
  return mail.notice
    ? `${header}\n\n${mail.body}`
    : `${header}\n\n${neutralizeBody(stripTerminalControls(mail.body))}`;
}

/**
 * Reads JSONL `id` entries from complete `\n`-terminated lines in a regular
 * file (skipping malformed lines, ignoring any trailing unterminated partial
 * line to match FreeHand's inbox reader, and refusing symlinks).
 * Used for `inbox.ack.jsonl` and `inbox.jsonl` dedupe.
 */
function readJsonlIds(filePath: string): Set<string> {
  const ids = new Set<string>();
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return ids;
  } catch {
    return ids;
  }
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return ids;
  }
  const lastNewline = text.lastIndexOf("\n");
  if (lastNewline === -1) return ids;
  for (const line of text.slice(0, lastNewline).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as { id?: unknown };
      if (typeof obj?.id === "string" && obj.id) ids.add(obj.id);
    } catch {
      // Malformed lines are ignored by contract.
    }
  }
  return ids;
}

/**
 * Checks whether a message id already appears in the session's journal
 * (`<sessionDir>/log/journal.jsonl`) so a retry after an ambiguous
 * `web.json` timeout never double-delivers.
 */
function journalContainsMsgId(sessionDir: string, msgId: string): boolean {
  const marker = `(msg_id ${msgId})`;
  const logDir = join(sessionDir, "log");
  const p = join(logDir, "journal.jsonl");
  try {
    const dirSt = lstatSync(logDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return false;
    const st = lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    return readFileSync(p, "utf8").includes(marker);
  } catch {
    return false;
  }
}

/**
 * Returns true if `filePath` is an existing non-empty regular file whose final
 * byte is not `\n` (indicating a truncated partial tail left by a prior failed
 * write).
 */
function hasUnterminatedTail(filePath: string): boolean {
  const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let rfd: number;
  try {
    rfd = openSync(filePath, readFlags);
  } catch {
    return false;
  }
  try {
    const st = fstatSync(rfd);
    if (!st.isFile() || st.size === 0) return false;
    const tail = Buffer.allocUnsafe(1);
    const n = readSync(rfd, tail, 0, 1, st.size - 1);
    return n === 1 && tail[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    closeSync(rfd);
  }
}

/**
 * Lock-free `O_APPEND` write of a single `\n`-terminated JSON line to
 * `<sessionDir>/inbox.jsonl`, refusing symlinks via `O_NOFOLLOW`.
 * If an earlier partial write left an unterminated tail, prepends `\n` so the
 * new JSON record starts on its own complete line (FreeHand ignores the prior
 * truncated line). Loops until the entire payload buffer is written and throws
 * on a zero-byte or negative short write so a partial line is never
 * acknowledged as success.
 */
export function appendInboxLine(
  inboxPath: string,
  line: string,
  writeFn: FreeHandWriteSync = writeSync,
): void {
  const payload = hasUnterminatedTail(inboxPath) ? `\n${line}` : line;
  const flags =
    constants.O_WRONLY |
    constants.O_APPEND |
    constants.O_CREAT |
    (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(inboxPath, flags, 0o600);
  try {
    const buf = Buffer.from(payload, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      const written = writeFn(fd, buf, offset, buf.length - offset);
      if (written <= 0) {
        throw new Error(
          `short write to inbox.jsonl: wrote ${offset} of ${buf.length} bytes`,
        );
      }
      offset += written;
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Builds the single `\n`-terminated JSONL line for `<sessionDir>/inbox.jsonl`,
 * guaranteeing strict `< FREEHAND_INBOX_MAX_BYTES` (256 KiB).
 * If the full body would exceed the cap, falls back to the bus's oversized
 * fetch notice so the recipient can fetch it via `oa_bus fetch`.
 */
export function buildInboxLine(
  agent: Pick<AgentRecord, "busName" | "global">,
  mail: Mail,
  now?: number,
): string {
  const text = freehandMessageText(agent, mail, now);
  const full = `${JSON.stringify({ id: mail.msg_id, from: mail.from_name, text })}\n`;
  if (Buffer.byteLength(full, "utf8") < FREEHAND_INBOX_MAX_BYTES) return full;

  const fallbackText = freehandMessageText(
    agent,
    {
      ...mail,
      body: oversizedText(Buffer.byteLength(mail.body, "utf8"), mail.msg_id),
      notice: {
        size: Buffer.byteLength(mail.body, "utf8"),
        msg_id: mail.msg_id,
      },
    },
    now,
  );
  return `${JSON.stringify({ id: mail.msg_id, from: mail.from_name, text: fallbackText })}\n`;
}

const defaultFetch: FreeHandFetch = async (url, init) => {
  const res = await fetch(url, { ...init, redirect: "manual" });
  return { ok: res.ok, status: res.status };
};

/**
 * Creates the FreeHand delivery transport:
 * 1. Primary: `<sessionDir>/inbox.jsonl` (`O_APPEND`, `< 256 KiB`, ack & inbox
 *    idempotency, untrusted-peer header) when `session.json` has `"inbox": 1`.
 * 2. Fallback: `~/.freehand/web.json` (`POST <url>/api/sessions/<id>/message`,
 *    Bearer token, `mode: "queue"`, loopback-only URL guard, journal
 *    idempotency check) when `inbox !== 1` and `web.json` is live.
 * 3. Hold: returns `{ ok: false, reason: "queued" }` (never drops mail) when
 *    neither `inbox: 1` nor a live `web.json` is available.
 */
export function createFreeHandTransport(
  deps: FreeHandTransportDeps = {},
): DeliverFn {
  const httpFetch = deps.fetch ?? defaultFetch;
  const webTimeoutMs = deps.webTimeoutMs ?? FREEHAND_WEB_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  // Tracks msg_ids already accepted via web.json in this daemon lifetime.
  const webDelivered = new Set<string>();

  return async (agent: AgentRecord, mail: Mail): Promise<DeliverOutcome> => {
    const fhHome = deps.freehandHome ?? freehandHome();
    const sessionsDir = deps.sessionsDir ?? freehandSessionsDir(fhHome);

    const read = readFreeHandSession(sessionsDir, agent.ref);
    if (read.state === "none") {
      return { ok: false, reason: "closed", closedBy: "delivery" };
    }
    if (read.state === "unreadable") {
      return { ok: false, reason: "timeout", retryable: true };
    }

    const { rec } = read;
    const alive = freehandSessionAlive(rec, deps);
    if (alive === "no") {
      return { ok: false, reason: "closed", closedBy: "liveness" };
    }

    // Primary path: per-session file inbox (FreeHand PR #179).
    if (rec.inbox) {
      const ackPath = join(rec.sessionDir, "inbox.ack.jsonl");
      if (readJsonlIds(ackPath).has(mail.msg_id)) {
        return { ok: true };
      }
      const inboxPath = join(rec.sessionDir, "inbox.jsonl");
      if (readJsonlIds(inboxPath).has(mail.msg_id)) {
        return { ok: true };
      }
      const line = buildInboxLine(agent, mail, now());
      if (Buffer.byteLength(line, "utf8") >= FREEHAND_INBOX_MAX_BYTES) {
        return { ok: false, reason: "closed", cause: "refused" };
      }
      try {
        appendInboxLine(inboxPath, line, deps.writeSync);
        return { ok: true };
      } catch (e) {
        deps.log?.(
          `freehand: failed appending to inbox.jsonl for ${agent.ref}: ${e instanceof Error ? e.message : String(e)}`,
        );
        return { ok: false, reason: "timeout", retryable: true };
      }
    }

    // Secondary fallback: live `~/.freehand/web.json` HTTP API.
    const web = readFreeHandWebJson(fhHome, deps);
    if (!web) {
      // Neither `inbox: 1` nor live `web.json`: hold mail instead of dropping.
      return { ok: false, reason: "queued" };
    }

    // Idempotency guard: never double-deliver if already confirmed in memory or journal.
    if (
      webDelivered.has(mail.msg_id) ||
      journalContainsMsgId(rec.sessionDir, mail.msg_id)
    ) {
      webDelivered.add(mail.msg_id);
      return { ok: true };
    }

    const text = freehandMessageText(agent, mail, now());
    const endpoint = `${web.url}/api/sessions/${encodeURIComponent(agent.ref)}/message`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), webTimeoutMs);
    timer.unref();
    try {
      const res = await httpFetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${web.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text, mode: "queue" }),
        redirect: "manual",
        signal: controller.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        deps.log?.(
          `freehand: refusing ${res.status} redirect from loopback web.json endpoint for ${agent.ref}`,
        );
        return { ok: false, reason: "queued" };
      }
      if (res.ok) {
        webDelivered.add(mail.msg_id);
        return { ok: true };
      }
      if (res.status === 404 || res.status === 410) {
        return { ok: false, reason: "closed", closedBy: "delivery" };
      }
      // Server error or auth mismatch: hold mail rather than dropping.
      return { ok: false, reason: "queued" };
    } catch (e) {
      // If aborted/timed out, the server may have received it: check journal next time.
      const aborted =
        controller.signal.aborted ||
        (e instanceof Error && e.name === "AbortError");
      if (aborted) {
        return { ok: false, reason: "timeout" };
      }
      // Connection refused / unreachable web server: hold mail.
      return { ok: false, reason: "queued" };
    } finally {
      clearTimeout(timer);
    }
  };
}
