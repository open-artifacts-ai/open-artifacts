import {
  AI_GUARDED_AUTHORING_FLAG,
  AI_WORKSPACE_READS_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  ArtifactDataUpdateInputSchema,
  type DataDoc,
  HOSTED_AI_FLAG,
  type RuntimeFlags,
} from "@oa/shared";
import { z } from "zod";
import { capOfCaller } from "../auth/authz.js";
import { capsOf, dataWriteCreates } from "../auth/policy.js";
import { ApiError } from "../http/errors.js";
import { memoryTargets } from "../mcp/memory-guard.js";
import { createServer } from "../mcp/server.js";
import { authorizePage, refuseMemoryWrite } from "../page-reads/index.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { callRegisteredTool } from "./mcp-handler.js";
import type { HostedAiToolContext } from "./tools.js";
import type { AiToolDefinition } from "./workers-ai.js";

const scalar = z.union([z.string().max(1024), z.number(), z.boolean()]);
export const recordFields = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
  scalar,
);
const args = ArtifactDataUpdateInputSchema.omit({ activity: true }).extend({
  expectedVersion: z.int().min(1),
  expectedUpdatedAt: z.string().min(1).max(64),
  patch: recordFields,
});
// Keep the runtime key pattern. Providers accept additionalProperties for
// dynamic keys but may reject the propertyNames keyword from z.record.
const advertised = args.extend({ patch: z.object({}).catchall(scalar) });
const { $schema: _, ...parameters } = z.toJSONSchema(advertised, {
  target: "draft-7",
  io: "input",
});
const definition: AiToolDefinition = {
  type: "function",
  function: {
    name: "artifact_data_update",
    description:
      "Update only requested top-level scalar fields of one existing live record. Read it with artifact_data_get in this turn, then pass its pageVersion as expectedVersion and doc.updatedAt as expectedUpdatedAt. Use 1 to 8 keys of up to 64 ASCII letters, digits or underscores, starting with a letter or underscore. On conflict read again. Never creates, clears or replaces a document.",
    parameters,
  },
};
function enabled(flags: RuntimeFlags) {
  return (
    flags[HOSTED_AI_FLAG] &&
    flags[AI_WORKSPACE_READS_FLAG] &&
    flags[AI_GUARDED_AUTHORING_FLAG]
  );
}
export function dataAuthoringTools(flags: RuntimeFlags) {
  return enabled(flags) ? [definition] : [];
}

// Keep only the last complete, bounded record read by this turn. Never take
// the previous contents from model arguments. Timestamps alone can collide.
const reads = new WeakMap<
  HostedAiToolContext,
  {
    id: string;
    owner: string;
    epoch?: number;
    collection: string;
    version: number;
    doc: DataDoc;
  }
>();
export function rememberRecord(
  ctx: HostedAiToolContext,
  id: string,
  collection: string,
  version: number,
  doc: DataDoc | null,
  flags: RuntimeFlags,
  epoch?: number,
) {
  reads.delete(ctx);
  if (
    !enabled(flags) ||
    !doc ||
    doc.outsider ||
    !doc.data ||
    typeof doc.data !== "object" ||
    Array.isArray(doc.data) ||
    new TextEncoder().encode(JSON.stringify(doc)).byteLength > 4096
  )
    return { doc };
  reads.set(ctx, { id, owner: ctx.user.id, epoch, collection, version, doc });
  return { doc, pageVersion: version };
}

export function consumeRecord(ctx: HostedAiToolContext) {
  const prior = reads.get(ctx);
  reads.delete(ctx);
  return prior;
}

export async function updateRecord(
  ctx: HostedAiToolContext,
  raw: Record<string, unknown>,
) {
  const read = consumeRecord(ctx);
  const { fresh, flags } = await currentAuthor(ctx);
  if (!enabled(flags)) throw unavailable();
  const { id, collection, docId, expectedVersion, expectedUpdatedAt } =
    args.parse(raw);
  // Validate the original keys with the shared parser before using any
  // object materialized by a record schema.
  const { patch } = ArtifactDataUpdateInputSchema.parse({
    id,
    collection,
    docId,
    patch: raw.patch,
  });
  const { user } = fresh;
  const { env } = ctx;
  // An owner cannot read a sealed note with artifact_data_get. Return the
  // Memory refusal before suggesting a retry that can never succeed.
  await refuseMemoryWrite(
    env,
    user.id,
    memoryTargets("tool", "artifact_data_update", { input: { id } }),
  );
  if (
    !read ||
    read.id !== id ||
    read.owner !== user.id ||
    read.collection !== collection ||
    read.doc.id !== docId ||
    read.version !== expectedVersion ||
    read.doc.updatedAt !== expectedUpdatedAt
  )
    throw new ApiError(
      "conflict",
      "Read the current record before updating it.",
    );
  const keys = Object.keys(patch);
  const data = read.doc.data as Record<string, unknown>;
  if (
    !keys.length ||
    keys.length > 8 ||
    keys.some(
      (k) =>
        Object.hasOwn(data, k) &&
        data[k] !== null &&
        typeof data[k] === "object",
    )
  )
    throw new ApiError("bad_request", "Patch one to eight scalar fields only.");
  if (
    !ctx.agent.hosted ||
    capOfCaller(ctx.caller) !== null ||
    capOfCaller(fresh.caller) !== null
  )
    throw unavailable();
  const verify = async (caller: HostedAiToolContext["caller"]) => {
    const p = await authorizePage(env, caller, id, "data.write");
    if (p.sealed || !capsOf(p.artifact.capabilities).db) throw unavailable();
    if (p.artifact.currentVersion !== expectedVersion)
      throw new ApiError(
        "version_conflict",
        "Read the current page before updating its data.",
      );
    return dataWriteCreates(p.level);
  };
  await verify(ctx.caller);
  const creator = await verify(fresh.caller);
  let updatedAt: string | undefined;
  let claimed = false;
  const server = createServer({
    env,
    user,
    agent: ctx.agent,
    exec: ctx.exec,
    sessionEpoch: fresh.sessionEpoch,
    flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    assistantRecord: {
      async claim(input, counted) {
        if (
          claimed ||
          counted !== creator ||
          input.id !== id ||
          input.collection !== collection ||
          input.docId !== docId ||
          input.activity !== undefined ||
          JSON.stringify(input.patch) !== JSON.stringify(patch)
        )
          throw unavailable();
        claimed = true;
        const current = await currentAuthor(ctx);
        if (
          !enabled(current.flags) ||
          current.fresh.sessionEpoch !== fresh.sessionEpoch ||
          capOfCaller(current.fresh.caller) !== null ||
          (await verify(current.fresh.caller)) !== creator
        )
          throw unavailable();
        return read.doc;
      },
      committed(at) {
        // The record is durable even if follow-up accounting fails.
        updatedAt = at;
        ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
      },
    },
  });
  await callRegisteredTool(server, "artifact_data_update", {
    id,
    collection,
    docId,
    patch,
  });
  if (!updatedAt)
    throw new ApiError(
      "conflict",
      "Check access and read the current record before updating it.",
    );
  return { updated: true, updatedAt };
}
