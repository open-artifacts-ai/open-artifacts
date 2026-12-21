import { normalizeEmail } from "@oa/auth-core";
import { CapabilitiesSchema, IdSchema } from "@oa/shared";
import { z } from "zod";
import {
  type AccessName,
  type AccessTarget,
  accessInputs,
  accessTarget,
} from "../ai/access-target.js";
import { canConnect } from "../auth/agents.js";
import { capOfCaller } from "../auth/authz.js";
import { isTeammateRow } from "../auth/teammates.js";
import { billingCreateEntitlementSql } from "../billing/memory.js";
import { LEGACY_COMMENT, SHARE_ROLE_CASE } from "../db/share-role.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { isPreviewStaleError, previewStale } from "./confirm-effect.js";
import { mintHostedAiJobCaller } from "./hosted-ai.js";
import { liveMemoryMemberGuard } from "./memory.js";
import { authorizePage, pageOf } from "./proof.js";
import { notSealedRaw } from "./sealed.js";

// Sharing-gate initialization may write workspace settings. Only an existing
// local teammate can be reviewed, so no remote delivery lookup is needed.
const eligibleRecipient = `u.status='active' and u.restricted_manual=0 and u.restricted_sync=0 and u.email_recycled=0
 and (u.invited_at is null or u.last_seen_at is not null) and u.erased_at is null and u.erase_claimed_at is null
 and not exists(select 1 from directory_state ds where ds.key='sync.state' and ds.value='customer_mismatch'
 and exists(select 1 from identities di where di.user_id=u.id and di.provider='google' and di.directory_bound=1))`;

const actions = {
  share_artifact: "share",
  unshare_artifact: "unshare",
  set_visibility: "visibility",
} as const;
function passive(raw: string) {
  try {
    const c = CapabilitiesSchema.strict().parse(JSON.parse(raw));
    return !c.agent && !c.viewer && !c.db && !c.storage && !c.streams?.length;
  } catch {
    return false;
  }
}

const accessPageSql = `select 1 from artifacts a where a.id=?1 and a.owner_id=?2 and a.space_id=?2
    and a.title=?3 and a.visibility=?4 and a.current_version=?5 and a.updated_at=?6 and a.capabilities=?7
    and a.deleted_at is null and a.doc=0 and a.native_design=0 and a.slides=0 and a.archived=0 and a.folder_id is null and a.attachment_only=0 and ${notSealedRaw("a")}
    and not exists(select 1 from share_rows s where s.resource_kind='artifact' and s.resource_id=a.id)
    and not exists(select 1 from artifact_attachments l where l.parent_artifact_id=a.id or l.attached_artifact_id=a.id)
    and not exists(select 1 from signature_requests r where r.artifact_id=a.id)
    and not exists(select 1 from xshare_out x where x.artifact=a.id)
    and not exists(select 1 from shares s where s.artifact_id=a.id and (?8 is null or s.email<>?8))`;
function pageParams(
  p: AccessTarget["page"],
  owner: string,
  visibility: string,
  email: string | null,
) {
  return [
    p.id,
    owner,
    p.title,
    visibility,
    p.version,
    p.updatedAt,
    p.capabilities,
    email,
  ];
}

