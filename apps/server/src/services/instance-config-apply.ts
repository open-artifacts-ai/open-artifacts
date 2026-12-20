import {
  AI_CREDIT_AUTO_RELOAD_DEFAULTS,
  type AssistantPrefs,
  CONFIG_OP,
  HOSTED_AI_DEFAULT_MODEL,
  type HostedAiModel,
  HostedAiModelSchema,
  type InstanceConfigDiff,
  type InstanceConfigPatch,
  isAiCreditPackUsd,
  type Member,
  MICRO_USD_PER_USD,
  TIER1_OPERATIONS,
  TIER2_OPERATIONS,
  TIER3_EXCLUDED_OPERATIONS,
} from "@oa/shared";
import { getAiCreditsView, updateAutoReloadConfig } from "../ai/credits.js";
import { callerOf } from "../auth/authz.js";
import {
  isAdminOrOwnerRole,
  isAdminRole,
  isGuestRole,
  isOwnerRole,
  orgCan,
} from "../auth/policy.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { userActor } from "./audit.js";
import {
  inviteMemberOutcome,
  listMembers,
  patchMember,
  patchSettings,
  settingsView,
} from "./members.js";
import { getPrefs, putPrefs } from "./notification-prefs.js";
import {
  createSpace,
  deleteSpaceMember,
  getSpace,
  patchSpace,
  putSpaceMember,
  spacesOn,
} from "./spaces.js";
import { getProfile, setDisplayName } from "./users.js";

/** Assistant preference row from D1 `assistant_prefs`. */
type AssistantPrefsRow = {
  user_id: string;
  model: string | null;
  custom_instructions: string;
  updated_at: number;
};

export async function getAssistantPrefs(
  env: Env,
  userId: string,
): Promise<AssistantPrefs> {
  const row = await stmt(
    env.DB,
    "select user_id, model, custom_instructions, updated_at from assistant_prefs where user_id = ?1",
  )
    .bind(userId)
    .first<AssistantPrefsRow>();
  const parsedModel = HostedAiModelSchema.safeParse(row?.model);
  return {
    handle: "@Assistant",
    model: parsedModel.success ? parsedModel.data : HOSTED_AI_DEFAULT_MODEL,
    customInstructions: row?.custom_instructions ?? "",
    updatedAt: row ? new Date(row.updated_at).toISOString() : null,
  };
}

export async function putAssistantPrefs(
  env: Env,
  userId: string,
  patch: { model?: HostedAiModel; customInstructions?: string },
  now = Date.now(),
): Promise<AssistantPrefs> {
  const current = await getAssistantPrefs(env, userId);
  const nextModel = patch.model ?? current.model;
  const nextInstructions =
    patch.customInstructions ?? current.customInstructions;
  await stmt(
    env.DB,
    `insert into assistant_prefs (user_id, model, custom_instructions, updated_at)
     values (?1, ?2, ?3, ?4)
     on conflict (user_id) do update set
       model = excluded.model,
       custom_instructions = excluded.custom_instructions,
       updated_at = excluded.updated_at`,
  )
    .bind(userId, nextModel, nextInstructions, now)
    .run();
  return {
    handle: "@Assistant",
    model: nextModel,
    customInstructions: nextInstructions,
    updatedAt: new Date(now).toISOString(),
  };
}

export function classifyOperation(operation: string): 1 | 2 {
  if (TIER3_EXCLUDED_OPERATIONS.has(operation)) {
    throw new ApiError(
      "forbidden",
      "This operation requires direct browser security controls and cannot be requested through MCP.",
    );
  }
  if (TIER1_OPERATIONS.has(operation)) return 1;
  if (TIER2_OPERATIONS.has(operation)) return 2;
  throw new ApiError(
    "bad_request",
    `Unsupported configuration operation: ${operation}`,
  );
}

