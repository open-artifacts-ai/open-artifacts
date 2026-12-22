import {
  CONFIG_OP,
  MCP_INSTANCE_CONFIG_FLAG,
  type Member,
  RATE_PREFIX,
  STREAMS_FLAG,
  type SystemAskAnswerBody,
} from "@oa/shared";
import type { Context } from "hono";
import { z } from "zod";
import { canConnect } from "../auth/agents.js";
import { interactiveSession, requireUser } from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { freshReauth, requireFreshReauth } from "../auth/reauth.js";
import { busConfigCap } from "../bus/cap.js";
import { overLimit } from "../bus/rate-limit.js";
import {
  beginPrivateEffect,
  finishSystemAnswer,
  insertSystemAsks,
  reserveSystemAnswer,
  type SystemRow,
  systemRows,
} from "../db/system-asks.js";
import { runtimeFlags } from "../flags/index.js";
import { isEmbedRequest } from "../http/embed.js";
import { ApiError } from "../http/errors.js";
import type { AppEnv } from "../http/middleware.js";
import { sha256Hex } from "../util/crypto.js";
import { receiverCanOpen } from "./agent-requests.js";
import { checkEffectExpiry, conflict, replay } from "./ask-effect-registry.js";
import { AskEffectRegistry } from "./ask-effects.js";
import { busOn } from "./bus.js";
import {
  assertConfigCurrent,
  requireConfigAccess,
} from "./instance-config-diff.js";
import { loginEditable } from "./login.js";
import { requireProvenDomains } from "./login-change.js";
import { systemAskChallenge, verifySystemAskPick } from "./passkeys.js";
import {
  payloadOf,
  sameCard,
  systemAsksOn,
  systemCard,
} from "./system-ask-bindings.js";
import type { FormDecision, SystemContext } from "./system-ask-effects.js";

export const NO_SYSTEM_ASK = "No such system Ask";
const missing = (): never => {
  throw new ApiError("not_found", NO_SYSTEM_ASK);
};
type RequestContext = Context<AppEnv>;

export type SystemInboxAccess = "summary" | "details";

/** Match the original confirmation pages. A normal session can discover a
 * namespace request but needs recent forced sign-in to inspect its scope. */
export function systemInboxAccess(
  c: RequestContext,
  enabled: boolean,
): SystemInboxAccess | undefined {
  if (
    !enabled ||
    !interactiveSession(c) ||
    c.var.tokenId ||
    isEmbedRequest(c.req.raw)
  )
    return;
  return freshReauth(c) ? "details" : "summary";
}

async function systemActor(c: RequestContext) {
  const user = requireUser(c);
  if (
    !canConnect(user) ||
    !systemInboxAccess(c, await systemAsksOn(c.env, user))
  )
    throw new ApiError("not_found", "Not found");
  return user;
}

/** Sign-in domains keep their Settings rule: approving needs a fresh login,
 * whose verified Workspace domain is the proof (#2520). */
function requireLoginProof(c: RequestContext, p: ReturnType<typeof payloadOf>) {
  if (
    p.source === "config" &&
    p.operation === CONFIG_OP.SHARING_UPDATE_LOGIN_DOMAINS
  ) {
    requireFreshReauth(c, "/inbox");
    if (!loginEditable(c.env))
      throw new ApiError(
        "apply_pending",
        "This instance can't apply a login change yet; try again later.",
      );
    requireProvenDomains(
      z.array(z.string()).catch([]).parse(p.diff.after.allowedDomains),
      c.var.sessionHd,
    );
  }
}

async function current(c: RequestContext, user: Member, id: string) {
  return (await systemRows(c.env, user.id, [id])).get(id) ?? missing();
}

/** Check access even for a cached answer. In particular a removed share,
 * disabled stream service or plan lock cannot be bypassed with a retry. */
