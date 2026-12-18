import type { Member } from "@oa/shared";
import type { z } from "zod";
import { type EffectRow, expireEffects } from "../db/ask-effects.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";

export type PageContext = {
  user: Member;
  artifactId: string;
  threadId: string;
  commentId: string;
  ctx?: Pick<ExecutionContext, "waitUntil">;
};
export type Result = Record<string, unknown>;
export type Effect<T> = EffectRow & { payload: T };
export type Handler<T, C = PageContext> = (
  env: Env,
  ctx: C,
  effect: Effect<T>,
  pick: string,
) => Promise<Result>;

export function conflict(): never {
  throw new ApiError("conflict", "This confirmation is no longer available.");
}

// Parse before crossing the handler boundary, including on legacy cards.
export function register<T, C = PageContext>(definition: {
  schema: z.ZodType<T>;
  cardRef?: (payload: T) => string;
  execute: Handler<T, C>;
  cancel?: Handler<T, C>;
  recover?: (
    env: Env,
    ctx: C,
    effect: Effect<T>,
    pick: string,
  ) => Promise<Result | undefined>;
  alternateCancel?: (row: EffectRow) => string;
  deferredOption?: string;
  check?: (env: Env, ctx: C, pick: string) => Promise<void>;
}) {
  function parse(row: EffectRow) {
    const parsed = definition.schema.safeParse(JSON.parse(row.payloadJson));
    if (!parsed.success) conflict();
    if (definition.cardRef && row.askRef !== definition.cardRef(parsed.data))
      conflict();
    return { ...row, payload: parsed.data };
  }
  return {
    ...definition,
    parse,
    bind(row: EffectRow, pick: string) {
      const effect = parse(row);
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
        recover: (env: Env, ctx: C) =>
          definition.recover?.(env, ctx, effect, pick),
        run: (env: Env, ctx: C) =>
          handler ? handler(env, ctx, effect, pick) : Promise.resolve({}),
      };
    },
  };
}

/** An already committed answer can be replayed after its window closes.
 * A pending confirmation can never be made fresh again by retrying. */
export async function checkEffectExpiry(env: Env, row: EffectRow, now: number) {
  if (
    row.status === "expired" ||
    (row.status === "pending" && row.expiresAt !== null && row.expiresAt <= now)
  ) {
    await expireEffects(env, now, row.id).run();
    throw new ApiError(
      "preview_stale",
      "This confirmation has expired. Request a fresh preview.",
    );
  }
}

export function replay(row: EffectRow, pick: string): Result | undefined {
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
