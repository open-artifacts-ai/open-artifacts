import {
  type InboxItem,
  MCP_INSTANCE_CONFIG_FLAG,
  type Member,
  STREAMS_FLAG,
} from "@oa/shared";
import { accessAvailable, canReviewAccess } from "../ai/access.js";
import { canReviewAskChange } from "../ai/ask-change.js";
import { attachmentAvailable, canReviewAttachment } from "../ai/attachment.js";
import { forgetAvailable } from "../ai/memory-forget.js";
import { canReviewRecord } from "../ai/record-delete.js";
import { canReviewRestore, restoreAvailable } from "../ai/restore.js";
import { canReviewSignature } from "../ai/signature.js";
import { signatureAvailable } from "../ai/signature-preview.js";
import { canReviewTrash, trashAvailable } from "../ai/trash.js";
import { canReviewWatch, refreshStopCredits } from "../ai/watch-decision.js";
import { watchReviewEnabled } from "../ai/watch-review.js";
import { canConnect } from "../auth/agents.js";
import { orgCan } from "../auth/policy.js";
import {
  MAX_PENDING_REVISIONS,
  pendingSystemRowsByKind,
  type SystemRow,
} from "../db/system-asks.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { logWarn } from "../log.js";
import { readHeldAskStates } from "../page-reads/index.js";
import { busOn, pendingNamespaceProposals } from "./bus.js";
import { streamRequests } from "./stream-key-approval.js";
import {
  busBinding,
  heldBinding,
  payloadOf,
  pendingBindings,
  roleBinding,
  streamBinding,
  systemCard,
} from "./system-ask-bindings.js";
import type { SystemInboxAccess } from "./system-asks.js";

/** Only ids minted by domain adapters can be destinations.
 * A namespace fragment is a reference scoped to the signed-in member. */
export function systemHref(id: string) {
  if (id.startsWith("stream_"))
    return `/bus/stream-keys/approve/${encodeURIComponent(id.slice(7))}`;
  if (id.startsWith("link_")) return `/bus/links/confirm#system:${id}`;
  if (id.startsWith("reach_")) return `/bus/reach/confirm#system:${id}`;
  if (id.startsWith("config_"))
    return `/inbox?system=${encodeURIComponent(id)}`;
  return "/inbox";
}

/** Reconcile from live sources, including proposals opened on an older
 * worker. Membership, bus, stream and instance-config gates are independent of asks.system. */
export async function standaloneSources(env: Env, user: Member, now: number) {
  if (!canConnect(user)) return [];
  const hasBus = busOn(env);
  const flags = await runtimeFlags(env, user, undefined, { allowStale: false });
  const [proposals, streams, configChanges] = await Promise.all([
    hasBus
      ? pendingNamespaceProposals(env, user.id).catch((e) => {
          logWarn("inbox_namespace_proposals_failed", e);
          return [];
        })
      : [],
    hasBus &&
    env.STREAM_HUB &&
    orgCan(user, "tokens.create") &&
    flags[STREAMS_FLAG]
      ? streamRequests(env, user.id, undefined, now)
      : [],
    flags[MCP_INSTANCE_CONFIG_FLAG]
      ? pendingSystemRowsByKind(
          env,
          user.id,
          "instance_config_change",
          now,
        ).catch((e) => {
          logWarn("inbox_config_changes_failed", e);
          return [];
        })
      : [],
  ]);
  return [
    ...proposals.map((p) => busBinding(user.id, p)),
    ...streams.map((r) => streamBinding(user.id, r)),
    ...configChanges,
  ];
}

/** One item per effect. The old role and request envelopes keep their
 * existing ids, snoozes, navigation and native confirmation controls. */
