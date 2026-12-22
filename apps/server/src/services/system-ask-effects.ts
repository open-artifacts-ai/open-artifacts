import {
  AI_CONNECTORS_FLAG,
  type Member,
  type SystemAskAnswerBody,
} from "@oa/shared";
import type { z } from "zod";
import { assistant } from "../ai/assistant-stub.js";
import { callerOf, capOfCaller, suspendedMember } from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { type SystemRow, systemRef, systemRows } from "../db/system-asks.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { readHeldAskStates } from "../page-reads/index.js";
import { allow, notNow } from "./agent-requests.js";
import { conflict, type Handler, register } from "./ask-effect-registry.js";
import {
  decideBusLinkProposal,
  decideBusReachProposal,
  decideBusRoleProposal,
  roleDecisionResult,
  roleProposalForAsk,
  viewBusLinkProposal,
  viewBusReachProposal,
} from "./bus.js";
import { applyInstanceConfigOperation } from "./instance-config-apply.js";
import { assertConfigCurrent } from "./instance-config-diff.js";
import {
  decideStreamKeyRequest,
  REQUEST_TTL_MS,
  streamRequests,
} from "./stream-key-approval.js";
import {
  accessPayload,
  askChangePayload,
  attachmentPayload,
  busBinding,
  configChangePayload,
  heldBinding,
  heldPayload,
  memoryForgetPayload,
  reachLinkPayload,
  recordPayload,
  restorePayload,
  roleBinding,
  rolePayload,
  sameCard,
  signaturePayload,
  streamBinding,
  streamPayload,
  systemId,
  trashPayload,
  undoPayload,
} from "./system-ask-bindings.js";

// Original browser pages need the hub's detailed refusal or success copy.
// Keep it local to this request, outside the public result and receipt.
export type FormDecision = {
  role?: Awaited<ReturnType<typeof decideBusRoleProposal>>;
  reach?: Awaited<ReturnType<typeof decideBusReachProposal>>;
  link?: Awaited<ReturnType<typeof decideBusLinkProposal>>;
};
export type SystemContext = {
  form?: FormDecision;
  user: Member;
  body: SystemAskAnswerBody;
  /** A one-time role link lapses sooner than the dashboard card. The link's
   * secret only lives for the original form POST; never persist or return it. */
  roleSecret?: string;
  deferred?: boolean;
  /** The verified Workspace domain of the approving login (#2520). */
  sessionHd?: string | null;
};

/** The domain record can outlive a worker which committed the mutation
 * and lost its reply before finalizing D1. Recover only the same outcome,
 * never execute a second time or infer an answer from a missing record. */
type Source = {
  card: SystemRow;
  decided?: { optionId: string; result: Record<string, unknown> };
};

function systemEffect<P extends Parameters<typeof systemId>[0]>(
  schema: z.ZodType<P>,
  read: (
    env: Env,
    actorId: string,
    p: P,
    body?: SystemAskAnswerBody,
  ) => Promise<Source | undefined>,
  decide: Handler<P, SystemContext>,
) {
  const entry = register({
    schema,
    cardRef: (p: P) => systemRef(systemId(p)),
    execute: decide,
    cancel: decide,
  });
  return {
    ...entry,
    async source(env: Env, row: SystemRow, body?: SystemAskAnswerBody) {
      const current = await read(
        env,
        row.actorId,
        entry.parse(row).payload,
        body,
      );
      return sameCard(row, current?.card) ? current : undefined;
    },
  };
}

const stream: Handler<z.infer<typeof streamPayload>, SystemContext> = async (
  env,
  c,
  e,
  pick,
) => {
  const [request] = await streamRequests(env, c.user.id, e.payload.id);
  if (
    !request ||
    request.streamName !== e.payload.stream ||
    request.machineId !== e.payload.machineId
  )
    conflict();
  const approve = pick === e.confirmOptionId;
  if (request.outcome !== "pending" || request.expiresAt !== e.expiresAt)
    conflict();
  return decideStreamKeyRequest(env, request, approve, c.body.label);
};

