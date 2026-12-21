import { HOSTED_AI_FLAG, type InboxItem } from "@oa/shared";
import type { Context } from "hono";
import { memberCreditsEnabled } from "../ai/member-credits.js";
import { canConnect } from "../auth/agents.js";
import { interactiveSession, suspendedMember } from "../auth/authz.js";
import { capsReads } from "../auth/policy.js";
import { billingOn } from "../billing/plan.js";
import { runtimeFlags } from "../flags/index.js";
import type { AppEnv } from "../http/middleware.js";
import { logWarn } from "../log.js";
import {
  type RequestCaller,
  readContinuationUpdates,
} from "../page-reads/index.js";
import { isOutsideUser } from "../services/mention-guards.js";

// Enrich only the interactive response, after search, pagination and
// grouping. Feed previews, facets, exports and MCP keep generic text.
// A credit reset or plan change cannot rewrite a historical explanation.
export async function addContinuationDetails(
  c: Context<AppEnv>,
  who: Extract<RequestCaller, { kind: "user" }>,
  items: InboxItem[],
) {
  const { env } = c;
  const epoch = c.var.sessionEpoch;
  if (
    !billingOn(env) ||
    !interactiveSession(c) ||
    epoch === null ||
    !c.var.sessionExp ||
    capsReads(who.cap) ||
    suspendedMember(who.user) ||
    !canConnect(who.user) ||
    isOutsideUser(env, who.user)
  )
    return;
  const candidates = items.filter(
    (item) =>
      item.kind === "reply" &&
      item.excerpt === "Assistant couldn’t complete this request.",
  );
  if (!candidates.length) return;
  try {
    if (
      !(await runtimeFlags(env, who.user, undefined, { allowStale: false }))[
        HOSTED_AI_FLAG
      ] ||
      !(await memberCreditsEnabled(env))
    )
      return;
    const details = await readContinuationUpdates(env, who, epoch, [
      ...new Set(candidates.map((i) => i.id)),
    ]);
    for (const item of candidates) {
      const detail = details.get(item.id);
      if (!detail) continue;
      c.header("Cache-Control", "private, no-store");
      item.assistantLimit = detail;
      item.text = item.excerpt =
        detail.source === "answer"
          ? "Your answer was saved. Assistant couldn’t continue."
          : "Assistant couldn’t run for this event. Your watch settings stayed the same.";
    }
  } catch (e) {
    // When the detail cannot be verified, keep the plain update.
    logWarn("assistant_limit_unavailable", e);
  }
}
