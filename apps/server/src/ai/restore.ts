import {
  AI_GUARDED_AUTHORING_FLAG,
  AI_TOOL_SEARCH_FLAG,
  AI_WORKSPACE_READS_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  DesignCommitSchema,
  HOSTED_AI_FLAG,
  type Member,
  PublishResultSchema,
  RestoreVersionInputSchema,
  type RuntimeFlags,
  SYSTEM_ASKS_FLAG,
} from "@oa/shared";
import type { z } from "zod";
import { capOfCaller } from "../auth/authz.js";
import { insertSystemAsks, type SystemRow } from "../db/system-asks.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { appOrigin } from "../http/errors.js";
import {
  assistantRestoreTarget,
  authorizePage,
  mintHostedAiJobCaller,
} from "../page-reads/index.js";
import { getSummary, listVersions } from "../services/artifacts.js";
import { confirmFor } from "../services/passkeys.js";
import {
  payloadOf,
  restoreBinding,
  type restorePayload,
  systemCard,
  undoBinding,
  type undoPayload,
} from "../services/system-ask-bindings.js";
import { sha256Hex } from "../util/crypto.js";
import { currentAuthor } from "./author-access.js";
import { previewLabelUndo, undoInput } from "./design-undo.js";
import { hostedAiAgentAttr } from "./identity.js";
import { callRegisteredTool } from "./mcp-handler.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

type Proposal = z.infer<typeof restorePayload> | z.infer<typeof undoPayload>;
type Actor = NonNullable<Awaited<ReturnType<typeof mintHostedAiJobCaller>>>;
export function restoreAvailable(
  flags: RuntimeFlags,
  source: Proposal["source"] = "restore",
) {
  return (
    flags[HOSTED_AI_FLAG] &&
    flags[AI_TOOL_SEARCH_FLAG] &&
    flags[AI_GUARDED_AUTHORING_FLAG] &&
    flags[AI_WORKSPACE_READS_FLAG] &&
    flags[SYSTEM_ASKS_FLAG] &&
    (source !== "undo" || flags["design.enabled"])
  );
}
export const verifyRestore = async (env: Env, user: Member) =>
  (await confirmFor(
    env,
    [user.id],
    [{ action: "command" }, { action: "delete" }],
  )) === "passkey";

const denied: HostedAiToolOutcome = {
  ok: false,
  output: { error: "unavailable" },
};
const changed = { state: "changed" } as const;

async function target(
  env: Env,
  actor: Actor,
  id: string,
  source: Proposal["source"],
) {
  if (capOfCaller(actor.caller) !== null) return;
  const proof = await authorizePage(
    env,
    actor.caller,
    id,
    source === "undo" ? "publish" : "restore",
  );
  if (
    !assistantRestoreTarget(proof) ||
    (await getSummary(env, actor.caller, id)).shareCount !== 0
  )
    return;
  return proof.artifact;
}

// A changed head can still show a stale receipt. Lost access hides even
// cached results, including the page title and source revision.
export async function canReviewRestore(env: Env, user: Member, p: Proposal) {
  try {
    const live = await mintHostedAiJobCaller(env, user.id);
    if (
      !live ||
      live.sessionEpoch !== p.epoch ||
      p.workspace !== new URL(appOrigin(env)).host ||
      !restoreAvailable(
        await runtimeFlags(env, live.user, undefined, { allowStale: false }),
        p.source,
      )
    )
      return false;
    return !!(await target(env, live, p.pageId, p.source));
  } catch {
    return false;
  }
}

