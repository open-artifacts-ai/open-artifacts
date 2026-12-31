import { BLOCK_FORMATS, INLINE_MARKS, MAX_OPS } from "@oa/doc-ops/constants";
import { EditDocInputSchema } from "@oa/shared";
import { z } from "zod";

const text = z.string();
const quoteContext = { prefix: text.optional(), suffix: text.optional() };
const insert = { op: z.enum(["insert"]), markdown: text };
const tableIndex = z
  .number()
  .int()
  .min(0)
  .describe(
    "0-based table index in document order (for empty or populated tables; requires direct edit, not suggest: true).",
  );
const ops = z
  .array(
    z.union([
      z.strictObject({
        op: z.enum(["replace"]),
        quote: text,
        with: text,
        ...quoteContext,
      }),
      z.strictObject({
        op: z.enum(["replace"]),
        tableIndex,
        with: text,
      }),
      z.strictObject({ ...insert, before: text, ...quoteContext }),
      z.strictObject({ ...insert, after: text, ...quoteContext }),
      z.strictObject({ ...insert, at: z.enum(["start", "end"]) }),
      z.strictObject({ op: z.enum(["delete"]), quote: text, ...quoteContext }),
      z.strictObject({ op: z.enum(["delete"]), tableIndex }),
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
    "Use a unique visible quote from the Doc (disambiguate with prefix and suffix), or 0-based tableIndex on delete/replace to remove or replace an entire table (including empty tables). Format and tableIndex ops require direct edits (unavailable in suggestion mode).",
  );

// Describe the operation union to both MCP clients and Assistant. Leave the
// input parser intact so the document room still returns indexed diagnostics
// for invalid operations instead of a generic SDK validation failure.
const { items, description } = z.toJSONSchema(ops, { target: "draft-7" });
export const docToolInput = EditDocInputSchema.extend({
  ops: EditDocInputSchema.shape.ops.meta({ items, description }),
});
