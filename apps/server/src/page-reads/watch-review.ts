import { and, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { billingCreateEntitlementSql } from "../billing/memory.js";
import { artifacts, shares, spaces } from "../db/schema.js";
import type { SystemRow } from "../db/system-asks.js";
import type { Env } from "../env.js";
import type { watchPayload } from "../services/system-ask-bindings.js";
import type { RequestCaller } from "./caller.js";
import { pageDb } from "./db.js";
import {
  callerShareOn,
  commentsReadableSql,
  readableSql,
  sameUserSql,
} from "./guard.js";
import { liveMemoryMemberGuard } from "./memory.js";
import { notSealedPageSql, notSealedRaw } from "./sealed.js";

// Reuse the read predicate inside the start/stop statement. A shared source
// may supply events, but the reviewed destination must still be private.
export function watchCommitGuard(
  env: Env,
  who: RequestCaller & { kind: "user" },
  row: SystemRow,
  p: z.infer<typeof watchPayload>,
  event: string,
) {
  const owner = who.user.id,
    t = p.target;
  const source =
    t.kind === "repo"
      ? {
          sql: `select 1 from github_repos r where r.repo=? and r.suspended_at is null
 and (r.visibility='public' or exists(select 1 from github_repo_access a where a.repo=r.repo and a.user_id=?))`,
          params: [t.source, owner],
        }
      : pageDb(env)
          .select({ ok: sql<number>`1` })
          .from(artifacts)
          .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
          .leftJoin(shares, callerShareOn(who))
          .where(
            and(
              eq(artifacts.id, t.source),
              eq(artifacts.title, t.title),
              notSealedPageSql(),
              sameUserSql(who),
              event === "comment"
                ? and(commentsReadableSql(who), eq(artifacts.comments, 1))
                : readableSql(who),
            ),
          )
          .toSQL();
  const plan = billingCreateEntitlementSql(env, true);
  const member = liveMemoryMemberGuard(env, owner, {
    sql: `exists(select 1 from users mu where mu.id=? and mu.session_epoch=?${plan.sql})`,
    params: [owner, p.epoch, ...plan.params],
  });
  const now = "cast(unixepoch('subsec')*1000 as integer)";
  return {
    sql: `exists(${source.sql}) and (${member.sql})
 and exists(select 1 from artifacts p where p.id=? and p.owner_id=? and p.space_id=? and p.title=?
 and p.visibility='private' and p.deleted_at is null and p.archived=0 and p.attachment_only=0 and p.folder_id is null and p.comments=1
 and ${notSealedRaw("p")} and not exists(select 1 from shares s where s.artifact_id=p.id)
 and not exists(select 1 from share_rows s where s.resource_kind='artifact' and s.resource_id=p.id))
 and exists(select 1 from ask_effects ae where ae.id=? and ae.ask_ref='system:'||ae.id and ae.kind='assistant_watch'
 and ae.actor_id=? and ae.ask_artifact_id is null and ae.target_artifact_id=? and ae.payload_json=? and ae.result_json=?
 and ae.status='committed' and ae.expires_at>${now} and ae.decided_at+120000>${now}
 and ae.require_unedited=1 and ae.cancel_option_id='cancel' and ae.confirm_option_id='approve_once'
 and json_extract(ae.result_json,'$.optionId')='approve_once' and json_extract(ae.result_json,'$.result.state')='applying')`,
    params: [
      ...source.params,
      ...member.params,
      p.pageId,
      owner,
      owner,
      t.taskTitle,
      row.id,
      owner,
      p.pageId,
      row.payloadJson,
      row.resultJson,
    ],
  };
}
