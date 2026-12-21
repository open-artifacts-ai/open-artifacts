import { IdSchema } from "@oa/shared";
import { z } from "zod";
import { toolConfig } from "./tool-defs.js";

// Keep the Assistant's stricter preconditions in one place for both SDK
// registration and model discovery. Other clients can still rename by id.
export const assistantFolderInputs = {
  create_folder: toolConfig("create_folder").inputSchema.extend({
    parentId: IdSchema.optional(),
    spaceId: IdSchema.optional(),
  }),
  rename_folder: toolConfig("rename_folder").inputSchema.extend({
    expectedName: z.string().min(1),
  }),
};
