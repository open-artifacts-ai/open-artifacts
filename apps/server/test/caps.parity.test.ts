import { env } from "cloudflare:workers";
import type { AccessLevel, CapReason, ShareRole } from "@oa/shared";
import { type SQL, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  type CapsInput,
  type CapsStatic,
  type CapsVector,
  capsVector,
  capsVectorSql,
} from "../src/auth/caps.js";
import { getDb } from "../src/db/client.js";

// #1499, "One function, two forms": a widening write's preview computes the
// capability vector with can(); its commit rechecks it in SQL (capsVectorSql).
// This runs both over every combination of cap state, level, share word,
// commenterPath, inheritedCommentAccess, effective dataWriters, anonymous,
// plan state and space kind, and fails on any difference, so a rule added to
// can() without its twin fails CI.

const CAPS: (CapReason | null)[] = [null, "guest", "restricted", "plan"];
const PLANS: CapsInput["plan"][] = [null, "solo", "readOnly", "viewOnly"];
const LEVELS: (AccessLevel | null)[] = [
  null,
  "viewer",
  "editor",
  "manager",
  "owner",
];
const WORDS: (ShareRole | null)[] = [null, "viewer", "commenter", "editor"];
const BOOLS = [false, true];
const WRITERS = ["editors", "viewers"] as const;

const lit = (v: string | null) => (v === null ? "null" : `'${v}'`);
const num = (b: boolean) => (b ? "1" : "0");

type Row = Omit<CapsInput, keyof CapsStatic>;
const rows: Row[] = [];
for (const level of LEVELS)
  for (const shareRole of WORDS)
    for (const commenterPath of BOOLS)
      for (const inheritedCommentAccess of BOOLS)
        for (const dataWriters of WRITERS)
          for (const personal of BOOLS)
            rows.push({
              level,
              shareRole,
              commenterPath,
              inheritedCommentAccess,
              dataWriters,
              personal,
            });

const values = sql.raw(
  rows
    .map(
      (r, i) =>
        `(${i}, ${lit(r.level)}, ${lit(r.shareRole)}, ${num(r.commenterPath)}, ${num(r.inheritedCommentAccess)}, '${r.dataWriters}', ${num(r.personal)})`,
    )
    .join(", "),
);
const col = (n: string): SQL => sql.raw(`t.${n}`);

describe("capsVectorSql equals can() over the full input matrix", () => {
  it("covers every combination", () => {
    expect(rows).toHaveLength(5 * 4 * 2 * 2 * 2 * 2);
  });

  for (const cap of CAPS)
    for (const plan of PLANS)
      for (const anonymous of BOOLS)
        for (const suspended of BOOLS) {
          const s: CapsStatic = { cap, plan, anonymous, suspended };
          it(`cap ${cap}, plan ${plan}, anonymous ${anonymous}, suspended ${suspended}`, async () => {
            const v = capsVectorSql(s, {
              level: col("level"),
              shareRole: col("share"),
              commenterPath: col("cp"),
              inheritedCommentAccess: col("ic"),
              dataWriters: col("dw"),
              personal: col("personal"),
            });
            const out = await getDb(env).all<Record<string, unknown>>(
              sql`with t(n, level, share, cp, ic, dw, personal) as (values ${values})
                select t.n as n, ${v.level} as level, ${v.read} as read, ${v.comment} as comment,
                  ${v.liveWrite} as liveWrite, ${v.edit} as edit, ${v.manage} as manage from t order by t.n`,
            );
            expect(out).toHaveLength(rows.length);
            const bad: unknown[] = [];
            out.forEach((o, i) => {
              const r = rows[i] as Row;
              const want = capsVector({ ...s, ...r });
              const got: CapsVector = {
                level: (o.level as AccessLevel | null) ?? null,
                read: o.read === 1,
                comment: o.comment === 1,
                liveWrite: o.liveWrite === 1,
                edit: o.edit === 1,
                manage: o.manage === 1,
              };
              if (JSON.stringify(got) !== JSON.stringify(want))
                bad.push({ s, r, got, want });
            });
            expect(bad.slice(0, 3)).toEqual([]);
          });
        }
});
