import {
  AI_CONNECTORS_FLAG,
  CONFIG_OP,
  type ConnectorSummary,
  type InstanceConfigDiff,
  type Member,
} from "@oa/shared";
import type { z } from "zod";
import { assistant } from "../ai/assistant-stub.js";
import { callerOf, capOfCaller, suspendedMember } from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import {
  assertCanPerformConfigOperation,
  requireConfigFeature,
  validateAndComputeDiff,
} from "./instance-config-apply.js";
import type { configChangePayload } from "./system-ask-bindings.js";

type ConfigPayload = z.infer<typeof configChangePayload>;
export type ConnectorOp = NonNullable<ConfigPayload["connectorOp"]>;

/** Compare as stored: undefined fields do not survive the payload's JSON. */
const comparable = (d: InstanceConfigDiff) =>
  JSON.stringify([d.before, d.after, d.targetLabel ?? null, d.subject ?? null]);

/** The invoking user's own connector, as the diff and the policy rank need it. */
export async function ownConnector(
  env: Env,
  user: Member,
  id: string,
): Promise<ConnectorSummary> {
  if (!env.ASSISTANT_AGENT)
    throw new ApiError(
      "ai_unavailable",
      "Connectors are currently unavailable.",
    );
  const res = await assistant(env, user.id).manage({ op: "list" });
  if (res.error) throw new ApiError(res.error.code, res.error.message);
  const { connectors = [] } = (res.data ?? {}) as {
    connectors?: ConnectorSummary[];
  };
  const found = connectors.find((c) => c.id === id);
  if (!found) throw new ApiError("not_found", "Connector not found.");
  return found;
}

/** The exact before/after of one connector change, from its live state. */
export async function connectorDiff(
  env: Env,
  user: Member,
  op: ConnectorOp,
  reason: string,
): Promise<InstanceConfigDiff> {
  const base = {
    section: "connectors",
    operation: `connectors.${op.action}`,
    targetId: op.connectorId ?? null,
    reason,
  };
  if (op.action === "start_oauth")
    return {
      ...base,
      before: {},
      after: {
        ...(op.presetId ? { presetId: op.presetId } : {}),
        ...(op.connectorId ? { connectorId: op.connectorId } : {}),
        ...(op.serverUrl ? { serverUrl: op.serverUrl } : {}),
        ...(op.name ? { name: op.name } : {}),
      },
    };
  const c = await ownConnector(env, user, op.connectorId ?? "");
  const target = { ...base, targetLabel: c.name };
  if (op.action === "disconnect")
    return {
      ...target,
      before: { connected: true },
      after: { connected: false },
    };
  if (op.assistantKey !== undefined)
    return {
      ...target,
      before: {
        assistantKey: op.assistantKey,
        enabled: c.attachedAssistants.includes(op.assistantKey),
      },
      after: { assistantKey: op.assistantKey, enabled: op.enabled ?? false },
    };
  return {
    ...target,
    before: { writePolicy: c.writePolicy },
    after: { writePolicy: op.writePolicy },
  };
}

const stale = () =>
  new ApiError(
    "preview_stale",
    "The current settings changed. Request a fresh comparison.",
  );

type ConfigProposal = Pick<
  ConfigPayload,
  "section" | "operation" | "targetId" | "patch" | "diff" | "connectorOp"
>;

/**
 * Whether this person may still make the change, and its feature is still on.
 * It reads no current settings, so call it before anything that does: someone
 * demoted since the proposal must not learn whether they moved.
 */
export async function requireConfigAccess(
  env: Env,
  user: Member,
  p: Pick<ConfigProposal, "operation" | "patch" | "connectorOp">,
): Promise<void> {
  const cap = capOfCaller(callerOf(user));
  if (p.connectorOp) {
    const flags = await runtimeFlags(env, user, undefined, {
      allowStale: false,
    });
    if (!flags[AI_CONNECTORS_FLAG])
      throw new ApiError(
        "not_found",
        "Connectors are not enabled on this instance.",
      );
    if (!orgCan(user, "mcp.connect", { cap, suspended: suspendedMember(user) }))
      throw new ApiError(
        "forbidden",
        "You do not have permission to manage connectors.",
      );
    return;
  }
  assertCanPerformConfigOperation(user, p.operation, p.patch, cap);
  await requireConfigFeature(env, user, p.operation);
}

