import { sendEmail } from "../email/send.js";
import { directoryAlertEmail } from "../email/templates.js";
import type { Env } from "../env.js";
import { maintenanceUnit } from "../services/maintenance-budget.js";
import { getSettings } from "../services/members.js";
import { CONNECTED_KEYS } from "./store.js";

const ROOT = "disconnect.notice";
const prefix = (owner: string) => `disconnect.notice.member:${owner}:`;
type Root = {
  v: 1;
  owner: string;
  phase: "building" | "ready";
  count: number;
  remaining: number;
};
type Member = {
  v: 1;
  owner: string;
  id: string;
  email: string;
  state: "pending" | "sending";
};
const unavailable = () => new Error("directory_disconnect_notice_unresolved");

/** Fixed fully-bound companions at the END of the actual disconnect batch. */
export function disconnectNoticeStatements(env: Env, auditId: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(auditId)) throw unavailable();
  const owner = auditId;
  const initial = JSON.stringify({
    v: 1,
    owner,
    phase: "building",
    count: 0,
    remaining: 0,
  } satisfies Root);
  return [
    env.DB.prepare(
      `insert into directory_state(key,value) select ?,? where exists(select 1 from audit_events where id=? and action='directory.disconnect' and target_type='directory' and target_id='google' and json_extract(detail,'$.outcome')='disconnected') and not exists(select 1 from directory_state where key in (select value from json_each(?))) on conflict(key) do nothing`,
    ).bind(ROOT, initial, auditId, JSON.stringify(CONNECTED_KEYS)),
    env.DB.prepare(
      `insert into directory_state(key,value) select ?||u.id,json_object('v',1,'owner',?,'id',u.id,'email',u.email,'state','pending') from users u where u.role='owner' and u.status='active' and exists(select 1 from directory_state where key=? and value=?)`,
    ).bind(prefix(owner), owner, ROOT, initial),
    env.DB.prepare(
      `update directory_state set value=json_set(value,'$.phase','ready','$.count',(select count(*) from directory_state where key>=? and key<?),'$.remaining',(select count(*) from directory_state where key>=? and key<?)) where key=? and value=?`,
    ).bind(
      prefix(owner),
      prefix(owner).slice(0, -1) + ";",
      prefix(owner),
      prefix(owner).slice(0, -1) + ";",
      ROOT,
      initial,
    ),
  ];
}

/** One exact owner notification, or exact root-last cleanup. No token/broker capability. */
export async function advanceDisconnectNotice(
  env: Env,
): Promise<{ done: boolean }> {
  // root3 + member3 + eligibility3 + name3 + claim1 + caps2/refund2 + checkpoint2 =19.
  const result = await maintenanceUnit(env, 20, async (e) => {
    const snapshot = await e.DB.prepare(
      "select (select value from directory_state where key=?) root,exists(select 1 from directory_state where key>='disconnect.notice.member:' and key<'disconnect.notice.member;') orphan",
    )
      .bind(ROOT)
      .first<{ root: string | null; orphan: number }>();
    if (!snapshot) throw unavailable();
    const raw = snapshot.root;
    if (raw === null) return { done: snapshot.orphan === 0 };
    const root = JSON.parse(raw) as Root;
    if (
      !root ||
      Object.keys(root).sort().join(",") !== "count,owner,phase,remaining,v" ||
      root.v !== 1 ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(root.owner) ||
      root.phase !== "ready" ||
      ![root.count, root.remaining].every(
        (v) => Number.isSafeInteger(v) && v >= 0,
      ) ||
      root.remaining > root.count
    )
      throw unavailable();
    const p = prefix(root.owner),
      end = p.slice(0, -1) + ";";
    const row = await e.DB.prepare(
      "select key,value from directory_state where key>=? and key<? order by key limit 1",
    )
      .bind(p, end)
      .first<{ key: string; value: string }>();
    if (!row) {
      if (root.remaining !== 0) throw unavailable();
      const out = await e.DB.prepare(
        "delete from directory_state where key=? and value=? and not exists(select 1 from directory_state where key>=? and key<?)",
      )
        .bind(ROOT, raw, p, end)
        .run();
      return { done: out.meta.changes === 1 };
    }
    const member = JSON.parse(row.value) as Member;
    if (
      !member ||
      Object.keys(member).sort().join(",") !== "email,id,owner,state,v" ||
      member.v !== 1 ||
      member.owner !== root.owner ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(member.id) ||
      row.key !== p + member.id ||
      typeof member.email !== "string" ||
      !["pending", "sending"].includes(member.state) ||
      root.remaining < 1
    )
      throw unavailable();
    // A prior send with no definitive result is not an invitation to resend.
    if (member.state === "sending") return { done: false };
    const eligible = await e.DB.prepare(
      "select 1 from users where id=? and email=? and role='owner' and status='active'",
    )
      .bind(member.id, member.email)
      .first();
    let value = row.value;
    if (eligible) {
      const instance = (await getSettings(e)).name;
      value = JSON.stringify({ ...member, state: "sending" });
      const claim = await e.DB.prepare(
        "update directory_state set value=? where key=? and value=? and exists(select 1 from directory_state where key=? and value=?)",
      )
        .bind(value, row.key, row.value, ROOT, raw)
        .run();
      if (claim.meta.changes !== 1) return { done: false };
      const outcome: {
        acceptance?: "rejected" | "unknown";
        timedOut?: boolean;
        messageId?: string;
        limited?: boolean;
        skipped?: boolean;
      } = {};
      const sent = await sendEmail(
        e,
        null,
        member.email,
        () =>
          directoryAlertEmail({
            instance,
            recipient: member.email,
            appHost: e.APP_HOST,
            why: "disconnected",
          }),
        { kind: "directory", instance, refundOnFailure: true, outcome },
      );
      // Preserve unknown ownership indefinitely; no timeout/age proves no send.
      if (
        !sent &&
        outcome.acceptance !== "rejected" &&
        !outcome.limited &&
        !outcome.skipped
      )
        return { done: false };
    }
    const next = JSON.stringify({ ...root, remaining: root.remaining - 1 });
    const out = await e.DB.batch([
      e.DB.prepare(
        "delete from directory_state where key=? and value=? and exists(select 1 from directory_state where key=? and value=?)",
      ).bind(row.key, value, ROOT, raw),
      e.DB.prepare(
        "update directory_state set value=? where key=? and value=? and changes()=1",
      ).bind(next, ROOT, raw),
    ]);
    if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
    return { done: false };
  });
  return result.admitted ? result.value : { done: false };
}
