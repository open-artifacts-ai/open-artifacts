import {
  ANALYTICS_MCP_TRACKING_FLAG,
  type Member,
  type RuntimeFlags,
} from "@oa/shared";
import type { z } from "zod";
import { canConnect } from "../auth/agents.js";
import {
  capOfCaller,
  ownedUnfiledPage,
  privateUnfiledPage,
} from "../auth/authz.js";
import {
  insertSystemAsks,
  type SystemRow,
  systemRows,
} from "../db/system-asks.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { appOrigin } from "../http/errors.js";
import {
  type AccessDecision,
  assistantPrivateRecordPage,
  authorizePage,
  mintHostedAiJobCaller,
  reviewedAccess,
} from "../page-reads/index.js";
import { patch } from "../services/artifacts.js";
import { confirmFor } from "../services/passkeys.js";
import { deleteShare, putShare } from "../services/shares.js";
import {
  accessBinding,
  type accessPayload,
  payloadOf,
  systemCard,
} from "../services/system-ask-bindings.js";
import { type AccessName, accessInputs } from "./access-target.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { hostedAiAgentAttr } from "./identity.js";
import { callRegisteredTool } from "./mcp-handler.js";
import { unsafeReviewText } from "./record-delete.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

type Proposal = z.infer<typeof accessPayload>;
const denied: HostedAiToolOutcome = {
  ok: false,
  output: { error: "unavailable" },
};
const changed = { state: "changed" } as const;
export const verifyAccess = async (env: Env, user: Member) =>
  (await confirmFor(
    env,
    [user.id],
    [{ action: "command" }, { action: "share" }, { action: "delete" }],
  )) === "passkey";
export function accessAvailable(flags: RuntimeFlags) {
  return (
    flags["agents.hosted_ai"] &&
    flags["ai.tool_search"] &&
    flags["ai.guarded_authoring"] &&
    flags["ai.workspace_reads"] &&
    flags["asks.system"]
  );
}
// The review stays with the original private task when its target becomes public.
async function access(
  env: Env,
  owner: string,
  p: Pick<Proposal, "pageId" | "workspace" | "epoch" | "target">,
) {
  if (
    p.workspace !== new URL(appOrigin(env)).host ||
    unsafeReviewText(p.target.page.title) ||
    p.pageId === p.target.page.id
  )
    throw unavailable();
  const actor = await mintHostedAiJobCaller(env, owner);
  if (
    !actor ||
    !canConnect(actor.user) ||
    capOfCaller(actor.caller) !== null ||
    actor.sessionEpoch !== p.epoch
  )
    throw unavailable();
  const flags = await runtimeFlags(env, actor.user, undefined, {
    allowStale: false,
  });
  if (!accessAvailable(flags)) throw unavailable();
  const task = await authorizePage(env, actor.caller, p.pageId, "view");
  if (
    !privateUnfiledPage(actor.user, task) ||
    !(await assistantPrivateRecordPage(env, task))
  )
    throw unavailable();
  const proof = await authorizePage(
    env,
    actor.caller,
    p.target.page.id,
    "view",
  );
  if (!proof.personal || !ownedUnfiledPage(actor.user, proof))
    throw unavailable();
  return { ...actor, flags };
}
export async function canReviewAccess(env: Env, user: Member, p: Proposal) {
  return !!(await access(env, user.id, p).catch(() => null));
}

export async function proposeAccess(
  ctx: HostedAiToolContext,
  name: AccessName,
  raw: unknown,
): Promise<HostedAiToolOutcome> {
  const { env, user, artifactId: pageId } = ctx;
  if (
    !ctx.agent.hosted ||
    !pageId ||
    capOfCaller(ctx.caller) !== null ||
    !Object.hasOwn(accessInputs, name)
  )
    return denied;
  const input = accessInputs[name].safeParse(raw).data;
  if (!input || input.id === pageId) return denied;
  // Do not turn proposal success into a membership or existing-grant lookup.
  // Only the owner sees which member requests actually passed validation.
  const review = {
    ok: true,
    output: {
      status: "confirmation_required",
      message:
        "No access changed. Check your private Inbox for an eligible request. Do not claim a request was created.",
    },
  };
  try {
    const { fresh, flags } = await currentAuthor(ctx);
    if (!accessAvailable(flags)) return denied;
    const epoch = fresh.sessionEpoch;
    const target = await reviewedAccess(env, fresh.caller, epoch, name, input);
    if (!target) throw unavailable();
    const proposal = {
      pageId,
      epoch,
      workspace: new URL(appOrigin(env)).host,
      target,
    };
    const actor = await access(env, user.id, proposal);
    const row = accessBinding(user.id, {
      ...proposal,
      passkey: await verifyAccess(env, actor.user),
    });
    if (!(await insertSystemAsks(env, [row]).run()).meta.changes)
      throw unavailable();
    ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
    return review;
  } catch {
    // Includes duplicates and ineligible targets. A second operation on the
    // same page cannot be used to distinguish those outcomes either.
    return review;
  }
}

export async function executeApprovedAccess(
  env: Env,
  user: Member,
  row: SystemRow,
) {
  const p = payloadOf(row);
  if (p.source !== "access") return changed;
  const live = await access(env, user.id, p).catch(() => null);
  if (!live) return changed;
  const t = p.target,
    id = t.page.id;
  const args =
    t.operation === "set_visibility"
      ? { id, visibility: t.after }
      : t.operation === "unshare_artifact"
        ? { id, email: t.recipient.email }
        : { id, email: t.recipient.email, role: t.after };
  let claimed = false,
    attempted = false,
    completed = false;
  const { createServer } = await import("../mcp/server.js");
  const server = createServer({
    env,
    user: live.user,
    sessionEpoch: p.epoch,
    agent: hostedAiAgentAttr(),
    flags: { ...live.flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    assistantAccess: {
      async apply(name, raw) {
        const schema = accessInputs[t.operation];
        if (
          claimed ||
          name !== t.operation ||
          JSON.stringify(schema.parse(raw)) !==
            JSON.stringify(schema.parse(args))
        )
          throw unavailable();
        claimed = true;
        const actor = await access(env, user.id, p);
        if (!p.passkey && (await verifyAccess(env, actor.user)))
          throw unavailable();
        const stored = (await systemRows(env, user.id, [row.id])).get(row.id);
        if (
          stored?.status !== "committed" ||
          stored.payloadJson !== row.payloadJson ||
          stored.resultJson !== row.resultJson
        )
          throw unavailable();
        const card = systemCard(stored, user);
        if (
          card.accessReview?.state !== "applying" ||
          !card.ask.answer?.yes ||
          card.ask.answer.optionId !== "approve_once"
        )
          throw unavailable();
        const decision: AccessDecision = {
          id: row.id,
          payloadJson: row.payloadJson,
          onDispatch(uncertain) {
            attempted = uncertain;
          },
        };
        if (t.operation === "set_visibility")
          await patch(
            env,
            actor.user,
            id,
            { visibility: t.after },
            undefined,
            decision,
          );
        else if (t.operation === "unshare_artifact")
          await deleteShare(
            env,
            actor.user,
            id,
            t.recipient.email,
            undefined,
            decision,
          );
        else
          await putShare(
            env,
            actor.user,
            id,
            { email: t.recipient.email, role: t.after },
            undefined,
            decision,
          );
        completed = true;
      },
    },
  });
  await callRegisteredTool(server, t.operation, args);
  return completed
    ? { state: "completed" }
    : attempted
      ? { state: "unknown" }
      : changed;
}
