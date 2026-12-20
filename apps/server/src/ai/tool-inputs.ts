import { BLOCK_FORMATS, INLINE_MARKS, MAX_OPS } from "@oa/doc-ops";
import {
  ASK_DETAIL_MAX,
  ASK_LABEL_MAX,
  ASK_OPTIONS_MAX,
  ASK_OPTIONS_MIN,
  ASK_QUESTION_MAX,
  ASK_WHY_MAX,
  COMMENT_KEY_RE,
} from "@oa/shared";
import { z } from "zod";

// Compact model-facing shapes. Keep enforcement in the shared input validators
// and Doc service. Do not advertise action approval or cross-user routing here.
const text = z.string();
const quoteContext = { prefix: text.optional(), suffix: text.optional() };
const insert = { op: z.literal("insert"), markdown: text };
const ops = z
  .array(
    z.union([
      z.strictObject({
        op: z.literal("replace"),
        quote: text,
        with: text,
        ...quoteContext,
      }),
      z.strictObject({ ...insert, before: text, ...quoteContext }),
      z.strictObject({ ...insert, after: text, ...quoteContext }),
      z.strictObject({ ...insert, at: z.enum(["start", "end"]) }),
      z.strictObject({ op: z.literal("delete"), quote: text, ...quoteContext }),
      z.strictObject({
        op: z.literal("format"),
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

const version = z.int().positive().optional();
const fraction = z.number().min(0).max(1);
const anchor = z
  .union([
    z.strictObject({ kind: z.literal("note") }),
    z.strictObject({
      kind: z.literal("text"),
      exact: text.min(1),
      prefix: text,
      suffix: text,
      version,
    }),
    z.strictObject({
      kind: z.literal("pin"),
      x: fraction,
      y: fraction,
      page: z.int().positive().optional(),
      version,
    }),
  ])
  .describe(
    "For a new thread only. Default is a note. Pin coordinates are fractions.",
  );

const key = text.regex(COMMENT_KEY_RE);
const ask = z.strictObject({
  question: text.min(1).max(ASK_QUESTION_MAX),
  options: z
    .array(
      z.strictObject({
        id: key.describe("Unique ID. The server adds the 'other' option."),
        label: text.min(1).max(ASK_LABEL_MAX),
        detail: text.max(ASK_DETAIL_MAX).optional(),
      }),
    )
    .min(ASK_OPTIONS_MIN)
    .max(ASK_OPTIONS_MAX),
  to: z.array(z.strictObject({ key: z.literal("me") })).length(1),
  recommended: z
    .strictObject({ optionId: key, why: text.max(ASK_WHY_MAX) })
    .optional(),
  slot: text
    .regex(/^[a-z0-9-]{1,64}$/)
    .optional()
    .describe("Matching data-oa-ask key on this page."),
});

function schema(input: z.ZodType) {
  const { $schema: _, ...shape } = z.toJSONSchema(input, { target: "draft-7" });
  return shape;
}

export const hostedInputs = {
  ops: schema(ops),
  anchor: schema(anchor),
  ask: schema(ask),
};
