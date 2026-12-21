import {
  ANALYTICS_MCP_TRACKING_FLAG,
  type Member,
  RemoveAskSlotInputSchema,
  WithdrawAskInputSchema,
} from "@oa/shared";
import type { z } from "zod";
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
  assistantPrivateRecordPage,
  authorizePage,
  mintHostedAiJobCaller,
  reviewedAskTarget,
  reviewedPlacementGuard,
} from "../page-reads/index.js";
import {
  askChangeBinding,
  type askChangePayload,
  payloadOf,
  systemCard,
} from "../services/system-ask-bindings.js";
import { sha256Hex } from "../util/crypto.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { hostedAiAgentAttr } from "./identity.js";
import { callRegisteredTool } from "./mcp-handler.js";
import { unsafeReviewText } from "./record-delete.js";
import { restoreAvailable, verifyRestore } from "./restore.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

type Proposal = z.infer<typeof askChangePayload>;
type Operation = Proposal["target"]["operation"];
const denied: HostedAiToolOutcome = {
  ok: false,
  output: { error: "unavailable" },
};
const changed = { state: "changed" } as const;

async function access(
  env: Env,
  owner: string,
  id: string,
  epoch: number,
  op: Operation,
) {
  const live = await mintHostedAiJobCaller(env, owner);
  if (!live || live.sessionEpoch !== epoch || capOfCaller(live.caller) !== null)
    throw unavailable();
  const flags = await runtimeFlags(env, live.user, undefined, {
    allowStale: false,
  });
  if (!restoreAvailable(flags)) throw unavailable();
  if (op.name === "remove_ask_slot")
    await authorizePage(env, live.caller, id, "publish");
  const proof = await authorizePage(env, live.caller, id, "comments.write");
  const page = proof.artifact;
  if (
    !page.comments ||
    page.archived !== 0 ||
    page.folderId !== null ||
    !(await assistantPrivateRecordPage(env, proof))
  )
    throw unavailable();
  return { live, flags, proof, page };
}
export async function canReviewAskChange(env: Env, user: Member, p: Proposal) {
  try {
    if (p.workspace !== new URL(appOrigin(env)).host) return false;
    await access(env, user.id, p.pageId, p.epoch, p.target.operation);
    return true;
  } catch {
    return false;
  }
}

// No caller-supplied question, destination page or replacement is accepted.
export const withdrawInput = WithdrawAskInputSchema.omit({
  replacedBy: true,
  verbose: true,
}).strict();
export const removeSlotInput = RemoveAskSlotInputSchema.strict();
export async function proposeAskChange(
  ctx: HostedAiToolContext,
  name: Operation["name"],
  raw: unknown,
): Promise<HostedAiToolOutcome> {
  try {
    const { env, user } = ctx;
    const { fresh } = await currentAuthor(ctx);
    const epoch = fresh.sessionEpoch;
    const input =
      name === "withdraw_ask"
        ? withdrawInput.parse(raw)
        : removeSlotInput.parse(raw);
    const { id } = input;
    if (
      !ctx.agent.hosted ||
      id !== ctx.artifactId ||
      capOfCaller(ctx.caller) !== null
    )
      return denied;
    const operation: Operation =
      "key" in input
        ? { name: "remove_ask_slot", key: input.key }
        : { name: "withdraw_ask" };
    const { proof } = await access(env, user.id, id, epoch, operation);
    const read = await reviewedAskTarget(
      env,
      proof,
      operation,
      "threadId" in input ? input : undefined,
    );
    if (!read || unsafeReviewText(read.target.question)) return denied;
    const { page, live } = await access(env, user.id, id, epoch, operation);
    if (
      page.currentVersion !== proof.artifact.currentVersion ||
      unsafeReviewText(page.title)
    )
      return denied;
    const row = askChangeBinding(user.id, {
      pageId: id,
      title: page.title,
      currentVersion: page.currentVersion,
      workspace: new URL(appOrigin(env)).host,
      descriptionHash: await sha256Hex(JSON.stringify(page.description)),
      epoch,
      passkey: await verifyRestore(env, live.user),
      postedAt: read.postedAt,
      placementHash: read.placementHash,
      target: read.target,
    });
    if (
      !(Date.parse(read.postedAt) < row.createdAt) ||
      !(await insertSystemAsks(env, [row]).run()).meta.changes
    )
      return denied;
    ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
    return {
      ok: true,
      output: {
        status: "confirmation_required",
        message:
          "Review the change in your private Inbox. The original Ask is unchanged.",
      },
    };
  } catch {
    return denied;
  }
}

