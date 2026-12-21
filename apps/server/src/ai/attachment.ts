import {
  ANALYTICS_MCP_TRACKING_FLAG,
  ARTIFACT_ATTACHMENTS_FLAG,
  AttachArtifactToolInputSchema,
  DetachArtifactToolInputSchema,
  type Member,
  type RuntimeFlags,
} from "@oa/shared";
import type { z } from "zod";
import { canConnect } from "../auth/agents.js";
import { capOfCaller } from "../auth/authz.js";
import {
  insertSystemAsks,
  type SystemRow,
  systemRows,
} from "../db/system-asks.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { appOrigin } from "../http/errors.js";
import {
  applyReviewedAttachment,
  authorizePage,
  mintHostedAiJobCaller,
  reviewedAttachment,
} from "../page-reads/index.js";
import {
  attachmentBinding,
  type attachmentPayload,
  payloadOf,
  systemCard,
} from "../services/system-ask-bindings.js";
import { attachmentTarget } from "./attachment-target.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { hostedAiAgentAttr } from "./identity.js";
import { callRegisteredTool } from "./mcp-handler.js";
import { unsafeReviewText } from "./record-delete.js";
import { restoreAvailable, verifyRestore } from "./restore.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

type Proposal = z.infer<typeof attachmentPayload>;
type Tool = "attach_artifact" | "detach_artifact";
const denied: HostedAiToolOutcome = {
  ok: false,
  output: { error: "unavailable" },
};
const changed = { state: "changed" } as const;
export const attachmentAvailable = (flags: RuntimeFlags) =>
  restoreAvailable(flags) && flags[ARTIFACT_ATTACHMENTS_FLAG];
// A hosted owner can explicitly clear a label. Omission on an existing
// link remains a no-op, as on interactive MCP.
export const attachInput = AttachArtifactToolInputSchema.extend({
  label: AttachArtifactToolInputSchema.shape.label.nullable(),
});

async function access(
  env: Env,
  owner: string,
  epoch: number,
  pid: string,
  cid: string,
) {
  const live = await mintHostedAiJobCaller(env, owner);
  if (
    !live ||
    !canConnect(live.user) ||
    live.sessionEpoch !== epoch ||
    capOfCaller(live.caller) !== null
  )
    throw unavailable();
  const flags = await runtimeFlags(env, live.user, undefined, {
    allowStale: false,
  });
  if (!attachmentAvailable(flags)) throw unavailable();
  const parent = await authorizePage(env, live.caller, pid, "publish");
  const child = await authorizePage(env, live.caller, cid, "view");
  const read = await reviewedAttachment(env, parent, child);
  if (!read) throw unavailable();
  return { live, flags, parent, child, read };
}
export async function canReviewAttachment(env: Env, user: Member, p: Proposal) {
  try {
    if (p.workspace !== new URL(appOrigin(env)).host) return false;
    await access(env, user.id, p.epoch, p.pageId, p.target.child.id);
    return true;
  } catch {
    return false;
  }
}

function safe(t: Proposal["target"]) {
  return ![t.parent.title, t.child.title, t.before?.label, t.after?.label].some(
    (v) => v != null && unsafeReviewText(v),
  );
}

export async function proposeAttachment(
  ctx: HostedAiToolContext,
  name: Tool,
  raw: unknown,
): Promise<HostedAiToolOutcome> {
  try {
    const { env, user } = ctx;
    const { fresh } = await currentAuthor(ctx);
    const input =
      name === "attach_artifact"
        ? attachInput.parse(raw)
        : DetachArtifactToolInputSchema.parse(raw);
    const { parentId, artifactId } = input;
    if (
      !ctx.agent.hosted ||
      parentId !== ctx.artifactId ||
      capOfCaller(ctx.caller) !== null
    )
      return denied;
    const epoch = fresh.sessionEpoch;
    const { live, read } = await access(
      env,
      user.id,
      epoch,
      parentId,
      artifactId,
    );
    const label = "label" in input ? input.label : undefined;
    if (name === "attach_artifact" && read.before && label === undefined)
      return denied;
    const target = attachmentTarget.parse({
      ...read,
      after: name === "detach_artifact" ? null : { label: label ?? null },
    });
    if (!safe(target)) return denied;
    const row = attachmentBinding(user.id, {
      pageId: parentId,
      workspace: new URL(appOrigin(env)).host,
      target,
      epoch,
      passkey: await verifyRestore(env, live.user),
    });
    if (!(await insertSystemAsks(env, [row]).run()).meta.changes) return denied;
    ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
    return {
      ok: true,
      output: {
        status: "confirmation_required",
        message:
          "Review the link change in your private Inbox. No link has changed.",
      },
    };
  } catch {
    return denied;
  }
}

export async function executeApprovedAttachment(
  env: Env,
  user: Member,
  row: SystemRow,
) {
  const p = payloadOf(row);
  if (
    p.source !== "attachment" ||
    p.workspace !== new URL(appOrigin(env)).host ||
    !safe(p.target)
  )
    return changed;
  const { pageId: parentId, epoch, target } = p;
  const artifactId = target.child.id;
  const get = () => access(env, user.id, epoch, parentId, artifactId);
  const current = await get().catch(() => null);
  if (!current) return changed;
  const name = target.after ? "attach_artifact" : "detach_artifact";
  // All effects, including clearing a label, use the stored after-state.
  // The existing MCP handler never receives a model-supplied approval.
  const label = target.after?.label ?? undefined;
  let claimed = false,
    committed = false,
    attempted = false;
  const { createServer } = await import("../mcp/server.js");
  const server = createServer({
    env,
    user: current.live.user,
    sessionEpoch: epoch,
    agent: hostedAiAgentAttr(),
    flags: { ...current.flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    assistantAttachment: {
      async apply(tool, parent, child, input) {
        if (
          claimed ||
          tool !== name ||
          parent !== parentId ||
          child !== artifactId ||
          label !== input
        )
          throw unavailable();
        claimed = true;
        const fresh = await get();
        if (!p.passkey && (await verifyRestore(env, fresh.live.user)))
          throw unavailable();
        const stored = (await systemRows(env, user.id, [row.id])).get(row.id);
        if (
          !stored ||
          stored.payloadJson !== row.payloadJson ||
          stored.status !== "committed" ||
          stored.resultJson !== row.resultJson ||
          !stored.decidedAt
        )
          throw unavailable();
        const card = systemCard(stored, user);
        if (
          card.attachmentReview?.state !== "applying" ||
          card.ask.answer?.optionId !== "approve_once" ||
          !card.ask.answer.yes
        )
          throw unavailable();
        attempted = true;
        committed = await applyReviewedAttachment(
          env,
          fresh.parent,
          fresh.child,
          row.id,
          row.payloadJson,
        );
        attempted = false;
        if (!committed) throw unavailable();
      },
    },
  });
  await callRegisteredTool(server, name, {
    parentId,
    artifactId,
    ...(label === undefined ? {} : { label }),
  });
  return committed
    ? { state: "completed" }
    : attempted
      ? { state: "unknown" }
      : changed;
}
