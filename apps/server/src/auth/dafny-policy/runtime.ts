import { AsyncLocalStorage } from "node:async_hooks";
import type { AccessLevel, CapReason, Member } from "@oa/shared";
import { logError } from "../../log.js";
import {
  type CanCtx,
  type DecisionInput,
  type PolicyAction,
  SEALED_REFUSED,
  can as tsCan,
  canSuggestAsCommenter as tsCanSuggestAsCommenter,
  decide as tsDecide,
  liftsPlanCap as tsLiftsPlanCap,
  planRefuses as tsPlanRefuses,
} from "../policy.js";
import {
  dafnyCan,
  dafnyCanSuggestAsCommenter,
  dafnyDecide,
  dafnyLiftsPlanCap,
  dafnyPlanRefuses,
} from "./adapter.js";

export type DafnyPolicyFnName =
  | "decide"
  | "can"
  | "planRefuses"
  | "liftsPlanCap"
  | "canSuggestAsCommenter";

export interface DafnyPolicyEngine {
  decide: typeof dafnyDecide;
  can: typeof dafnyCan;
  planRefuses: typeof dafnyPlanRefuses;
  liftsPlanCap: typeof dafnyLiftsPlanCap;
  canSuggestAsCommenter: typeof dafnyCanSuggestAsCommenter;
}

const TS_ENGINE: DafnyPolicyEngine = {
  decide: tsDecide,
  can: tsCan,
  planRefuses: tsPlanRefuses,
  liftsPlanCap: tsLiftsPlanCap,
  canSuggestAsCommenter: tsCanSuggestAsCommenter,
};

const dafnyPolicyScope = new AsyncLocalStorage<boolean>();

/**
 * Runs `fn` with the `auth.dafny_policy` runtime flag bound to this async
 * execution context. Zero overhead when off and no outer scope is enabled.
 */
export function withDafnyPolicy<T>(enabled: boolean, fn: () => T): T {
  if (!enabled && dafnyPolicyScope.getStore() !== true) return fn();
  return dafnyPolicyScope.run(enabled, fn);
}

/** True when the current request/scope has `auth.dafny_policy` enabled. */
export function isDafnyPolicyEnabled(): boolean {
  return dafnyPolicyScope.getStore() === true;
}

function logMismatch(
  fn: DafnyPolicyFnName,
  tsResult: AccessLevel | boolean | null | "error",
  dafnyResult: AccessLevel | boolean | null | "error",
  action?: PolicyAction,
): void {
  logError("auth_dafny_policy_mismatch", undefined, {
    fn,
    ...(action !== undefined ? { action } : {}),
    tsResult,
    dafnyResult,
  });
}

/**
 * Builds the feature-flagged policy evaluator backed by `engine`.
 *
 * - Flag off (`useDafny === false`): pure TypeScript `policy.ts` path only,
 *   zero Dafny work and zero mismatch logging.
 * - Flag on (`useDafny === true`): evaluates via Dafny ESM and shadow-checks
 *   against `policy.ts` with both sides guarded by `try`/`catch`. On any
 *   discrepancy or runtime error from either evaluator, emits a privacy-safe
 *   `auth_dafny_policy_mismatch` log (no PII, IDs, or content) and fails
 *   closed (`null` for `decide`, `false` for `can`/`liftsPlanCap`/
 *   `canSuggestAsCommenter`, `true` for `planRefuses`).
 */
