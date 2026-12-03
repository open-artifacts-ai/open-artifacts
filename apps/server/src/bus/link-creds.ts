// #3593: which credentials (an OAuth grant or a PAT) have proven a bus link
// on this hub, and the calls that later came without proof. A credential that
// has linked once is "must-link": its proof-less writes are refused (mcp/
// server.ts), because a session that linked before and lost its proof is a
// fault to fix, not an anonymous caller. Ids only, never a secret or a proof.

/** Most misses kept per hub (a ring). */
export const LINK_MISSES_MAX = 50;
/** A linked call rewrites its row at most this often. */
export const LINK_TOUCH_MS = 60_000;
/** Creds that have not linked for this long are dropped on the next insert. */
export const LINK_CRED_TTL_MS = 90 * 24 * 3600 * 1000;

export type LinkVerdictArgs = {
  cred: string;
  linked: boolean;
  ref?: string;
  why?: string;
  /** A write tools/call (only these count as misses). */
  call: boolean;
};

export type LinkReport = {
  creds: {
    cred: string;
    first_linked_at: number;
    last_linked_at: number;
    last_ref: string | null;
  }[];
  misses: { at: number; cred: string; why: string }[];
};

const CRED_RE = /^(grant|token):[A-Za-z0-9_-]{1,128}$/;

export function linkVerdict(
  sql: SqlStorage,
  now: number,
  a: LinkVerdictArgs,
): { mustLink: boolean } {
  if (typeof a.cred !== "string" || !CRED_RE.test(a.cred))
    return { mustLink: false };
  const row = sql
    .exec<{ last_linked_at: number; last_ref: string | null }>(
      "select last_linked_at, last_ref from link_creds where cred = ?",
      a.cred,
    )
    .toArray()[0];
  if (a.linked) {
    const ref = a.ref?.slice(0, 128) ?? null;
    if (!row) {
      sql.exec(
        "delete from link_creds where last_linked_at < ?",
        now - LINK_CRED_TTL_MS,
      );
      sql.exec(
        "insert into link_creds (cred, first_linked_at, last_linked_at, last_ref) values (?, ?, ?, ?)",
        a.cred,
        now,
        now,
        ref,
      );
    } else if (
      now - row.last_linked_at >= LINK_TOUCH_MS ||
      row.last_ref !== ref
    )
      sql.exec(
        "update link_creds set last_linked_at = ?, last_ref = ? where cred = ?",
        now,
        ref,
        a.cred,
      );
    return { mustLink: true };
  }
  if (!row) return { mustLink: false };
  if (a.call) {
    sql.exec(
      "insert into link_misses (at, cred, why) values (?, ?, ?)",
      now,
      a.cred,
      (a.why ?? "unknown").slice(0, 40),
    );
    sql.exec(
      "delete from link_misses where id <= (select max(id) from link_misses) - ?",
      LINK_MISSES_MAX,
    );
  }
  return { mustLink: true };
}

export function linkReport(sql: SqlStorage): LinkReport {
  return {
    creds: sql
      .exec<LinkReport["creds"][number]>(
        "select cred, first_linked_at, last_linked_at, last_ref from link_creds order by last_linked_at desc limit 200",
      )
      .toArray(),
    misses: sql
      .exec<LinkReport["misses"][number]>(
        "select at, cred, why from link_misses order by id desc limit ?",
        LINK_MISSES_MAX,
      )
      .toArray(),
  };
}
