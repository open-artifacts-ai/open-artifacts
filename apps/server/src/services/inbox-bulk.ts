// #4145 Slice 2: Bulk inbox triage ("done" | "read" | "snooze" | "mute_source" | "withdraw")
// targeting bounded itemIds (1..50) or an ACL-checked artifactId (capped at 50).
// Reuses existing inbox-items (markRead), inbox-later (laterUntil),
// inbox (tellAsker), inbox-mutes (addMute / mutedSet), and page-reads ACL queries.
import {
  INBOX_BULK_MAX_ITEMS,
  type InboxBulkBody,
  type InboxBulkResponse,
  type InboxSnoozeUntil,
  STATUS_FOR,
} from "@oa/shared";
import { takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import {
  authorizePage,
  clearInboxLaterKeys,
  type InboxBulkTarget,
  type RequestCaller,
  readInboxAskForSnoozeNotice,
  readInboxBulkTargetsByArtifact,
  readInboxBulkTargetsByIds,
  recordInboxLaterKeys,
} from "../page-reads/index.js";
import type { StoredActor } from "../runtime/comments-store.js";
import { receiverCanOpen } from "./agent-requests.js";
import { notifyAskLater } from "./comment-agents.js";
import { askingAddress, withdrawAsk } from "./comments.js";
import { awayItem } from "./inbox-away.js";
import { markRead } from "./inbox-items.js";
import { laterUntil, laterWhen } from "./inbox-later.js";
import { addMute, mutedSet } from "./inbox-mutes.js";
import { instantAt, wall } from "./zone-time.js";

/** Maximum bulk triage requests one user may issue per minute. */
export const INBOX_BULK_WRITES_PER_MIN = 30;
/** Maximum future horizon allowed for explicit ISO snooze timestamps (1 year). */
const MAX_SNOOZE_AHEAD_MS = 365 * 24 * 60 * 60_000;

type MeCaller = Extract<RequestCaller, { kind: "user" }>;

/**
 * Resolves a bulk snooze `until` preset or explicit ISO datetime to epoch ms.
 * Rejects past timestamps or timestamps > 1 year ahead with 400 `bad_request`.
 */
export function resolveSnoozeUntilMs(
  until: InboxSnoozeUntil,
  nowMs: number,
  timeZone = "UTC",
): number {
  switch (until) {
    case "hour":
    case "1h":
      return laterUntil("hour", nowMs, timeZone);
    case "4h":
      return nowMs + 4 * 60 * 60_000;
    case "morning":
      return laterUntil("morning", nowMs, timeZone);
    case "tomorrow": {
      const w = wall(nowMs, timeZone);
      const t = new Date(Date.UTC(w.y, w.mo - 1, w.d + 1));
      return instantAt(
        timeZone,
        t.getUTCFullYear(),
        t.getUTCMonth() + 1,
        t.getUTCDate(),
        8,
      );
    }
    case "next_week": {
      const w = wall(nowMs, timeZone);
      const todayUtc = new Date(Date.UTC(w.y, w.mo - 1, w.d));
      const dow = todayUtc.getUTCDay(); // 0=Sun, 1=Mon, ...
      // Always advance to the next Monday (1..7 days ahead) at 08:00 local wall time.
      const daysAhead = (8 - dow) % 7 || 7;
      const nextMon = new Date(Date.UTC(w.y, w.mo - 1, w.d + daysAhead));
      return instantAt(
        timeZone,
        nextMon.getUTCFullYear(),
        nextMon.getUTCMonth() + 1,
        nextMon.getUTCDate(),
        8,
      );
    }
    default: {
      const ms = Date.parse(until);
      if (
        !Number.isFinite(ms) ||
        ms <= nowMs ||
        ms > nowMs + MAX_SNOOZE_AHEAD_MS
      ) {
        throw new ApiError(
          "bad_request",
          "Snooze timestamp must be in the future and within 1 year",
        );
      }
      return ms;
    }
  }
}

function agentIdentityFromActor(actorJson: string | null): string | null {
  if (!actorJson) return null;
  try {
    const actor = JSON.parse(actorJson) as StoredActor;
    const idn = actor.agent?.identity?.identityId;
    return typeof idn === "string" && idn.length > 0 ? idn : null;
  } catch {
    return null;
  }
}

function laterKeyOf(target: InboxBulkTarget): string | null {
  if (target.kind === "ask" || target.kind === "request") {
    return target.id;
  }
  return null;
}

async function notifySnoozedAsk(
  env: Env,
  who: MeCaller,
  ask: { artifactId: string; threadId: string; commentId: string },
  at: { until: number; when: string },
  opts?: { excludeMemory?: boolean },
): Promise<void> {
  try {
    const target = await readInboxAskForSnoozeNotice(env, who, ask, opts);
    if (!target) return;
    await notifyAskLater(
      env,
      target.artifactId,
      target.version,
      target.threadId,
      target.commentId,
      target.author.ref,
      await askingAddress(
        env,
        target.artifactId,
        target.threadId,
        target.author,
        target.createdAt,
      ),
      { userId: who.user.id, until: at.until, when: at.when },
    );
  } catch (e) {
    logWarn("inbox_later_notice_failed", e);
  }
}

/**
 * Executes a bulk inbox triage action for the authenticated caller `who`.
 * Enforces per-user rate limiting, strict per-user ownership, and page-reads ACLs.
 */
export async function bulkTriageInbox(
  env: Env,
  who: MeCaller,
  body: InboxBulkBody,
  opts?: {
    excludeMemory?: boolean;
    nowMs?: number;
    ctx?: Pick<ExecutionContext, "waitUntil">;
  },
): Promise<InboxBulkResponse> {
  const nowMs = opts?.nowMs ?? Date.now();

  // Validate snooze `until` BEFORE burning a rate-limit slot or touching D1.
  let snoozeUntilMs = 0;
  let snoozeZone = "UTC";
  if (body.action === "snooze") {
    snoozeZone = body.timeZone ?? "UTC";
    snoozeUntilMs = resolveSnoozeUntilMs(body.until, nowMs, snoozeZone);
  }

  const minute = new Date(nowMs).toISOString().slice(0, 16);
  if (
    (await takeAll(env, [
      [`inbox_bulk:${who.user.id}`, INBOX_BULK_WRITES_PER_MIN, minute],
    ])) !== -1
  ) {
    throw new ApiError(
      "rate_limited",
      "Too many bulk triage requests. Try again shortly.",
    );
  }

  // --------------------------------------------------------------- artifactId mode
  if (body.artifactId !== undefined) {
    const res = await readInboxBulkTargetsByArtifact(
      env,
      who,
      body.artifactId,
      {
        action: body.action,
        muteKind:
          body.action === "mute_source" ? (body.muteKind ?? "page") : undefined,
        limit: INBOX_BULK_MAX_ITEMS,
        excludeMemory: opts?.excludeMemory,
        nowMs,
      },
    );
    if (!res.readable) {
      // Uniform 404 for nonexistent, deleted, or inaccessible artifactId (no oracle).
      throw new ApiError("not_found", "Not found");
    }

    if (body.action === "withdraw")
      return applyWithdraw(env, who, res.items, res.items.length);

    if (body.action === "mute_source") {
      return applyMuteSourceForArtifact(
        env,
        who,
        body.artifactId,
        res.items,
        body.muteKind ?? "page",
      );
    }

    if (body.action === "read" || body.action === "done") {
      return applyReadOrDone(env, who, body.action, res.items, []);
    }

    if (body.action === "unsnooze") {
      return applyUnsnooze(env, who, res.items, res.items.length);
    }

    // body.action === "snooze"
    return applySnooze(env, who, res.items, res.items.length, {
      untilMs: snoozeUntilMs,
      ctx: opts?.ctx,
      zone: snoozeZone,
      nowMs,
      excludeMemory: opts?.excludeMemory,
    });
  }

  // --------------------------------------------------------------- itemIds mode
  const requestedIds = body.itemIds ?? [];
  const resolvedMap = await readInboxBulkTargetsByIds(env, who, requestedIds, {
    excludeMemory: opts?.excludeMemory,
    nowMs,
  });

  if (body.action === "withdraw")
    return applyWithdraw(
      env,
      who,
      [...resolvedMap.values()],
      requestedIds.length,
    );

  if (body.action === "read" || body.action === "done") {
    const seen = new Set<string>();
    const targets: InboxBulkTarget[] = [];
    const requestedAwayIds: string[] = [];
    let unresolvedCount = 0;
    for (const id of requestedIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (id.startsWith("away:")) {
        requestedAwayIds.push(id);
        continue;
      }
      const t = resolvedMap.get(id);
      if (t) targets.push(t);
      else unresolvedCount += 1;
    }
    const validAwayIds: string[] = [];
    if (requestedAwayIds.length > 0) {
      const currentAway = await awayItem(env, who, nowMs, {
        excludeMemory: opts?.excludeMemory,
      });
      if (currentAway && requestedAwayIds.includes(currentAway.id)) {
        validAwayIds.push(currentAway.id);
      }
    }
    const result = await applyReadOrDone(
      env,
      who,
      body.action,
      targets,
      validAwayIds,
    );
    if (unresolvedCount > 0) {
      result.skipped += unresolvedCount;
    }
    return {
      ok: true,
      action: body.action,
      updated: result.updated,
      skipped: Math.max(0, requestedIds.length - result.updated),
    };
  }

  if (body.action === "snooze") {
    const seen = new Set<string>();
    const targets: InboxBulkTarget[] = [];
    for (const id of requestedIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const t = resolvedMap.get(id);
      if (t) targets.push(t);
    }
    return applySnooze(env, who, targets, requestedIds.length, {
      untilMs: snoozeUntilMs,
      ctx: opts?.ctx,
      zone: snoozeZone,
      nowMs,
      excludeMemory: opts?.excludeMemory,
    });
  }

  if (body.action === "unsnooze") {
    const seen = new Set<string>();
    const targets: InboxBulkTarget[] = [];
    for (const id of requestedIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const t = resolvedMap.get(id);
      if (t) targets.push(t);
    }
    return applyUnsnooze(env, who, targets, requestedIds.length);
  }

  // body.action === "mute_source" (itemIds mode)
  return applyMuteSourceForIds(
    env,
    who,
    requestedIds,
    resolvedMap,
    body.muteKind ?? "page",
  );
}

async function applyWithdraw(
  env: Env,
  who: MeCaller,
  targets: readonly InboxBulkTarget[],
  totalRequested: number,
): Promise<InboxBulkResponse> {
  const asks = targets.filter((t) => t.kind === "ask");
  const updatedIds: string[] = [];
  const pages = new Map<string, Promise<boolean>>();
  let failure: unknown;
  const width = 4;
  for (let i = 0; i < asks.length; i += width) {
    const results = await Promise.allSettled(
      asks.slice(i, i + width).map(async (ask) => {
        // Inbox visibility alone doesn't grant comments.write. Check once per page,
        // then let the same mutation as the row button verify each live ask.
        let allowed = pages.get(ask.artifactId);
        if (!allowed) {
          allowed = authorizePage(
            env,
            who,
            ask.artifactId,
            "comments.write",
          ).then(({ artifact }) => artifact.comments === 1);
          pages.set(ask.artifactId, allowed);
        }
        if (!(await allowed)) return;
        // The bulk route requires an interactive browser session.
        const changed = await withdrawAsk(
          env,
          ask.artifactId,
          ask.threadId,
          ask.commentId,
          { kind: "user", id: who.user.id, typed: true },
          null,
        );
        if (changed) return ask.id;
      }),
    );
    for (const result of results) {
      if (result.status === "fulfilled") {
        if (result.value) updatedIds.push(result.value);
      } else if (
        !(result.reason instanceof ApiError) ||
        STATUS_FOR[result.reason.code] >= 500 ||
        result.reason.code === "rate_limited"
      ) {
        failure ??= result.reason;
      }
    }
  }
  const updated = updatedIds.length;
  if (failure && !updated) throw failure;
  if (failure) logWarn("inbox_withdraw_partial", failure);
  await clearInboxLaterKeys(env, who, updatedIds);
  return {
    ok: true,
    action: "withdraw",
    updated,
    skipped: totalRequested - updated,
    ...(updated && updated < totalRequested ? { updatedIds } : {}),
  };
}

async function applyReadOrDone(
  env: Env,
  who: MeCaller,
  action: "read" | "done",
  targets: readonly InboxBulkTarget[],
  awayIds: readonly string[],
): Promise<InboxBulkResponse> {
  const unreadItemIds: string[] = [];
  const doneMentionLaterKeys: string[] = [];

  for (const t of targets) {
    if (t.kind !== "inbox_item") continue;
    if (t.readAt === null) {
      unreadItemIds.push(t.id);
      if (action === "done" && t.inboxLevel === "needs_you") {
        doneMentionLaterKeys.push(`mention:${t.id}`);
      }
    }
  }

  const idsToMark = [...unreadItemIds, ...awayIds];
  const updated =
    idsToMark.length > 0 ? await markRead(env, who.user.id, idsToMark) : 0;

  if (action === "done" && doneMentionLaterKeys.length > 0) {
    await clearInboxLaterKeys(env, who, doneMentionLaterKeys);
  }

  const totalCount = targets.length + awayIds.length;
  return {
    ok: true,
    action,
    updated,
    skipped: Math.max(0, totalCount - updated),
  };
}

async function applySnooze(
  env: Env,
  who: MeCaller,
  targets: readonly InboxBulkTarget[],
  totalRequested: number,
  at: {
    untilMs: number;
    zone: string;
    nowMs: number;
    excludeMemory?: boolean;
    ctx?: Pick<ExecutionContext, "waitUntil">;
  },
): Promise<InboxBulkResponse> {
  const candidates = await Promise.all(
    targets.map(async (target) => {
      if (target.kind === "inbox_item" && target.readAt !== null) return null;
      if (
        target.kind === "request" &&
        !(await receiverCanOpen(env, who, target.artifactId))
      )
        return null;
      const key = laterKeyOf(target);
      return key ? { key, target } : null;
    }),
  );
  const eligible = candidates.filter((c) => c !== null);
  const written = await recordInboxLaterKeys(
    env,
    who,
    eligible.map((c) => c.key),
    at.untilMs,
    at.nowMs,
    at.ctx,
  );
  const changed = eligible
    .filter((c) => written.has(c.key))
    .map((c) => c.target);
  const asks = changed.filter((t) => t.kind === "ask");
  if (asks.length) {
    const deliver = async () => {
      const time = {
        until: at.untilMs,
        when: laterWhen(at.untilMs, at.nowMs, at.zone),
      };
      // Bound the number of concurrent notice lookups and Bus calls per Worker.
      const width = 4;
      for (let i = 0; i < asks.length; i += width) {
        await Promise.allSettled(
          asks.slice(i, i + width).map((ask) =>
            notifySnoozedAsk(env, who, ask, time, {
              excludeMemory: at.excludeMemory,
            }),
          ),
        );
      }
    };
    if (at.ctx) at.ctx.waitUntil(deliver());
    else await deliver();
  }
  const updated = written.size;
  return {
    ok: true,
    action: "snooze",
    updated,
    // Partial Undo must never wake a skipped item.
    ...(updated && updated < totalRequested
      ? { updatedIds: changed.map((t) => t.id) }
      : {}),
    skipped: Math.max(0, totalRequested - updated),
  };
}

async function applyUnsnooze(
  env: Env,
  who: MeCaller,
  targets: readonly InboxBulkTarget[],
  totalRequested: number,
): Promise<InboxBulkResponse> {
  const keysToRemove: string[] = [];
  for (const t of targets) {
    const key = laterKeyOf(t);
    if (key) keysToRemove.push(key);
  }
  const cleared =
    keysToRemove.length > 0
      ? await clearInboxLaterKeys(env, who, keysToRemove)
      : 0;
  return {
    ok: true,
    action: "unsnooze",
    updated: cleared,
    skipped: Math.max(0, totalRequested - cleared),
  };
}

async function applyMuteSourceForArtifact(
  env: Env,
  who: MeCaller,
  artifactId: string,
  targets: readonly InboxBulkTarget[],
  muteKind: "page" | "agent",
): Promise<InboxBulkResponse> {
  const muted = await mutedSet(env, who.user.id);

  if (muteKind === "page") {
    if (muted.pages.has(artifactId)) {
      return { ok: true, action: "mute_source", updated: 0, skipped: 1 };
    }
    await addMute(env, who.user, { kind: "page", id: artifactId });
    return { ok: true, action: "mute_source", updated: 1, skipped: 0 };
  }

  // muteKind === "agent": mute distinct agent actors seen on this artifact's items.
  let updated = 0;
  let skipped = 0;
  for (const t of targets) {
    const actorJson =
      t.kind === "inbox_item" || t.kind === "ask" ? t.actorJson : null;
    const identityId = agentIdentityFromActor(actorJson);
    if (!identityId || muted.agents.has(identityId)) {
      skipped += 1;
      continue;
    }
    try {
      await addMute(env, who.user, { kind: "agent", id: identityId });
      muted.agents.add(identityId);
      updated += 1;
    } catch (e) {
      if (e instanceof ApiError && e.code === "not_found") {
        skipped += 1;
        continue;
      }
      throw e;
    }
  }
  return { ok: true, action: "mute_source", updated, skipped };
}

async function applyMuteSourceForIds(
  env: Env,
  who: MeCaller,
  requestedIds: readonly string[],
  resolvedMap: ReadonlyMap<string, InboxBulkTarget>,
  muteKind: "page" | "agent",
): Promise<InboxBulkResponse> {
  const muted = await mutedSet(env, who.user.id);
  let updated = 0;
  let skipped = 0;

  for (const id of requestedIds) {
    const t = resolvedMap.get(id);
    if (!t) {
      skipped += 1;
      continue;
    }
    if (muteKind === "agent") {
      const actorJson =
        t.kind === "inbox_item" || t.kind === "ask" ? t.actorJson : null;
      const identityId = agentIdentityFromActor(actorJson);
      if (!identityId || muted.agents.has(identityId)) {
        skipped += 1;
        continue;
      }
      try {
        await addMute(env, who.user, { kind: "agent", id: identityId });
        muted.agents.add(identityId);
        updated += 1;
      } catch (e) {
        if (e instanceof ApiError && e.code === "not_found") {
          skipped += 1;
          continue;
        }
        throw e;
      }
    } else {
      if (muted.pages.has(t.artifactId)) {
        skipped += 1;
        continue;
      }
      try {
        await addMute(env, who.user, { kind: "page", id: t.artifactId });
        muted.pages.add(t.artifactId);
        updated += 1;
      } catch (e) {
        if (e instanceof ApiError && e.code === "not_found") {
          skipped += 1;
          continue;
        }
        throw e;
      }
    }
  }

  return { ok: true, action: "mute_source", updated, skipped };
}
