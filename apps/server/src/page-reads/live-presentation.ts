import {
  type LivePresentationAction,
  type LivePresentationState,
  SLIDES_LIVE_PRESENT_FLAG,
} from "@oa/shared";
import {
  accessCtx,
  accessLevel,
  type Caller,
  planRefusal,
} from "../auth/authz.js";
import { can, isGuestRole } from "../auth/policy.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { runtimeCall, runtimeStub } from "../runtime/do.js";
import { publicName } from "../services/agent-display.js";

type Ctx = Pick<ExecutionContext, "waitUntil">;

/**
 * Authorizes and applies a Live Presentation control action (#5256).
 *
 * - Fails closed with 404 when `slides.live_present` is off.
 * - Rejects anonymous callers with 401 and non-members with 404 (no oracle).
 * - Requires `can.edit` (`publish` policy action; owner, manager, or editor).
 * - Rejects non-Slides artifacts with 400 `unsupported_format`.
 * - Parses the request body only after authz and format checks pass.
 * - Never reads, accepts, or returns speaker notes.
 */
export async function applyLivePresentationAction(
  env: Env,
  who: Caller,
  artifactId: string,
  parseAction: () => Promise<LivePresentationAction>,
  ctx?: Ctx,
): Promise<LivePresentationState | null> {
  const flags = await runtimeFlags(env, flagUserOf(who), ctx, {
    allowStale: false,
  });
  if (flags[SLIDES_LIVE_PRESENT_FLAG] !== true) {
    throw new ApiError("not_found", "Not found");
  }
  if (who.kind !== "user") {
    throw new ApiError("unauthorized", "Login required");
  }
  const r = await accessLevel(env, who, artifactId);
  if (!r) throw new ApiError("not_found", "Not found");
  const canCtx = accessCtx(who, r);
  if (isGuestRole(who.user.role) || !can(r.level, "publish", canCtx)) {
    const refusal = planRefusal(who, r.level, "publish", canCtx);
    if (refusal) throw refusal;
    throw new ApiError(
      "forbidden",
      "Live presentation requires editor access.",
    );
  }
  if (r.artifact.slides !== 1 || r.artifact.doc === 1) {
    throw new ApiError(
      "unsupported_format",
      "Live presentation is only supported for native Slides decks.",
      { format: r.artifact.format },
    );
  }
  const action = await parseAction();
  const presenterName = publicName(who.user) ?? "Presenter";
  const emailDomain = who.user.email.split("@")[1]?.toLowerCase() ?? "";
  const res = await runtimeCall(() =>
    runtimeStub(env, artifactId).livePresentationAction(action, {
      userId: who.user.id,
      name: presenterName,
      role: who.user.role,
      emailDomain,
    }),
  );
  if (!res.ok) {
    throw new ApiError(res.code, res.message);
  }
  return res.presentation;
}
