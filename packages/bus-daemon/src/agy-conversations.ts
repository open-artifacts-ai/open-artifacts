import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { holdingFiles, holdingLinux } from "./codex-attest.ts";
import { sqliteReadOnlyHolds } from "./codex-queue-store.ts";

/**
 * #5235: read-only inspection of Antigravity CLI's own conversation metadata
 * (`<cliHome>/conversation_summaries.db` and `<cliHome>/presence/<id>.lock`)
 * so subagents and ended conversations are neither admitted nor leaked as live
 * standalone agents.
 *
 * Every read fails safe to `undefined` (unknown): a missing DB, older Node,
 * unreadable table/lock, or absent row never causes an active conversation to
 * be evicted (`#3593`).
 */

/** Metadata row read from `<cliHome>/conversation_summaries.db`. */
export type AgyConversationMeta = {
  conversationId: string;
  parentConversationId: string;
  nestingDepth: number;
  killed: boolean;
  status: string;
  notFullyIdle: boolean;
  /** True when `conversation_parents` contains a row for this conversation. */
  hasParentLink: boolean;
  /** The parent that `conversation_parents` row names. */
  linkedParentId?: string;
};

/** Fixed refusal text when an Antigravity conversation has ended/been killed. */
export const AGY_ENDED_REFUSAL =
  "oa-bus: this Antigravity conversation has ended";

/** Why an Antigravity conversation should be rejected or reaped. */
export type AgyConversationRejection = "subagent" | "conversation_killed";

/** True when `conversation_summaries.db` marks this conversation as a subagent. */
export const isAgySubagentMeta = (m: AgyConversationMeta): boolean =>
  m.parentConversationId !== "" || m.nestingDepth > 0 || m.hasParentLink;

/** Returns the rejection/reap reason for a metadata row, or undefined if eligible. */
export function agyConversationRejection(
  meta: AgyConversationMeta | undefined,
): AgyConversationRejection | undefined {
  if (!meta) return undefined;
  if (isAgySubagentMeta(meta)) return "subagent";
  if (meta.killed) return "conversation_killed";
  return undefined;
}

const SAFE_CONVERSATION_ID = /^[A-Za-z0-9._-]+$/;
const SQLITE_BATCH_SIZE = 200;

/**
 * Reads metadata rows for `conversationIds` from `<cliHome>/conversation_summaries.db`
 * (read-only, WAL-aware). Returns `undefined` when the database cannot be
 * opened or read; IDs absent from the database are simply omitted from the map.
 */
