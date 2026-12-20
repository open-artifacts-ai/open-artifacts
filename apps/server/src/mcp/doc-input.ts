import { BLOCK_FORMATS, INLINE_MARKS, MAX_OPS } from "@oa/doc-ops/constants";
import { EditDocInputSchema } from "@oa/shared";
import { z } from "zod";

const text = z.string();
const quoteContext = { prefix: text.optional(), suffix: text.optional() };
const insert = { op: z.enum(["insert"]), markdown: text };
const ops = z
  .array(
    z.union([
      z.strictObject({
        op: z.enum(["replace"]),
        quote: text,
        with: text,
        ...quoteContext,
      }),
      z.strictObject({ ...insert, before: text, ...quoteContext }),
      z.strictObject({ ...insert, after: text, ...quoteContext }),
      z.strictObject({ ...insert, at: z.enum(["start", "end"]) }),
      z.strictObject({ op: z.enum(["delete"]), quote: text, ...quoteContext }),
      z.strictObject({
        op: z.enum(["format"]),
        quote: text,
        ...quoteContext,
        mark: z.enum([...INLINE_MARKS, ...BLOCK_FORMATS]),
        href: text.optional().describe("Required to add a link."),
        remove: z.boolean().optional().describe("Remove an inline mark."),
      }),
    ]),
  )
  .min(1)
  .max(MAX_OPS)
  .describe(
    "Use a unique visible quote from the Doc. Disambiguate with prefix and suffix. Format is unavailable in suggestion mode.",
  );

// Describe the operation union to both MCP clients and Assistant. Leave the
// input parser intact so the document room still returns indexed diagnostics
// for invalid operations instead of a generic SDK validation failure.
const { items, description } = z.toJSONSchema(ops, { target: "draft-7" });
export const docToolInput = EditDocInputSchema.extend({
  ops: EditDocInputSchema.shape.ops.meta({ items, description }),
});
