import { logAuth } from "../auth/audit.js";
import type { Env } from "../env.js";
import { logError } from "../log.js";
import type { GoneReason } from "../runtime/do.js";
import { notSealedSql } from "./sealed.js";

/** At most this many artifact DOs are signalled per call (best effort). */
export const MAX_CLOSE = 50;

/** One close target and whether its close was acknowledged. */
export type TargetResult = { id: string; ok: boolean };

/**
 * Closes the live-data sockets (4403) of each artifact's runtime DO after an
 * access change (share revoked, visibility changed, deleted, member removed).
 * Subscribers reconnect through the shell, which re-checks access. Returns a
 * result per target, in the order of the unique ids; a target past MAX_CLOSE
 * is not signalled and not listed (an alert-level `close_sockets_truncated`
 * is logged). Never throws. `gone` is the R.events frame's reason: "deleted"
 * for a soft delete, "changed" otherwise.
 */
export async function closeRuntimeTargets(
  env: Pick<Env, "ARTIFACT_RUNTIME" | "DOC_ROOM" | "DB">,
  ids: readonly string[],
  reason: string,
  gone: GoneReason = "changed",
): Promise<TargetResult[]> {
  const all = [...new Set(ids)];
  if (all.length > MAX_CLOSE)
    logAuth({
      evt: "close_sockets_truncated",
      total: all.length,
      cap: MAX_CLOSE,
    });
  const targets = all.slice(0, MAX_CLOSE);
  // Dynamic: the runtime's DOs (through presence and the outbox) import this
  // module's closeRuntimeTargets, so a static import of runtime/do.js here
  // would close a page-reads -> runtime -> page-reads cycle.
  const { runtimeStub } = await import("../runtime/do.js");
  const [runtime, rooms] = await Promise.all([
    Promise.allSettled(
      targets.map((id) => runtimeStub(env, id).closeSockets(reason, gone)),
    ),
    closeDocRooms(env, targets, reason, gone),
  ]);
  return targets.map((id, i) => {
    const r = runtime[i] as PromiseSettledResult<unknown>;
    if (r.status === "rejected") logError("close_sockets_failed", r.reason);
    const room = rooms.get(id);
    if (room) logError("close_sockets_failed", room.error);
    return { id, ok: r.status === "fulfilled" && !room };
  });
}

/**
 * The doc rooms (#1100) among `ids` close too: 4403, or 4404 for a deleted
 * doc. One D1 read picks the docs, so no room is created for a plain artifact.
 * Unbound DOC_ROOM: nothing to close. The result holds one entry per room
 * whose close failed (or every id, when the read itself failed).
 */
async function closeDocRooms(
  env: Pick<Env, "DOC_ROOM" | "DB">,
  ids: readonly string[],
  reason: string,
  gone: GoneReason,
): Promise<Map<string, { error: unknown }>> {
  const failed = new Map<string, { error: unknown }>();
  const rooms = env.DOC_ROOM;
  if (!rooms || ids.length === 0) return failed;
  try {
    const marks = ids.map(() => "?").join(",");
    const { results } = await env.DB.prepare(
      `SELECT id FROM artifacts WHERE doc = 1 AND id IN (${marks})`,
    )
      .bind(...ids)
      .all<{ id: string }>();
    const rs = await Promise.allSettled(
      results.map((r) =>
        rooms
          .get(rooms.idFromName(r.id))
          .closeSockets(reason, gone === "deleted" ? "deleted" : "changed"),
      ),
    );
    rs.forEach((r, i) => {
      if (r.status === "rejected")
        failed.set((results[i] as { id: string }).id, { error: r.reason });
    });
  } catch (error) {
    for (const id of ids) failed.set(id, { error });
  }
  return failed;
}

/** The WHERE of a move's guarded update on `artifacts` (no table alias), with its parameters. */
export type MoveGate = { sql: string; params: unknown[] };

/**
 * The outbox rows a write that moves pages away captures, as statements to
 * put FIRST in its batch (before any mutating statement): every page in `ids`
 * as an `artifact` entry (the source audience includes people who read through
 * `all_members_role` and hold no row of their own), and the user grantees of
 * every row on every folder above those pages. A superset is safe: a
 * reconnect checks access again.
 */
