import { ESIGNING_FLAG, isId, type Member } from "@oa/shared";
import { z } from "zod";
import { callerOf } from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import {
  askRef,
  type EffectRow,
  expireEffects,
  KEEP_UNSENT,
  lookupEffect,
  MOVE_CONFIRM,
  readEffect,
  SEND_PREFIX,
  saveEffectResult,
} from "../db/ask-effects.js";
import type { Env } from "../env.js";
import { signingInviteDecision } from "../esigning/confirm.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { isMemoryEnabled } from "../mcp/oauth-api.js";
import {
  bulkMoveSchema,
  cancelFolderMoveConfirm,
  commitBulkFolderMove,
  MEMORY_ALWAYS_ON_DISCARD_PREFIX,
  MEMORY_ALWAYS_ON_REJECT_PREFIX,
  type MemoryAlwaysOnProposalRow,
} from "../page-reads/index.js";
import { executeFolderMove } from "./folder-move-confirm.js";
import { isBulkMoveEnabled, isFoldersEnabled } from "./folders.js";
import {
  executeMemoryDecision,
  readDiscardResult,
} from "./memory-always-on.js";

type Context = {
  user: Member;
  artifactId: string;
  threadId: string;
  commentId: string;
  ctx?: Pick<ExecutionContext, "waitUntil">;
};
type Result = Record<string, unknown>;
type Effect<T> = EffectRow & { payload: T };
type Handler<T> = (
  env: Env,
  ctx: Context,
  effect: Effect<T>,
  pick: string,
) => Promise<Result>;

function conflict(): never {
  throw new ApiError("conflict", "This confirmation is no longer available.");
}

// Parse before crossing the handler boundary, including on legacy cards.
function register<T>(definition: {
  schema: z.ZodType<T>;
  cardRef?: (payload: T) => string;
  execute: Handler<T>;
  cancel?: Handler<T>;
  recover?: (
    env: Env,
    ctx: Context,
    effect: Effect<T>,
    pick: string,
  ) => Promise<Result | undefined>;
  alternateCancel?: (row: EffectRow) => string;
  deferredOption?: string;
  check?: (env: Env, ctx: Context, pick: string) => Promise<void>;
}) {
  return {
    ...definition,
    bind(row: EffectRow, pick: string) {
      const parsed = definition.schema.safeParse(JSON.parse(row.payloadJson));
      if (!parsed.success) conflict();
      const effect = { ...row, payload: parsed.data };
      if (
        definition.cardRef &&
        row.askRef !== definition.cardRef(effect.payload)
      )
        conflict();
      const cancelling =
        pick === row.cancelOptionId ||
        pick === definition.alternateCancel?.(row);
      if (!cancelling && pick !== row.confirmOptionId)
        throw new ApiError(
          "bad_request",
          "Pick one of this card's confirmation options.",
        );
      const handler = cancelling ? definition.cancel : definition.execute;
      return {
        cancelling,
        recover: (env: Env, ctx: Context) =>
          definition.recover?.(env, ctx, effect, pick),
        run: (env: Env, ctx: Context) =>
          handler ? handler(env, ctx, effect, pick) : Promise.resolve({}),
      };
    },
  };
}

// Domain guards still depend on exact page coordinates. Do not let a
// mismatched serialized payload target a different card.
const card = z.object({
  askArtifactId: z.string(),
  threadId: z.string(),
  commentId: z.string(),
});
const cardRef = (payload: z.infer<typeof card>) =>
  askRef(payload.askArtifactId, payload.threadId, payload.commentId);
const moveSchema = card.extend({
  action: z.enum(["artifact.move_folder", "folder.move"]),
  itemId: z.string(),
  destinationId: z.string().nullable(),
  confirmToken: z.string(),
  previewBody: z.string(),
  previewQuestion: z.string(),
});
const memorySchema = card.extend({
  artifactId: z.string(),
  version: z.number().int().positive(),
  title: z.string(),
  proposedSummary: z.string().nullable(),
  priorSummary: z.string().nullable(),
  discardedArtifact: z.number().nullable().optional(),
  revertedVersion: z.number().nullable().optional(),
  discard: z.number().optional(),
});

const move: Handler<z.infer<typeof moveSchema>> = async (env, c, e, pick) => {
  return {
    move: await executeFolderMove(
      env,
      c.user,
      {
        ...e.payload,
        id: e.id,
        actorId: e.actorId,
        createdAt: e.createdAt,
        expiresAt: e.expiresAt ?? 0,
        status: e.status === "committed" ? "confirmed" : e.status,
      },
      pick === e.cancelOptionId,
      c.ctx,
    ),
  };
};

