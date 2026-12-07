import { z } from "zod";
import { CommentAuthorSchema } from "./comments.js";

/**
 * #2456 Phase 2 Slice A: an item in the instance-wide Decisions view
 * (`GET /api/v1/me/decisions`). Covers both recorded decisions (decided by the
 * caller or on artifacts the caller can read) and open asks waiting on the
 * caller.
 */
export const DecisionStatusSchema = z.enum(["decided", "open"]);
export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

export const DecisionWasSchema = z.object({
  optionId: z.string(),
  label: z.string(),
  at: z.string(),
});
export type DecisionWas = z.infer<typeof DecisionWasSchema>;

export const DecisionEntrySchema = z.object({
  /** Stable key for list rendering (e.g. `dec:<artifactId>:<commentId>` or `ask:<commentId>`). */
  id: z.string(),
  status: DecisionStatusSchema,
  artifact: z.object({
    id: z.string(),
    title: z.string(),
  }),
  threadId: z.string(),
  commentId: z.string(),
  question: z.string(),
  /** Current pick label (or own-words text) for decided items; null for open asks. */
  answer: z.string().nullable(),
  /** True when the answer was written in the person's own words. */
  ownWords: z.boolean().optional(),
  /** Who decided (for decided items) or who asked (for open asks). */
  actor: CommentAuthorSchema.nullable(),
  /** True when the caller made this decision. */
  decidedByMe: z.boolean(),
  /** #2381 slice 1: the previous decision that this pick changed, when present. */
  was: DecisionWasSchema.optional(),
  /** ISO timestamp: when decided (decided) or when asked (open). */
  at: z.string(),
  /** Relative viewer path to the ask's home page and thread (`/a/<id>?thread=<threadId>`). */
  href: z.string(),
});
export type DecisionEntry = z.infer<typeof DecisionEntrySchema>;

export const DecisionsListSchema = z.object({
  items: z.array(DecisionEntrySchema),
});
export type DecisionsList = z.infer<typeof DecisionsListSchema>;