async function authorize(
  c: RequestContext,
  user: Member,
  row: SystemRow,
  write: boolean,
) {
  const p = payloadOf(row);
  if (p.source === "held") {
    if (!(await receiverCanOpen(c.env, user.id, p.artifactId))) missing();
  } else if (p.source === "access") {
    const { canReviewAccess } = await import("../ai/access.js");
    if (!(await canReviewAccess(c.env, user, p))) missing();
  } else if (p.source === "trash") {
    const { canReviewTrash } = await import("../ai/trash.js");
    if (!(await canReviewTrash(c.env, user, p))) missing();
  } else if (p.source === "signature") {
    const { canReviewSignature } = await import("../ai/signature.js");
    if (!(await canReviewSignature(c.env, user, p))) missing();
  } else if (p.source === "attachment") {
    const { canReviewAttachment } = await import("../ai/attachment.js");
    if (!(await canReviewAttachment(c.env, user, p))) missing();
  } else if (p.source === "ask_change") {
    const { canReviewAskChange } = await import("../ai/ask-change.js");
    if (!(await canReviewAskChange(c.env, user, p))) missing();
  } else if (p.source === "record") {
    const { canReviewRecord } = await import("../ai/record-delete.js");
    if (!(await canReviewRecord(c.env, user, p))) missing();
  } else if (p.source === "restore" || p.source === "undo") {
    const { canReviewRestore } = await import("../ai/restore.js");
    if (!(await canReviewRestore(c.env, user, p))) missing();
  } else if (p.source === "forget") {
    const { forgetAvailable } = await import("../ai/memory-forget.js");
    if (
      !forgetAvailable(
        await runtimeFlags(c.env, user, undefined, { allowStale: false }),
      )
    )
      missing();
  } else if (p.source === "config") {
    const flags = await runtimeFlags(c.env, user, undefined, {
      allowStale: false,
    });
    if (!flags[MCP_INSTANCE_CONFIG_FLAG]) missing();
  } else {
    if (!busOn(c.env)) missing();
    if (write) busConfigCap(user);
    if (
      p.source === "stream" &&
      (!c.env.STREAM_HUB ||
        !orgCan(user, "tokens.create") ||
        !(await runtimeFlags(c.env, user, undefined, { allowStale: false }))[
          STREAMS_FLAG
        ])
    )
      missing();
    if (p.source === "link" || p.source === "reach")
      requireFreshReauth(c, "/inbox");
  }
  return p;
}

export async function getSystemAsk(c: RequestContext, id: string) {
  const user = await systemActor(c);
  const row = await current(c, user, id);
  await authorize(c, user, row, false);
  const card = systemCard(row, user);
  if (
    card.memoryReview?.state === "expired" ||
    card.restoreReview?.state === "expired" ||
    card.undoReview?.state === "expired" ||
    card.accessReview?.state === "expired" ||
    card.trashReview?.state === "expired" ||
    card.signatureReview?.state === "expired" ||
    card.attachmentReview?.state === "expired" ||
    card.askReview?.state === "expired" ||
    card.recordReview?.state === "expired"
  )
    return card;
  if (row.status === "expired") missing();
  if (row.status === "pending") {
    if (row.expiresAt <= Date.now()) missing();
    const source = await AskEffectRegistry[card.kind].source(c.env, row);
    if (!source || source.decided) missing();
  }
  return card;
}

export async function challengeSystemAsk(
  c: RequestContext,
  id: string,
  optionId: string,
) {
  const user = await systemActor(c);
  const row = await current(c, user, id);
  const p = await authorize(c, user, row, true);
  // Before the login step and anything that reads current settings.
  if (p.source === "config") await requireConfigAccess(c.env, user, p);
  const card = systemCard(row, user);
  if (card.ask.confirm !== "passkey") {
    throw new ApiError(
      "bad_request",
      "This confirmation does not require a passkey.",
    );
  }
  if (optionId !== row.confirmOptionId) {
    throw new ApiError(
      "bad_request",
      "Passkey verification is only required for the approval option.",
    );
  }
  if (row.status !== "pending" || row.expiresAt <= Date.now()) {
    throw new ApiError(
      "preview_stale",
      "This confirmation has expired. Request a fresh proposal.",
    );
  }
  requireLoginProof(c, p);
  if (p.source === "config") await assertConfigCurrent(c.env, user, p);
  return systemAskChallenge(c.env, user.id, id, optionId, row.payloadJson);
}

/** Shared interactive answer for the API, legacy browser forms and Inbox
 * cards. Only a trusted domain adapter can adopt a pre-upgrade request. */