export function assertCanPerformConfigOperation(
  user: Member,
  operation: string,
  patch: InstanceConfigPatch,
  cap: Parameters<typeof orgCan>[2] extends infer O
    ? O extends { cap?: infer C }
      ? C
      : never
    : never,
): void {
  if (isGuestRole(user.role)) {
    throw new ApiError(
      "forbidden",
      "Guests cannot modify instance configuration.",
    );
  }
  if (TIER3_EXCLUDED_OPERATIONS.has(operation)) {
    throw new ApiError(
      "forbidden",
      "This operation requires direct browser security controls and cannot be requested through MCP.",
    );
  }
  switch (operation) {
    case CONFIG_OP.PROFILE_UPDATE:
    case CONFIG_OP.NOTIFICATIONS_UPDATE:
    case CONFIG_OP.ASSISTANT_UPDATE:
      return;
    case CONFIG_OP.SPACES_CREATE:
      if (!orgCan(user, "space.create", { cap })) {
        throw new ApiError(
          "forbidden",
          "You do not have permission to create a workspace area.",
        );
      }
      return;
    case CONFIG_OP.SPACES_UPDATE:
    case CONFIG_OP.SPACES_SET_MEMBER:
    case CONFIG_OP.SPACES_REMOVE_MEMBER:
      if (
        !orgCan(user, "space.rename", { cap }) &&
        !orgCan(user, "space.members", { cap })
      ) {
        throw new ApiError(
          "forbidden",
          "Admin access is required to manage this workspace area.",
        );
      }
      return;
    case CONFIG_OP.MEMBERS_INVITE:
      if (!orgCan(user, "members.manage", { cap })) {
        throw new ApiError(
          "forbidden",
          "Admin access is required to invite members.",
        );
      }
      if (
        patch.role &&
        isAdminOrOwnerRole(patch.role) &&
        !orgCan(user, "members.manageAdmins", { cap })
      ) {
        throw new ApiError(
          "forbidden",
          "Only the workspace owner can grant admin roles.",
        );
      }
      return;
    case CONFIG_OP.MEMBERS_SET_ROLE:
      if (!orgCan(user, "members.manage", { cap })) {
        throw new ApiError(
          "forbidden",
          "Admin access is required to change member roles.",
        );
      }
      if (patch.role && isOwnerRole(patch.role)) {
        throw new ApiError(
          "forbidden",
          "Workspace ownership transfer requires direct browser security controls.",
        );
      }
      if (
        patch.role &&
        isAdminRole(patch.role) &&
        !orgCan(user, "members.manageAdmins", { cap })
      ) {
        throw new ApiError(
          "forbidden",
          "Only the workspace owner can promote a member to admin.",
        );
      }
      return;
    case CONFIG_OP.SHARING_UPDATE_SETTINGS:
      if (!orgCan(user, "settings.manage", { cap })) {
        throw new ApiError(
          "forbidden",
          "Admin access is required to change sharing settings.",
        );
      }
      if (
        patch.outsideSharing !== undefined &&
        !orgCan(user, "outside.manage", { cap })
      ) {
        throw new ApiError(
          "forbidden",
          "Only the workspace owner can change outside sharing.",
        );
      }
      return;
    case CONFIG_OP.BILLING_UPDATE_AUTO_RELOAD:
      if (!orgCan(user, "billing.manage", { cap })) {
        throw new ApiError(
          "forbidden",
          "Admin access is required to update AI spend settings.",
        );
      }
      return;
    default:
      throw new ApiError(
        "bad_request",
        `Unsupported configuration operation: ${operation}`,
      );
  }
}