const role: Handler<z.infer<typeof rolePayload>, SystemContext> = async (
  env,
  c,
  e,
  pick,
) => {
  const decided = await decideBusRoleProposal(
    env,
    c.user.id,
    c.roleSecret ?? { id: e.payload.id },
    pick === e.confirmOptionId ? "confirm" : "reject",
  );
  if (c.form) c.form.role = decided;
  const { proposal } = roleDecisionResult(decided);
  return { status: proposal.status };
};

const namespace: Handler<
  z.infer<typeof reachLinkPayload>,
  SystemContext
> = async (env, c, e, pick) => {
  const key = { id: e.payload.id };
  const decision = pick === e.confirmOptionId ? "confirm" : "reject";
  const reply = c.form ?? {};
  if (e.payload.source === "link")
    reply.link = await decideBusLinkProposal(env, c.user.id, key, decision);
  else
    reply.reach = await decideBusReachProposal(env, c.user.id, key, decision);
  const r = reply[e.payload.source];
  if (!r) conflict();
  if (r.ok) return { noop: r.noop };
  if (r.reason === "rejected") return { rejected: true };
  throw new ApiError("conflict", "This proposal is no longer available.", {
    reason: r.reason,
  });
};

const held: Handler<z.infer<typeof heldPayload>, SystemContext> = async (
  env,
  c,
  e,
  pick,
) => {
  const [current] = await readHeldAskStates(env, c.user.id, e.payload.id);
  if (!current || (await heldBinding(c.user.id, current)).askRef !== e.askRef)
    conflict();
  if (pick === e.cancelOptionId) {
    await notNow(env, c.user.id, current.id);
    // Quieting is local to this snapshot. The request remains held and
    // becomes a new card when quiet_until elapses.
    return { quieted: true };
  }
  const input = c.body.allow;
  const eligible = new Set<string>(JSON.parse(current.selection));
  if (!input || input.items.some((i) => !eligible.has(i.commentId)))
    throw new ApiError("bad_request", "Select the held requests you reviewed.");
  const result = await allow(
    env,
    c.user.id,
    current.id,
    input,
    Date.now(),
    true,
    { requireRelease: true },
  );
  // Changed words or a full delivery budget can leave the entire selection
  // pending. A fresh review must still be able to release it.
  if (!result.sent) c.deferred = true;
  return result;
};

const configChange: Handler<
  z.infer<typeof configChangePayload>,
  SystemContext
