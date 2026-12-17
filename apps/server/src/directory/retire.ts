import { newId } from "@oa/shared";
import {
  canOffboardOwnerSql,
  configuredOwnerEmail,
} from "../billing/contact.js";
import { billingOn } from "../billing/plan.js";
import type { Env } from "../env.js";
import {
  postCutoffGrantDemandStatement,
  readCompletedUserGrantDemand,
} from "../mcp/oauth-receipts.js";
import { revokeUsersLive } from "../runtime/revoke.js";
import { audit } from "../services/audit.js";
import { maintenanceUnit } from "../services/maintenance-budget.js";
import { auditDirectoryOwnerDemotion } from "../services/members.js";
import { sendOwnerOffboardAlert } from "./alert.js";
import { K } from "./store.js";

const ROOT = "tenant.retire-journal";
type Root = {
  v: 1;
  owner: string;
  customer: string;
  phase: "scan" | "work" | "gc";
  count: number;
  remaining: number;
  legacyUnknown: boolean;
};
type Member = {
  v: 1;
  owner: string;
  id: string;
  demand: string | null;
  suspended: boolean;
  alert: boolean;
  stage: "grants" | "live" | "alert" | "done";
  after: string;
  sending: string | null;
};
const fail = () => new Error("directory_retirement_unresolved");
const prefix = (owner: string) => `tenant.retire-member:${owner}:`;
function rootValue(raw: string, customer: string): Root {
  const r = JSON.parse(raw) as Root;
  if (
    !r ||
    Object.keys(r).sort().join(",") !==
      "count,customer,legacyUnknown,owner,phase,remaining,v" ||
    r.v !== 1 ||
    r.customer !== customer ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(r.owner) ||
    !["scan", "work", "gc"].includes(r.phase) ||
    typeof r.legacyUnknown !== "boolean" ||
    ![r.count, r.remaining].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    r.remaining > r.count
  )
    throw fail();
  return r;
}
function memberValue(raw: string, owner: string, key: string): Member {
  const m = JSON.parse(raw) as Member;
  if (
    !m ||
    Object.keys(m).sort().join(",") !==
      "after,alert,demand,id,owner,sending,stage,suspended,v" ||
    m.v !== 1 ||
    m.owner !== owner ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(m.id) ||
    key !== prefix(owner) + m.id ||
    !["grants", "live", "alert", "done"].includes(m.stage) ||
    ![m.alert, m.suspended].every((x) => typeof x === "boolean") ||
    typeof m.after !== "string" ||
    (m.sending !== null && typeof m.sending !== "string") ||
    (m.demand !== null && typeof m.demand !== "string")
  )
    throw fail();
  return m;
}

/** Append beside the existing confirm marker, not after a response or in memory. */
export function startTenantRetirement(
  env: Env,
  customer: string,
  binding: string,
) {
  const value = JSON.stringify({
    v: 1,
    owner: newId(),
    customer,
    phase: "scan",
    count: 0,
    remaining: 0,
    legacyUnknown: false,
  } satisfies Root);
  return env.DB.prepare(
    `insert into directory_state(key,value) select ?,? where exists(select 1 from directory_state where key=? and value=?) and exists(select 1 from directory_state where key=? and value=?) on conflict(key) do nothing`,
  ).bind(ROOT, value, K.retire, customer, K.binding, binding);
}