export async function answerSystemAsk(
  c: RequestContext,
  id: string,
  body: SystemAskAnswerBody,
  legacy?: { source: SystemRow; roleSecret?: string; form?: FormDecision },
) {
  const user = await systemActor(c);
  if (legacy) {
    if (legacy.source.actorId !== user.id || legacy.source.id !== id) missing();
    // Adoption writes a binding. Authorize the trusted source first, then
    // require the stored card to match it exactly, even after a racing insert.
    await authorize(c, user, legacy.source, true);
    await insertSystemAsks(c.env, [legacy.source]).run();
  }
  const row = await current(c, user, id);
  if (legacy && !sameCard(row, legacy.source)) conflict();
  const p = legacy ? payloadOf(row) : await authorize(c, user, row, true);
  // Keep the original routes' own checks. An API answer must not give
  // the same person another key or bus write budget.
  if (
    !legacy &&
    p.source !== "held" &&
    p.source !== "forget" &&
    p.source !== "restore" &&
    p.source !== "undo" &&
    p.source !== "record" &&
    p.source !== "access" &&
    p.source !== "trash" &&
    p.source !== "signature" &&
    p.source !== "attachment" &&
    p.source !== "ask_change"
  ) {
    const key =
      p.source === "stream"
        ? RATE_PREFIX.busStreamApprove
        : RATE_PREFIX.busWrite;
    if (await overLimit(c.env, [key + user.id]))
      throw new ApiError("rate_limited", "Too many requests.", undefined, {
        "retry-after": "60",
      });
  }
  const pick = body.optionId;
  const card = systemCard(row, user);
  const entry = AskEffectRegistry[card.kind];
  const bound = entry.bind(row, pick);
  if (
    (body.allow !== undefined) !== (p.source === "held" && !bound.cancelling) ||
    (body.label !== undefined && (p.source !== "stream" || bound.cancelling))
  )
    throw new ApiError("bad_request", "Invalid input for this option.");
  // Strictly enforce real WebAuthn passkey verification before executing any
  // confirm: "passkey" SystemAsk approval (#5431). Plain answers fail closed.
  const requiresPasskey = card.ask.confirm === "passkey" && !bound.cancelling;
  if (
    requiresPasskey &&
    (body.assertion === undefined || body.assertion === null)
  ) {
    throw new ApiError(
      "passkey_required",
      "Passkey verification is required to confirm this change.",
    );
  }
  if (!bound.cancelling) {
    if (p.source === "config") await requireConfigAccess(c.env, user, p);
    requireLoginProof(c, p);
  }
  // A changed selection, scope, expiry or label is not an identical retry.
  // Never cache hashes of the comments themselves or a passkey assertion.
  const { assertion, ...intentBody } = body;
  const intent = await sha256Hex(JSON.stringify(intentBody));
  const cached = (r: SystemRow) => {
    if (
      !sameCard(row, r) ||
      !r.resultJson ||
      JSON.parse(r.resultJson).intent !== intent
    )
      conflict();
    return {
      systemAsk: systemCard(r, user),
      result: replay(r, pick) ?? conflict(),
    };
  };
  if (row.resultJson) return cached(row);
  const now = Date.now();
  await checkEffectExpiry(c.env, row, now);
  const token = await reserveSystemAnswer(c.env, row, now);
  if (!token) return cached(await current(c, user, id));
  const ctx: SystemContext = {
    user,
    body,
    roleSecret: legacy?.roleSecret,
    form: legacy?.form,
    sessionHd: c.var.sessionHd,
  };
  try {
    const source = legacy ? undefined : await entry.source(c.env, row, body);
    if (!legacy && !source) conflict();
    if (source?.decided && source.decided.optionId !== pick) conflict();
    if (!source?.decided && requiresPasskey) {
      await verifySystemAskPick(
        c.env,
        user.id,
        id,
        pick,
        row.payloadJson,
        assertion,
        now,
      );
    }
    if (
      (p.source === "forget" ||
        p.source === "restore" ||
        p.source === "undo" ||
        p.source === "access" ||
        p.source === "trash" ||
        p.source === "signature" ||
        p.source === "attachment" ||
        p.source === "record" ||
        p.source === "ask_change") &&
      !bound.cancelling
    ) {
      if (legacy || source?.decided) conflict();
      if (!p.passkey) {
        const check =
          p.source === "access"
            ? (await import("../ai/access.js")).verifyAccess
            : p.source === "restore" ||
                p.source === "undo" ||
                p.source === "trash" ||
                p.source === "signature" ||
                p.source === "attachment" ||
                p.source === "record" ||
                p.source === "ask_change"
              ? (await import("../ai/restore.js")).verifyRestore
              : (await import("../ai/memory-forget.js")).needsVerification;
        if (await check(c.env, user)) conflict();
      }
      await checkEffectExpiry(c.env, row, Date.now());
      const finish = await beginPrivateEffect(c.env, row, token, intent);
      if (!finish) conflict();
      // The answer is final before dispatch. If execution loses its reply,
      // return an uncertain receipt and never issue the operation again.
      const result: Record<string, unknown> = await bound
        .run(c.env, ctx)
        .catch(() => ({ state: "unknown" }));
      const state =
        result.state === "completed" || result.state === "changed"
          ? result.state
          : "unknown";
      const version =
        (p.source === "restore" || p.source === "undo") &&
        state === "completed" &&
        typeof result.version === "number"
          ? result.version
          : undefined;
      await finish(
        state,
        version,
        p.source === "trash" &&
          state === "completed" &&
          typeof result.purgeAt === "string"
          ? result.purgeAt
          : undefined,
      );
      const updated = await current(c, user, id);
      if (
        p.source === "restore" ||
        p.source === "undo" ||
        p.source === "access" ||
        p.source === "trash" ||
        p.source === "signature" ||
        p.source === "attachment" ||
        p.source === "record" ||
        p.source === "ask_change"
      )
        await authorize(c, user, updated, false);
      return cached(updated);
    }
    const result = source?.decided?.result ?? (await bound.run(c.env, ctx));
    if (ctx.deferred) {
      await finishSystemAnswer(c.env, row, token);
      return { systemAsk: card, result };
    }
    const saved = await finishSystemAnswer(c.env, row, token, {
      optionId: pick,
      intent,
      result,
    });
    if (!saved.meta.changes) conflict();
  } catch (e) {
    await finishSystemAnswer(c.env, row, token);
    throw e;
  }
  return cached(await current(c, user, id));
}