export function createPolicyEvaluator(
  engine: DafnyPolicyEngine,
  tsEngine: DafnyPolicyEngine = TS_ENGINE,
) {
  function decide(
    i: DecisionInput,
    useDafny = isDafnyPolicyEnabled(),
  ): AccessLevel | null {
    if (!useDafny) return tsEngine.decide(i);
    let tsResult: AccessLevel | null | "error";
    try {
      tsResult = tsEngine.decide(i);
    } catch {
      tsResult = "error";
    }
    let dafnyResult: AccessLevel | null | "error";
    try {
      dafnyResult = engine.decide(i);
    } catch {
      dafnyResult = "error";
    }
    if (
      tsResult === "error" ||
      dafnyResult === "error" ||
      dafnyResult !== tsResult
    ) {
      logMismatch("decide", tsResult, dafnyResult);
      return null;
    }
    return dafnyResult;
  }

  function can(
    level: AccessLevel | null,
    action: PolicyAction,
    ctx: CanCtx,
    useDafny = isDafnyPolicyEnabled(),
  ): boolean {
    if (!useDafny) return tsEngine.can(level, action, ctx);
    let tsResult: boolean | "error";
    try {
      tsResult = tsEngine.can(level, action, ctx);
    } catch {
      tsResult = "error";
    }
    let dafnyResult: boolean | "error";
    try {
      dafnyResult = engine.can(level, action, ctx);
    } catch {
      dafnyResult = "error";
    }
    if (
      tsResult === "error" ||
      dafnyResult === "error" ||
      dafnyResult !== tsResult
    ) {
      logMismatch("can", tsResult, dafnyResult, action);
      return false;
    }
    return dafnyResult;
  }

  function planRefuses(
    action: PolicyAction,
    ctx: CanCtx,
    useDafny = isDafnyPolicyEnabled(),
  ): boolean {
    if (!useDafny) return tsEngine.planRefuses(action, ctx);
    let tsResult: boolean | "error";
    try {
      tsResult = tsEngine.planRefuses(action, ctx);
    } catch {
      tsResult = "error";
    }
    let dafnyResult: boolean | "error";
    try {
      dafnyResult = engine.planRefuses(action, ctx);
    } catch {
      dafnyResult = "error";
    }
    if (
      tsResult === "error" ||
      dafnyResult === "error" ||
      dafnyResult !== tsResult
    ) {
      logMismatch("planRefuses", tsResult, dafnyResult, action);
      return true;
    }
    return dafnyResult;
  }

  function liftsPlanCap(
    cap: CapReason | null,
    suspended: boolean,
    action: PolicyAction,
    useDafny = isDafnyPolicyEnabled(),
  ): boolean {
    if (!useDafny) return tsEngine.liftsPlanCap(cap, suspended, action);
    let tsResult: boolean | "error";
    try {
      tsResult = tsEngine.liftsPlanCap(cap, suspended, action);
    } catch {
      tsResult = "error";
    }
    let dafnyResult: boolean | "error";
    try {
      dafnyResult = engine.liftsPlanCap(cap, suspended, action);
    } catch {
      dafnyResult = "error";
    }
    if (
      tsResult === "error" ||
      dafnyResult === "error" ||
      dafnyResult !== tsResult
    ) {
      logMismatch("liftsPlanCap", tsResult, dafnyResult, action);
      return false;
    }
    return dafnyResult;
  }

  function canSuggestAsCommenter(
    user: Pick<Member, "role">,
    ctx: Pick<CanCtx, "cap" | "plan" | "shareRole" | "commenterPath">,
    canCommentWrite: boolean,
    useDafny = isDafnyPolicyEnabled(),
  ): boolean {
    if (!useDafny)
      return tsEngine.canSuggestAsCommenter(user, ctx, canCommentWrite);
    let tsResult: boolean | "error";
    try {
      tsResult = tsEngine.canSuggestAsCommenter(user, ctx, canCommentWrite);
    } catch {
      tsResult = "error";
    }
    let dafnyResult: boolean | "error";
    try {
      dafnyResult = engine.canSuggestAsCommenter(user, ctx, canCommentWrite);
    } catch {
      dafnyResult = "error";
    }
    if (
      tsResult === "error" ||
      dafnyResult === "error" ||
      dafnyResult !== tsResult
    ) {
      logMismatch("canSuggestAsCommenter", tsResult, dafnyResult);
      return false;
    }
    return dafnyResult;
  }

  function sealedRefuses(
    level: AccessLevel | null,
    action: PolicyAction,
    ctx: CanCtx,
    useDafny = isDafnyPolicyEnabled(),
  ): boolean {
    return (
      ctx.sealed === true &&
      SEALED_REFUSED.has(action) &&
      !can(level, action, ctx, useDafny) &&
      can(level, action, { ...ctx, sealed: false }, useDafny)
    );
  }

  function editorsOnlyRefusal(
    level: AccessLevel | null,
    ctx: CanCtx,
    useDafny = isDafnyPolicyEnabled(),
  ): boolean {
    return (
      ctx.dataWriters !== "viewers" &&
      !can(level, "data.write", ctx, useDafny) &&
      can(level, "data.write", { ...ctx, dataWriters: "viewers" }, useDafny)
    );
  }

  return {
    decide,
    can,
    planRefuses,
    liftsPlanCap,
    canSuggestAsCommenter,
    sealedRefuses,
    editorsOnlyRefusal,
  };
}

const defaultEvaluator = createPolicyEvaluator({
  decide: dafnyDecide,
  can: dafnyCan,
  planRefuses: dafnyPlanRefuses,
  liftsPlanCap: dafnyLiftsPlanCap,
  canSuggestAsCommenter: dafnyCanSuggestAsCommenter,
});

export const evalDecide = defaultEvaluator.decide;
export const evalCan = defaultEvaluator.can;
export const evalPlanRefuses = defaultEvaluator.planRefuses;
export const evalLiftsPlanCap = defaultEvaluator.liftsPlanCap;
export const evalCanSuggestAsCommenter = defaultEvaluator.canSuggestAsCommenter;
export const evalSealedRefuses = defaultEvaluator.sealedRefuses;
export const evalEditorsOnlyRefusal = defaultEvaluator.editorsOnlyRefusal;
