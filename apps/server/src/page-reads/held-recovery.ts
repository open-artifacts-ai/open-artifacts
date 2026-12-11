import { HELD_LAPSE_MS } from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { logWarn } from "../log.js";
import {
  maintenanceFailed,
  maintenanceUnit,
} from "../services/maintenance-budget.js";

/** What a note carries: when it was made, and where the last pass left off (a page is read per run). A new note is just the time. */
type ReconcileNote = {
  since: number;
  cursor: { at: string; commentId: string; key: string } | null;
  failed: boolean;
};
function parseNote(value: string): ReconcileNote {
  try {
    const v = JSON.parse(value) as Partial<ReconcileNote> | number;
    if (typeof v === "number") return { since: v, cursor: null, failed: false };
    return {
      since: Number(v.since ?? 0),
      cursor: v.cursor ?? null,
      failed: v.failed === true,
    };
  } catch {
    return { since: Number(value) || 0, cursor: null, failed: false };
  }
}

/** #2851: one settings row per page whose hold could not be written to D1: "held:reconcile:<artifactId>". */
export const RECONCILE_PREFIX = "held:reconcile:";
/** Pages one nightly run reconciles, and held targets it reads from each. */
export const RECONCILE_PAGES = 10;
export const RECONCILE_TARGETS = 200;

/**
 * #2851: a hold whose D1 request row failed to write (hold_write_failed)
 * leaves the target held in the page's DO with nothing for its person to
 * allow. For each noted page (bounded), reads the DO's held targets and writes
 * the missing request and item rows, dated from the comment so the 7 days
 * still count from it (an older one lapses by age alone and gets no row). The
 * note goes once every target has its row, or a week after it was made; a
 * failed write keeps it for the next night. Best effort: never throws.
 */
export async function reconcileHeld(
  env: Env,
  now = Date.now(),
  limits: { pages: number; targets: number; fair?: boolean } = {
    pages: RECONCILE_PAGES,
    targets: RECONCILE_TARGETS,
  },
): Promise<number> {
  if (!limits.fair) return reconcileHeldUnit(env, now, limits);
  if (limits.pages !== 1 || limits.targets !== 2)
    throw new TypeError("invalid bounded held-recovery unit");
  const result = await maintenanceUnit(env, 47, (e) =>
    reconcileHeldUnit(e, now, limits),
  );
  return result.admitted ? result.value : 0;
}

async function reconcileHeldUnit(
  env: Env,
  now: number,
  limits: { pages: number; targets: number; fair?: boolean },
): Promise<number> {
  const { reconcileTargets } = await import("../services/agent-requests.js");
  const { runtimeCall: call, runtimeStub: stub } = await import(
    "../runtime/do.js"
  );
  let written = 0;
  const cursorKey = "cron_held_reconcile_cursor";
  let previous: string | null = null;
  let visited: string | undefined;
  try {
    const read = (after: string) =>
      stmt(
        env.DB,
        "select key,value from settings where key >= ?1 and key < ?2 and key > ?3 order by key limit ?4",
      )
        .bind(
          RECONCILE_PREFIX,
          `${RECONCILE_PREFIX}\uffff`,
          after,
          limits.pages,
        )
        .all<{ key: string; value: string }>();
    if (limits.fair)
      previous = await stmt(env.DB, "select value from settings where key=?1")
        .bind(cursorKey)
        .first<string>("value");
    let { results } = limits.fair
      ? await read(previous ?? "")
      : await stmt(
          env.DB,
          "select key,value from settings where key like ?1 order by key limit ?2",
        )
          .bind(`${RECONCILE_PREFIX}%`, limits.pages)
          .all<{ key: string; value: string }>();
    if (limits.fair && !results.length && previous)
      results = (await read("")).results;
    if (limits.fair && !results.length) visited = "";
    for (const m of results) {
      if (limits.fair) visited = m.key;
      const artifactId = m.key.slice(RECONCILE_PREFIX.length);
      const note = parseNote(m.value);
      const done = () =>
        stmt(env.DB, "delete from settings where key = ?1").bind(m.key).run();
      try {
        if (note.since + HELD_LAPSE_MS <= now) {
          await done();
          continue;
        }
        // One page of the page's held targets per run, oldest first, after the note's cursor.
        // page-read-ok: writer reconciles held items
        const scanned = await call(() =>
          stub(env, artifactId).commentsHeldScan({
            limit: limits.targets + (limits.fair ? 1 : 0),
            after: note.cursor,
          }),
        );
        const targets = scanned.slice(0, limits.targets);
        const r = await reconcileTargets(env, artifactId, targets, now);
        written += r.written;
        const failed = note.failed || !r.complete;
        const last = targets[targets.length - 1];
        const save = (n: ReconcileNote) =>
          stmt(env.DB, "update settings set value = ?2 where key = ?1")
            .bind(m.key, JSON.stringify(n))
            .run();
        if (
          (limits.fair
            ? scanned.length > limits.targets
            : targets.length >= limits.targets) &&
          last &&
          r.complete
        )
          await save({
            since: note.since,
            cursor: { at: last.at, commentId: last.commentId, key: last.key },
            failed,
          });
        else if (!failed) await done();
        else await save({ since: note.since, cursor: null, failed: false });
      } catch (e) {
        maintenanceFailed();
        logWarn("held_reconcile_failed", {
          code: e instanceof Error ? e.name : "error",
        });
      }
    }
  } catch (e) {
    maintenanceFailed();
    logWarn("held_reconcile_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
  if (limits.fair && visited !== undefined) {
    await stmt(
      env.DB,
      "insert into settings(key,value) values (?1,?2) on conflict(key) do update set value=excluded.value where settings.value is ?3",
    )
      .bind(cursorKey, visited, previous)
      .run()
      .catch((e) => logWarn("held_reconcile_cursor", e));
  }
  return written;
}