// Server-private input for an owner's decision. Never return account existence,
// the current grant or the proposed audience to the model.
export async function reviewedAccess(
  env: Env,
  original: RequestCaller,
  epoch: number,
  name: AccessName,
  raw: unknown,
) {
  const start = requestCallerOf(original);
  if (
    start.kind !== "user" ||
    capOfCaller(start) !== null ||
    !Object.hasOwn(accessInputs, name)
  )
    return;
  const input = accessInputs[name].safeParse(raw).data;
  if (!input) return;
  const fresh = await mintHostedAiJobCaller(env, start.user.id);
  if (
    !fresh ||
    fresh.sessionEpoch !== epoch ||
    !canConnect(fresh.user) ||
    capOfCaller(fresh.caller) !== null
  )
    return;
  const flags = await runtimeFlags(env, fresh.user, undefined, {
    allowStale: false,
  });
  if (
    !flags["agents.hosted_ai"] ||
    !flags["ai.tool_search"] ||
    !flags["ai.guarded_authoring"] ||
    !flags["ai.workspace_reads"] ||
    !flags["asks.system"]
  )
    return;
  const proof = await authorizePage(env, fresh.caller, input.id, actions[name]);
  const id = pageOf(proof, actions[name]);
  const a = proof.artifact;
  if (
    proof.sealed ||
    !proof.personal ||
    a.ownerId !== fresh.user.id ||
    a.spaceId !== fresh.user.id ||
    a.currentVersion < 1 ||
    a.folderId !== null ||
    a.attachmentOnly ||
    a.archived ||
    a.doc ||
    a.nativeDesign ||
    a.slides ||
    !passive(a.capabilities)
  )
    return;
  const page = {
    id,
    title: a.title,
    version: a.currentVersion,
    updatedAt: a.updatedAt,
    capabilities: a.capabilities,
  };
  // This card describes exactly one access path. Reject secondary grants,
  // inherited content, signing flows, remote effects and additional shares.
  const snapshot = await env.DB.prepare(accessPageSql)
    .bind(
      ...pageParams(
        page,
        fresh.user.id,
        a.visibility,
        "email" in input ? normalizeEmail(input.email) : null,
      ),
    )
    .first();
  if (!snapshot) return;
  if ("visibility" in input)
    return accessTarget.safeParse({
      page,
      operation: name,
      before: a.visibility,
      after: input.visibility,
    }).data;
  const email = normalizeEmail(input.email);
  if (
    a.visibility !== "private" ||
    !email ||
    email === normalizeEmail(fresh.user.email)
  )
    return;
  const member =
    await env.DB.prepare(`select id,email,role,status,session_epoch as epoch from users u
    where u.email=? and ${eligibleRecipient}`)
      .bind(email)
      .first<{
        id: string;
        email: string;
        role: string;
        status: string;
        epoch: number;
      }>();
  if (!member || member.id === fresh.user.id || !isTeammateRow(env, member))
    return;
  const recipient = { id: member.id, email, epoch: member.epoch };
  const before =
    await env.DB.prepare(`select share_id as id, created_at as createdAt,
    case when role='viewer' and ${LEGACY_COMMENT} then 'commenter' else ${SHARE_ROLE_CASE} end as grantRole
    from shares where artifact_id=? and email=?`)
      .bind(id, email)
      .first();
  return accessTarget.safeParse({
    page,
    operation: name,
    recipient,
    before,
    after:
      name === "unshare_artifact"
        ? null
        : (("role" in input ? input.role : undefined) ?? "editor"),
  }).data;
}

export type AccessDecision = {
  id: string;
  payloadJson: string;
  onDispatch?: (uncertain: boolean) => void;
};

function grantGuard(env: Env, t: AccessTarget) {
  if (t.operation === "set_visibility") return { sql: "1", params: [] };
  const u = t.recipient;
  const ownerOnly = !isTeammateRow(env, {
    role: "member",
    status: "active",
    email: u.email,
  });
  const member = `exists(select 1 from users u where u.id=? and u.email=? and u.session_epoch=? and ${eligibleRecipient}
 and u.role in ('owner','admin','member') and (?=0 or u.role='owner'))`;
  const grant = t.before;
  const match = grant
    ? `exists(select 1 from shares where artifact_id=? and email=? and share_id=? and created_at=?
 and (case when role='viewer' and ${LEGACY_COMMENT} then 'commenter' else ${SHARE_ROLE_CASE} end)=?)`
    : "not exists(select 1 from shares where artifact_id=?)";
  return {
    sql: `${member} and ${match}`,
    params: [
      u.id,
      u.email,
      u.epoch,
      ownerOnly ? 1 : 0,
      t.page.id,
      ...(grant ? [u.email, grant.id, grant.createdAt, grant.grantRole] : []),
    ],
  };
}

const approved = z.object({
  source: z.literal("access"),
  pageId: IdSchema,
  epoch: z.int().nonnegative(),
  target: accessTarget,
});

