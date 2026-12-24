import { z } from "zod";
import {
  MEMORY_LIMITS,
  type MemoryCloseMatch,
  ProjectKeySchema,
} from "./memory.js";
import { IdSchema } from "./schemas.js";

/**
 * Batched private memory proposals (#5643). An agent or the distiller stages
 * candidates; nothing is a memory until the owner approves it in a signed-in
 * browser. Each member has at most one open batch.
 */
export const MEMORY_PROPOSAL_LIMITS = {
  /** Proposals one request may stage, and one member may have waiting. */
  batchItems: 15,
  /** Candidates the distiller is asked for, at least. */
  distillMin: 5,
  /** UTF-8 bytes of a distill packet, or of pasted text. */
  packetBytes: 65_536,
  packetSignals: 200,
  signalText: 600,
  /** UTF-8 bytes of a stage or review request: 15 full items and JSON escapes. */
  requestBytes: 524_288,
} as const;

// Enums of one value, not literals: these schemas are also MCP tool schemas,
// and some providers refuse `const`.
export const MemoryProposalScopeSchema = z.enum(["global", "project"]);
export const MemoryProposalCadenceSchema = z.enum(["alwaysOn", "onDemand"]);
export const MemoryProposalStatusSchema = z.enum([
  "pending",
  "approved",
  "dismissed",
]);
export type MemoryProposalScope = z.infer<typeof MemoryProposalScopeSchema>;
export type MemoryProposalCadence = z.infer<typeof MemoryProposalCadenceSchema>;
export type MemoryProposalStatus = z.infer<typeof MemoryProposalStatusSchema>;

const Title = z.string().trim().min(1).max(MEMORY_LIMITS.titleMax);
const Summary = z
  .string()
  .trim()
  .min(1)
  .max(MEMORY_LIMITS.summaryMax)
  .refine((s) => !/[\r\n]/.test(s), "one line");
/** UTF-8 bytes of the whole item are checked by the service (too_large). */
const Body = z
  .string()
  .min(1)
  .max(MEMORY_LIMITS.itemBytes)
  .refine((s) => s.trim() !== "", "empty");
const Harness = z.string().trim().min(1).max(40);
const IsoTime = z.string().max(40).datetime({ offset: true });

/** Where a proposal came from: counts and dates only, never transcript text or paths. */
export const MemoryProposalProvenanceSchema = z
  .object({
    harnesses: z.array(Harness).max(10).optional(),
    occurrences: z.number().int().min(1).max(100_000).optional(),
    firstSeen: IsoTime.optional(),
    lastSeen: IsoTime.optional(),
  })
  .strict();
export type MemoryProposalProvenance = z.infer<
  typeof MemoryProposalProvenanceSchema
>;

const projectMatchesScope = (v: {
  scope: MemoryProposalScope;
  project?: string;
}) => (v.scope === "project") === (v.project !== undefined);
const PROJECT_MATCHES_SCOPE = {
  message: 'project goes with scope "project", and only with it',
  path: ["project"],
};

export const MemoryProposalDraftSchema = z
  .object({
    title: Title,
    summary: Summary,
    body: Body,
    scope: MemoryProposalScopeSchema,
    project: ProjectKeySchema.optional(),
    cadence: MemoryProposalCadenceSchema,
    provenance: MemoryProposalProvenanceSchema.optional(),
    /** Credentials the caller already masked in this item. */
    redactionCount: z.number().int().min(0).max(10_000).optional(),
  })
  .strict()
  .refine(projectMatchesScope, PROJECT_MATCHES_SCOPE);
export type MemoryProposalDraft = z.infer<typeof MemoryProposalDraftSchema>;

/** POST R.memoryProposals. */
export const StageMemoryProposalsInputSchema = z
  .object({
    proposals: z
      .array(MemoryProposalDraftSchema)
      .min(1)
      .max(MEMORY_PROPOSAL_LIMITS.batchItems),
  })
  .strict();
export type StageMemoryProposalsInput = z.infer<
  typeof StageMemoryProposalsInputSchema
>;

