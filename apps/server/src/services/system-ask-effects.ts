import type { Member, SystemAskAnswerBody } from "@oa/shared";
import type { z } from "zod";
import { assistant } from "../ai/assistant-stub.js";
import { type SystemRow, systemRef, systemRows } from "../db/system-asks.js";
import type { Env } from "../env.js";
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
import {
  decideStreamKeyRequest,
  REQUEST_TTL_MS,
  streamRequests,
} from "./stream-key-approval.js";
import {
  busBinding,
  configChangePayload,
  heldBinding,
  heldPayload,
  reachLinkPayload,
  roleBinding,
  rolePayload,
  sameCard,
  streamBinding,
  streamPayload,
  systemId,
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
  if (e.payload.connectorOp) {
    const op = e.payload.connectorOp;
    const stub = assistant(env, c.user.id);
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
  );
  return { applied: true, operation: e.payload.operation, result: applied };
};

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