// These writers already close sockets, audit the change and enforce policy.
// Keep their statements in order (audit reads changes()). Finalize the one-use
// receipt in that same transaction so a lost reply cannot rearm a grant.
export async function accessBatch<T>(
  env: Env,
  owner: string,
  name: AccessName,
  raw: unknown,
  decision: AccessDecision | undefined,
  stmts: D1PreparedStatement[],
): Promise<D1Result<T>[]> {
  if (!decision) return env.DB.batch<T>(stmts);
  let data: unknown;
  try {
    data = JSON.parse(decision.payloadJson);
  } catch {
    throw previewStale();
  }
  const p = approved.safeParse(data).data;
  if (!p || p.target.operation !== name || p.target.page.id === p.pageId)
    throw previewStale();
  const actor = await mintHostedAiJobCaller(env, owner);
  if (!actor) throw previewStale();
  const live = await reviewedAccess(env, actor.caller, p.epoch, name, raw);
  if (!live || JSON.stringify(live) !== JSON.stringify(p.target))
    throw previewStale();
  const t = p.target;
  const link = grantGuard(env, t);
  const plan = billingCreateEntitlementSql(env, true);
  const member = liveMemoryMemberGuard(env, owner, {
    sql: `exists(select 1 from users mu where mu.id=? and mu.session_epoch=?${plan.sql})`,
    params: [owner, p.epoch, ...plan.params],
  });
  const now = "cast(unixepoch('subsec')*1000 as integer)";
  const stale = `insert into confirm_effects(token_id,principal,resource_kind,resource_id,before,after,created_at)
 select '__access_cas','__access_cas','__STALE__','__access_cas','','',${now} where not`;
  const assertion =
    env.DB.prepare(`${stale} (exists(${accessPageSql}) and (${member.sql}) and (${link.sql})
 and exists(select 1 from artifacts p where p.id=? and p.owner_id=? and p.space_id=?
 and p.visibility='private' and p.deleted_at is null and p.archived=0 and p.attachment_only=0 and p.folder_id is null
 and ${notSealedRaw("p")} and not exists(select 1 from shares s where s.artifact_id=p.id)
 and not exists(select 1 from share_rows s where s.resource_kind='artifact' and s.resource_id=p.id))
 and exists(select 1 from ask_effects ae where ae.id=? and ae.ask_ref='system:'||ae.id and ae.kind='assistant_access'
 and ae.actor_id=? and ae.ask_artifact_id is null and ae.target_artifact_id=? and ae.payload_json=?
 and ae.status='committed' and ae.expires_at>${now} and ae.decided_at+120000>${now}
 and ae.require_unedited=1 and ae.cancel_option_id='cancel' and ae.confirm_option_id='approve_once'
 and json_extract(ae.result_json,'$.optionId')='approve_once' and json_extract(ae.result_json,'$.result.state')='applying'))`).bind(
      ...pageParams(
        t.page,
        owner,
        t.operation === "set_visibility" ? t.before : "private",
        t.operation === "set_visibility" ? null : t.recipient.email,
      ),
      ...member.params,
      ...link.params,
      p.pageId,
      owner,
      owner,
      decision.id,
      owner,
      p.pageId,
      decision.payloadJson,
    );
  const changed =
    t.operation === "set_visibility"
      ? env.DB.prepare(
          `${stale} exists(select 1 from artifacts where id=? and visibility=?)`,
        ).bind(t.page.id, t.after)
      : t.operation === "unshare_artifact"
        ? env.DB.prepare(
            `${stale} (not exists(select 1 from shares where artifact_id=? and email=?))`,
          ).bind(t.page.id, t.recipient.email)
        : env.DB.prepare(
            `${stale} exists(select 1 from shares where artifact_id=? and email=? and (${SHARE_ROLE_CASE})=?)`,
          ).bind(t.page.id, t.recipient.email, t.after);
  const done = env.DB.prepare(
    `update ask_effects set result_json=json_set(result_json,'$.result.state','completed') where id=?`,
  ).bind(decision.id);
  try {
    decision.onDispatch?.(true);
    const out = await env.DB.batch<T>([assertion, ...stmts, changed, done]);
    return out.slice(1, 1 + stmts.length);
  } catch (e) {
    if (isPreviewStaleError(e)) {
      decision.onDispatch?.(false);
      throw previewStale();
    }
    throw e;
  }
}