export function captureMovedPages(
  env: Env,
  reason: string,
  ids: readonly string[],
  now: number = Date.now(),
  gate?: MoveGate,
): D1PreparedStatement[] {
  const json = JSON.stringify(ids);
  // The capture only happens for a page the move's own guarded update would
  // change: a refused move writes nothing, so it closes no one's socket. The
  // gate is that update's WHERE on `artifacts`, read before the update runs
  // and tied to each captured page (`a`), so a bulk move captures exactly
  // the pages its update will move, never the whole preselected list.
  // Its parameters follow ?1 to ?3 (anonymous `?` continue the numbering).
  const g = gate
    ? ` and exists (select 1 from artifacts where artifacts.id = a.id and (${gate.sql}))`
    : "";
  const extra = gate?.params ?? [];
  return [
    env.DB.prepare(
      `insert into revoke_outbox (id, kind, target_id, reason, created_at)
       select lower(hex(randomblob(16))), 'artifact', a.id, ?1, ?2
       from artifacts a where a.id in (select value from json_each(?3))${g}`,
    ).bind(reason, now, json, ...extra),
    env.DB.prepare(
      `insert into revoke_outbox (id, kind, target_id, reason, created_at)
       select lower(hex(randomblob(16))), 'user', g.id, ?1, ?2 from (
         select distinct u.id as id
         from artifacts a
         join folder_paths fp on fp.folder_id = a.folder_id
         join share_rows sr on sr.resource_kind = 'folder'
           and sr.resource_id = fp.ancestor_id and sr.grantee_kind = 'email'
         join users u on u.email = sr.grantee_id
         where a.id in (select value from json_each(?3))${g}) g`,
    ).bind(reason, now, json, ...extra),
  ];
}

/** Close reason for bulk personal-space transfers. */
export const TRANSFER_PERSONAL_REASON = "artifacts transferred";

/**
 * Compare-and-set WHERE gate for `moveArtifact`: shared by the outbox capture
 * and the `update artifacts` statement so a refused move captures nobody.
 */
export function moveArtifactGate(args: {
  id: string;
  spaceId: string | null;
  visibility: string;
  toId: string;
  publicLinks: boolean;
  target: { sql: string; params: unknown[] };
  own: number;
  source: { sql: string; params: unknown[] };
}): MoveGate {
  return {
    sql: `id = ? and deleted_at is null and space_id is ? and visibility = ?
          and folder_id is null
          and exists (select 1 from spaces where id = ? and kind = 'shared'
            and deleted_at is null and public_links = ?)
          and ${args.target.sql} >= 2
          and (? = 1 or ${args.source.sql} = 3)`,
    params: [
      args.id,
      args.spaceId,
      args.visibility,
      args.toId,
      args.publicLinks ? 1 : 0,
      ...args.target.params,
      args.own,
      ...args.source.params,
    ],
  };
}

/**
 * Compare-and-set WHERE gate for `transferPersonal`: mirrors the update's
 * WHERE so a source restored or a target changed since the read captures, and
 * closes, nobody.
 */
export function transferPersonalGate(args: {
  fromUserId: string;
  spaceId: string;
  publicLinks: boolean;
  toUser: boolean;
  ownerId: string;
  admins: boolean;
  successorSql: string;
}): MoveGate {
  return {
    sql: `space_id = ?4 and owner_id = ?4 and ${notSealedSql("artifacts")}
        and exists (select 1 from spaces where id = ?5 and deleted_at is null
          and (kind = 'personal' or public_links = ?6))
        and (?7 = 0 or ${args.successorSql})
        and exists (select 1 from users where id = ?4
          and (status <> 'active' or role = 'guest')
          and (?9 = 1 or role not in ('owner', 'admin')))`,
    params: [
      args.fromUserId,
      args.spaceId,
      args.publicLinks ? 1 : 0,
      args.toUser ? 1 : 0,
      args.ownerId,
      args.admins ? 1 : 0,
    ],
  };
}
