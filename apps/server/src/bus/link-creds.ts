// #3593: which credentials (an OAuth grant, PAT, or bus machine) have proven a bus link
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
  /** Each miss carries what doctor needs: whether its cred has linked since (by event order). */
  misses: {
    at: number;
    cred: string;
    why: string;
    outstanding: boolean;
  }[];
};

const CRED_RE =
  /^(?:(grant|token):[A-Za-z0-9_-]{1,128}|machine:[A-Za-z0-9_-]{1,96}(?::[a-z0-9_-]{1,24})?)$/;

export function linkVerdict(
  sql: SqlStorage,
  now: number,
  a: LinkVerdictArgs,
): { mustLink: boolean } {
  if (typeof a.cred !== "string" || !CRED_RE.test(a.cred))
    return { mustLink: false };
  const row = sql
    .exec<{
      last_linked_at: number;
      last_ref: string | null;
      linked_after_miss: number;
    }>(
      "select last_linked_at, last_ref, linked_after_miss from link_creds where cred = ?",
      a.cred,
    )
    .toArray()[0];
  if (a.linked) {
    const ref = a.ref?.slice(0, 128) ?? null;
    // The newest miss of this cred: a link after it clears it, whatever the clock says.
    const newest =
      sql
        .exec<{ id: number | null }>(
          "select max(id) as id from link_misses where cred = ?",
          a.cred,
        )
        .toArray()[0]?.id ?? 0;
    if (!row) {
      sql.exec(
        "delete from link_creds where last_linked_at < ?",
        now - LINK_CRED_TTL_MS,
      );
      sql.exec(
        "insert into link_creds (cred, first_linked_at, last_linked_at, last_ref, linked_after_miss) values (?, ?, ?, ?, ?)",
        a.cred,
        now,
        now,
        ref,
        newest,
      );
    } else if (
      now - row.last_linked_at >= LINK_TOUCH_MS ||
      row.last_ref !== ref ||
      newest > row.linked_after_miss
    )
      // Never throttled past an outstanding miss: the relink must clear it.
      sql.exec(
        "update link_creds set last_linked_at = ?, last_ref = ?, linked_after_miss = ? where cred = ?",
        Math.max(now, row.last_linked_at),
        ref,
        newest,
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
      .exec<{ at: number; cred: string; why: string; outstanding: number }>(
        `select m.at, m.cred, m.why,
           (c.cred is not null and m.id > c.linked_after_miss) as outstanding
         from link_misses m left join link_creds c on c.cred = m.cred
         order by m.id desc limit ?`,
        LINK_MISSES_MAX,
      )
      .toArray()
      .map((m) => ({ ...m, outstanding: m.outstanding === 1 })),
  };
}
