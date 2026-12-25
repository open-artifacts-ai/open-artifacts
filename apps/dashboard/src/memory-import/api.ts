import {
  CONTEXT_BOOTSTRAP_FLAG,
  MEMORY_LIMITS,
  MEMORY_PROPOSAL_LIMITS,
  type Me,
  type MemoryDistillInput,
  type MemoryDistillReceipt,
  MemoryDistillReceiptStatusSchema,
  type MemoryProposal,
  type MemoryProposalBatch,
  MemoryProposalCadenceSchema,
  type MemoryProposalEdit,
  MemoryProposalProvenanceSchema,
  MemoryProposalScopeSchema,
  MemoryProposalStatusSchema,
  type MemoryProposalsOutput,
  R,
  type ReviewMemoryProposalsInput,
  type ReviewMemoryProposalsOutput,
  type StageMemoryProposalsOutput,
} from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { ApiClientError, api } from "../api/client";
import { fk } from "../api/folders";
import { isEmbed } from "../embed";

export const MemoryProposalSchema: z.ZodType<MemoryProposal> = z.object({
  id: z.string(),
  batchId: z.string(),
  source: z.enum(["agent", "distill"]),
  title: z.string(),
  summary: z.string(),
  body: z.string(),
  scope: MemoryProposalScopeSchema,
  project: z.string().nullable(),
  cadence: MemoryProposalCadenceSchema,
  provenance: MemoryProposalProvenanceSchema,
  redactionCount: z.number().int().min(0),
  status: MemoryProposalStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const MemoryProposalBatchSchema: z.ZodType<MemoryProposalBatch> =
  z.object({
    id: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
    proposals: z.array(MemoryProposalSchema),
  });

export const MemoryProposalsOutputSchema: z.ZodType<MemoryProposalsOutput> =
  z.object({
    batches: z.array(MemoryProposalBatchSchema),
  });

export const StageMemoryProposalsOutputSchema: z.ZodType<StageMemoryProposalsOutput> =
  z.object({
    batchId: z.string().nullable(),
    staged: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        redactionCount: z.number().int().min(0),
      }),
    ),
    skipped: z.array(
      z.object({
        index: z.number().int().min(0),
        title: z.string(),
        reason: z.enum([
          "duplicate_memory",
          "duplicate_proposal",
          "batch_full",
        ]),
        match: z
          .object({
            id: z.string(),
            version: z.number().int().min(1),
            title: z.string(),
            summary: z.string(),
          })
          .optional(),
      }),
    ),
    pending: z.number().int().min(0),
    receiptId: z.string().optional(),
    replayed: z.boolean().optional(),
  });

export const MemoryDistillReceiptSchema: z.ZodType<MemoryDistillReceipt> =
  z.object({
    receiptId: z.string(),
    status: MemoryDistillReceiptStatusSchema,
    result: StageMemoryProposalsOutputSchema.optional(),
    errorCode: z.string().optional(),
    errorMessage: z.string().optional(),
    inputTokens: z.number().nullable().optional(),
    outputTokens: z.number().nullable().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    expiresAt: z.string(),
  });

export const ReviewMemoryProposalsOutputSchema: z.ZodType<ReviewMemoryProposalsOutput> =
  z.object({
    results: z.array(
      z.union([
        z.object({
          id: z.string(),
          outcome: z.enum(["saved", "saved_without_always_on"]),
          status: z.literal("approved"),
          artifactId: z.string(),
          alwaysOn: z.boolean(),
          alwaysOnError: z
            .object({ code: z.string(), message: z.string() })
            .optional(),
        }),
        z.object({
          id: z.string(),
          outcome: z.literal("dismissed"),
          status: z.literal("dismissed"),
        }),
        z.object({
          id: z.string(),
          outcome: z.enum(["similar_exists", "stale_edit", "failed"]),
          status: z.literal("failed"),
          error: z.object({
            code: z.string(),
            message: z.string(),
            details: z.unknown().optional(),
          }),
        }),
      ]),
    ),
    pending: z.number().int().min(0),
  });

export const mpk = {
  all: ["memory-proposals"] as const,
  list: ["memory-proposals", "list"] as const,
  receipt: (id: string) => ["memory-proposals", "receipt", id] as const,
};

export const MEMORY_PROPOSAL_PAGE_SIZE = 5;
export const MEMORY_ENTRY_MAX_BYTES = MEMORY_LIMITS.itemBytes;
export const MEMORY_PACKET_MAX_BYTES = MEMORY_PROPOSAL_LIMITS.packetBytes;
export const MEMORY_PACKET_MAX_SIGNALS = MEMORY_PROPOSAL_LIMITS.packetSignals;