export async function validateAndComputeDiff(
  env: Env,
  user: Member,
  input: {
    section: string;
    operation: string;
    targetId?: string | null;
    patch: InstanceConfigPatch;
    reason: string;
  },
): Promise<InstanceConfigDiff> {
  const { section, operation, targetId = null, patch, reason } = input;
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};

  switch (operation) {
    case "profile.update": {
      const profile = await getProfile(env, user.id);
      if (
        patch.displayName === undefined &&
        patch.handle === undefined &&
        patch.commentEmail === undefined
      ) {
        throw new ApiError(
          "bad_request",
          "Provide displayName, handle, or commentEmail to update profile.",
        );
      }
      if (patch.displayName !== undefined) {
        before.displayName = profile.displayName ?? null;
        after.displayName = patch.displayName;
      }
      if (patch.handle !== undefined) {
        before.handle = profile.handle ?? null;
        after.handle = patch.handle;
      }
      if (patch.commentEmail !== undefined) {
        before.commentEmail = profile.commentEmail;
        after.commentEmail = patch.commentEmail;
      }
      break;
    }
    case "notifications.update": {
      const [profile, prefs] = await Promise.all([
        getProfile(env, user.id),
        getPrefs(env, user.id),
      ]);
      if (
        patch.emailEnabled === undefined &&
        patch.pushNeedsYou === undefined
      ) {
        throw new ApiError(
          "bad_request",
          "Provide emailEnabled or pushNeedsYou to update notifications.",
        );
      }
      if (patch.emailEnabled !== undefined) {
        before.emailEnabled = profile.commentEmail;
        after.emailEnabled = patch.emailEnabled;
      }
      if (patch.pushNeedsYou !== undefined) {
        before.pushNeedsYou = prefs.needsYou.browser;
        after.pushNeedsYou = patch.pushNeedsYou;
      }
      break;
    }
    case "assistant.update": {
      const current = await getAssistantPrefs(env, user.id);
      if (patch.model === undefined && patch.customInstructions === undefined) {
        throw new ApiError(
          "bad_request",
          "Provide model or customInstructions to update assistant settings.",
        );
      }
      if (patch.model !== undefined) {
        before.model = current.model;
        after.model = patch.model;
      }
      if (patch.customInstructions !== undefined) {
        before.customInstructions = current.customInstructions;
        after.customInstructions = patch.customInstructions;
      }
      break;
    }
    case CONFIG_OP.SPACES_CREATE: {
      if (!patch.name) {
        throw new ApiError("bad_request", "Provide a space name.");
      }
      before.space = null;
      after.name = patch.name;
      if (patch.publicLinks !== undefined)
        after.publicLinks = patch.publicLinks;
      break;
    }
    case CONFIG_OP.SPACES_UPDATE: {
      if (!targetId) {
        throw new ApiError("bad_request", "Provide targetId for the space.");
      }
      const space = await getSpace(env, callerOf(user), targetId);
      if (patch.name === undefined && patch.publicLinks === undefined) {
        throw new ApiError(
          "bad_request",
          "Provide name or publicLinks to update the space.",
        );
      }
      if (patch.name !== undefined) {
        before.name = space.name;
        after.name = patch.name;
      }
      if (patch.publicLinks !== undefined) {
        before.publicLinks = space.publicLinks;
        after.publicLinks = patch.publicLinks;
      }
      break;
    }
    case CONFIG_OP.SPACES_SET_MEMBER: {
      if (!targetId || !patch.userId || !patch.spaceRole) {
        throw new ApiError(
          "bad_request",
          "Provide targetId, patch.userId, and patch.spaceRole.",
        );
      }
      await getSpace(env, callerOf(user), targetId);
      before.userId = patch.userId;
      after.userId = patch.userId;
      after.spaceRole = patch.spaceRole;
      break;
    }
    case CONFIG_OP.SPACES_REMOVE_MEMBER: {
      if (!targetId || !patch.userId) {
        throw new ApiError("bad_request", "Provide targetId and patch.userId.");
      }
      await getSpace(env, callerOf(user), targetId);
      before.userId = patch.userId;
      after.removed = true;
      break;
    }
    case CONFIG_OP.MEMBERS_INVITE: {
      if (!patch.email || !patch.role) {
        throw new ApiError(
          "bad_request",
          "Provide patch.email and patch.role to invite a member.",
        );
      }
      if (isOwnerRole(patch.role)) {
        throw new ApiError(
          "forbidden",
          "Cannot invite a new workspace owner through MCP.",
        );
      }
      before.member = null;
      after.email = patch.email;
      after.role = patch.role;
      break;
    }
    case CONFIG_OP.MEMBERS_SET_ROLE: {
      if (!targetId || !patch.role) {
        throw new ApiError(
          "bad_request",
          "Provide targetId and patch.role to update a member role.",
        );
      }
      if (isOwnerRole(patch.role) || isGuestRole(patch.role)) {
        throw new ApiError(
          "bad_request",
          "Cannot set role to owner or guest here.",
        );
      }
      const members = await listMembers(env);
      const target = members.find((m) => m.id === targetId);
      if (!target) throw new ApiError("not_found", "Member not found.");
      if (
        !orgCan(user, "members.manageAdmins") &&
        (isAdminRole(patch.role) || isAdminRole(target.role))
      ) {
        throw new ApiError(
          "forbidden",
          "Only the workspace owner can change admin roles.",
        );
      }
      before.role = target.role;
      after.role = patch.role;
      break;
    }
    case "sharing.update_settings": {
      const current = await settingsView(env, spacesOn(env));
      if (
        patch.defaultVisibility === undefined &&
        patch.outsideSharing === undefined
      ) {
        throw new ApiError(
          "bad_request",
          "Provide defaultVisibility or outsideSharing.",
        );
      }
      if (patch.defaultVisibility !== undefined) {
        before.defaultVisibility = current.defaultVisibility;
        after.defaultVisibility = patch.defaultVisibility;
      }
      if (patch.outsideSharing !== undefined) {
        before.outsideSharing = current.outsideSharing ?? false;
        after.outsideSharing = patch.outsideSharing;
      }
      break;
    }
    case "billing.update_auto_reload": {
      const credits = await getAiCreditsView(env);
      const cur = credits.autoReload;
      const nextEnabled = patch.autoReloadEnabled ?? cur.enabled;
      const nextPackUsd = patch.packUsd ?? cur.packUsd;
      const nextThreshold = patch.thresholdMicroUsd ?? cur.thresholdMicroUsd;
      const nextCap = patch.monthlyCapMicroUsd ?? cur.monthlyCapMicroUsd;
      if (nextEnabled && !isAiCreditPackUsd(nextPackUsd)) {
        throw new ApiError(
          "bad_request",
          "Select a current credit pack ($10 or $24) to enable auto-reload.",
        );
      }
      if (nextEnabled && nextCap < nextPackUsd * MICRO_USD_PER_USD) {
        throw new ApiError(
          "bad_request",
          "monthlyCapMicroUsd must be at least one reload pack.",
        );
      }
      before.autoReloadEnabled = cur.enabled;
      before.packUsd = cur.packUsd;
      before.thresholdMicroUsd = cur.thresholdMicroUsd;
      before.monthlyCapMicroUsd =
        cur.monthlyCapMicroUsd ??
        AI_CREDIT_AUTO_RELOAD_DEFAULTS.monthlyCapMicroUsd;
      after.autoReloadEnabled = nextEnabled;
      after.packUsd = nextPackUsd;
      after.thresholdMicroUsd = nextThreshold;
      after.monthlyCapMicroUsd = nextCap;
      break;
    }
    default:
      throw new ApiError(
        "bad_request",
        `Unsupported configuration operation: ${operation}`,
      );
  }

  return { section, operation, targetId, before, after, reason };
}

