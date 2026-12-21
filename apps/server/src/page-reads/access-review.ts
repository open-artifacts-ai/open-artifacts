import { normalizeEmail } from "@oa/auth-core";
import { CapabilitiesSchema } from "@oa/shared";
import {
  type AccessName,
  accessInputs,
  accessTarget,
} from "../ai/access-target.js";
import { canConnect } from "../auth/agents.js";
import { capOfCaller } from "../auth/authz.js";
import { isTeammateRow } from "../auth/teammates.js";
import { LEGACY_COMMENT, SHARE_ROLE_CASE } from "../db/share-role.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { mintHostedAiJobCaller } from "./hosted-ai.js";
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
  const snapshot =
    await env.DB.prepare(`select 1 from artifacts a where a.id=?1 and a.owner_id=?2 and a.space_id=?2
    and a.title=?3 and a.visibility=?4 and a.current_version=?5 and a.updated_at=?6 and a.capabilities=?7
    and a.deleted_at is null and a.archived=0 and a.folder_id is null and a.attachment_only=0 and ${notSealedRaw("a")}
    and not exists(select 1 from share_rows s where s.resource_kind='artifact' and s.resource_id=a.id)
    and not exists(select 1 from artifact_attachments l where l.parent_artifact_id=a.id or l.attached_artifact_id=a.id)
    and not exists(select 1 from signature_requests r where r.artifact_id=a.id)
    and not exists(select 1 from xshare_out x where x.artifact=a.id)
    and not exists(select 1 from shares s where s.artifact_id=a.id and (?8 is null or s.email<>?8))`)
      .bind(
        id,
        fresh.user.id,
        a.title,
        a.visibility,
        a.currentVersion,
        a.updatedAt,
        a.capabilities,
        "email" in input ? normalizeEmail(input.email) : null,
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