function proposal(
  e: Effect<z.infer<typeof memorySchema>>,
): MemoryAlwaysOnProposalRow {
  return {
    ...e.payload,
    id: e.id,
    userId: e.actorId,
    createdAt: e.createdAt,
    decidedAt: e.decidedAt,
    discardedArtifact: e.payload.discardedArtifact ?? null,
    revertedVersion: e.payload.revertedVersion ?? null,
    status:
      e.status === "pending"
        ? "pending"
        : e.status === "committed"
          ? "confirmed"
          : e.payload.discard
            ? "discarded"
            : "rejected",
  };
}
const memory: Handler<z.infer<typeof memorySchema>> = async (
  env,
  c,
  e,
  pick,
) => ({
  memoryAlwaysOn: await executeMemoryDecision(
    env,
    c.user,
    proposal(e),
    pick,
    c.ctx,
  ),
});

export const AskEffectRegistry = {
  bulk_folder_move: register({
    schema: card.extend({
      action: z.literal("artifact.bulk_move_folder"),
      snapshot: bulkMoveSchema,
      confirmToken: z.string(),
      previewBody: z.string(),
      previewQuestion: z.string(),
    }),
    cardRef,
    check: async (env, c) => {
      if (!(await isBulkMoveEnabled(env, callerOf(c.user), c.ctx)))
        throw new ApiError(
          "not_found",
          "Bulk folder moves are not enabled on this instance.",
        );
    },
    execute: async (env, c, e) => ({
      move: await commitBulkFolderMove(
        env,
        c.user,
        e.payload.snapshot,
        e.payload.confirmToken,
        e.id,
        c.ctx,
      ),
    }),
    cancel: async (env, _c, e) => {
      if (
        e.status !== "cancelled" &&
        !(await cancelFolderMoveConfirm(
          env,
          e.id,
          e.payload.confirmToken,
          "bulk_folder_move",
        ))
      )
        conflict();
      return { move: { cancelled: true } };
    },
  }),
  folder_move: register({
    schema: moveSchema,
    cardRef,
    check: async (env, c) => {
      if (!(await isFoldersEnabled(env, callerOf(c.user), c.ctx)))
        throw new ApiError("not_found", "Not found");
    },
    execute: move,
    cancel: move,
  }),
  memory_always_on: register({
    schema: memorySchema,
    cardRef,
    alternateCancel: (row) => MEMORY_ALWAYS_ON_DISCARD_PREFIX + row.id,
    check: async (env, c, pick) => {
      if (
        !pick.startsWith(MEMORY_ALWAYS_ON_REJECT_PREFIX) &&
        !(await isMemoryEnabled(env, c.ctx, c.user))
      )
        throw new ApiError(
          "not_found",
          "Shared memory is not enabled on this instance.",
        );
    },
    // A discard is not complete until its guarded trash/revert batch
    // has finalized. A concurrent identical answer can then finish the DO write.
    recover: async (env, c, e, pick) => {
      const p = proposal(e);
      if (
        p.status === "discarded" &&
        pick === MEMORY_ALWAYS_ON_DISCARD_PREFIX + p.id &&
        (p.discardedArtifact !== null || p.revertedVersion !== null)
      )
        return { memoryAlwaysOn: await readDiscardResult(env, c.user, p) };
      if (p.status === "confirmed" && pick === e.confirmOptionId)
        return {
          memoryAlwaysOn: {
            alwaysOn: true,
            artifactId: p.artifactId,
            version: p.version,
            demotedIds: [],
          },
        };
      if (p.status === "rejected" && pick === e.cancelOptionId)
        return {
          memoryAlwaysOn: {
            alwaysOn: false,
            artifactId: p.artifactId,
            version: p.version,
          },
        };
    },
    execute: memory,
    cancel: memory,
  }),
  signing_send_invites: register({
    schema: z.object({ requestId: z.string().refine(isId) }),
    // Keep unsent is a deferral. No invitation has been authorized yet.
    deferredOption: KEEP_UNSENT,
    check: async (env, c) => {
      if (
        !(await runtimeFlags(env, flagUserOf(callerOf(c.user))))[ESIGNING_FLAG]
      )
        throw new ApiError("not_found", "Not found");
    },
    execute: async (env, c, e, pick) => {
      if (pick !== SEND_PREFIX + e.payload.requestId) conflict();
      const send = await signingInviteDecision(
        env,
        c.artifactId,
        c.threadId,
        c.commentId,
        pick,
        c.user,
        true,
      );
      if (!send) conflict();
      return { invitations: await send() };
    },
  }),
};

