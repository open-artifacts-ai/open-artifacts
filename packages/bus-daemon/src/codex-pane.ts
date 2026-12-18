import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { StatementSync } from "node:sqlite";
import { CodexThreadIdSchema } from "@oa/bus-protocol";
import { ownGroup } from "./own-file.ts";

/**
 * Codex's thread-writer lock belongs to its app server. One server can serve
 * many TUIs and keep an old thread loaded after /new. Its structured tracing
 * span for thread creation records the originating client connection even
 * when the new thread has no rollout yet. The server incarnation scopes the
 * connection id. The caller separately attests the lock, cwd and process.
 */
export type CodexPaneStart = { pane: string; order: number };

// Match the outer span, not a quoted request id, log message, or nested span
// containing similar text. Only the TUI's own startup and numeric request ids.
const startSpan =
  /^app_server\.request\{otel\.kind="server" otel\.name="thread\/start" rpc\.system="jsonrpc" rpc\.method="thread\/start" rpc\.transport="(unix_socket|in-process)" rpc\.request_id=(startup-thread-start-[0-9a-f-]{36}|\d+) app_server\.connection_id=(\d+) app_server\.api_version="v2" app_server\.client_name="codex-tui" app_server\.client_version="[^"{}]*"\}:app_server\.thread_start\.create_thread\{/;

// These requests can select another thread on the same connection. Even a
// thread/read that only previews history is safer to treat as a boundary.
const navigation =
  /^app-server request: thread\/(start|resume|fork|read|unsubscribe) connection_id=ConnectionId\((\d+)\) request_id=(.+)$/;
const evidenceRows = 8192;

type StartRequest = CodexPaneStart & { thread: string };

// Count *all* threadless rows visited against the budget, not just matching
// requests. Require each start's positive request receipt within this window.
// A request outside the window, or one trimmed from the log, proves nothing.
function readNavigation(
  query: StatementSync,
  processUuid: string,
  requests: Map<string, StartRequest>,
  starts: Map<string, CodexPaneStart>,
): void {
  const times = [...requests.values()].map((s) => Math.floor(s.order / 1000));
  const rows = query.all(processUuid, Math.min(...times) - 60, evidenceRows);
  // Only the run still selected on a connection can prove a handover.
  // Keep individual starts from completed runs as independent pane evidence.
  const runs = new Map<string, StartRequest[]>();
  for (const { body } of rows) {
    if (typeof body !== "string") continue;
    const match = navigation.exec(body);
    if (!match) {
      // Navigation logged in a different format cannot be attributed to a pane.
      if (
        /^app-server request: thread\/(?:start|resume|fork|read|unsubscribe)\b/.test(
          body,
        )
      )
        runs.clear();
      continue;
    }
    const [, method, connection, request] = match;
    if (connection === undefined) continue;
    const start =
      method === "start" ? requests.get(`${connection}/${request}`) : undefined;
    if (!start) {
      // A fork, resume, replay-only read, or another /new whose thread isn't
      // part of this lookup breaks the chain of known foreground starts.
      runs.delete(connection);
      continue;
    }
    const run = runs.get(connection) ?? [];
    run.push(start);
    runs.set(connection, run);
    starts.set(start.thread, {
      pane: `${start.pane}/${start.thread}`,
      order: start.order,
    });
  }
  for (const run of runs.values()) {
    const first = run[0];
    if (!first) continue;
    for (const start of run)
      starts.set(start.thread, {
        pane: `${start.pane}/${first.thread}`,
        order: start.order,
      });
  }
}

// Only this account may change the directory, database, or SQLite sidecars.
// Codex commonly creates its home group-writable in a private primary group.
function owned(stat: Stats): boolean {
  if ((process.getuid && stat.uid !== process.getuid()) || stat.mode & 0o002)
    return false;
  if (!(stat.mode & 0o020)) return true;
  const group = ownGroup();
  return stat.gid === group.gid && group.isPrivate(stat.gid);
}

/** Missing, changed or conflicting Codex evidence leaves the thread independent. */
export function codexPaneStarts(
  home: string,
  refs: readonly string[],
  pid: number,
): Map<string, CodexPaneStart> {
  const starts = new Map<string, CodexPaneStart>();
  if (refs.length === 0) return starts;
  try {
    const file = join(home, "logs_2.sqlite");
    const dir = lstatSync(home);
    if (!dir.isDirectory() || !owned(dir)) return starts;
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const st = lstatSync(file + suffix, { throwIfNoEntry: false });
      if (st ? !st.isFile() || !owned(st) : suffix === "") return starts;
    }
    const sqlite = process.getBuiltinModule?.("node:sqlite") as
      | typeof import("node:sqlite")
      | undefined;
    if (!sqlite) return starts;
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      // Truncation/rotation or a resume in another connection must never be
      // mistaken for a start. Only one shell snapshot request is unambiguous.
      // Bound the text read: the path after the span is irrelevant.
      db.exec("BEGIN");
      const snapshots = db.prepare(
        `with bounded as materialized (
           select process_uuid, case when target = 'codex_core::shell_snapshot'
             then substr(feedback_log_body, 1, 1200) end as span
           from logs indexed by idx_logs_thread_id where thread_id = ? limit ?
         )
         select process_uuid, span from bounded where span like 'app_server.request{%'
           and (select count(*) from bounded) <= ? limit 2`,
      );
      const navigationRows = db.prepare(
        `with recent as materialized (
           select ts, ts_nanos, id, case when target = 'codex_app_server::message_processor'
             then substr(feedback_log_body, 1, 320) end as body
           from logs indexed by idx_logs_process_uuid_threadless_ts
           where thread_id is null and process_uuid = ? and ts >= ?
           order by ts desc, ts_nanos desc, id desc limit ?
         )
         select body from recent where body like 'app-server request: thread/%'
         order by ts, ts_nanos, id`,
      );
      const byProcess = new Map<string, Map<string, StartRequest>>();
      const pidPrefix = `pid:${pid}:`;
      for (const thread of new Set(refs)) {
        if (
          !CodexThreadIdSchema.safeParse(thread).success ||
          thread[14] !== "7"
        )
          continue;
        const rows = snapshots.all(thread, evidenceRows + 1, evidenceRows);
        const row = rows[0];
        if (
          rows.length !== 1 ||
          typeof row?.process_uuid !== "string" ||
          typeof row.span !== "string" ||
          !row.process_uuid.startsWith(pidPrefix) ||
          !CodexThreadIdSchema.safeParse(
            row.process_uuid.slice(pidPrefix.length),
          ).success ||
          !row.span.includes(`:shell_snapshot{thread_id=${thread}}:`)
        )
          continue;
        const match = startSpan.exec(row.span);
        if (!match) continue;
        // UUIDv7 embeds the creation millisecond. Log writes (and discovery)
        // can arrive out of order. Equal milliseconds give no ordering.
        const [, transport, request, connection] = match;
        if (!request) continue;
        const id = request.startsWith("startup-")
          ? `String("${request}")`
          : `Integer(${request})`;
        const requests =
          byProcess.get(row.process_uuid) ?? new Map<string, StartRequest>();
        byProcess.set(row.process_uuid, requests);
        requests.set(`${connection}/${id}`, {
          thread,
          pane: `${row.process_uuid}/${transport}/${connection}`,
          order: Number.parseInt(thread.slice(0, 13).replace("-", ""), 16),
        });
      }
      for (const [processUuid, requests] of byProcess)
        readNavigation(navigationRows, processUuid, requests, starts);
      return starts;
    } finally {
      db.close();
    }
  } catch {
    // Never use a partial batch to identify a unique predecessor.
    return new Map();
  }
}
