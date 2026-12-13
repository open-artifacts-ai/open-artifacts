// #1500. One primary read verifies this exact external grant on every
// request, including files and public pages. No inherited permission,
// version history, public fallback, or cached authorization.
import type { OnBehalfOf } from "@oa/auth-core/sharing";
import { inferFormat, type ShareRole } from "@oa/shared";
import { sharingPolicy } from "../auth/xshare.js";
import { SHARE_ROLE_CASE } from "../db/share-role.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import type { ManifestEntry } from "../services/manifest.js";
import { absent } from "../services/xshare-transport.js";
import { notSealedRaw } from "./sealed.js";
import { servePdfPreview } from "./xshare-pdf.js";

export function enqueueXShare(
  env: Env,
  grant: string,
  artifact: string,
  email: string,
  sender: string,
  now: number,
) {
  // The new share ID can match only a row just inserted by this PUT.
  // Local members and preexisting guest shares keep their current path.
  return stmt(
    env.DB,
    `insert into xshare_out(grant_id,artifact,recipient,sender,rev,event,since_s,next_s)
    select share_id,artifact_id,email,?4,1,'grant',?5,0 from shares
    where share_id=?1 and artifact_id=?2 and email=?3 and created_at=?6
    and not exists(select 1 from users where email=?3 and role<>'guest')`,
  ).bind(grant, artifact, email, sender, Math.floor(now / 1000), now);
}

const liveGrant = () => ` from xshare_out o
  join shares s on s.share_id=o.grant_id and s.artifact_id=o.artifact and s.email=o.recipient
  join artifacts a on a.id=o.artifact
  where o.grant_id=?1 and o.rev=?2 and o.event='grant'
   and s.role in ('viewer','editor') and a.deleted_at is null and ${notSealedRaw("a")}
   and not exists(select 1 from users where email=o.recipient and role<>'guest')
   and exists(select 1 from users where email=o.sender and status='active'
     and role in ('owner','admin','member') and erased_at is null
     and restricted_manual=0 and restricted_sync=0)
   and exists(select 1 from settings where key='outside_sharing' and value='true')`;

export function xShareSummary(env: Env, grant: string, rev: number) {
  return stmt(
    env.DB,
    `select a.title,${SHARE_ROLE_CASE} as role ${liveGrant()}`,
  )
    .bind(grant, rev)
    .first<{ title: string; role: ShareRole }>();
}

/** Called only after verification of binding proof, signature, nonce and home. */
export async function serveXShare(env: Env, p: OnBehalfOf): Promise<Response> {
  if ((await sharingPolicy(env, "*", p.iss, p.subject)).blocked) throw absent();
  const match = `${liveGrant()} and o.artifact=?3 and o.recipient=?4`;
  const args = [p.grant, p.rev, p.artifact, p.subject, p.iss];
  if (p.op === "accept") {
    const accepted = await stmt(
      env.DB,
      `update xshare_out set accepted_origin=?5
     where grant_id in (select o.grant_id ${match}) returning grant_id`,
    )
      .bind(...args)
      .first();
    if (!accepted) throw absent();
    return new Response(null, { status: 204 });
  }
  const row = await stmt(
    env.DB,
    `select v.version,v.entry,v.manifest
   from versions v join (select a.id,a.current_version ${match}
   and o.accepted_origin=?5) live on live.id=v.artifact_id and live.current_version=v.version`,
  )
    .bind(...args)
    .first<{ version: number; entry: string; manifest: string }>();
  if (!row) throw absent();
  const files = JSON.parse(row.manifest) as ManifestEntry[];
  if (files.reduce((sum, v) => sum + v.size, 0) > 25 * 1024 * 1024)
    throw absent();
  if (
    inferFormat(row.entry) === "pdf" ||
    files.find((f) => f.path === row.entry)?.contentType === "application/pdf"
  )
    return servePdfPreview(env, p, row.version);
  if (p.op === "read")
    return Response.json(
      {
        version: row.version,
        entry: row.entry,
        files: files.map(({ path, contentType: type, size }) => ({
          path,
          type,
          size,
        })),
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  if (p.op !== "file" || p.version !== row.version) throw absent();
  const file = files.find((v) => v.path === p.path);
  if (!file) throw absent();
  const obj = await env.FILES.get(file.key);
  if (!obj || obj.size !== file.size) throw absent();
  return new Response(obj.body, {
    headers: {
      "content-type": "application/octet-stream",
      "cache-control": "private, no-store",
    },
  });
}