export function readAgyConversationMeta(
  cliHome: string,
  conversationIds: readonly string[],
): Map<string, AgyConversationMeta> | undefined {
  const unique = [
    ...new Set(
      conversationIds.filter(
        (id) =>
          typeof id === "string" &&
          id !== "" &&
          id !== "." &&
          id !== ".." &&
          SAFE_CONVERSATION_ID.test(id),
      ),
    ),
  ];
  if (unique.length === 0) return new Map();
  try {
    if (!sqliteReadOnlyHolds(process.versions.node)) return undefined;
    const sqlite = process.getBuiltinModule?.("node:sqlite") as
      | typeof import("node:sqlite")
      | undefined;
    if (!sqlite) return undefined;
    const db = new sqlite.DatabaseSync(
      join(cliHome, "conversation_summaries.db"),
      { readOnly: true },
    );
    try {
      const out = new Map<string, AgyConversationMeta>();
      for (let i = 0; i < unique.length; i += SQLITE_BATCH_SIZE) {
        const batch = unique.slice(i, i + SQLITE_BATCH_SIZE);
        const placeholders = batch.map(() => "?").join(",");
        const parentSet = new Map<string, string | undefined>();
        try {
          const parents = db
            .prepare(
              `SELECT * FROM conversation_parents WHERE conversation_id IN (${placeholders})`,
            )
            .all(...batch) as {
            conversation_id?: unknown;
            parent_id?: unknown;
          }[];
          for (const p of parents) {
            if (typeof p.conversation_id === "string")
              parentSet.set(
                p.conversation_id,
                typeof p.parent_id === "string" ? p.parent_id : undefined,
              );
          }
        } catch {
          // Older schemas may not have `conversation_parents`; rely on summary columns.
        }
        let rows: {
          conversation_id?: unknown;
          parent_conversation_id?: unknown;
          nesting_depth?: unknown;
          killed?: unknown;
          status?: unknown;
          not_fully_idle?: unknown;
        }[];
        try {
          rows = db
            .prepare(
              `SELECT conversation_id, parent_conversation_id, nesting_depth, killed, status, not_fully_idle FROM conversation_summaries WHERE conversation_id IN (${placeholders})`,
            )
            .all(...batch) as typeof rows;
        } catch {
          // Older schemas may not have `not_fully_idle`.
          rows = db
            .prepare(
              `SELECT conversation_id, parent_conversation_id, nesting_depth, killed, status FROM conversation_summaries WHERE conversation_id IN (${placeholders})`,
            )
            .all(...batch) as typeof rows;
        }
        for (const r of rows) {
          if (typeof r.conversation_id !== "string") continue;
          out.set(r.conversation_id, {
            conversationId: r.conversation_id,
            parentConversationId:
              typeof r.parent_conversation_id === "string"
                ? r.parent_conversation_id
                : "",
            nestingDepth:
              typeof r.nesting_depth === "number" &&
              Number.isFinite(r.nesting_depth)
                ? r.nesting_depth
                : 0,
            killed: r.killed === 1 || r.killed === true,
            status: typeof r.status === "string" ? r.status : "",
            notFullyIdle: r.not_fully_idle === 1 || r.not_fully_idle === true,
            hasParentLink: parentSet.has(r.conversation_id),
            linkedParentId: parentSet.get(r.conversation_id),
          });
        }
      }
      return out;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** Convenience wrapper for checking one conversation. */
export function readOneAgyConversationMeta(
  cliHome: string,
  conversationId: string,
): AgyConversationMeta | undefined {
  return readAgyConversationMeta(cliHome, [conversationId])?.get(
    conversationId,
  );
}

/**
 * Checks whether `pairs` hold their `<cliHome>/presence/<ref>.lock` file.
 *
 * Returns `undefined` when `<cliHome>/presence` does not exist (e.g. Desktop,
 * older CLI, or test fixtures) or when `/proc/locks` is unreadable on Linux.
 * Individual pairs whose lock state cannot be verified (e.g. unreadable
 * `/proc/<pid>/fd` or `lsof` failure) are omitted from the returned map so
 * callers treat them as unknown and never evict them (`#3593`).
 */
export function agyPresenceLockHeld(
  cliHome: string,
  pairs: readonly { ref: string; pid: number }[],
  opts: {
    platform?: NodeJS.Platform;
    procRoot?: string;
    holding?: typeof holdingFiles;
  } = {},
): Map<string, boolean> | undefined {
  if (pairs.length === 0) return new Map();
  const platform = opts.platform ?? process.platform;
  // #5235 / #3593: fail safe on Windows — never run synchronous PowerShell
  // lock probing on the event loop or risk falsely evicting idle conversations.
  if (platform === "win32") return undefined;
  const presenceDir = join(cliHome, "presence");
  try {
    if (!statSync(presenceDir).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const procRoot = opts.procRoot ?? "/proc";
  if (platform === "linux") {
    try {
      accessSync(join(procRoot, "locks"), constants.R_OK);
    } catch {
      return undefined;
    }
  }
  const out = new Map<string, boolean>();
  const toProbe: { ref: string; pid: number; file: string }[] = [];
  for (const { ref, pid } of pairs) {
    if (
      !ref ||
      ref === "." ||
      ref === ".." ||
      !SAFE_CONVERSATION_ID.test(ref) ||
      !Number.isInteger(pid) ||
      pid <= 0
    )
      continue;
    const file = join(presenceDir, `${ref}.lock`);
    try {
      const st = lstatSync(file);
      if (!st.isFile()) {
        out.set(ref, false);
        continue;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        out.set(ref, false);
      }
      continue;
    }
    if (platform === "linux") {
      try {
        readdirSync(join(procRoot, String(pid), "fd"));
      } catch {
        // Unreadable /proc/<pid>/fd: inconclusive, omit from map.
        continue;
      }
    }
    toProbe.push({ ref, pid, file });
  }
  if (toProbe.length === 0) return out;
  const probePairs = toProbe.map((p) => ({ pid: p.pid, file: p.file }));
  const held =
    !opts.holding && platform === "linux"
      ? holdingLinux(probePairs, procRoot)
      : (opts.holding ?? holdingFiles)(
          probePairs,
          platform === "darwin" ? toProbe.map((p) => p.file) : [],
          platform,
        );
  if (!held) return out;
  toProbe.forEach((p, i) => {
    out.set(p.ref, Boolean(held[i]));
  });
  return out;
}