/** One bounded durable directory frame. Partial progress is explicitly not done. */
export async function retireTenant(
  env: Env,
  customer: string,
  _ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{ done: boolean; suspended: string[] }> {
  // The alert frame's complete cold/read-retry/refund/checkpoint suffix is
  // snapshot3 + member3 + owner3 + claim1 + settings3 + caps2 + refund2 +
  // checkpoint1 =18. The existing whole-member reservation40 still covers it.
  const result = await maintenanceUnit(env, 40, async (e) => {
    const snapshot = await e.DB.prepare(
      `select (select value from directory_state where key=?) marker,(select value from directory_state where key=?) root,(select value from directory_state where key=?) legacy`,
    )
      .bind(K.retire, ROOT, K.retired)
      .first<{
        marker: string | null;
        root: string | null;
        legacy: string | null;
      }>();
    if (!snapshot) throw fail();
    if (snapshot.marker === null && snapshot.root === null)
      return { done: true, suspended: [] };
    if (snapshot.marker !== customer) throw fail();
    if (snapshot.root === null) {
      // Old capped lists cannot prove all previously unbound users. Preserve
      // that uncertainty; never clear the tombstone based on an empty page.
      const r: Root = {
        v: 1,
        owner: newId(),
        customer,
        phase: "scan",
        count: 0,
        remaining: 0,
        legacyUnknown: snapshot.legacy !== null,
      };
      await e.DB.prepare(
        `insert into directory_state(key,value) select ?,? where exists(select 1 from directory_state where key=? and value=?) on conflict(key) do nothing`,
      )
        .bind(ROOT, JSON.stringify(r), K.retire, customer)
        .run();
      return { done: false, suspended: [] };
    }
    const raw = snapshot.root,
      root = rootValue(raw, customer),
      p = prefix(root.owner);
    const owned = `exists(select 1 from directory_state where key='${ROOT}' and value=?) and exists(select 1 from directory_state where key='${K.retire}' and value=?)`;
    const nextRoot = (next: Root) =>
      e.DB.prepare(
        `update directory_state set value=? where key=? and value=? and exists(select 1 from directory_state where key=? and value=?)`,
      ).bind(JSON.stringify(next), ROOT, raw, K.retire, customer);
    if (root.phase === "scan") {
      const row = await e.DB.prepare(
        `select i.user_id id,i.subject,i.created_at,u.status,u.role='owner' wasOwner from identities i join users u on u.id=i.user_id where i.provider='google' and i.directory_bound=1 order by i.user_id limit 1`,
      ).first<{
        id: string;
        subject: string;
        created_at: number;
        status: string;
        wasOwner: number;
      }>();
      if (!row) {
        await nextRoot({ ...root, phase: "work" }).run();
        return { done: false, suspended: [] };
      }
      const now = Date.now(),
        key = p + row.id;
      const targetGuard =
        owned +
        " and exists(select 1 from identities where user_id=? and provider='google' and directory_bound=1 and subject=? and created_at=?)";
      const targetArgs = [raw, customer, row.id, row.subject, row.created_at];
      // One target, original demotion/status audit adjacency and PAT/unbind
      // order; journal + demand live in this same transaction. No capped list.
      const active = row.status === "active";
      const writes = [
        ...(active
          ? [
              auditDirectoryOwnerDemotion(e, row.id, "directory_suspend", {
                journal: raw,
                customer,
                subject: row.subject,
                created: row.created_at,
              }),
              e.DB.prepare(
                `update users set status='suspended',guest_lapsed=0,role=case when role='owner' then 'member' else role end,status_changed_at=?2,session_epoch=session_epoch+1 where id=?1 and status='active' and (role<>'owner' or ${canOffboardOwnerSql("?1", "?3", "?4")}) and ${targetGuard}`,
              ).bind(
                row.id,
                now,
                billingOn(e) ? 1 : 0,
                configuredOwnerEmail(e),
                ...targetArgs,
              ),
              audit(
                e,
                "user.status",
                { type: "user", id: row.id },
                { kind: "sync", id: null },
                {
                  reason: "directory_suspend",
                  detail: { status: "suspended", previousCustomerId: customer },
                  when: { sql: "changes()>0", args: [] },
                },
              ),
            ]
          : []),
        e.DB.prepare(
          `update tokens set revoked_at=? where user_id=? and revoked_at is null and exists(select 1 from users where id=? and role<>'owner' and status<>'active') and ${targetGuard}`,
        ).bind(now, row.id, row.id, ...targetArgs),
        postCutoffGrantDemandStatement(e, {
          userId: row.id,
          purpose: "directory",
        }),
        e.DB.prepare(
          `insert into directory_state(key,value) select ?,json_object('v',1,'owner',?,'id',u.id,'demand',(select key from settings where key like 'oauth:cutoff-demand:%' and json_valid(value) and json_extract(value,'$.purpose')='directory' and json_extract(value,'$.cutoff.id')=u.id and json_extract(value,'$.cutoff.epoch')=u.session_epoch order by key limit 1),'suspended',json(case when u.status='suspended' and u.status_changed_at=? then 'true' else 'false' end),'alert',json(case when ? and u.status='suspended' and u.status_changed_at=? then 'true' else 'false' end),'stage','grants','after','','sending',null) from users u where u.id=? and ${owned} and exists(select 1 from identities i where i.user_id=u.id and i.provider='google' and i.directory_bound=1 and i.subject=? and i.created_at=?) on conflict(key) do nothing`,
        ).bind(
          key,
          root.owner,
          now,
          active && row.wasOwner === 1 ? 1 : 0,
          now,
          row.id,
          raw,
          customer,
          row.subject,
          row.created_at,
        ),
        e.DB.prepare(
          `update identities set directory_bound=0 where provider='google' and user_id=? and subject=? and created_at=? and changes()=1 and exists(select 1 from directory_state where key=?) and ${owned}`,
        ).bind(row.id, row.subject, row.created_at, key, raw, customer),
        e.DB.prepare(
          `update directory_state set value=? where key=? and value=? and changes()=1 and exists(select 1 from directory_state where key=?)`,
        ).bind(
          JSON.stringify({
            ...root,
            count: root.count + 1,
            remaining: root.remaining + 1,
          }),
          ROOT,
          raw,
          key,
        ),
      ];
      const out = await e.DB.batch(writes);
      if (out.at(-1)?.meta.changes !== 1) throw fail();
      return { done: false, suspended: [] };
    }
    const row = await e.DB.prepare(
      `select key,value from directory_state where key>=? and key<? order by key limit 1`,
    )
      .bind(p, p.slice(0, -1) + ";")
      .first<{ key: string; value: string }>();
    if (!row) {
      if (root.remaining !== 0 || root.legacyUnknown)
        return { done: false, suspended: [] };
      const out = await e.DB.batch([
        e.DB.prepare(
          `delete from directory_state where key=? and value=? and not exists(select 1 from directory_state where key>=? and key<?) and not exists(select 1 from identities where provider='google' and directory_bound=1) and ${owned}`,
        ).bind(K.retire, customer, p, p.slice(0, -1) + ";", raw, customer),
        e.DB.prepare(
          "delete from directory_state where key=? and value=? and changes()=1",
        ).bind(ROOT, raw),
        // A reset may already have run while the retire marker still held
        // the mismatch tombstone. Complete that same canonical transition
        // only after this exact journal's positive root-last deletion and a
        // live confirmed binding to a different Workspace, in this batch.
        e.DB.prepare(
          "delete from directory_state where (key in ('sync.health','binding.prior') or (key='sync.state' and value='customer_mismatch')) and changes()=1 and not exists(select 1 from directory_state where key in ('tenant.retire','tenant.retire-journal')) and exists(select 1 from directory_state where key='binding' and case when json_valid(value) then json_type(value,'$.customerId')='text' and json_extract(value,'$.customerId')<>? else 0 end)",
        ).bind(customer),
      ]);
      if (out.slice(0, 2).every((x) => x.meta.changes === 0))
        await e.DB.prepare(
          `update directory_state set value=? where key=? and value=? and exists(select 1 from identities where provider='google' and directory_bound=1) and exists(select 1 from directory_state where key=? and value=?)`,
        )
          .bind(
            JSON.stringify({ ...root, phase: "scan" }),
            ROOT,
            raw,
            K.retire,
            customer,
          )
          .run();
      return {
        done: out.slice(0, 2).every((x) => x.meta.changes === 1),
        suspended: [],
      };
    }
    const member = memberValue(row.value, root.owner, row.key);
    const save = async (next: Member) => {
      const out = await e.DB.prepare(
        `update directory_state set value=? where key=? and value=? and ${owned}`,
      )
        .bind(JSON.stringify(next), row.key, row.value, raw, customer)
        .run();
      if (out.meta.changes !== 1) throw fail();
    };
    if (member.stage === "grants") {
      if (member.suspended && member.demand === null) throw fail();
      if (
        member.demand &&
        !(await readCompletedUserGrantDemand(e, { demandKey: member.demand }))
      )
        return { done: false, suspended: [] };
      await save({ ...member, stage: "live" });
    } else if (member.stage === "live") {
      if (member.suspended || member.demand)
        await revokeUsersLive(e, [member.id], "directory tenant changed");
      await save({ ...member, stage: member.alert ? "alert" : "done" });
    } else if (member.stage === "alert") {
      if (member.sending !== null) return { done: false, suspended: [] };
      const owner = await e.DB.prepare(
        "select id,email from users where role='owner' and status='active' and email_recycled=0 and id>? order by id limit 1",
      )
        .bind(member.after)
        .first<{ id: string; email: string }>();
      if (!owner) await save({ ...member, stage: "done" });
      else {
        const sending = { ...member, sending: owner.id };
        await save(sending); // exact claim before email; unknown is not retried
        const outcome = await sendOwnerOffboardAlert(e, owner.email);
        if (!outcome.accepted && !outcome.retryable) {
          // Preserve the exact sending owner/root and remaining count. A
          // settled method or timeout is not definitive delivery evidence.
          if (outcome.failure !== undefined) throw outcome.failure.error;
          return { done: false, suspended: [] };
        }
        const done = await e.DB.prepare(
          `update directory_state set value=? where key=? and value=? and ${owned}`,
        )
          .bind(
            JSON.stringify({
              ...member,
              after: outcome.accepted ? owner.id : member.after,
              sending: null,
            }),
            row.key,
            JSON.stringify(sending),
            raw,
            customer,
          )
          .run();
        if (done.meta.changes !== 1) throw fail();
        if (outcome.failure !== undefined) throw outcome.failure.error;
      }
    } else {
      if (root.remaining < 1) throw fail();
      const out = await e.DB.batch([
        e.DB.prepare(
          `delete from directory_state where key=? and value=? and ${owned}`,
        ).bind(row.key, row.value, raw, customer),
        e.DB.prepare(
          "update directory_state set value=? where key=? and value=? and changes()=1",
        ).bind(
          JSON.stringify({
            ...root,
            remaining: root.remaining - 1,
            phase: "gc",
          }),
          ROOT,
          raw,
        ),
      ]);
      if (!out.every((x) => x.meta.changes === 1)) throw fail();
    }
    return { done: false, suspended: member.suspended ? [member.id] : [] };
  });
  return result.admitted ? result.value : { done: false, suspended: [] };
}