export async function applyInstanceConfigOperation(
  env: Env,
  user: Member,
  operation: string,
  targetId: string | null,
  patch: InstanceConfigPatch,
  exec?: Pick<ExecutionContext, "waitUntil">,
): Promise<Record<string, unknown>> {
  const caller = callerOf(user);
  assertCanPerformConfigOperation(user, operation, patch, null);

  switch (operation) {
    case "profile.update": {
      await setDisplayName(env, user.id, {
        ...(patch.displayName !== undefined
          ? { displayName: patch.displayName }
          : {}),
        ...(patch.handle !== undefined ? { handle: patch.handle } : {}),
        ...(patch.commentEmail !== undefined
          ? { commentEmail: patch.commentEmail }
          : {}),
      });
      const updated = await getProfile(env, user.id);
      return {
        displayName: updated.displayName ?? null,
        handle: updated.handle ?? null,
        commentEmail: updated.commentEmail,
      };
    }
    case "notifications.update": {
      if (patch.emailEnabled !== undefined) {
        await setDisplayName(env, user.id, {
          commentEmail: patch.emailEnabled,
        });
      }
      if (patch.pushNeedsYou !== undefined) {
        const current = await getPrefs(env, user.id);
        await putPrefs(env, user.id, {
          ...current,
          needsYou: { inApp: true, browser: patch.pushNeedsYou },
        });
      }
      const [profile, prefs] = await Promise.all([
        getProfile(env, user.id),
        getPrefs(env, user.id),
      ]);
      return {
        emailEnabled: profile.commentEmail,
        pushNeedsYou: prefs.needsYou.browser,
      };
    }
    case "assistant.update": {
      const saved = await putAssistantPrefs(env, user.id, {
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.customInstructions !== undefined
          ? { customInstructions: patch.customInstructions }
          : {}),
      });
      return saved as unknown as Record<string, unknown>;
    }
    case CONFIG_OP.SPACES_CREATE: {
      const space = await createSpace(env, caller, {
        name: patch.name ?? "",
        allMembersRole: null,
        publicLinks: patch.publicLinks ?? true,
        addMe: true,
      });
      return { space };
    }
    case CONFIG_OP.SPACES_UPDATE: {
      if (!targetId) throw new ApiError("bad_request", "Missing space id.");
      const space = await patchSpace(
        env,
        caller,
        targetId,
        {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.publicLinks !== undefined
            ? { publicLinks: patch.publicLinks }
            : {}),
        },
        exec,
      );
      return { space };
    }
    case CONFIG_OP.SPACES_SET_MEMBER: {
      if (!targetId || !patch.userId || !patch.spaceRole)
        throw new ApiError("bad_request", "Missing space member details.");
      const member = await putSpaceMember(
        env,
        caller,
        targetId,
        patch.userId,
        patch.spaceRole,
        exec,
      );
      return { member };
    }
    case CONFIG_OP.SPACES_REMOVE_MEMBER: {
      if (!targetId || !patch.userId)
        throw new ApiError("bad_request", "Missing space member details.");
      await deleteSpaceMember(env, caller, targetId, patch.userId, exec);
      return { removed: true, spaceId: targetId, userId: patch.userId };
    }
    case CONFIG_OP.MEMBERS_INVITE: {
      if (!patch.email || !patch.role || isOwnerRole(patch.role)) {
        throw new ApiError("bad_request", "Invalid member invite details.");
      }
      const outcome = await inviteMemberOutcome(env, user, {
        email: patch.email,
        role: patch.role,
      });
      return { invite: outcome.result, reinvited: outcome.reinvited };
    }
    case CONFIG_OP.MEMBERS_SET_ROLE: {
      if (
        !targetId ||
        !patch.role ||
        isOwnerRole(patch.role) ||
        isGuestRole(patch.role)
      ) {
        throw new ApiError("bad_request", "Invalid role update details.");
      }
      const updated = await patchMember(
        env,
        targetId,
        { role: patch.role },
        user,
        exec,
      );
      return { member: updated };
    }
    case "sharing.update_settings": {
      const updated = await patchSettings(
        env,
        {
          ...(patch.defaultVisibility !== undefined
            ? { defaultVisibility: patch.defaultVisibility }
            : {}),
          ...(patch.outsideSharing !== undefined
            ? { outsideSharing: patch.outsideSharing }
            : {}),
        },
        { spaces: spacesOn(env), by: userActor(user.id), ctx: exec },
      );
      return { settings: updated };
    }
    case "billing.update_auto_reload": {
      const credits = await getAiCreditsView(env);
      const saved = await updateAutoReloadConfig(env, {
        enabled: patch.autoReloadEnabled ?? credits.autoReload.enabled,
        packUsd: patch.packUsd,
        thresholdMicroUsd: patch.thresholdMicroUsd,
        monthlyCapMicroUsd: patch.monthlyCapMicroUsd,
      });
      return { autoReload: saved };
    }
    default:
      throw new ApiError(
        "bad_request",
        `Unsupported configuration operation: ${operation}`,
      );
  }
}
