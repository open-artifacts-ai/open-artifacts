import {
  AI_GUARDED_AUTHORING_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  FolderSchema,
  HOSTED_AI_FLAG,
  type RuntimeFlags,
} from "@oa/shared";
import { z } from "zod";
import { ApiError } from "../http/errors.js";
import { assistantFolderInputs } from "../mcp/folder-input.js";
import { memoryTargets } from "../mcp/memory-guard.js";
import { createServer } from "../mcp/server.js";
import { refuseMemoryWrite } from "../page-reads/index.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { callRegisteredTool } from "./mcp-handler.js";
import type { HostedAiToolContext } from "./tools.js";
import type { AiToolDefinition } from "./workers-ai.js";

const tools = {
  create_folder: [
    assistantFolderInputs.create_folder,
    "Create a folder only when requested. Omit spaceId and parentId for the owner's personal space. Use an existing parentId or spaceId only for an explicitly requested destination. A child inherits its parent’s audience. Use 1 to 120 characters without a slash.",
  ],
  rename_folder: [
    assistantFolderInputs.rename_folder,
    "Rename a folder only when requested. Supply the current name exactly as expectedName. On conflict read the folder again. This never changes sharing or location.",
  ],
} as const;
type Name = keyof typeof tools;
export function isFolderWrite(name: string): name is Name {
  return Object.hasOwn(tools, name);
}
function enabled(flags: RuntimeFlags) {
  return (
    flags[HOSTED_AI_FLAG] &&
    flags[AI_GUARDED_AUTHORING_FLAG] &&
    flags["folders.enabled"]
  );
}
const definitions = Object.keys(tools)
  .filter(isFolderWrite)
  .map((name): AiToolDefinition => {
    const [schema, description] = tools[name];
    const { $schema: _, ...parameters } = z.toJSONSchema(schema, {
      target: "draft-7",
      io: "input",
    });
    return { type: "function", function: { name, description, parameters } };
  });
export function folderTools(flags: RuntimeFlags) {
  return enabled(flags) ? definitions : [];
}
export async function folderWrite(
  ctx: HostedAiToolContext,
  name: Name,
  raw: Record<string, unknown>,
) {
  const { fresh, flags } = await currentAuthor(ctx);
  if (!enabled(flags) || !ctx.agent.hosted) throw unavailable();
  const { env } = ctx;
  const { user } = fresh;
  const input = tools[name][0].parse(raw);
  await refuseMemoryWrite(env, user.id, memoryTargets("tool", name, { input }));
  const server = createServer({
    env,
    user,
    agent: ctx.agent,
    exec: ctx.exec,
    sessionEpoch: fresh.sessionEpoch,
    flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    onFolderChange() {
      ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
    },
  });
  const result = await callRegisteredTool(server, name, input, (code) => {
    if (code === "conflict")
      throw new ApiError(
        "conflict",
        "Read the current folder before renaming it.",
      );
  });
  const folder = FolderSchema.safeParse(result?.structuredContent);
  if (!folder.success) throw unavailable();
  return folder.data;
}