export async function executeApprovedAskChange(
  env: Env,
  user: Member,
  row: SystemRow,
) {
  const p = payloadOf(row);
  if (p.source !== "ask_change") return changed;
  const {
    pageId: id,
    target: { operation, question, threadId, commentId },
  } = p;
  const current = await access(env, user.id, id, p.epoch, operation).catch(
    () => null,
  );
  if (!current) return changed;
  let claimed = false,
    committed = false,
    stale = false;
  async function claim() {
    if (
      claimed ||
      p.source !== "ask_change" ||
      p.workspace !== new URL(appOrigin(env)).host
    )
      throw unavailable();
    claimed = true;
    const { proof } = await access(env, user.id, id, p.epoch, operation);
    const read = await reviewedAskTarget(env, proof, operation, {
      threadId,
      commentId,
    });
    if (
      !read ||
      read.target.question !== question ||
      read.target.threadId !== threadId ||
      read.target.commentId !== commentId ||
      read.postedAt !== p.postedAt ||
      read.placementHash !== p.placementHash
    )
      throw unavailable();
    const fresh = await access(env, user.id, id, p.epoch, operation);
    if (
      fresh.page.currentVersion !== p.currentVersion ||
      fresh.page.title !== p.title ||
      (await sha256Hex(JSON.stringify(fresh.page.description))) !==
        p.descriptionHash ||
      (!p.passkey && (await verifyRestore(env, fresh.live.user)))
    )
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
    const expiresAt = Math.min(stored.expiresAt, stored.decidedAt + 120000);
    if (
      expiresAt <= Date.now() ||
      card.askReview?.state !== "applying" ||
      card.ask.answer?.optionId !== "approve_once" ||
      !card.ask.answer.yes
    )
      throw unavailable();
    return {
      read,
      proof: fresh.proof,
      reviewedAt: stored.createdAt,
      expiresAt,
    };
  }
  const { createServer } = await import("../mcp/server.js");
  const server = createServer({
    env,
    user: current.live.user,
    sessionEpoch: p.epoch,
    agent: hostedAiAgentAttr(),
    flags: { ...current.flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    assistantAskChange: {
      async withdrawal(page, thread, comment) {
        if (
          operation.name !== "withdraw_ask" ||
          id !== page ||
          threadId !== thread ||
          commentId !== comment
        )
          throw unavailable();
        const { reviewedAt, expiresAt, proof } = await claim();
        return {
          proof,
          question,
          createdAt: p.postedAt,
          reviewedAt,
          expiresAt,
        };
      },
      async placement(page, key) {
        if (
          operation.name !== "remove_ask_slot" ||
          id !== page ||
          operation.key !== key
        )
          throw unavailable();
        const { read, proof } = await claim();
        if (!read.placement) throw unavailable();
        return reviewedPlacementGuard(env, proof, row, read.placement, p.epoch);
      },
      committed() {
        committed = true;
      },
    },
  });
  await callRegisteredTool(
    server,
    operation.name,
    operation.name === "withdraw_ask"
      ? { id, threadId, commentId }
      : { id, key: operation.key },
    (code) => {
      stale = [
        "not_found",
        "conflict",
        "withdrawn",
        "already_answered",
        "forbidden",
        "comments_off",
      ].includes(code);
    },
  );
  if (committed) return { state: "completed" };
  return stale ? changed : { state: "unknown" };
}
