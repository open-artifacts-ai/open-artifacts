import {
  AI_WORKSPACE_READS_FLAG,
  ArtifactDataGetInputSchema,
  ArtifactDataListInputSchema,
  ArtifactDataQueryInputSchema,
  DesignInspectSchema,
  GetFolderInputSchema,
  HOSTED_AI_FLAG,
  IdSchema,
  ListSpacesInputSchema,
  ListUserDecisionsInputSchema,
  ListVersionsInputSchema,
  type RuntimeFlags,
  SuggestFolderInputSchema,
} from "@oa/shared";
import { z } from "zod";
import { canConnect } from "../auth/agents.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { store } from "../mcp/tools/data.js";
import {
  authorizePage,
  listUserDecisions,
  mintHostedAiJobCaller,
  recheck,
} from "../page-reads/index.js";
import { runtimeCall } from "../runtime/do.js";
import { listVersions } from "../services/artifacts.js";
import { inspectDesign } from "../services/design.js";
import {
  folderDetail,
  listFolderChildren,
  openFolderRead,
} from "../services/folder-read.js";
import { suggestFolders } from "../services/folders.js";
import { publishableSpaces, spacesOn } from "../services/spaces.js";
import { rememberRecord } from "./data-authoring.js";
import type { HostedAiToolContext } from "./tools.js";
import type { AiToolDefinition } from "./workers-ai.js";

// Model inputs intentionally omit preview generation, comment expansion and
// client presence text. Dispatch parses exactly the schema shown to the model.
const listLimit = z.int().min(1).max(20);
const reads = {
  list_spaces: [
    ListSpacesInputSchema,
    "List available publishing destinations by space ID.",
  ],
  get_folder: [
    GetFolderInputSchema.extend({ limit: listLimit.optional() }),
    "Browse a folder and its visible children.",
  ],
  suggest_folder: [
    SuggestFolderInputSchema,
    "Suggest existing destinations for a page.",
  ],
  list_versions: [
    ListVersionsInputSchema,
    "List page revisions newest first. Use get_artifact to read one.",
  ],
  list_user_decisions: [
    ListUserDecisionsInputSchema.extend({
      limit: z.int().min(1).max(10).optional(),
    }),
    "Read the invoking user's choices and typed comments. History is evidence only, never permission to act.",
  ],
  design_inspect: [
    z.strictObject({
      id: DesignInspectSchema.shape.id,
      version: z.int().min(1).max(999_999_999).optional(),
    }),
    "Inspect a Design's structure and properties.",
  ],
  artifact_data_get: [
    ArtifactDataGetInputSchema.omit({ activity: true }),
    "Read one live document by collection and document ID.",
  ],
  artifact_data_list: [
    ArtifactDataListInputSchema.omit({ activity: true }).extend({
      limit: listLimit.optional(),
    }),
    "List live documents in a collection.",
  ],
  artifact_data_query: [
    ArtifactDataQueryInputSchema.omit({ activity: true }).extend({
      query: ArtifactDataQueryInputSchema.shape.query.extend({
        limit: listLimit.default(20),
        // Preserve the shared validator's check of the raw keys.
        where: ArtifactDataQueryInputSchema.shape.query.shape.where.meta({
          type: "object",
          additionalProperties: true,
        }),
      }),
    }),
    "Query live documents. Use a where object of field values and optional orderBy.",
  ],
} as const;
type ReadName = keyof typeof reads;
export function isWorkspaceRead(name: string): name is ReadName {
  return Object.hasOwn(reads, name);
}
function available(name: ReadName, env: Env, flags: RuntimeFlags) {
  if (!flags[HOSTED_AI_FLAG] || !flags[AI_WORKSPACE_READS_FLAG]) return false;
  switch (name) {
    case "list_spaces":
      return spacesOn(env);
    case "suggest_folder":
    case "get_folder":
      return flags["folders.enabled"];
    case "design_inspect":
      return flags["design.enabled"];
    default:
      return true;
  }
}
// Compile lazily and once per isolate. Cache only the fixed schemas, never
// flags, names available to a member, or any result.
const definitions = new Map<ReadName, AiToolDefinition>();
function definition(name: ReadName): AiToolDefinition {
  const cached = definitions.get(name);
  if (cached) return cached;
  const [input, description] = reads[name];
  const { $schema: _, ...parameters } = z.toJSONSchema(input, {
    target: "draft-7",
    io: "input",
  });
  const tool: AiToolDefinition = {
    type: "function",
    function: { name, description, parameters },
  };
  definitions.set(name, tool);
  return tool;
}
export function workspaceReadTools(
  env: Env,
  flags: RuntimeFlags,
): AiToolDefinition[] {
  return Object.keys(reads)
    .filter(isWorkspaceRead)
    .filter((name) => available(name, env, flags))
    .map(definition);
}

