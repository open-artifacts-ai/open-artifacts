import { IdSchema, SignaturePartyInputSchema } from "@oa/shared";
import { z } from "zod";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const signatureTarget = z.strictObject({
  page: z.strictObject({
    id: IdSchema,
    title: z.string().min(1).max(512),
    version: z.int().min(1),
    contentHash: digest,
  }),
  title: z.string().min(1).max(300).nullable(),
  message: z.string().max(4000).nullable(),
  parties: z
    .array(
      SignaturePartyInputSchema.strict().extend({
        org: z.string().max(200).nullable(),
      }),
    )
    .min(1)
    .max(25),
  operation: z.discriminatedUnion("name", [
    z.strictObject({
      name: z.literal("request_signatures"),
      inferred: z.boolean(),
    }),
    z.strictObject({
      name: z.literal("withdraw_signature_request"),
      requestId: IdSchema,
      snapshot: digest,
    }),
  ]),
});
export type SignatureTarget = z.infer<typeof signatureTarget>;
