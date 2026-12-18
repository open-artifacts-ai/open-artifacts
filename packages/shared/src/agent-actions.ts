import { z } from "zod";
import { AGENT_RUN_LIMIT } from "./agent-run-state.js";
import { isId } from "./ids.js";
import { utf8Exceeds } from "./utf8.js";

/** #5034. Limits apply both before a proposal reaches trusted UI and at dispatch. */
export const AGENT_ACTION_COOLDOWN_MS = 3_000;
export const AGENT_ACTION_DATA_BYTES = 16 * 1024;

const invisible = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cs}]/gu;
/** Safe while typing: do not eat the spaces between words or move the caret. */
export const cleanAgentDraft = (s: string) =>
  s
    .replace(invisible, "")
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/[^\P{Cc}\n\t]/gu, "");
const text = (limit: number, singleLine = false) =>
  z
    .string()
    .max(limit)
    .transform((s) => {
      const cleaned = cleanAgentDraft(s);
      return (
        singleLine
          ? cleaned.replace(/\s+/gu, " ")
          : cleaned.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n")
      ).trim();
    })
    .pipe(z.string().min(1));

/**
 * postMessage can carry cycles, Maps, sparse arrays, non-finite numbers and
 * shared subtrees. Bound the work before stringifying, and reject hidden
 * characters in JSON (rewriting object keys could silently merge values).
 */
function safeData(data: unknown): boolean {
  let remaining = AGENT_ACTION_DATA_BYTES;
  function valid(v: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 32) return false;
    if (typeof v === "string") {
      remaining -= v.length;
      return (
        remaining >= 0 &&
        !/[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cs}]/u.test(v)
      );
    }
    if (v === null || typeof v === "boolean") return true;
    if (typeof v === "number") return Number.isFinite(v);
    if (typeof v !== "object") return false;
    if (Array.isArray(v)) {
      if (v.length > remaining) return false;
      for (const item of v) if (!valid(item, depth + 1)) return false;
      return true;
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== null && proto !== Object.prototype) return false;
    for (const [k, item] of Object.entries(v)) {
      if (!valid(k, depth + 1) || !valid(item, depth + 1)) return false;
    }
    return true;
  }
  return (
    valid(data, 0) &&
    !utf8Exceeds(JSON.stringify(data), AGENT_ACTION_DATA_BYTES)
  );
}

/** An untrusted proposal. No recipient, authority, user or confirmation field. */
export const AgentActionRequestSchema = z.strictObject({
  action: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)
    .optional(),
  label: text(120, true),
  prompt: text(4_000).optional(),
  data: z.unknown().refine(safeData, "Expected bounded JSON data").optional(),
  expect: z.enum(["auto", "reply", "data", "version"]).optional(),
  clientKey: z
    .string()
    .regex(/^[A-Za-z0-9_.:-]{1,128}$/)
    .optional(),
});
export type AgentActionRequest = z.infer<typeof AgentActionRequestSchema>;

/** The trusted shell can bind Send to the version and linked agent it showed. */
export const AgentActionPostSchema = AgentActionRequestSchema.extend({
  expectedVersion: z.number().int().positive().optional(),
  agentKey: z.string().min(1).max(128).optional(),
  /** One request to another live agent of the owner, never a permanent relink.
   * Bind the choice to the session the owner saw, even if a name is reused. */
  selectedAgent: z
    .strictObject({
      key: z.string().min(1).max(128),
      startedAt: z.iso.datetime(),
    })
    .optional(),
});
export type AgentActionPost = z.infer<typeof AgentActionPostSchema>;

export const AgentStatusSchema = z.union([
  z.strictObject({
    available: z.literal(false),
    state: z.enum(["unavailable", "unlinked"]),
  }),
  z.strictObject({
    available: z.boolean(),
    state: z.enum(["ready", "busy", "away"]),
    /** Product display name only. Never a bus address or a machine label. */
    agentName: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/)
      .optional(),
  }),
]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const AgentRunIdSchema = z.string().refine(isId);
/** The only part of a run that can reach a socket or an untrusted frame. */
export const AgentRunSchema = z.strictObject({
  runId: AgentRunIdSchema,
  state: z.enum([
    "held",
    "queued",
    "delivered",
    "working",
    "completed",
    "failed",
    "cancelled",
    "gone",
  ]),
  version: z.number().int().positive(),
  newVersion: z.number().int().positive().optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type AgentRun = z.infer<typeof AgentRunSchema>;
export const AgentRunsSchema = z.array(AgentRunSchema).max(AGENT_RUN_LIMIT);
/** Only the host can follow a reply. Never include thread ids in bridge v16. */
export const AgentReceiptSchema = AgentRunSchema.extend({
  threadId: z.string().refine(isId).optional(),
});
export type AgentReceipt = z.infer<typeof AgentReceiptSchema>;
export const AgentActionsSchema = z.strictObject({
  status: AgentStatusSchema,
  runs: z.array(AgentReceiptSchema).max(AGENT_RUN_LIMIT),
});