export function canReadMemoryProposals(me: Me | null | undefined): boolean {
  if (!me || isEmbed()) return false;
  if (!me.flags["memory.enabled"] || !me.flags[CONTEXT_BOOTSTRAP_FLAG]) {
    return false;
  }
  if (me.canConnect === false) return false;
  if (me.user.role === "guest") return false;
  return true;
}

export function canAccessMemoryProposals(me: Me | null | undefined): boolean {
  return canReadMemoryProposals(me) && !me?.auth?.readOnly;
}

export function canDistillMemories(me: Me | null | undefined): boolean {
  return canAccessMemoryProposals(me) && Boolean(me?.flags["agents.hosted_ai"]);
}

export function isHumanBrowserSession(me: Me | null | undefined): boolean {
  if (!me || isEmbed()) return false;
  const method = me.auth?.method;
  return method !== "pat" && method !== "oauth" && !me.auth?.readOnly;
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function pluralMemory(n: number): string {
  return n === 1 ? "memory" : "memories";
}

export function proposalScopeLabel(
  p: Pick<MemoryProposal, "scope" | "project">,
): string {
  return p.scope === "global"
    ? "Personal"
    : p.project
      ? `Project · ${p.project}`
      : "Project";
}

export function proposalCadenceLabel(
  cadence: MemoryProposal["cadence"],
): string {
  return cadence === "alwaysOn" ? "Always on" : "On demand";
}

export function formatProposalSource(p: MemoryProposal): string {
  const parts: string[] = [];
  const harnesses = p.provenance.harnesses?.filter(Boolean) ?? [];
  if (harnesses.length > 0) {
    parts.push(harnesses.join(", "));
  } else if (p.source === "agent") {
    parts.push("Connected agent");
  } else {
    parts.push("Recent conversations");
  }
  if (
    typeof p.provenance.occurrences === "number" &&
    p.provenance.occurrences > 0
  ) {
    const n = p.provenance.occurrences;
    parts.push(`${n} ${n === 1 ? "occurrence" : "occurrences"}`);
  }
  if (p.redactionCount > 0) {
    parts.push(`${p.redactionCount} masked`);
  }
  return parts.join(" · ");
}

export function flattenPendingProposals(
  data: MemoryProposalsOutput | undefined,
): MemoryProposal[] {
  if (!data) return [];
  const out: MemoryProposal[] = [];
  for (const batch of data.batches) {
    for (const p of batch.proposals) {
      if (p.status === "pending") out.push(p);
    }
  }
  return out;
}

export function useMemoryProposals(enabled: boolean) {
  return useQuery<MemoryProposalsOutput>({
    queryKey: mpk.list,
    queryFn: ({ signal }) =>
      api.get(R.memoryProposals, MemoryProposalsOutputSchema, signal),
    enabled,
    staleTime: 15_000,
  });
}

export function useEditMemoryProposal() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, edit }: { id: string; edit: MemoryProposalEdit }) =>
      api.send("PATCH", R.memoryProposal(id), edit, MemoryProposalSchema),
    onMutate: async ({ id, edit }) => {
      await qc.cancelQueries({ queryKey: mpk.list });
      const previous = qc.getQueryData<MemoryProposalsOutput>(mpk.list);
      if (previous) {
        const next: MemoryProposalsOutput = {
          batches: previous.batches.map((b) => ({
            ...b,
            proposals: b.proposals.map((p) => {
              if (p.id !== id) return p;
              const nextScope = edit.scope ?? p.scope;
              return {
                ...p,
                ...(edit.title !== undefined ? { title: edit.title } : {}),
                ...(edit.summary !== undefined
                  ? { summary: edit.summary }
                  : {}),
                ...(edit.body !== undefined ? { body: edit.body } : {}),
                scope: nextScope,
                project:
                  nextScope === "global"
                    ? null
                    : edit.project !== undefined
                      ? edit.project
                      : p.project,
                ...(edit.cadence !== undefined
                  ? { cadence: edit.cadence }
                  : {}),
              };
            }),
          })),
        };
        qc.setQueryData(mpk.list, next);
      }
      return { previous };
    },
    onSuccess: (updated) => {
      qc.setQueryData<MemoryProposalsOutput>(mpk.list, (cur) => {
        if (!cur) return cur;
        return {
          batches: cur.batches.map((b) => ({
            ...b,
            proposals: b.proposals.map((p) =>
              p.id === updated.id ? updated : p,
            ),
          })),
        };
      });
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(mpk.list, ctx.previous);
    },
  });
}

