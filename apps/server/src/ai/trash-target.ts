import { IdSchema, LIMITS } from "@oa/shared";
import { z } from "zod";

export const trashOperation = z.enum([
  "delete_artifact",
  "undelete_artifact",
  "trash_folder",
  "restore_folder",
]);
export type TrashOperation = z.infer<typeof trashOperation>;
export const isTrashOperation = (name: string): name is TrashOperation =>
  trashOperation.safeParse(name).success;
const common = {
  id: IdSchema,
  title: z.string().min(1).max(500),
  updatedAt: z.int().nonnegative(),
  deletedAt: z
    .int()
    .positive()
    .refine((at) =>
      Number.isFinite(
        new Date(at + LIMITS.softDeleteDays * 86400000).getTime(),
      ),
    )
    .nullable(),
};
export const trashTarget = z
  .discriminatedUnion("kind", [
    z.strictObject({
      ...common,
      kind: z.literal("page"),
      operation: z.enum(["delete_artifact", "undelete_artifact"]),
      version: z.int().positive(),
    }),
    z.strictObject({
      ...common,
      kind: z.literal("folder"),
      operation: z.enum(["trash_folder", "restore_folder"]),
    }),
  ])
  .refine(
    (t) =>
      (t.deletedAt !== null) ===
      (t.operation === "undelete_artifact" || t.operation === "restore_folder"),
  );
export type TrashTarget = z.infer<typeof trashTarget>;
