import { ATTACHMENT_LABEL_MAX, IdSchema } from "@oa/shared";
import { z } from "zod";

// An absent link and an existing link without a label are different states.
const label = z
  .string()
  .min(1)
  .max(ATTACHMENT_LABEL_MAX)
  .refine((s) => s.trim() === s)
  .nullable();
const link = z.strictObject({
  id: IdSchema,
  position: z.int().nonnegative(),
  createdAt: z.iso.datetime(),
  label,
});
const page = z.strictObject({
  id: IdSchema,
  title: z.string().min(1).max(500),
  version: z.int().positive(),
});
export const attachmentTarget = z
  .strictObject({
    parent: page,
    child: page,
    before: link.nullable(),
    after: z.strictObject({ label }).nullable(),
  })
  .refine(
    (t) =>
      t.parent.id !== t.child.id &&
      (t.before ? t.after?.label !== t.before.label : !!t.after),
  );
