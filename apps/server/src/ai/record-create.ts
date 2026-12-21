import {
  AI_GUARDED_AUTHORING_FLAG,
  AI_TOOL_SEARCH_FLAG,
  AI_WORKSPACE_READS_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  ArtifactDataSetInputSchema,
  DataPatchBodySchema,
  HOSTED_AI_FLAG,
  type RuntimeFlags,
} from "@oa/shared";
import { z } from "zod";
import { capOfCaller } from "../auth/authz.js";
import { capsOf, dataWriteCreates } from "../auth/policy.js";
import { ApiError } from "../http/errors.js";
import { memoryTargets } from "../mcp/memory-guard.js";
import { createServer } from "../mcp/server.js";
import {
  assistantPrivateRecordPage,
  authorizePage,
  type PageProof,
  refuseMemoryWrite,
} from "../page-reads/index.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { recordFields } from "./data-authoring.js";
import { callRegisteredTool } from "./mcp-handler.js";
import { type CatalogTool, inlineParameters } from "./tool-catalog.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

const input = ArtifactDataSetInputSchema.omit({ activity: true }).extend({
  data: recordFields,
  expectedVersion: z.int().min(1),
});
const schema = inlineParameters(
  z.toJSONSchema(input, { target: "draft-7", io: "input" }),
);
const summary =
  "Create one new record on the current unshared personal page. First call artifact_data_get in this turn. Only if doc is null and pageVersion is returned, use that pageVersion as expectedVersion. Supply 1 to 8 top-level scalar fields, at most 4096 bytes total. Never replaces existing data.";

function enabled(ctx: HostedAiToolContext, flags: RuntimeFlags) {
  return !!(
    ctx.artifactId &&
    ctx.agent.hosted &&
    flags[HOSTED_AI_FLAG] &&
    flags[AI_TOOL_SEARCH_FLAG] &&
    flags[AI_WORKSPACE_READS_FLAG] &&
    flags[AI_GUARDED_AUTHORING_FLAG]
  );
}

export function recordCreationTool(
  ctx: HostedAiToolContext,
  flags: RuntimeFlags,
  tool: CatalogTool,
): CatalogTool[] {
  return tool.registry === "mcp" && enabled(ctx, flags)
    ? [{ ...tool, summary, description: summary, schema: () => schema }]
    : [];
}

type EmptyRecord = {
  id: string;
  collection: string;
  docId: string;
  owner: string;
  epoch: number;
  version: number;
};
const missing = new WeakMap<HostedAiToolContext, EmptyRecord>();
export function forgetEmptyRecord(ctx: HostedAiToolContext) {
  missing.delete(ctx);
}

async function personal(
  ctx: HostedAiToolContext,
  proof: PageProof<"view" | "data.write">,
) {
  const a = proof.artifact;
  return (
    !proof.sealed &&
    a.id === ctx.artifactId &&
    proof.caller.kind === "user" &&
    proof.caller.user.id === ctx.user.id &&
    capsOf(a.capabilities).db &&
    dataWriteCreates(proof.level) &&
    assistantPrivateRecordPage(ctx.env, proof)
  );
}

// Only the registered get handler can establish absence, never an argument
// from the model. A failed eligibility check must not break ordinary reads.
export async function rememberEmptyRecord(
  ctx: HostedAiToolContext,
  page: PageProof<"view">,
  collection: string,
  docId: string,
  { fresh, flags }: Awaited<ReturnType<typeof currentAuthor>>,
) {
  if (
    !enabled(ctx, flags) ||
    capOfCaller(ctx.caller) !== null ||
    capOfCaller(fresh.caller) !== null ||
    !(await personal(ctx, page).catch(() => false))
  )
    return false;
  missing.set(ctx, {
    id: page.page,
    collection,
    docId,
    owner: fresh.user.id,
    epoch: fresh.sessionEpoch,
    version: page.artifact.currentVersion,
  });
  return true;
}

const denied: HostedAiToolOutcome = {
  ok: false,
  output: { error: "unavailable" },
};
const conflict: HostedAiToolOutcome = {
  ok: false,
  output: {
    error: "conflict",
    message:
      "Check access and read this record again. Existing records cannot be replaced.",
  },
};

export async function createRecord(
  ctx: HostedAiToolContext,
  raw: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  const prior = missing.get(ctx);
  missing.delete(ctx);
  try {
    const { fresh, flags } = await currentAuthor(ctx);
    if (
      !enabled(ctx, flags) ||
      capOfCaller(ctx.caller) !== null ||
      capOfCaller(fresh.caller) !== null
    )
      return denied;
    // Validate the original keys before z.record can discard __proto__.
    const parsed = input.safeParse(raw);
    if (!parsed.success || !DataPatchBodySchema.safeParse(raw.data).success)
      return { ok: false, output: { error: "bad_request" } };
    const { id, collection, docId, data, expectedVersion } = parsed.data;
    if (ctx.artifactId !== id) return denied;
    await refuseMemoryWrite(
      ctx.env,
      fresh.user.id,
      memoryTargets("tool", "artifact_data_set", { input: { id } }),
    );
    const json = JSON.stringify(data);
    const count = Object.keys(data).length;
    if (!count || count > 8 || new TextEncoder().encode(json).length > 4096)
      return { ok: false, output: { error: "bad_request" } };
    if (
      !prior ||
      prior.id !== id ||
      prior.collection !== collection ||
      prior.docId !== docId ||
      prior.version !== expectedVersion ||
      prior.owner !== fresh.user.id ||
      prior.epoch !== fresh.sessionEpoch
    )
      return conflict;
    let claimed = false;
    let createdAt: string | undefined;
    const server = createServer({
      env: ctx.env,
      user: fresh.user,
      agent: ctx.agent,
      exec: ctx.exec,
      sessionEpoch: fresh.sessionEpoch,
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
      assistantCreateRecord: {
        async claim(i) {
          if (
            claimed ||
            i.id !== id ||
            i.collection !== collection ||
            i.docId !== docId ||
            i.activity !== undefined ||
            JSON.stringify(i.data) !== json
          )
            throw unavailable();
          claimed = true;
          const verify = async () => {
            const live = await currentAuthor(ctx);
            if (
              !enabled(ctx, live.flags) ||
              live.fresh.sessionEpoch !== prior.epoch ||
              live.fresh.user.id !== prior.owner ||
              capOfCaller(live.fresh.caller) !== null
            )
              throw unavailable();
            const p = await authorizePage(
              ctx.env,
              live.fresh.caller,
              id,
              "data.write",
            );
            if (
              p.artifact.currentVersion !== expectedVersion ||
              !(await personal(ctx, p))
            )
              throw unavailable();
          };
          await verify();
          return verify;
        },
        committed(at) {
          createdAt = at;
          ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
        },
      },
    });
    await callRegisteredTool(server, "artifact_data_set", {
      id,
      collection,
      docId,
      data,
    });
    return createdAt
      ? { ok: true, output: { created: true, updatedAt: createdAt } }
      : conflict;
  } catch (e) {
    if (e instanceof ApiError && e.code === "memory_folder")
      return {
        ok: false,
        output: {
          error: "memory_folder",
          message: "Use the Memory tools to change a private note.",
        },
      };
    return denied;
  }
}