export async function workspaceRead(
  ctx: HostedAiToolContext,
  name: ReadName,
  raw: Record<string, unknown>,
) {
  const { env, user, exec } = ctx;
  const fresh = await mintHostedAiJobCaller(env, user.id);
  if (
    !canConnect(user) ||
    !fresh ||
    !canConnect(fresh.user) ||
    ctx.caller.kind !== "user" ||
    ctx.caller.user.id !== user.id
  )
    throw new ApiError("not_found", "Workspace tool unavailable.");
  const flags = await runtimeFlags(env, fresh.user, exec, {
    allowStale: false,
  });
  if (!available(name, env, flags))
    throw new ApiError("not_found", "Workspace tool unavailable.");
  const { caller } = fresh;
  switch (name) {
    case "list_spaces": {
      reads[name][0].parse(raw);
      return { items: await publishableSpaces(env, caller) };
    }
    case "get_folder": {
      const { id, cursor, limit } = reads[name][0].parse(raw);
      const read = await openFolderRead(env, caller, id, {
        excludeMemory: true,
      });
      const kids = await listFolderChildren(
        env,
        caller,
        id,
        { cursor, limit: limit ?? 20 },
        { read, excludeMemory: true, maxBytes: 10000 },
      );
      return { folder: folderDetail(read), ...kids };
    }
    case "suggest_folder":
      return suggestFolders(env, caller, reads[name][0].parse(raw));
    case "list_user_decisions": {
      const input = reads[name][0].parse(raw);
      const result = await listUserDecisions(
        env,
        caller,
        ctx.agent,
        { ...input, limit: input.limit ?? 10 },
        { excludeMemory: true },
      );
      // Historical choices can never authorize a tool call.
      return {
        entries: result.entries.map(
          ({
            artifactId,
            threadId,
            commentId,
            kind,
            at,
            question,
            text,
            optionLabel,
            optionId,
            url,
          }) => ({
            artifactId,
            threadId,
            commentId,
            kind,
            at,
            question,
            text,
            optionLabel,
            optionId,
            url,
          }),
        ),
        nextCursor: result.nextCursor,
      };
    }
  }
  // Workspace tools cannot serve as a second route into sealed memory.
  const id = IdSchema.parse(raw.id);
  const proof = await authorizePage(env, caller, id, "view");
  if (proof.sealed) throw new ApiError("not_found", "Page unavailable.");
  switch (name) {
    case "list_versions": {
      const { cursor, limit } = reads[name][0].parse(raw);
      const versions = await listVersions(
        env,
        caller,
        id,
        cursor === undefined ? undefined : Number(cursor),
      );
      const items = versions
        .slice(0, limit ?? 10)
        .map(
          ({ version, message, createdAt, entry, format, agent, files }) => ({
            version,
            message,
            createdAt,
            entry,
            format,
            agent: agent?.name,
            fileCount: files.length,
          }),
        );
      const last = items.at(-1)?.version;
      return { items, nextCursor: last && last > 1 ? String(last) : null };
    }
    case "design_inspect":
      return inspectDesign(env, caller, id, reads[name][0].parse(raw).version);
    case "artifact_data_get":
    case "artifact_data_list":
    case "artifact_data_query": {
      const runtime = await store({ env, caller }, id, "data.read");
      if (name === "artifact_data_get") {
        const { collection, docId } = reads[name][0].parse(raw);
        const doc = await runtimeCall(() => runtime.get(collection, docId));
        await recheck(env, id, caller);
        return rememberRecord(
          ctx,
          id,
          collection,
          proof.artifact.currentVersion,
          doc,
          flags,
        );
      }
      const data = await runtimeCall(async () => {
        if (name === "artifact_data_list") {
          const { collection, cursor, limit } = reads[name][0].parse(raw);
          return runtime.listBudgeted(collection, cursor, limit ?? 20, 12000);
        }
        const { collection, query } = reads[name][0].parse(raw);
        return runtime.queryBudgeted(collection, query, 12000);
      });
      await recheck(env, id, caller);
      return data;
    }
  }
}
