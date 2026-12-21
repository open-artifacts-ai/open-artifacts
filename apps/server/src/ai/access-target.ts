import {
  IdSchema,
  SetVisibilityInputSchema,
  ShareArtifactInputSchema,
  ShareRoleSchema,
  UnshareInputSchema,
  VisibilitySchema,
} from "@oa/shared";
import { z } from "zod";

export const accessInputs = {
  share_artifact: ShareArtifactInputSchema,
  unshare_artifact: UnshareInputSchema,
  // This approval cannot change who writes live data.
  set_visibility: SetVisibilityInputSchema.pick({ id: true, visibility: true }),
};
export type AccessName = keyof typeof accessInputs;
export function isAccessName(name: string): name is AccessName {
  return Object.hasOwn(accessInputs, name);
}

const page = z.strictObject({
  id: IdSchema,
  title: z.string().min(1).max(500),
  version: z.int().positive(),
  updatedAt: z.int().nonnegative(),
  capabilities: z.string().max(512),
});
const grant = z.strictObject({
  id: IdSchema,
  grantRole: ShareRoleSchema,
  createdAt: z.int().nonnegative(),
});
const recipient = z.strictObject({
  id: IdSchema,
  email: z.string().email().max(254),
  epoch: z.int().nonnegative(),
});
export const accessTarget = z
  .discriminatedUnion("operation", [
    z.strictObject({
      page,
      operation: z.literal("share_artifact"),
      recipient,
      before: grant.nullable(),
      after: ShareRoleSchema,
    }),
    z.strictObject({
      page,
      operation: z.literal("unshare_artifact"),
      recipient,
      before: grant,
      after: z.null(),
    }),
    z.strictObject({
      page,
      operation: z.literal("set_visibility"),
      before: VisibilitySchema,
      after: VisibilitySchema,
    }),
  ])
  .refine((t) =>
    t.operation === "set_visibility"
      ? t.before !== t.after
      : t.before?.grantRole !== t.after,
  );
export type AccessTarget = z.infer<typeof accessTarget>;
