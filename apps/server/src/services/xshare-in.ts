import type { ShareNote } from "@oa/auth-core/sharing";
import { isId, newId } from "@oa/shared";
import { sharingHomeUrlProp } from "../auth/broker-transport.js";
import { personKey, sharingMember, sharingPolicy } from "../auth/xshare.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  absent,
  askOrigin,
  eligible,
  type RemoteRow,
  seconds,
  sharingEnabled,
} from "./xshare-transport.js";

async function eligibleViewer(
  env: Env,
  uid: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
) {
  const user = await sharingMember(env, { uid });
  return user && (await sharingEnabled(env, user, ctx)) ? user : null;
}

export async function sharingHome(
  env: Env,
  uid: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
) {
  const url = sharingHomeUrlProp();
  if (!url) return null;
  const user = await eligibleViewer(env, uid, ctx);
  return user ? { url, user } : null;
}

export async function activeViewer(
  env: Env,
  uid: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
) {
  const user = await eligibleViewer(env, uid, ctx);
  if (!user) throw absent();
  return user;
}

export async function ownRow(
  env: Env,
  uid: string,
  id: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
) {
  const member = await activeViewer(env, uid, ctx);
  if (!isId(id)) throw absent();
  const row = await stmt(
    env.DB,
    "select * from xshare_in where uid=? and id=? and recipient=? and state<>'hidden'",
  )
    .bind(uid, id, member.email)
    .first<RemoteRow>();
  if (!row || !(await eligible([row]))[0]) throw absent();
  const policy = await sharingPolicy(env, uid, row.issuer, row.sender);
  if (policy.blocked) throw absent();
  return { row, member, policy };
}

async function accept(env: Env, row: RemoteRow) {
  if (row.state !== "pending") throw absent();
  await askOrigin(env, row, { op: "accept", version: null, path: null });
  const { issuer, sender, uid, id, rev } = row;
  const [result] = await env.DB.batch([
    stmt(
      env.DB,
      `update xshare_in set state='accepted',updated_s=?
  where uid=? and id=? and rev=? and state='pending' returning id`,
    ).bind(seconds(), uid, id, rev),
    ...(sender
      ? [
          stmt(
            env.DB,
            `insert or ignore into xshare_policy(scope,kind,subject,decision)
    select ?,'person',?,'trust' where changes()=1`,
          ).bind(uid, personKey(issuer, sender)),
        ]
      : []),
  ]);
  if (!result?.results.length) throw absent();
}

export async function receiveNote(env: Env, n: ShareNote, verified: boolean) {
  const member = await sharingMember(env, { email: n.aud });
  if (!member || !(await sharingEnabled(env, member))) return;
  const uid = member.id;
  const sender = verified ? n.sender : null;
  const policy = await sharingPolicy(env, uid, n.iss, sender);
  const revoke = n.event === "revoke";
  if (policy.blocked && !revoke) return;
  // A tombstone arriving first is retained but never displayed. Revocations
  // preserve visible titles while hidden rows stay blank. A sender-identity
  // change loses prior acceptance.
  const row = await stmt(
    env.DB,
    `insert into xshare_in
   (id,uid,issuer,grant_id,artifact,recipient,sender,title,rev,role,state,updated_s)
   values(?,?,?,?,?,?,?,?,?,?,?,?)
   on conflict(uid,issuer,grant_id) do update set
    sender=case when excluded.state='hidden' or xshare_in.state='hidden' then xshare_in.sender else excluded.sender end,
    title=case when xshare_in.state='hidden' then '' when excluded.state='hidden' and excluded.title='' then xshare_in.title else excluded.title end,
    rev=excluded.rev,role=excluded.role,updated_s=excluded.updated_s,
    state=case when xshare_in.state='hidden' then 'hidden' when excluded.state='hidden' then 'revoked'
       when xshare_in.sender is not excluded.sender then 'pending' else xshare_in.state end
   where excluded.rev>xshare_in.rev and xshare_in.state<>'revoked'
    and excluded.artifact=xshare_in.artifact and excluded.recipient=xshare_in.recipient
   returning *`,
  )
    .bind(
      newId(),
      uid,
      n.iss,
      n.grant,
      n.artifact,
      n.aud,
      sender,
      n.title,
      n.rev,
      n.role ?? "viewer",
      revoke ? "hidden" : "pending",
      seconds(),
    )
    .first<RemoteRow>();
  if (!revoke && policy.trusted) {
    const current =
      row ??
      (await stmt(
        env.DB,
        "select * from xshare_in where uid=? and issuer=? and grant_id=? and rev=? and sender=? and artifact=? and recipient=?",
      )
        .bind(uid, n.iss, n.grant, n.rev, sender, n.artifact, n.aud)
        .first<RemoteRow>());
    if (current?.state === "pending") await accept(env, current);
  }
}

