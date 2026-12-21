import {
  ANALYTICS_MCP_TRACKING_FLAG,
  ArtifactDataDeleteInputSchema,
  type Member,
  RecordRemovalSchema,
} from "@oa/shared";
import { z } from "zod";
import { capOfCaller } from "../auth/authz.js";
import { capsOf, dataWriteCreates } from "../auth/policy.js";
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
} from "../page-reads/index.js";
import {
  payloadOf,
  recordBinding,
  type recordPayload,
  systemCard,
} from "../services/system-ask-bindings.js";
import { sha256Hex } from "../util/crypto.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { consumeRecord } from "./data-authoring.js";
import { hostedAiAgentAttr } from "./identity.js";
import { callRegisteredTool } from "./mcp-handler.js";
import { restoreAvailable, verifyRestore } from "./restore.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

type Proposal = z.infer<typeof recordPayload>;
export const deleteInput = ArtifactDataDeleteInputSchema.omit({
  activity: true,
}).extend({
  expectedVersion: z.int().min(1),
  expectedUpdatedAt: z.iso.datetime({ precision: 3 }),
});

const denied: HostedAiToolOutcome = {
  ok: false,
  output: { error: "unavailable" },
};
const changed = { state: "changed" } as const;
export const unsafeReviewText = (s: string) =>
  /[\p{Cc}\p{Cf}\p{Cs}]|https?:\/\/|bearer\s+|-----BEGIN |(?:password|token|key|secret|signature|credentials?)\s*[:=]|(?:sk-|gh[pousr]_|github_pat_)[a-z0-9_-]{10,}/iu.test(
    s,
  );

function snapshot(record: Proposal["record"], owner: string) {
  const { collection, docId: id, updatedAt, data } = record;
  const doc = { id, updatedAt, data, updatedBy: "u:" + owner };
  if (
    new TextEncoder().encode(JSON.stringify({ ...doc, collection })).length >
      4096 ||
    [id, collection].some(unsafeReviewText) ||
    Object.entries(data).some(
      ([k, v]) =>
        /authorization|passw(or)?d|token|secret|cookie|credential|private_?key|api_?key|^key$|session|signature/i.test(
          k,
        ) ||
        (typeof v === "string" && unsafeReviewText(v)),
    )
  )
    throw unavailable();
  return { ...doc, collection };
}

// Check the live member and personal target even on a cached receipt. A
// changed revision can still show a stale result, while lost access cannot.
async function target(
  env: Env,
  owner: string,
  id: string,
  epoch: number,
  expected?: ReturnType<typeof snapshot>,
) {
  const live = await mintHostedAiJobCaller(env, owner);
  if (!live || live.sessionEpoch !== epoch || capOfCaller(live.caller) !== null)
    throw unavailable();
  const flags = await runtimeFlags(env, live.user, undefined, {
    allowStale: false,
  });
  if (!restoreAvailable(flags)) throw unavailable();
  const proof = await authorizePage(env, live.caller, id, "data.write");
  const page = proof.artifact;
  if (
    page.archived !== 0 ||
    page.folderId !== null ||
    !dataWriteCreates(proof.level) ||
    !capsOf(page.capabilities).db ||
    !(await assistantPrivateRecordPage(env, proof, expected))
  )
    throw unavailable();
  return { page, live, flags };
}
export async function canReviewRecord(env: Env, user: Member, p: Proposal) {
  try {
    if (p.workspace !== new URL(appOrigin(env)).host) return false;
    await target(env, user.id, p.pageId, p.epoch);
    return true;
  } catch {
    return false;
  }
}