export function effectHandler(kind: string) {
  if (!Object.hasOwn(AskEffectRegistry, kind)) conflict();
  return AskEffectRegistry[kind as keyof typeof AskEffectRegistry];
}

function replay(row: EffectRow, pick: string): Result | undefined {
  if (row.resultJson === null) return;
  const cached = JSON.parse(row.resultJson);
  if (
    (row.status !== "committed" && row.status !== "cancelled") ||
    cached?.optionId !== pick ||
    !cached.result
  )
    conflict();
  return cached.result;
}

/** All domain writes happen in answerAsk's exclusive reservation, before the
 * DO announces the answer. A lost DO reply can be repaired from D1 alone. */
export async function prepareAskEffect(
  env: Env,
  artifactId: string,
  threadId: string,
  commentId: string,
  pick: string | { ownWords: string },
  user: Member | null | undefined,
  interactive: boolean,
  ctx?: Context["ctx"],
) {
  const row = await lookupEffect(env, artifactId, threadId, commentId);
  if (!row) {
    // Reserved IDs copied onto another comment are never approvals.
    if (typeof pick === "string") {
      if (
        pick.startsWith(MOVE_CONFIRM) &&
        isId(pick.slice(MOVE_CONFIRM.length))
      ) {
        if (!(await isFoldersEnabled(env, callerOf(user), ctx)))
          throw new ApiError("not_found", "Not found");
        conflict();
      }
      if (pick.startsWith(SEND_PREFIX) && isId(pick.slice(SEND_PREFIX.length)))
        conflict();
    }
    return;
  }
  if (!user || !interactive || isGuestRole(user.role))
    throw new ApiError(
      "human_session_required",
      "Only an interactive browser session can decide this confirmation.",
    );
  if (row.actorId !== user.id)
    throw new ApiError(
      row.kind === "memory_always_on"
        ? "not_decider"
        : "human_session_required",
      "Only the requesting person can decide this confirmation.",
    );
  if (typeof pick !== "string")
    throw new ApiError(
      "bad_request",
      "Pick one of this card's confirmation options.",
    );
  const c = { artifactId, threadId, commentId, user, ctx };
  const entry = effectHandler(row.kind);
  await entry.check?.(env, c, pick);
  const { cancelling } = entry.bind(row, pick);
  let result: Result | undefined;
  const current = async () => {
    const fresh = await readEffect(env, row.askRef);
    if (
      !fresh ||
      fresh.id !== row.id ||
      fresh.actorId !== user.id ||
      fresh.kind !== row.kind ||
      fresh.confirmOptionId !== row.confirmOptionId ||
      fresh.cancelOptionId !== row.cancelOptionId ||
      fresh.requireUnedited !== row.requireUnedited
    )
      conflict();
    return fresh;
  };
  return {
    beforeCommit: {
      requireUnedited: !!row.requireUnedited,
      requireUnanswered: true,
      allowIdempotentSameOption: true,
      deferredOption: entry.deferredOption,
      onLockConflict: async () => {
        const fresh = await current();
        result = replay(fresh, pick);
        if (!result && pick === entry.alternateCancel?.(fresh))
          result = await entry.bind(fresh, pick).recover(env, c);
        return !!result;
      },
      run: async () => {
        const fresh = await current();
        result = replay(fresh, pick);
        if (result) return;
        const now = Date.now();
        if (
          fresh.status === "expired" ||
          (fresh.status === "pending" &&
            fresh.expiresAt !== null &&
            fresh.expiresAt <= now)
        ) {
          await expireEffects(env, now, row.id).run();
          throw new ApiError(
            "preview_stale",
            "This confirmation has expired. Request a fresh preview.",
          );
        }
        const status = cancelling ? "cancelled" : "committed";
        if (fresh.status !== "pending" && fresh.status !== status) conflict();
        const bound = entry.bind(fresh, pick);
        // Only resume an interrupted domain operation when there is no
        // finalized outcome yet (e.g. a discard between its claim and trash).
        const recovered =
          fresh.status === "pending" ? undefined : await bound.recover(env, c);
        result = recovered ?? (await bound.run(env, c));
        if (pick === entry.deferredOption) return;
        // Folder and Memory transition status atomically in their guarded
        // domain batches. Finish the receipt before releasing the DO lock.
        if (!(await saveEffectResult(env, row.id, status, pick, result)))
          result = replay(await current(), pick) ?? conflict();
      },
    },
    result: async () => {
      if (result) return result;
      const fresh = await current();
      const cached = replay(fresh, pick);
      if (cached) return cached;
      if (pick === entry.deferredOption) return {};
      const recovered = await entry.bind(fresh, pick).recover(env, c);
      if (recovered) return recovered;
      conflict();
    },
  };
}