/** Owner edits. `project` alone, or `scope: "project"` on a project item, keeps the other half. */
export const MemoryProposalEditSchema = z
  .object({
    title: Title.optional(),
    summary: Summary.optional(),
    body: Body.optional(),
    scope: MemoryProposalScopeSchema.optional(),
    project: ProjectKeySchema.optional(),
    cadence: MemoryProposalCadenceSchema.optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), "no change");
export type MemoryProposalEdit = z.infer<typeof MemoryProposalEditSchema>;

const unique = (ids: string[]) => new Set(ids).size === ids.length;

/** POST R.memoryProposalsReview. */
export const ReviewMemoryProposalsInputSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("approve"),
      items: z
        .array(
          z
            .object({
              id: IdSchema,
              edits: MemoryProposalEditSchema.optional(),
              /** Required, true, for an item that will load in every session. */
              confirmAlwaysOn: z.boolean().optional(),
              /** Save it although a near-identical memory exists. */
              confirmNew: z.boolean().optional(),
              /** The `updatedAt` the owner was shown. If the proposal changed since, it is not saved. */
              expectedUpdatedAt: IsoTime.optional(),
            })
            .strict(),
        )
        .min(1)
        .max(MEMORY_PROPOSAL_LIMITS.batchItems)
        .refine((v) => unique(v.map((i) => i.id)), "duplicate id"),
    })
    .strict(),
  z
    .object({
      action: z.literal("dismiss"),
      ids: z
        .array(IdSchema)
        .min(1)
        .max(MEMORY_PROPOSAL_LIMITS.batchItems)
        .refine(unique, "duplicate id"),
    })
    .strict(),
  z.object({ action: z.literal("dismiss_all"), batchId: IdSchema }).strict(),
]);
export type ReviewMemoryProposalsInput = z.infer<
  typeof ReviewMemoryProposalsInputSchema
>;

// ------------------------------------------------------------ distill packet

const Count = z.number().int().min(0).max(1_000_000);

/**
 * The redacted packet `oa-bus scan --memories --json` prints, v1. Strict: an
 * unknown key is refused, so a raw transcript field can never ride along.
 */