// The model can request a private review. Only an interactive owner can approve.
export const proposeRestore = (
  ctx: HostedAiToolContext,
  raw: Record<string, unknown>,
) => proposeRevision(ctx, raw, "restore");
export const proposeDesignUndo = (
  ctx: HostedAiToolContext,
  raw: Record<string, unknown>,
) => proposeRevision(ctx, raw, "undo");
async function proposeRevision(
  ctx: HostedAiToolContext,
  raw: Record<string, unknown>,
  source: Proposal["source"],
): Promise<HostedAiToolOutcome> {
  try {
    const { fresh, flags } = await currentAuthor(ctx);
    if (
      !restoreAvailable(flags, source) ||
      !ctx.agent.hosted ||
      capOfCaller(ctx.caller) !== null
    )
      return denied;
    const undo = source === "undo" ? undoInput.parse(raw) : null;
    const input = undo ?? RestoreVersionInputSchema.parse(raw);
    const { id, version } = input;
    if (id !== ctx.artifactId) return denied;
    const page = await target(ctx.env, fresh, id, source);
    if (
      !page ||
      version > page.currentVersion ||
      /[\p{Cc}\p{Cf}]|https?:\/\/|(?:Bearer\s+|-----BEGIN |[a-z0-9_-]{40,})/iu.test(
        page.title,
      )
    )
      return denied;
    const common = {
      pageId: id,
      title: page.title,
      workspace: new URL(appOrigin(ctx.env)).host,
      currentVersion: page.currentVersion,
      descriptionHash: await sha256Hex(JSON.stringify(page.description)),
      epoch: fresh.sessionEpoch,
      passkey: await verifyRestore(ctx.env, fresh.user),
    };
    let row: SystemRow;
    if (undo) {
      const review = await previewLabelUndo(ctx.env, fresh.caller, undo);
      if (review.currentVersion !== common.currentVersion) return denied;
      row = undoBinding(fresh.user.id, {
        ...common,
        ...review,
        requestId: undo.requestId,
      });
    } else {
      if (version >= page.currentVersion) return denied;
      const [prior] = await listVersions(
        ctx.env,
        fresh.caller,
        id,
        version + 1,
      );
      if (!prior || prior.version !== version || prior.format !== page.format)
        return denied;
      row = restoreBinding(fresh.user.id, {
        ...common,
        sourceVersion: version,
        sourceAt: prior.createdAt,
      });
    }
    const saved = await insertSystemAsks(ctx.env, [row]).run();
    if (!saved.meta.changes) return denied;
    ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
    return {
      ok: true,
      output: {
        status: "confirmation_required",
        message:
          source === "undo"
            ? "Review the label changes in your private Inbox. No changes were made."
            : "Review the proposed restore in your private Inbox. No version was published.",
      },
    };
  } catch {
    return denied;
  }
}

export async function executeApprovedRestore(
  env: Env,
  user: Member,
  row: SystemRow,
) {
  const p = payloadOf(row);
  const card = systemCard(row, user);
  if (
    (p.source !== "restore" && p.source !== "undo") ||
    !card.ask.answer?.yes ||
    card.ask.answer.optionId !== "approve_once" ||
    (card.restoreReview ?? card.undoReview)?.state !== "applying" ||
    !(await canReviewRestore(env, user, p))
  )
    return changed;
  const live = await mintHostedAiJobCaller(env, user.id);
  if (
    !live ||
    live.sessionEpoch !== p.epoch ||
    capOfCaller(live.caller) !== null ||
    (!p.passkey && (await verifyRestore(env, live.user)))
  )
    return changed;
  const flags = await runtimeFlags(env, live.user, undefined, {
    allowStale: false,
  });
  if (!restoreAvailable(flags, p.source)) return changed;
  const { createServer } = await import("../mcp/server.js");
  const server = createServer({
    env,
    user: live.user,
    sessionEpoch: p.epoch,
    agent: hostedAiAgentAttr(),
    flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    ...(p.source === "undo"
      ? { assistantUndoId: row.id }
      : { assistantRestoreId: row.id }),
  });
  let stale = false;
  const result = await callRegisteredTool(
    server,
    p.source === "undo" ? "design_undo" : "restore_version",
    p.source === "undo"
      ? { id: p.pageId, version: p.changeVersion, requestId: p.requestId }
      : { id: p.pageId, version: p.sourceVersion },
    (code) => {
      stale = ["not_found", "version_conflict", "forbidden"].includes(code);
    },
  );
  if (stale) return changed;
  const receipt = (
    p.source === "undo" ? DesignCommitSchema : PublishResultSchema
  ).safeParse(result?.structuredContent).data;
  return receipt?.id === p.pageId &&
    typeof receipt.version === "number" &&
    receipt.version === p.currentVersion + 1
    ? { state: "completed", version: receipt.version }
    : { state: "unknown" };
}