> = async (env, c, e, pick) => {
  if (pick === e.cancelOptionId) {
    return { rejected: true, operation: e.payload.operation };
  }
  // The approval covers one before/after pair. Refuse it once either moved.
  await assertConfigCurrent(env, c.user, e.payload);
  if (e.payload.connectorOp) {
    const op = e.payload.connectorOp;
    const flags = await runtimeFlags(env, c.user, undefined, {
      allowStale: false,
    });
    if (!flags[AI_CONNECTORS_FLAG]) {
      throw new ApiError(
        "not_found",
        "Connectors are not enabled on this instance.",
      );
    }
    const caller = callerOf(c.user);
    if (
      !orgCan(c.user, "mcp.connect", {
        cap: capOfCaller(caller),
        suspended: suspendedMember(c.user),
      })
    ) {
      throw new ApiError(
        "forbidden",
        "You do not have permission to manage connectors.",
      );
    }
    if (!env.ASSISTANT_AGENT) {
      throw new ApiError(
        "ai_unavailable",
        "Connectors are currently unavailable.",
      );
    }
    const stub = assistant(env, c.user.id);
    if (op.action === "start_oauth") {
      const res = await stub.manage({
        op: "start",
        input: {
          ...(op.presetId ? { presetId: op.presetId } : {}),
          ...(op.connectorId ? { connectorId: op.connectorId } : {}),
          ...(op.serverUrl ? { serverUrl: op.serverUrl } : {}),
          ...(op.name ? { name: op.name } : {}),
          ...(op.returnTo ? { returnTo: op.returnTo } : {}),
        },
      });
      if (res.error) throw new ApiError(res.error.code, res.error.message);
      const flow = (res.data ?? {}) as { authorizeUrl?: string };
      return {
        applied: true,
        status: "awaiting_browser_oauth",
        authorizeUrl: flow.authorizeUrl ?? null,
      };
    }
    if (!op.connectorId) conflict();
    if (op.action === "disconnect") {
      const res = await stub.manage({ op: "delete", id: op.connectorId });
      if (res.error) throw new ApiError(res.error.code, res.error.message);
      return { applied: true, connector: res.data };
    }
    if (op.assistantKey !== undefined && op.enabled !== undefined) {
      const res = await stub.manage({
        op: "attach",
        id: op.connectorId,
        key: op.assistantKey,
        enabled: op.enabled,
      });
      if (res.error) throw new ApiError(res.error.code, res.error.message);
      return { applied: true, connector: res.data };
    }
    if (op.writePolicy !== undefined) {
      const res = await stub.manage({
        op: "patch",
        id: op.connectorId,
        input: { writePolicy: op.writePolicy },
      });
      if (res.error) throw new ApiError(res.error.code, res.error.message);
      return { applied: true, connector: res.data };
    }
    conflict();
  }
  const applied = await applyInstanceConfigOperation(
    env,
    c.user,
    e.payload.operation,
    e.payload.targetId,
    e.payload.patch,
    undefined,
    c.sessionHd,
  );
  return { applied: true, operation: e.payload.operation, result: applied };
};

function privatePageEffect<
  P extends
    | z.infer<typeof restorePayload>
    | z.infer<typeof undoPayload>
    | z.infer<typeof signaturePayload>
    | z.infer<typeof accessPayload>
    | z.infer<typeof trashPayload>
    | z.infer<typeof attachmentPayload>
    | z.infer<typeof askChangePayload>
    | z.infer<typeof recordPayload>,
>(schema: z.ZodType<P>) {
  return systemEffect(
    schema,
    async (env, actor, p) => {
      const id = systemId(p);
      const row = (await systemRows(env, actor, [id])).get(id);
      if (row) return { card: row };
    },
    async (env, c, e, pick) => {
      if (pick === e.cancelOptionId) return { state: "cancelled" };
      const row = (await systemRows(env, c.user.id, [e.id])).get(e.id);
      if (row?.status !== "committed" || row.payloadJson !== e.payloadJson)
        conflict();
      if (row.kind === "assistant_access") {
        const { executeApprovedAccess } = await import("../ai/access.js");
        return executeApprovedAccess(env, c.user, row);
      }
      if (row.kind === "assistant_trash") {
        const { executeApprovedTrash } = await import("../ai/trash.js");
        return executeApprovedTrash(env, c.user, row);
      }
      if (row.kind === "assistant_signature") {
        const { executeApprovedSignature } = await import("../ai/signature.js");
        return executeApprovedSignature(env, c.user, row);
      }
      if (row.kind === "assistant_attachment") {
        const { executeApprovedAttachment } = await import(
          "../ai/attachment.js"
        );
        return executeApprovedAttachment(env, c.user, row);
      }
      if (row.kind === "assistant_ask_change") {
        const { executeApprovedAskChange } = await import(
          "../ai/ask-change.js"
        );
        return executeApprovedAskChange(env, c.user, row);
      }
      if (row.kind === "assistant_record_delete") {
        const { executeApprovedRemoval } = await import(
          "../ai/record-delete.js"
        );
        return executeApprovedRemoval(env, c.user, row);
      }
      const { executeApprovedRestore } = await import("../ai/restore.js");
      return executeApprovedRestore(env, c.user, row);
    },
  );
}