export const MemoryDistillPacketSchema = z
  .object({
    version: z.literal(1),
    generatedAt: IsoTime,
    since: IsoTime,
    until: IsoTime,
    redaction: z.object({ applied: z.literal(true), count: Count }).strict(),
    provenance: z
      .object({
        sessions: Count,
        files: Count,
        harnesses: z
          .array(
            z
              .object({ harness: Harness, sessions: Count, files: Count })
              .strict(),
          )
          .max(20),
      })
      .strict(),
    signals: z
      .array(
        z
          .object({
            kind: z.enum(["correction", "preference", "decision", "rule"]),
            text: z
              .string()
              .trim()
              .min(1)
              .max(MEMORY_PROPOSAL_LIMITS.signalText),
            project: ProjectKeySchema.optional(),
            harnesses: z.array(Harness).max(10).optional(),
            occurrences: z.number().int().min(1).max(100_000).optional(),
            firstSeen: IsoTime.optional(),
            lastSeen: IsoTime.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(MEMORY_PROPOSAL_LIMITS.packetSignals),
  })
  .strict();
export type MemoryDistillPacket = z.infer<typeof MemoryDistillPacketSchema>;

/**
 * For someone with no local agent: instructions pasted from another AI app.
 * Not redacted by the caller, so the server masks credentials first. The byte
 * limit is the packet's.
 */
export const MemoryDistillPasteSchema = z
  .object({
    version: z.literal(1),
    source: z.literal("paste"),
    text: z.string().trim().min(1),
  })
  .strict();
export type MemoryDistillPaste = z.infer<typeof MemoryDistillPasteSchema>;

/** POST R.memoryProposalsDistill. */
export const MemoryDistillInputSchema = z.union([
  MemoryDistillPacketSchema,
  MemoryDistillPasteSchema,
]);
export type MemoryDistillInput = z.infer<typeof MemoryDistillInputSchema>;

// ------------------------------------------------------------------- outputs

export interface MemoryProposal {
  id: string;
  batchId: string;
  /** agent: an AI agent staged it. distill: drafted from a redacted scan packet. */
  source: "agent" | "distill";
  title: string;
  summary: string;
  body: string;
  scope: MemoryProposalScope;
  project: string | null;
  cadence: MemoryProposalCadence;
  provenance: MemoryProposalProvenance;
  /** Credentials masked in this item, by the caller or the server. */
  redactionCount: number;
  status: MemoryProposalStatus;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryProposalBatch {
  id: string;
  createdAt: string;
  updatedAt: string;
  proposals: MemoryProposal[];
}

/** GET R.memoryProposals: the caller's own waiting proposals. */
export interface MemoryProposalsOutput {
  batches: MemoryProposalBatch[];
}

export interface SkippedMemoryProposal {
  /** Index in the request. */
  index: number;
  title: string;
  /** duplicate_memory: saved already. duplicate_proposal: waiting already. batch_full: 15 are waiting. */
  reason: "duplicate_memory" | "duplicate_proposal" | "batch_full";
  match?: MemoryCloseMatch;
}

export interface StageMemoryProposalsOutput {
  /** The open batch, or null when nothing is waiting. */
  batchId: string | null;
  staged: { id: string; title: string; redactionCount: number }[];
  skipped: SkippedMemoryProposal[];
  /** Proposals waiting for the owner now. */
  pending: number;
  /** Set on distill calls so reconnects can inspect the outcome without repaying. */
  receiptId?: string;
  /** True when this response replayed a previously completed distill receipt. */
  replayed?: boolean;
}

export const DistillReceiptIdSchema = z
  .string()
  .trim()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

export const MemoryDistillReceiptStatusSchema = z.enum([
  "pending",
  "completed",
  "failed",
  "unknown",
]);
export type MemoryDistillReceiptStatus = z.infer<
  typeof MemoryDistillReceiptStatusSchema
>;

/** GET R.memoryProposalsDistillReceipt(id): owner's own distill attempt receipt. */
export interface MemoryDistillReceipt {
  receiptId: string;
  status: MemoryDistillReceiptStatus;
  result?: StageMemoryProposalsOutput;
  errorCode?: string;
  errorMessage?: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

/**
 * How one id settled. `stale_edit`: it changed or was decided elsewhere since
 * the owner saw it. `similar_exists` and `stale_edit` save nothing.
 */
export type MemoryProposalOutcome =
  | "saved"
  | "saved_without_always_on"
  | "dismissed"
  | "similar_exists"
  | "stale_edit"
  | "failed";

/** One per requested id, in the order asked. */
export type MemoryProposalReviewResult =
  | {
      id: string;
      outcome: "saved" | "saved_without_always_on";
      status: "approved";
      artifactId: string;
      /** The memory loads in every session of its scope. */
      alwaysOn: boolean;
      /** Set when it was saved but could not be made always-on. */
      alwaysOnError?: { code: string; message: string };
    }
  | { id: string; outcome: "dismissed"; status: "dismissed" }
  | {
      id: string;
      outcome: "similar_exists" | "stale_edit" | "failed";
      status: "failed";
      error: { code: string; message: string; details?: unknown };
    };

export interface ReviewMemoryProposalsOutput {
  results: MemoryProposalReviewResult[];
  pending: number;
}

// --------------------------------------------------------------- duplicates

const wordsOf = (s: string) =>
  new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

const NEGATION_RE =
  /\b(?:never|not|no|don't|dont|doesn't|doesnt|won't|wont|can't|cant|cannot|shouldn't|shouldnt|mustn't|mustnt|avoid|stop|forbid|forbidden|prohibit|prohibited|disable|disabled|ban|banned|deny|denied|block|blocked|reject|exclude|without|nunca|jam[aá]s|jamais|niemals|nie|evita|evite|vermeide)\b/i;

const NEGATION_WORDS = new Set([
  "never",
  "not",
  "no",
  "dont",
  "doesnt",
  "wont",
  "cant",
  "cannot",
  "shouldnt",
  "mustnt",
  "avoid",
  "stop",
  "forbid",
  "forbidden",
  "prohibit",
  "prohibited",
  "disable",
  "disabled",
  "ban",
  "banned",
  "deny",
  "denied",
  "block",
  "blocked",
  "reject",
  "exclude",
  "without",
  "nunca",
  "jamas",
  "jamais",
  "niemals",
  "nie",
  "evita",
  "evite",
  "vermeide",
]);

const POLARITY_MODIFIERS = new Set([
  ...NEGATION_WORDS,
  "don",
  "doesn",
  "won",
  "can",
  "shouldn",
  "mustn",
  "always",
  "must",
  "do",
  "does",
  "enable",
  "enabled",
  "allow",
  "allowed",
  "require",
  "required",
  "include",
  "keep",
  "siempre",
  "toujours",
  "immer",
  "sempre",
]);

const ANTONYM_PAIRS: readonly [ReadonlySet<string>, ReadonlySet<string>][] = [
  [
    new Set(["always", "siempre", "toujours", "immer", "sempre"]),
    new Set(["never", "nunca", "jamais", "niemals", "nie"]),
  ],
  [new Set(["enable", "enabled"]), new Set(["disable", "disabled"])],
  [
    new Set(["allow", "allowed", "permit", "permitted"]),
    new Set([
      "forbid",
      "forbidden",
      "prohibit",
      "prohibited",
      "ban",
      "banned",
      "deny",
      "denied",
      "block",
      "blocked",
    ]),
  ],
  [new Set(["include", "included"]), new Set(["exclude", "excluded"])],
  [
    new Set(["require", "required"]),
    new Set(["forbid", "forbidden", "ban", "banned", "avoid"]),
  ],
  [new Set(["on"]), new Set(["off"])],
];

const hasNegation = (text: string) => NEGATION_RE.test(text);

const stripModifiers = (words: ReadonlySet<string>) => {
  const out = new Set<string>();
  for (const w of words)
    if (!POLARITY_MODIFIERS.has(w) && w !== "t") out.add(w);
  return out;
};

const jaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>) => {
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  const all = a.size + b.size - both;
  return all > 0 ? both / all : 0;
};

function hasOppositePolarity(
  a: { title: string; summary: string },
  b: { title: string; summary: string },
): boolean {
  const wa = wordsOf(`${a.title} ${a.summary}`);
  const wb = wordsOf(`${b.title} ${b.summary}`);
  for (const [pos, neg] of ANTONYM_PAIRS) {
    const aPos = [...pos].some((w) => wa.has(w));
    const aNeg = [...neg].some((w) => wa.has(w));
    const bPos = [...pos].some((w) => wb.has(w));
    const bNeg = [...neg].some((w) => wb.has(w));
    if ((aPos && !aNeg && bNeg && !bPos) || (aNeg && !aPos && bPos && !bNeg)) {
      return true;
    }
  }
  const negSummaryDiffers = hasNegation(a.summary) !== hasNegation(b.summary);
  const negTitleDiffers = hasNegation(a.title) !== hasNegation(b.title);
  if (negSummaryDiffers || negTitleDiffers) {
    const sa = wordsOf(a.summary);
    const sb = wordsOf(b.summary);
    const coreSim = Math.max(
      jaccard(stripModifiers(sa), stripModifiers(sb)),
      jaccard(stripModifiers(wa), stripModifiers(wb)),
    );
    if (coreSim >= 0.5) return true;
  }
  return false;
}

/**
 * Two items say the same thing: the same title words, or 70% of the words of
 * title and summary together. One shared word is not a duplicate, and opposite
 * or negated rules ("always use X" vs "never use X") are never merged.
 */
export function isSameMemory(
  a: { title: string; summary: string },
  b: { title: string; summary: string },
): boolean {
  if (hasOppositePolarity(a, b)) return false;
  const [ta, tb] = [wordsOf(a.title), wordsOf(b.title)];
  if (ta.size > 0 && ta.size === tb.size && [...ta].every((w) => tb.has(w)))
    return true;
  const [x, y] = [
    wordsOf(`${a.title} ${a.summary}`),
    wordsOf(`${b.title} ${b.summary}`),
  ];
  return jaccard(x, y) >= 0.7;
}
