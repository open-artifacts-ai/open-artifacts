import {
  AddCommentInputSchema,
  ANCHOR_LIMITS,
  ASK_DETAIL_MAX,
  ASK_LABEL_MAX,
  ASK_OPTIONS_MAX,
  ASK_OPTIONS_MIN,
  ASK_QUESTION_MAX,
  ASK_WHY_MAX,
  AskInputSchema,
  COMMENT_BODY_MAX,
  COMMENT_KEY_RE,
  KeyRefSchema,
} from "@oa/shared";
import { z } from "zod";

// Compact model-facing shapes. Keep enforcement in the shared input validators
// and Doc service. Do not advertise action approval or cross-user routing here.
const text = z.string();
const version = z.int().min(1).optional();
const fraction = z.number().min(0).max(1);
const anchor = z
  .union([
    z.strictObject({ kind: z.enum(["note"]) }),
    z.strictObject({
      kind: z.enum(["text"]),
      exact: text.min(1).max(ANCHOR_LIMITS.exact),
      prefix: text.max(ANCHOR_LIMITS.context),
      suffix: text.max(ANCHOR_LIMITS.context),
      version,
    }),
    z.strictObject({
      kind: z.enum(["pin"]),
      x: fraction,
      y: fraction,
      page: z.int().min(1).optional(),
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
  to: z.array(z.strictObject({ key: z.enum(["me"]) })).length(1),
  recommended: z
    .strictObject({ optionId: key, why: text.max(ASK_WHY_MAX) })
    .optional(),
  slot: text
    .regex(/^[a-z0-9-]{1,64}$/)
    .optional()
    .describe("Matching data-oa-ask key on this page."),
});

// Narrow the input before the shared validator strips any unrecognized
// keys. Keep its option uniqueness, reserved ID and recommendation checks.
const hostedAsk = ask
  .transform((value): z.input<typeof AskInputSchema> => value)
  .pipe(AskInputSchema);

// A hosted turn has no picture upload or unrestricted notification capability.
// Preserve the shared validator for anchors and use an explicit Ask subset.
export const AddCommentArgs = AddCommentInputSchema.pick({
  id: true,
  threadId: true,
  anchor: true,
}).extend({
  body: z.string().trim().min(1).max(COMMENT_BODY_MAX),
  ask: hostedAsk.optional(),
  mentions: z.array(KeyRefSchema.strict()).length(1).optional(),
});

function buildCommentParameters(mentionKey?: string) {
  const ordinary = AddCommentArgs.omit({ mentions: true }).extend({
    anchor: anchor.optional(),
    ask: ask.optional(),
  });
  const input = mentionKey
    ? ordinary.extend({
        mentions: z
          .array(z.strictObject({ key: z.enum([mentionKey]) }))
          .length(1)
          .optional()
          .describe(
            "Use once in this thread for the explicitly requested agent. Check the returned delivery state.",
          ),
      })
    : ordinary;
  const { $schema: _, ...shape } = z.toJSONSchema(input, { target: "draft-7" });
  return shape;
}

const standardParameters = buildCommentParameters();

export function commentParameters(mentionKey?: string) {
  return mentionKey ? buildCommentParameters(mentionKey) : standardParameters;
}