export const systemEffects = {
  stream_key_mint: systemEffect(
    streamPayload,
    async (env, actor, p, body) => {
      const [r] = await streamRequests(env, actor, p.id);
      if (!r || r.outcome === "failed") return;
      if (r.outcome === "pending") return { card: streamBinding(actor, r) };
      // Approval replaces expires_at with the CLI claim deadline. The original
      // deadline is fixed at creation time and can never be extended by a pick.
      const approved = r.outcome === "approved";
      if (approved && r.approvedLabel !== (body?.label ?? r.label)) return;
      const card = streamBinding(actor, {
        ...r,
        expiresAt: approved ? r.createdAt + REQUEST_TTL_MS : r.expiresAt,
      });
      return {
        card,
        decided: {
          optionId: approved ? "approve" : "deny",
          result: { outcome: r.outcome },
        },
      };
    },
    stream,
  ),
  bus_role_handover: systemEffect(
    rolePayload,
    async (env, actor, p) => {
      const r = await roleProposalForAsk(env, actor, p.id);
      if (!r || r.status === "expired") return;
      const card = roleBinding(actor, r, r.createdAt);
      if (r.status === "pending") return { card };
      if (r.status === "applied" || r.reason === "rejected")
        return {
          card,
          decided: {
            optionId: r.status === "applied" ? "confirm" : "reject",
            result: { status: r.status },
          },
        };
    },
    role,
  ),
  bus_reach_link: systemEffect(
    reachLinkPayload,
    async (env, actor, p) => {
      const view =
        p.source === "link" ? viewBusLinkProposal : viewBusReachProposal;
      const r = await view(env, actor, { id: p.id });
      if (!r?.proposal) return;
      const card = busBinding(actor, r.proposal);
      if (r.ok) return { card };
      if (r.proposal.status === "applied")
        return {
          card,
          decided: {
            optionId: "confirm",
            result: { noop: r.proposal.reason === "noop" },
          },
        };
      if (r.proposal.status === "refused" && r.proposal.reason === "rejected")
        return {
          card,
          decided: { optionId: "reject", result: { rejected: true } },
        };
    },
    namespace,
  ),
  held_agent_request: systemEffect(
    heldPayload,
    async (env, actor, p) => {
      const [r] = await readHeldAskStates(env, actor, p.id);
      if (r) return { card: await heldBinding(actor, r) };
    },
    held,
  ),
  assistant_version_restore: privatePageEffect(restorePayload),
  assistant_design_undo: privatePageEffect(undoPayload),
  assistant_record_delete: privatePageEffect(recordPayload),
  assistant_signature: privatePageEffect(signaturePayload),
  assistant_access: privatePageEffect(accessPayload),
  assistant_trash: privatePageEffect(trashPayload),
  assistant_attachment: privatePageEffect(attachmentPayload),
  assistant_ask_change: privatePageEffect(askChangePayload),
  assistant_memory_forget: systemEffect(
    memoryForgetPayload,
    async (env, actor, p) => {
      const id = systemId(p);
      const row = (await systemRows(env, actor, [id])).get(id);
      if (row) return { card: row };
    },
    async (env, c, e, pick) => {
      if (pick === e.cancelOptionId) return { state: "cancelled" };
      const row = (await systemRows(env, c.user.id, [e.id])).get(e.id);
      if (row?.status !== "committed" || row.payloadJson !== e.payloadJson)
        conflict();
      const { executeApprovedForget } = await import("../ai/memory-forget.js");
      return { state: await executeApprovedForget(env, c.user, row) };
    },
  ),
  instance_config_change: systemEffect(
    configChangePayload,
    async (env, actor, p) => {
      const id = systemId(p);
      const row = (await systemRows(env, actor, [id])).get(id);
      if (row) return { card: row };
    },
    configChange,
  ),
};