export async function systemInboxItems(
  env: Env,
  user: Member,
  requests: InboxItem[],
  roles: InboxItem[],
  now: number,
  access: SystemInboxAccess,
): Promise<InboxItem[]> {
  // Private proposals belong only to the owner's interactive Inbox.
  // standaloneSources also feeds push delivery. Keep private reviews out of it.
  const [standalone, held, privateReviews] = await Promise.all([
    standaloneSources(env, user, now),
    requests.length ? readHeldAskStates(env, user.id, undefined, now) : [],
    canConnect(user)
      ? runtimeFlags(env, user, undefined, { allowStale: false })
          .then(async (flags) => {
            const [
              memory,
              restores,
              undos,
              removals,
              askChanges,
              attachments,
              signatures,
              accessRows,
              watches,
              trash,
            ] = await Promise.all([
              forgetAvailable(flags)
                ? pendingSystemRowsByKind(
                    env,
                    user.id,
                    "assistant_memory_forget",
                    now,
                  ).catch(() => [])
                : [],
              restoreAvailable(flags)
                ? pendingSystemRowsByKind(
                    env,
                    user.id,
                    "assistant_version_restore",
                    now,
                    MAX_PENDING_REVISIONS,
                  ).catch(() => [])
                : [],
              restoreAvailable(flags, "undo")
                ? pendingSystemRowsByKind(
                    env,
                    user.id,
                    "assistant_design_undo",
                    now,
                    MAX_PENDING_REVISIONS,
                  ).catch(() => [])
                : [],
              restoreAvailable(flags)
                ? pendingSystemRowsByKind(
                    env,
                    user.id,
                    "assistant_record_delete",
                    now,
                    MAX_PENDING_REVISIONS,
                  ).catch(() => [])
                : [],
              restoreAvailable(flags)
                ? pendingSystemRowsByKind(
                    env,
                    user.id,
                    "assistant_ask_change",
                    now,
                    MAX_PENDING_REVISIONS,
                  ).catch(() => [])
                : [],
              attachmentAvailable(flags)
                ? pendingSystemRowsByKind(
                    env,
                    user.id,
                    "assistant_attachment",
                    now,
                    MAX_PENDING_REVISIONS,
                  ).catch(() => [])
                : [],
              signatureAvailable(flags)
                ? pendingSystemRowsByKind(
                    env,
                    user.id,
                    "assistant_signature",
                    now,
                    MAX_PENDING_REVISIONS,
                  ).catch(() => [])
                : [],
              accessAvailable(flags)
                ? pendingSystemRowsByKind(
                    env,
                    user.id,
                    "assistant_access",
                    now,
                    MAX_PENDING_REVISIONS,
                  ).catch(() => [])
                : [],
              watchReviewEnabled(flags)
                ? pendingSystemRowsByKind(
                    env,
                    user.id,
                    "assistant_watch",
                    now,
                    MAX_PENDING_REVISIONS,
                  ).catch(() => [])
                : [],
              trashAvailable(flags, false)
                ? pendingSystemRowsByKind(
                    env,
                    user.id,
                    "assistant_trash",
                    now,
                    MAX_PENDING_REVISIONS,
                  ).catch(() => [])
                : [],
            ]);
            const visible = await Promise.all(
              [
                ...restores,
                ...undos,
                ...removals,
                ...askChanges,
                ...attachments,
                ...signatures,
                ...accessRows,
                ...watches,
                ...trash,
              ]
                .slice(0, MAX_PENDING_REVISIONS)
                .map(async (row) => {
                  try {
                    const p = payloadOf(row);
                    if (p.source === "watch")
                      return (await canReviewWatch(env, user, p)) ? [row] : [];
                    if (p.source === "access")
                      return (await canReviewAccess(env, user, p)) ? [row] : [];
                    if (p.source === "trash")
                      return (await canReviewTrash(env, user, p)) ? [row] : [];
                    if (p.source === "signature")
                      return (await canReviewSignature(env, user, p))
                        ? [row]
                        : [];
                    if (p.source === "attachment")
                      return (await canReviewAttachment(env, user, p))
                        ? [row]
                        : [];
                    if (p.source === "ask_change")
                      return (await canReviewAskChange(env, user, p))
                        ? [row]
                        : [];
                    if (p.source === "record")
                      return (await canReviewRecord(env, user, p)) ? [row] : [];
                    return (p.source === "restore" || p.source === "undo") &&
                      (await canReviewRestore(env, user, p))
                      ? [row]
                      : [];
                  } catch {
                    return [];
                  }
                }),
            );
            return [...memory, ...visible.flat()];
          })
          .catch(() => [])
      : [],
  ]);
  const sourceByRequest = new Map(held.map((r) => [`request:${r.id}`, r]));
  const sources: SystemRow[] = [...standalone];
  const envelopes = new Map<string, InboxItem>();
  for (const item of [...requests, ...roles]) {
    const request = sourceByRequest.get(item.id);
    const source = item.role
      ? roleBinding(user.id, item.role, item.createdAt)
      : request
        ? await heldBinding(user.id, request)
        : undefined;
    if (!source) continue;
    sources.push(source);
    envelopes.set(source.id, item);
  }
  const pending = await pendingBindings(env, user.id, sources);
  const items = [...pending.values(), ...privateReviews].map(
    (row): InboxItem => {
      const systemAsk = systemCard(row, user);
      // Keep the addressable review link while the session needs a step-up.
      // Redact before search, facets, grouping and Snooze see the item.
      if (systemAsk.kind === "bus_reach_link" && access !== "details")
        systemAsk.ask.question = row.id.startsWith("link_")
          ? "Confirm a link change"
          : "Confirm a reach change";
      const envelope = envelopes.get(row.id);
      if (envelope) return { ...envelope, systemAsk };
      return {
        id: row.askRef,
        level: "needs_you",
        kind: "ask",
        urgency: "approval",
        actor: null,
        artifact: null,
        text: systemAsk.ask.question,
        href: systemHref(row.id),
        createdAt: systemAsk.createdAt,
        readAt: null,
        systemAsk,
      };
    },
  );
  await Promise.all(
    items.map((item) =>
      item.systemAsk?.watchReview
        ? refreshStopCredits(env, user, item.systemAsk.watchReview)
        : undefined,
    ),
  );
  return items;
}