export async function listIncoming(env: Env, uid: string, cursor?: string) {
  const member = await activeViewer(env, uid);
  const [stamp, last, ...rest] = (cursor ?? "").split(".");
  if (
    cursor &&
    (!last || !isId(last) || !stamp || !/^\d{1,12}$/.test(stamp) || rest.length)
  )
    throw new ApiError("bad_request", "Invalid cursor");
  const { results } = await stmt(
    env.DB,
    `select * from xshare_in where uid=? and recipient=? and state<>'hidden'
   and (updated_s,id)<(?,?) order by updated_s desc,id desc limit 26`,
  )
    .bind(
      uid,
      member.email,
      cursor ? Number(stamp) : Number.MAX_SAFE_INTEGER,
      last ?? "",
    )
    .all<RemoteRow>();
  const rows = results.slice(0, 25);
  const allowed = await eligible(rows);
  const items = await Promise.all(
    rows.map(async (row, i) => {
      if (!allowed[i]) return null;
      const { id, issuer, sender, title, role, state, updated_s } = row;
      const policy = await sharingPolicy(env, uid, issuer, sender);
      if (policy.blocked) return null;
      return {
        id,
        issuer,
        sender,
        title,
        role,
        state,
        updatedAt: new Date(updated_s * 1000).toISOString(),
        network: state === "accepted" && policy.network,
      };
    }),
  );
  const end = rows.at(-1);
  return {
    items: items.filter((v) => v !== null),
    cursor:
      results.length > rows.length && end ? `${end.updated_s}.${end.id}` : null,
  };
}

export async function updateIncoming(
  env: Env,
  uid: string,
  id: string,
  action: "accept" | "hide" | "block",
) {
  const { row } = await ownRow(env, uid, id);
  if (action === "accept") return accept(env, row);
  if (action === "hide") {
    await stmt(
      env.DB,
      "update xshare_in set state='hidden',title='' where uid=? and id=?",
    )
      .bind(uid, id)
      .run();
    return;
  }
  const kind = row.sender ? "person" : "origin";
  const subject = row.sender ? personKey(row.issuer, row.sender) : row.issuer;
  await env.DB.batch([
    stmt(
      env.DB,
      "delete from xshare_policy where scope=? and kind=? and subject=?",
    ).bind(uid, kind, subject),
    stmt(
      env.DB,
      "insert into xshare_policy(scope,kind,subject,decision) values(?,?,?,'block')",
    ).bind(uid, kind, subject),
    stmt(
      env.DB,
      "update xshare_in set state='hidden',title='' where uid=? and issuer=? and (? is null or sender=?)",
    ).bind(uid, row.issuer, row.sender, row.sender),
  ]);
}

export async function setNetwork(
  env: Env,
  uid: string,
  id: string,
  allow: boolean,
) {
  const { row } = await ownRow(env, uid, id);
  if (row.state !== "accepted" || !row.sender) throw absent();
  const subject = personKey(row.issuer, row.sender);
  await stmt(
    env.DB,
    allow
      ? "insert or ignore into xshare_policy(scope,kind,subject,decision) values(?,'person',?,'network')"
      : "delete from xshare_policy where scope=? and subject=? and kind='person' and decision='network'",
  )
    .bind(uid, subject)
    .run();
}

// A network permission is per verified person, so removal must also work
// after their last grant is hidden, revoked or moved to another home.
export async function listNetwork(env: Env, uid: string) {
  await activeViewer(env, uid);
  const rows = await stmt(
    env.DB,
    `select min(i.id) id,i.issuer,i.sender from xshare_policy p
   join xshare_in i on i.uid=p.scope and json_array(i.issuer,i.sender)=p.subject
   where p.scope=? and p.kind='person' and p.decision='network' group by p.subject`,
  )
    .bind(uid)
    .all<{ id: string; issuer: string; sender: string }>();
  return { items: rows.results };
}
export async function revokeNetwork(env: Env, uid: string, id: string) {
  await activeViewer(env, uid);
  if (!isId(id)) throw absent();
  await stmt(
    env.DB,
    `delete from xshare_policy where scope=?1 and kind='person' and decision='network'
   and subject=(select json_array(issuer,sender) from xshare_in where uid=?1 and id=?2)`,
  )
    .bind(uid, id)
    .run();
}
