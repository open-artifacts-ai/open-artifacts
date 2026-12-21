import { ANALYTICS_MCP_TRACKING_FLAG, type Member } from "@oa/shared";
import type { z } from "zod";
import { capOfCaller } from "../auth/authz.js";
import {
  insertSystemAsks,
  type SystemRow,
  systemRows,
} from "../db/system-asks.js";
import type { Env } from "../env.js";
import { createAgentSignatureRequest } from "../esigning/confirm.js";
import { withdrawSignatureRequest } from "../esigning/service.js";

import { appOrigin } from "../http/errors.js";
import { signatureCommitGuard } from "../page-reads/index.js";
import {
  payloadOf,
  signatureBinding,
  type signaturePayload,
  systemCard,
} from "../services/system-ask-bindings.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { hostedAiAgentAttr } from "./identity.js";
import { callRegisteredTool } from "./mcp-handler.js";
import { unsafeReviewText } from "./record-delete.js";
import { verifyRestore } from "./restore.js";
import { signatureAccess, signaturePreview } from "./signature-preview.js";
import type { SignatureTarget } from "./signature-target.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

type Proposal = z.infer<typeof signaturePayload>;
const denied: HostedAiToolOutcome = {
  ok: false,
  output: { error: "unavailable" },
};
const changed = { state: "changed" } as const;
function safe(t: SignatureTarget) {
  return ![
    t.title,
    t.page.title,
    t.message?.replace(/\r?\n/g, " "),
    ...t.parties.flatMap((p) => [p.name, p.email, p.role, p.org]),
  ].some((v) => v != null && unsafeReviewText(v));
}
export async function canReviewSignature(env: Env, user: Member, p: Proposal) {
  if (!safe(p.target) || p.workspace !== new URL(appOrigin(env)).host)
    return false;
  return !!(await signatureAccess(
    env,
    { owner: user.id, pageId: p.pageId, epoch: p.epoch },
    p.target.operation.name,
  ).catch(() => null));
}

export async function proposeSignature(
  ctx: HostedAiToolContext,
  name: SignatureTarget["operation"]["name"],
  raw: unknown,
): Promise<HostedAiToolOutcome> {
  try {
    const { env, user, artifactId: pageId } = ctx;
    if (!ctx.agent.hosted || !pageId || capOfCaller(ctx.caller) !== null)
      return denied;
    const { fresh } = await currentAuthor(ctx);
    const epoch = fresh.sessionEpoch;
    const target = await signaturePreview(
      env,
      { owner: user.id, pageId, epoch },
      name,
      raw,
    );
    if (!target || !safe(target)) return denied;
    const row = signatureBinding(user.id, {
      pageId,
      target,
      workspace: new URL(appOrigin(env)).host,
      epoch,
      passkey: await verifyRestore(env, fresh.user),
    });
    if (!(await insertSystemAsks(env, [row]).run()).meta.changes) return denied;
    ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
    return {
      ok: true,
      output: {
        status: "confirmation_required",
        message:
          "Review the signature request in your private Inbox. No change was made or invitation sent.",
      },
    };
  } catch {
    return denied;
  }
}
export async function executeApprovedSignature(
  env: Env,
  user: Member,
  row: SystemRow,
) {
  const p = payloadOf(row);
  if (p.source !== "signature" || !(await canReviewSignature(env, user, p)))
    return changed;
  const { pageId: id, epoch, target } = p;
  const { operation, page, parties, title, message } = target;
  const { name } = operation;
  const scope = { owner: user.id, pageId: id, epoch };
  const requestId =
    operation.name === "withdraw_signature_request"
      ? operation.requestId
      : undefined;
  const input =
    operation.name === "withdraw_signature_request"
      ? { id, requestId }
      : {
          id,
          version: page.version,
          ...(title ? { title } : {}),
          message,
          ...(operation.inferred ? {} : { parties }),
        };
  // Only the interactive owner path can enter this callback. It accepts a
  // persisted, already consumed one-use decision, never model arguments.
  const active = async () => {
    const actor = await signatureAccess(env, scope, name);
    if (
      !actor ||
      actor.title !== page.title ||
      actor.version !== page.version ||
      (!p.passkey && (await verifyRestore(env, actor.user)))
    )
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
      card.signatureReview?.state !== "applying" ||
      card.ask.answer?.optionId !== "approve_once" ||
      !card.ask.answer.yes
    )
      throw unavailable();
    return actor;
  };
  const live = await active().catch(() => null);
  if (!live) return changed;
  let claimed = false,
    attempted = false,
    committed = false;
  const { createServer } = await import("../mcp/server.js");
  const server = createServer({
    env,
    user: live.user,
    sessionEpoch: epoch,
    agent: hostedAiAgentAttr(),
    flags: {
      ...live.flags,
      [ANALYTICS_MCP_TRACKING_FLAG]: false,
    },
    assistantSignature: {
      async apply(tool, pageId, request) {
        if (claimed || tool !== name || pageId !== id || request !== requestId)
          throw unavailable();
        claimed = true;
        const check = await signaturePreview(env, scope, name, input);
        if (!check || JSON.stringify(check) !== JSON.stringify(target))
          throw unavailable();
        const actor = await active();
        const guard = signatureCommitGuard(
          env,
          actor.publish,
          epoch,
          row.id,
          row.payloadJson,
          operation.name === "request_signatures",
        );
        const contentHash = page.contentHash;
        // Before dispatch and after a confirmed zero-write refusal, the
        // proposal is stale. A lost response after dispatch remains unknown.
        const onDispatch = (uncertain: boolean) => {
          attempted = uncertain;
        };
        if (operation.name === "request_signatures") {
          await createAgentSignatureRequest(
            env,
            actor.user,
            id,
            {
              version: page.version,
              title: title ?? undefined,
              message,
              parties,
            },
            hostedAiAgentAttr(),
            actor.caller,
            {
              guard,
              onDispatch,
              contentHash,
              requestId: p.requestId,
              async beforePost() {
                await active();
              },
            },
          );
        } else {
          await withdrawSignatureRequest(
            env,
            actor.user,
            id,
            operation.requestId,
            {
              guard,
              onDispatch,
              contentHash,
              requestId: operation.requestId,
              snapshot: operation.snapshot,
            },
          );
        }
        committed = true;
      },
    },
  });
  await callRegisteredTool(server, name, input);
  return committed
    ? { state: "completed" }
    : attempted
      ? { state: "unknown" }
      : changed;
}