// Return only the destination to the model. The exact data stays in the owner review.
export async function proposeRecordRemoval(
  ctx: HostedAiToolContext,
  raw: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  const prior = consumeRecord(ctx);
  try {
    const { fresh, flags } = await currentAuthor(ctx);
    if (
      !ctx.agent.hosted ||
      !restoreAvailable(flags) ||
      capOfCaller(ctx.caller) !== null ||
      !prior
    )
      return denied;
    const { id, collection, docId, expectedVersion, expectedUpdatedAt } =
      deleteInput.parse(raw);
    const { env, user } = ctx;
    if (
      id !== ctx.artifactId ||
      id !== prior.id ||
      prior.owner !== user.id ||
      prior.collection !== collection ||
      prior.version !== expectedVersion ||
      prior.doc.id !== docId ||
      prior.doc.updatedAt !== expectedUpdatedAt ||
      prior.doc.outsider ||
      prior.doc.updatedBy !== "u:" + user.id
    )
      return denied;
    const record = RecordRemovalSchema.parse({
      collection,
      docId,
      updatedAt: expectedUpdatedAt,
      data: prior.doc.data,
    });
    const expected = snapshot(record, user.id);
    const epoch = fresh.sessionEpoch;
    if (prior.epoch !== epoch) return denied;
    const { page, live } = await target(env, user.id, id, epoch, expected);
    if (page.currentVersion !== expectedVersion || unsafeReviewText(page.title))
      return denied;
    const row = recordBinding(user.id, {
      pageId: id,
      title: page.title,
      workspace: new URL(appOrigin(env)).host,
      descriptionHash: await sha256Hex(JSON.stringify(page.description)),
      epoch,
      currentVersion: expectedVersion,
      record,
      passkey: await verifyRestore(env, live.user),
    });
    if (
      !(Date.parse(expectedUpdatedAt) < row.createdAt) ||
      !(await insertSystemAsks(env, [row]).run()).meta.changes
    )
      return denied;
    ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
    return {
      ok: true,
      output: {
        status: "confirmation_required",
        message:
          "Review the record in your private Inbox. No record was deleted.",
      },
    };
  } catch {
    return denied;
  }
}

export async function executeApprovedRemoval(
  env: Env,
  user: Member,
  row: SystemRow,
) {
  const p = payloadOf(row);
  if (p.source !== "record") return changed;
  const { collection, docId } = p.record;
  const id = p.pageId;
  const verify = async (checkRecord = false) => {
    const expected = snapshot(p.record, user.id);
    const stored = (await systemRows(env, user.id, [row.id])).get(row.id);
    if (
      !stored ||
      stored.payloadJson !== row.payloadJson ||
      stored.status !== "committed" ||
      stored.resultJson !== row.resultJson ||
      p.workspace !== new URL(appOrigin(env)).host
    )
      throw unavailable();
    const card = systemCard(stored, user);
    if (
      card.recordReview?.state !== "applying" ||
      card.ask.answer?.optionId !== "approve_once" ||
      !card.ask.answer.yes ||
      !stored.decidedAt
    )
      throw unavailable();
    const { page, live, flags } = await target(
      env,
      user.id,
      id,
      p.epoch,
      checkRecord ? expected : undefined,
    );
    if (
      page.title !== p.title ||
      page.currentVersion !== p.currentVersion ||
      (await sha256Hex(JSON.stringify(page.description))) !==
        p.descriptionHash ||
      (!p.passkey && (await verifyRestore(env, live.user)))
    )
      throw unavailable();
    return {
      live,
      flags,
      expected,
      reviewedAt: stored.createdAt,
      expiresAt: Math.min(stored.expiresAt, stored.decidedAt + 120000),
    };
  };
  const current = await verify().catch(() => null);
  if (!current) return changed;
  let claimed = false,
    committed = false,
    stale = false;
  const { createServer } = await import("../mcp/server.js");
  const server = createServer({
    env,
    user: current.live.user,
    sessionEpoch: p.epoch,
    agent: hostedAiAgentAttr(),
    flags: { ...current.flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    assistantDeleteRecord: {
      async claim(input) {
        if (
          claimed ||
          input.id !== id ||
          input.collection !== collection ||
          input.docId !== docId
        )
          throw unavailable();
        claimed = true;
        const { expected, reviewedAt, expiresAt } = await verify(true);
        return {
          expected,
          reviewedAt,
          expiresAt,
          async recheck() {
            await verify(true);
          },
        };
      },
      committed() {
        committed = true;
      },
    },
  });
  await callRegisteredTool(
    server,
    "artifact_data_delete",
    { id, collection, docId },
    (code) => {
      stale = [
        "not_found",
        "conflict",
        "forbidden",
        "capability_denied",
      ].includes(code);
    },
  );
  if (committed) return { state: "completed" };
  return stale ? changed : { state: "unknown" };
}