/**
 * An approval covers the one before/after pair on the card. Recompute it from
 * live state with the approver's current permissions and refuse if anything
 * on the card is no longer true.
 */
export async function assertConfigCurrent(
  env: Env,
  user: Member,
  p: ConfigProposal,
): Promise<void> {
  await requireConfigAccess(env, user, p);
  let live: InstanceConfigDiff;
  try {
    live = p.connectorOp
      ? await connectorDiff(env, user, p.connectorOp, p.diff.reason)
      : await validateAndComputeDiff(env, user, {
          section: p.section,
          operation: p.operation,
          targetId: p.targetId,
          patch: p.patch,
          reason: p.diff.reason,
        });
  } catch (e) {
    // The feature is on (checked above), so what is missing is the target.
    if (e instanceof ApiError && e.code === "not_found") throw stale();
    throw e;
  }
  if (comparable(live) !== comparable(p.diff)) throw stale();
}

/** The card's plain question. The reason and the diff are shown below it. */
export function configQuestion(d: InstanceConfigDiff): string {
  const changed = Object.keys(d.after).filter(
    (k) => JSON.stringify(d.before[k]) !== JSON.stringify(d.after[k]),
  );
  const only = changed.length === 1 ? changed[0] : undefined;
  switch (d.operation) {
    case CONFIG_OP.BILLING_UPDATE_AUTO_RELOAD:
      if (only === "monthlyCapMicroUsd")
        return Number(d.after.monthlyCapMicroUsd) >
          Number(d.before.monthlyCapMicroUsd)
          ? "Raise the monthly purchase cap?"
          : "Lower the monthly purchase cap?";
      if (changed.includes("autoReloadEnabled"))
        return d.after.autoReloadEnabled
          ? "Turn on auto-reload?"
          : "Turn off auto-reload?";
      return changed.includes("packUsd")
        ? "Change the auto-reload pack?"
        : "Change auto-reload?";
    case CONFIG_OP.SHARING_UPDATE_SETTINGS:
      if (only === "outsideSharing")
        return d.after.outsideSharing
          ? "Allow sharing outside the workspace?"
          : "Stop sharing outside the workspace?";
      return only === "defaultVisibility"
        ? "Change the default visibility?"
        : "Change sharing settings?";
    case CONFIG_OP.SHARING_UPDATE_LOGIN_DOMAINS:
      return only === "autoJoin"
        ? "Change who can join by domain?"
        : "Change allowed sign-in domains?";
    case CONFIG_OP.MEMBERS_INVITE:
      return "Invite a workspace member?";
    case CONFIG_OP.MEMBERS_SET_ROLE:
      return "Change a member’s role?";
    case CONFIG_OP.SPACES_CREATE:
      return "Create a space?";
    case CONFIG_OP.SPACES_UPDATE:
      return "Change a space?";
    case CONFIG_OP.SPACES_SET_MEMBER:
      return d.before.spaceRole
        ? "Change a space member’s role?"
        : "Add a space member?";
    case CONFIG_OP.SPACES_REMOVE_MEMBER:
      return "Remove a space member?";
    case CONFIG_OP.PROFILE_UPDATE:
      return "Change your profile?";
    case CONFIG_OP.NOTIFICATIONS_UPDATE:
      return "Change your notifications?";
    case CONFIG_OP.ASSISTANT_UPDATE:
      return "Change your Assistant settings?";
    case "connectors.start_oauth":
      return "Connect a service?";
    case "connectors.disconnect":
      return "Disconnect this connector?";
    case "connectors.toggle":
      return only === "writePolicy"
        ? "Change what this connector can write?"
        : "Change who can use this connector?";
    default:
      return "Approve this change?";
  }
}
