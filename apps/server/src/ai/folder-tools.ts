import {
  AI_GUARDED_AUTHORING_FLAG,
  CreateFolderInputSchema,
  HOSTED_AI_FLAG,
  IdSchema,
  RenameFolderToolInputSchema,
  type RuntimeFlags,
} from "@oa/shared";
import { z } from "zod";
import { memoryTargets } from "../mcp/memory-guard.js";
import { refuseMemoryWrite } from "../page-reads/index.js";
import { toFolder } from "../services/folder-access.js";
import { makeFolder, renameFolder } from "../services/folders.js";
import { currentAuthor, unavailable } from "./author-access.js";
import type { HostedAiToolContext } from "./tools.js";
import type { AiToolDefinition } from "./workers-ai.js";

const create = CreateFolderInputSchema.extend({
  parentId: IdSchema.optional(),
  spaceId: IdSchema.optional(),
});
const rename = RenameFolderToolInputSchema.extend({
  expectedName: z.string().min(1),
});
const tools = {
  create_folder: [
    create,
    "Create a folder only when requested. Omit spaceId and parentId for the owner's personal space. Use an existing parentId or spaceId only for an explicitly requested destination. A child inherits its parent’s audience. Use 1 to 120 characters without a slash.",
  ],
  rename_folder: [
    rename,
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
  if (!enabled(flags)) throw unavailable();
  const { env } = ctx;
  const { user } = fresh;
  const input = tools[name][0].parse(raw);
  await refuseMemoryWrite(env, user.id, memoryTargets("tool", name, { input }));
  return toFolder(
    "id" in input
      ? await renameFolder(env, user, input.id, input.name, input.expectedName)
      : await makeFolder(env, user, input),
  );
}
