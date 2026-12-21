import {
  ANALYTICS_MCP_TRACKING_FLAG,
  IdInputSchema,
  type Member,
  type RuntimeFlags,
} from "@oa/shared";
import type { z } from "zod";
import { canConnect } from "../auth/agents.js";
import { capOfCaller, privateUnfiledPage } from "../auth/authz.js";
import {
  insertSystemAsks,
  type SystemRow,
  systemRows,
} from "../db/system-asks.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { appOrigin } from "../http/errors.js";
import {
  assistantPrivateRecordPage,
  authorizePage,
  folderLevel,
  mintHostedAiJobCaller,
  restoreFolder,
  reviewedTrashTarget,
  type TrashDecision,
  trashFolder,
} from "../page-reads/index.js";
import { softDelete, undelete } from "../services/artifacts.js";
import {
  payloadOf,
  purgeTime,
  systemCard,
  trashBinding,
  type trashPayload,
} from "../services/system-ask-bindings.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { hostedAiAgentAttr } from "./identity.js";
import { callRegisteredTool } from "./mcp-handler.js";
import { unsafeReviewText } from "./record-delete.js";
import { verifyRestore } from "./restore.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";
import type { TrashOperation } from "./trash-target.js";

type Proposal = z.infer<typeof trashPayload>;
const denied: HostedAiToolOutcome = {
  ok: false,
  output: { error: "unavailable" },
};
const changed = { state: "changed" } as const;
export function trashAvailable(flags: RuntimeFlags, folder: boolean) {
  return (
    flags["agents.hosted_ai"] &&
    flags["ai.tool_search"] &&
    flags["ai.guarded_authoring"] &&
    flags["ai.workspace_reads"] &&
    flags["asks.system"] &&
    (!folder || flags["folders.enabled"])
  );
}

// The original task page stays live even when the reviewed item moves to Trash.
// Receipts require live ownership. A changed revision can still be explained,
// but only the exact reviewed revision can be moved.
async function access(
  env: Env,
  owner: string,
  p: Pick<Proposal, "pageId" | "workspace" | "target" | "epoch">,
) {
  if (
    p.workspace !== new URL(appOrigin(env)).host ||
    unsafeReviewText(p.target.title) ||
    p.pageId === p.target.id
  )
    throw unavailable();
  const actor = await mintHostedAiJobCaller(env, owner);
  if (
    !actor ||
    !canConnect(actor.user) ||
    capOfCaller(actor.caller) ||
    actor.sessionEpoch !== p.epoch
  )
    throw unavailable();
  const flags = await runtimeFlags(env, actor.user, undefined, {
    allowStale: false,
  });
  if (!trashAvailable(flags, p.target.kind === "folder")) throw unavailable();
  const task = await authorizePage(env, actor.caller, p.pageId, "view");
  if (
    task.artifact.archived !== 0 ||
    task.artifact.folderId !== null ||
    !(await assistantPrivateRecordPage(env, task))
  )
    throw unavailable();
  if (p.target.kind === "page") {
    const proof = await authorizePage(
      env,
      actor.caller,
      p.target.id,
      "undelete",
      { allowDeleted: true },
    );
    if (!privateUnfiledPage(actor.user, proof)) throw unavailable();
  } else {
    const own = await folderLevel(env, actor.caller, p.target.id, {
      allowDeleted: true,
    });
    if (
      !own?.personal ||
      own.folder.spaceId !== owner ||
      own.folder.kind !== "normal" ||
      own.folder.parentId !== null
    )
      throw unavailable();
  }
  return { ...actor, flags };
}
export async function canReviewTrash(env: Env, user: Member, p: Proposal) {
  return !!(await access(env, user.id, p).catch(() => null));
}

export async function proposeTrash(
  ctx: HostedAiToolContext,
  name: TrashOperation,
  raw: unknown,
): Promise<HostedAiToolOutcome> {
  try {
    const { env, user, artifactId: pageId } = ctx;
    if (!ctx.agent.hosted || !pageId || capOfCaller(ctx.caller) !== null)
      return denied;
    const { id } = IdInputSchema.strict().parse(raw);
    if (id === pageId) return denied;
    const { fresh } = await currentAuthor(ctx);
    const epoch = fresh.sessionEpoch;
    const target = await reviewedTrashTarget(env, user.id, epoch, name, id);
    if (!target) return denied;
    const proposal = {
      pageId,
      epoch,
      workspace: new URL(appOrigin(env)).host,
      target,
    };
    const actor = await access(env, user.id, proposal);
    const row = trashBinding(user.id, {
      ...proposal,
      passkey: await verifyRestore(env, actor.user),
    });
    if (!(await insertSystemAsks(env, [row]).run()).meta.changes) return denied;
    ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
    return {
      ok: true,
      output: {
        status: "confirmation_required",
        message: "Review the change in your private Inbox. Nothing has moved.",
      },
    };
  } catch {
    return denied;
  }
}

export async function executeApprovedTrash(
  env: Env,
  user: Member,
  row: SystemRow,
) {
  const p = payloadOf(row);
  if (p.source !== "trash") return changed;
  const live = await access(env, user.id, p).catch(() => null);
  if (!live) return changed;
  const { operation, id, deletedAt } = p.target;
  let claimed = false,
    attempted = false,
    completed = false;
  let purgeAt =
    deletedAt === null
      ? undefined
      : new Date(purgeTime(deletedAt)).toISOString();
  const { createServer } = await import("../mcp/server.js");
  const server = createServer({
    env,
    user: live.user,
    sessionEpoch: p.epoch,
    agent: hostedAiAgentAttr(),
    flags: { ...live.flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    assistantTrash: {
      async apply(name, targetId) {
        if (claimed || name !== operation || targetId !== id)
          throw unavailable();
        claimed = true;
        const actor = await access(env, user.id, p);
        if (!p.passkey && (await verifyRestore(env, actor.user)))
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
          card.trashReview?.state !== "applying" ||
          !card.ask.answer?.yes ||
          card.ask.answer.optionId !== "approve_once"
        )
          throw unavailable();
        const decision: TrashDecision = {
          id: row.id,
          payloadJson: row.payloadJson,
          onDispatch() {
            attempted = true;
          },
          onTrash(at) {
            purgeAt = new Date(purgeTime(at)).toISOString();
          },
        };
        switch (operation) {
          case "delete_artifact":
            await softDelete(env, actor.user, id, undefined, { decision });
            break;
          case "undelete_artifact":
            await undelete(env, actor.user, id, undefined, decision);
            break;
          case "trash_folder":
            await trashFolder(env, actor.user, id, undefined, decision);
            break;
          case "restore_folder":
            await restoreFolder(env, actor.user, id, undefined, decision);
            break;
        }
        completed = true;
      },
    },
  });
  await callRegisteredTool(server, operation, { id }, (code) => {
    if (code === "preview_stale") attempted = false;
  });
  return completed && purgeAt
    ? { state: "completed", purgeAt }
    : attempted
      ? { state: "unknown" }
      : changed;
}