export function useReviewMemoryProposals() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ReviewMemoryProposalsInput) =>
      api.send(
        "POST",
        R.memoryProposalsReview,
        input,
        ReviewMemoryProposalsOutputSchema,
      ),
    onMutate: async (input) => {
      // Optimistically remove dismissed suggestions (pure triage); approve stays
      // server-confirmed so duplicate / stale / always-on checks are never spoofed.
      if (input.action !== "dismiss" && input.action !== "dismiss_all") {
        return undefined;
      }
      await qc.cancelQueries({ queryKey: mpk.list });
      const previous = qc.getQueryData<MemoryProposalsOutput>(mpk.list);
      if (previous) {
        const next: MemoryProposalsOutput =
          input.action === "dismiss_all"
            ? {
                batches: previous.batches.filter((b) => b.id !== input.batchId),
              }
            : {
                batches: previous.batches
                  .map((b) => ({
                    ...b,
                    proposals: b.proposals.filter(
                      (p) => !input.ids.includes(p.id),
                    ),
                  }))
                  .filter((b) => b.proposals.length > 0),
              };
        qc.setQueryData(mpk.list, next);
      }
      return { previous };
    },
    onSuccess: (res) => {
      const settledIds = new Set(
        res.results
          .filter(
            (r) =>
              r.outcome === "saved" ||
              r.outcome === "saved_without_always_on" ||
              r.outcome === "dismissed",
          )
          .map((r) => r.id),
      );
      if (settledIds.size > 0) {
        qc.setQueryData<MemoryProposalsOutput>(mpk.list, (cur) => {
          if (!cur) return cur;
          return {
            batches: cur.batches
              .map((b) => ({
                ...b,
                proposals: b.proposals.filter((p) => !settledIds.has(p.id)),
              }))
              .filter((b) => b.proposals.length > 0),
          };
        });
        void qc.invalidateQueries({ queryKey: fk.all });
        void qc.invalidateQueries({ queryKey: ["artifacts"] });
      }
      if (
        res.pending === 0 ||
        res.results.some((r) => r.outcome === "stale_edit")
      ) {
        void qc.invalidateQueries({ queryKey: mpk.list });
      }
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(mpk.list, ctx.previous);
    },
  });
}

export function createDistillReceiptId(): string {
  const rand =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replaceAll("-", "")
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  return `rec_${rand.slice(0, 24)}`;
}

export function useDistillMemoryProposals() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      input,
      receiptId,
    }: {
      input: MemoryDistillInput;
      receiptId: string;
    }) =>
      api.send(
        "POST",
        R.memoryProposalsDistill,
        input,
        StageMemoryProposalsOutputSchema,
        undefined,
        { headers: { "Idempotency-Key": receiptId } },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: mpk.list });
    },
  });
}

export async function fetchDistillReceipt(
  receiptId: string,
  signal?: AbortSignal,
): Promise<MemoryDistillReceipt> {
  return api.get(
    R.memoryProposalsDistillReceipt(receiptId),
    MemoryDistillReceiptSchema,
    signal,
  );
}

export function isUnknownNetworkError(err: unknown): boolean {
  if (!(err instanceof ApiClientError)) return false;
  if (err.status === 0 || err.status === 502 || err.status === 504) {
    return true;
  }
  return (
    err.status === 503 && (err.code === "internal" || err.code === "cpu_limit")
  );
}

export type StoredReceipt = {
  receiptId: string;
  createdAt: string;
};

function receiptStorageKey(ownerId: string): string {
  const host = typeof window !== "undefined" ? window.location.host : "default";
  return `oa:memory-distill-receipt:${host}:${ownerId}`;
}

/** Stores only the receipt ID and timestamp (never excerpts or transcripts). */
export function readPendingReceipt(
  ownerId: string | undefined,
): StoredReceipt | null {
  if (!ownerId || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(receiptStorageKey(ownerId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      "receiptId" in parsed &&
      typeof parsed.receiptId === "string" &&
      parsed.receiptId.length >= 8 &&
      "createdAt" in parsed &&
      typeof parsed.createdAt === "string"
    ) {
      return { receiptId: parsed.receiptId, createdAt: parsed.createdAt };
    }
    return null;
  } catch {
    return null;
  }
}

export function writePendingReceipt(
  ownerId: string | undefined,
  receiptId: string,
): void {
  if (!ownerId || typeof window === "undefined") return;
  try {
    const value: StoredReceipt = {
      receiptId,
      createdAt: new Date().toISOString(),
    };
    window.localStorage.setItem(
      receiptStorageKey(ownerId),
      JSON.stringify(value),
    );
  } catch {
    // Ignore storage quota/disabled failures gracefully.
  }
}

export function clearPendingReceipt(ownerId: string | undefined): void {
  if (!ownerId || typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(receiptStorageKey(ownerId));
  } catch {
    // Ignore storage errors.
  }
}

export function friendlyErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError) {
    if (err.status === 0) return fallback;
    if (err.message?.trim()) return err.message.trim();
  }
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return fallback;
}
