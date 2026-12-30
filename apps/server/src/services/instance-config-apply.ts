import {
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  AI_CREDIT_AUTO_RELOAD_DEFAULTS,
  ASSISTANT_HANDLE_RE,
  type AssistantPrefs,
  CONFIG_OP,
  DisplayNameSchema,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  type HostedAiModel,
  HostedAiModelSchema,
  type InstanceConfigDiff,
  type InstanceConfigPatch,
  isAiCreditPackUsd,
  type Member,
  MICRO_USD_PER_USD,
  OPERATION_SECTION,
  SpaceNameSchema,
  spaceNameReserved,
  TIER1_OPERATIONS,
  TIER2_OPERATIONS,
  TIER3_EXCLUDED_OPERATIONS,
} from "@oa/shared";
import { getAiCreditsView, updateAutoReloadConfig } from "../ai/credits.js";
import {
  type Caller,
  callerOf,
  capOfCaller,
  planOfMember,
} from "../auth/authz.js";
import {
  isAdminOrOwnerRole,
  isAdminRole,
  isGuestRole,
  isOwnerRole,
  orgCan,
} from "../auth/policy.js";
import { syncAutoReloadToBilling } from "../billing/ai-credits-sync.js";
import { billingActive, requireTeamPlan } from "../billing/plan.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { userActor } from "./audit.js";
import { loginSettings, soloPlan } from "./login.js";
import { changeLoginDomains, platformLoginDomains } from "./login-change.js";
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
  listSpaceCandidates,
  patchSpace,
  putSpaceMember,
  requireSpaces,
  spacesOn,
} from "./spaces.js";
import { getProfile, getUser, setDisplayName } from "./users.js";

/** One person's address and current role in a space, for its managers. */
async function spaceMember(
  env: Env,
  caller: Caller,
  spaceId: string,
  userId: string,
) {
  const person = await getUser(env, userId);
  const { items } = person
    ? await listSpaceCandidates(env, caller, spaceId, {
        q: person.email,
        limit: 50,
      })
    : { items: [] };
  const found = items.find((m) => m.id === userId);
  if (!found) throw new ApiError("not_found", "User not found");
  return found;
}

/** createSpace's own default, shown on the card when the request omits it. */
const SPACE_PUBLIC_LINKS_DEFAULT = true;

const sortedDomains = (domains: readonly string[]) =>
  [...new Set(domains.map((d) => d.trim().toLowerCase()))].sort();

const loginDomainsAfter = (
  current: { domains: readonly string[]; autoJoin: boolean },
  patch: InstanceConfigPatch,
) => ({
  domains: sortedDomains(patch.allowedDomains ?? current.domains),
  autoJoin: patch.autoJoin ?? current.autoJoin,
});

/** Assistant preference row from D1 `assistant_prefs`. */
type AssistantPrefsRow = {
  user_id: string;
  model: string | null;
  custom_instructions: string;
  updated_at: number;
  handle?: string | null;
};

export async function getAssistantPrefs(
  env: Env,
  userId: string,
  opts?: { personalizationEnabled?: boolean },
): Promise<AssistantPrefs> {
  const row = await stmt(
    env.DB,
    "select user_id, model, custom_instructions, updated_at, handle from assistant_prefs where user_id = ?1",
  )
    .bind(userId)
    .first<AssistantPrefsRow>();
  const parsedModel = HostedAiModelSchema.safeParse(row?.model);
  const customHandle =
    opts?.personalizationEnabled === true &&
    row?.handle &&
    ASSISTANT_HANDLE_RE.test(row.handle)
      ? `@${row.handle}`
      : HOSTED_AI_AGENT_HANDLE;
  return {
    handle: customHandle,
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
  opts?: { personalizationEnabled?: boolean },
): Promise<AssistantPrefs> {
  const current = await getAssistantPrefs(env, userId, opts);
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
    handle: current.handle,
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

/** Reject section/operation mismatches so Ask cards and diffs always match. */
export function assertOperationSection(
  section: string,
  operation: string,
): void {
  const expected = OPERATION_SECTION[operation];
  if (expected && section !== expected) {
    throw new ApiError(
      "bad_request",
      `Operation ${operation} belongs to section "${expected}", not "${section}".`,
    );
  }
}

function parseDisplayName(raw: string): string {
  const parsed = DisplayNameSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(
      "bad_request",
      parsed.error.issues[0]?.message ?? "Invalid display name.",
    );
  }
  return parsed.data;
}

function parseSpaceName(raw: string): string {
  const parsed = SpaceNameSchema.safeParse(raw);
  if (!parsed.success) {
    if (
      spaceNameReserved(
        parsed.error.issues.map((i) => ({ ...i, path: ["name"] })),
      )
    ) {
      throw new ApiError("space_name_reserved", "That space name is reserved.");
    }
    throw new ApiError("bad_request", "Invalid space name.");
  }
  return parsed.data;
}

async function requireHostedAiBillingEnabled(
  env: Env,
  user: Member,
  exec?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  const flags = await runtimeFlags(env, user, exec, { allowStale: false });
  if (!flags[HOSTED_AI_FLAG]) {
    throw new ApiError(
      "not_found",
      "AI billing settings are not enabled on this instance.",
    );
  }
}

/** The feature an operation belongs to is on, checked apart from its target. */
export async function requireConfigFeature(
  env: Env,
  user: Member,
  operation: string,
): Promise<void> {
  switch (operation) {
    case CONFIG_OP.SPACES_CREATE:
    case CONFIG_OP.SPACES_UPDATE:
    case CONFIG_OP.SPACES_SET_MEMBER:
    case CONFIG_OP.SPACES_REMOVE_MEMBER:
      return requireSpaces(env);
    case CONFIG_OP.BILLING_UPDATE_AUTO_RELOAD:
      return requireHostedAiBillingEnabled(env, user);
  }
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
    case CONFIG_OP.SHARING_UPDATE_LOGIN_DOMAINS:
      if (!orgCan(user, "login.manage", { cap })) {
        throw new ApiError(
          "forbidden",
          "Only the workspace owner can change sign-in domains.",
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
  exec?: Pick<ExecutionContext, "waitUntil">,
): Promise<InstanceConfigDiff> {
  const { section, operation, targetId = null, patch, reason } = input;
  const caller = callerOf(user);
  const cap = capOfCaller(caller);
  assertOperationSection(section, operation);
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  const labels: Pick<InstanceConfigDiff, "targetLabel" | "subject"> = {};

  switch (operation) {
    case CONFIG_OP.PROFILE_UPDATE: {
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
        after.displayName = parseDisplayName(patch.displayName);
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
    case CONFIG_OP.NOTIFICATIONS_UPDATE: {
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
    case CONFIG_OP.ASSISTANT_UPDATE: {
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
      requireSpaces(env);
      requireTeamPlan(planOfMember(user));
      if (!patch.name) {
        throw new ApiError("bad_request", "Provide a space name.");
      }
      before.name = null;
      before.publicLinks = null;
      after.name = parseSpaceName(patch.name);
      after.publicLinks = patch.publicLinks ?? SPACE_PUBLIC_LINKS_DEFAULT;
      break;
    }
    case CONFIG_OP.SPACES_UPDATE: {
      requireSpaces(env);
      requireTeamPlan(planOfMember(user));
      if (!targetId) {
        throw new ApiError("bad_request", "Provide targetId for the space.");
      }
      const space = await getSpace(env, caller, targetId);
      labels.targetLabel = space.name;
      if (patch.name === undefined && patch.publicLinks === undefined) {
        throw new ApiError(
          "bad_request",
          "Provide name or publicLinks to update the space.",
        );
      }
      if (patch.name !== undefined) {
        before.name = space.name;
        after.name = parseSpaceName(patch.name);
      }
      if (patch.publicLinks !== undefined) {
        before.publicLinks = space.publicLinks;
        after.publicLinks = patch.publicLinks;
      }
      break;
    }
    case CONFIG_OP.SPACES_SET_MEMBER: {
      requireSpaces(env);
      requireTeamPlan(planOfMember(user));
      if (!targetId || !patch.userId || !patch.spaceRole) {
        throw new ApiError(
          "bad_request",
          "Provide targetId, patch.userId, and patch.spaceRole.",
        );
      }
      const [space, member] = await Promise.all([
        getSpace(env, caller, targetId),
        spaceMember(env, caller, targetId, patch.userId),
      ]);
      labels.targetLabel = space.name;
      labels.subject = member.email;
      before.spaceRole = member.spaceRole;
      after.spaceRole = patch.spaceRole;
      break;
    }
    case CONFIG_OP.SPACES_REMOVE_MEMBER: {
      requireSpaces(env);
      requireTeamPlan(planOfMember(user));
      if (!targetId || !patch.userId) {
        throw new ApiError("bad_request", "Provide targetId and patch.userId.");
      }
      const [space, member] = await Promise.all([
        getSpace(env, caller, targetId),
        spaceMember(env, caller, targetId, patch.userId),
      ]);
      if (!member.spaceRole)
        throw new ApiError("not_found", "They are not in this space.");
      labels.targetLabel = space.name;
      labels.subject = member.email;
      before.spaceRole = member.spaceRole;
      after.spaceRole = null;
      break;
    }
    case CONFIG_OP.MEMBERS_INVITE: {
      requireTeamPlan(planOfMember(user), { invite: true });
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
      labels.subject = patch.email;
      before.email = null;
      before.role = null;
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
      if (isOwnerRole(target.role)) {
        throw new ApiError(
          "forbidden",
          "Workspace ownership changes require direct browser security controls.",
        );
      }
      if (
        !orgCan(user, "members.manageAdmins", { cap }) &&
        (isAdminRole(patch.role) || isAdminOrOwnerRole(target.role))
      ) {
        throw new ApiError(
          "forbidden",
          "Only the workspace owner can change admin roles.",
        );
      }
      labels.targetLabel = target.email;
      before.role = target.role;
      after.role = patch.role;
      break;
    }
    case CONFIG_OP.SHARING_UPDATE_SETTINGS: {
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
    case CONFIG_OP.SHARING_UPDATE_LOGIN_DOMAINS: {
      if (patch.allowedDomains === undefined && patch.autoJoin === undefined) {
        throw new ApiError(
          "bad_request",
          "Provide allowedDomains or autoJoin to change sign-in domains.",
        );
      }
      const plan = planOfMember(user);
      if (soloPlan(plan))
        throw new ApiError(
          "forbidden",
          "Changing sign-in domains is a Team feature.",
          { reason: "plan_required" },
        );
      const current = await loginSettings(env, user.id, null, plan);
      // Assistant turns hold no login gate, so whether the platform can apply
      // it now is checked when the owner approves, in their own request.
      if (!platformLoginDomains(env))
        throw new ApiError(
          "bad_request",
          "Sign-in domains on this instance are set by its server configuration.",
        );
      if (current.applying)
        throw new ApiError(
          "apply_pending",
          "An earlier change is still applying. Try again in a minute.",
        );
      const next = loginDomainsAfter(current, patch);
      before.allowedDomains = sortedDomains(current.domains);
      before.autoJoin = current.autoJoin;
      after.allowedDomains = next.domains;
      after.autoJoin = next.autoJoin;
      break;
    }
    case CONFIG_OP.BILLING_UPDATE_AUTO_RELOAD: {
      await requireHostedAiBillingEnabled(env, user, exec);
      const credits = await getAiCreditsView(env);
      const cur = credits.autoReload;
      const nextEnabled = patch.autoReloadEnabled ?? cur.enabled;
      if (
        nextEnabled &&
        patch.packUsd === undefined &&
        !isAiCreditPackUsd(cur.packUsd)
      ) {
        throw new ApiError(
          "bad_request",
          "Your previous auto-reload pack is retired. Select a current credit pack ($10 or $24) to enable auto-reload.",
          { path: "packUsd", reason: "legacy_pack_requires_reconsent" },
        );
      }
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

  return { section, operation, targetId, ...labels, before, after, reason };
}

export async function applyInstanceConfigOperation(
  env: Env,
  user: Member,
  operation: string,
  targetId: string | null,
  patch: InstanceConfigPatch,
  exec?: Pick<ExecutionContext, "waitUntil">,
  /** The approving login's verified Workspace domain, for sign-in domains. */
  sessionHd?: string | null,
): Promise<Record<string, unknown>> {
  const caller = callerOf(user);
  const cap = capOfCaller(caller);
  assertCanPerformConfigOperation(user, operation, patch, cap);

  switch (operation) {
    case CONFIG_OP.PROFILE_UPDATE: {
      const displayName =
        patch.displayName !== undefined
          ? parseDisplayName(patch.displayName)
          : undefined;
      const checkAssistantHandles =
        patch.handle !== undefined
          ? await runtimeFlags(env, user, undefined, {
              allowStale: false,
            }).then(
              (flags) =>
                flags[HOSTED_AI_FLAG] === true &&
                flags[AI_ASSISTANT_PERSONALIZATION_FLAG] === true,
            )
          : false;
      await setDisplayName(
        env,
        user.id,
        {
          ...(displayName !== undefined ? { displayName } : {}),
          ...(patch.handle !== undefined ? { handle: patch.handle } : {}),
          ...(patch.commentEmail !== undefined
            ? { commentEmail: patch.commentEmail }
            : {}),
        },
        { checkAssistantHandles },
      );
      const updated = await getProfile(env, user.id);
      return {
        displayName: updated.displayName ?? null,
        handle: updated.handle ?? null,
        commentEmail: updated.commentEmail,
      };
    }
    case CONFIG_OP.NOTIFICATIONS_UPDATE: {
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
    case CONFIG_OP.ASSISTANT_UPDATE: {
      const flags = await runtimeFlags(env, user, undefined, {
        allowStale: false,
      });
      const personalizationEnabled =
        flags[HOSTED_AI_FLAG] === true &&
        flags[AI_ASSISTANT_PERSONALIZATION_FLAG] === true;
      const saved = await putAssistantPrefs(
        env,
        user.id,
        {
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.customInstructions !== undefined
            ? { customInstructions: patch.customInstructions }
            : {}),
        },
        Date.now(),
        { personalizationEnabled },
      );
      return saved as unknown as Record<string, unknown>;
    }
    case CONFIG_OP.SPACES_CREATE: {
      requireSpaces(env);
      requireTeamPlan(planOfMember(user));
      const space = await createSpace(env, caller, {
        name: parseSpaceName(patch.name ?? ""),
        allMembersRole: null,
        publicLinks: patch.publicLinks ?? SPACE_PUBLIC_LINKS_DEFAULT,
        addMe: true,
      });
      return { space };
    }
    case CONFIG_OP.SPACES_UPDATE: {
      requireSpaces(env);
      requireTeamPlan(planOfMember(user));
      if (!targetId) throw new ApiError("bad_request", "Missing space id.");
      const space = await patchSpace(
        env,
        caller,
        targetId,
        {
          ...(patch.name !== undefined
            ? { name: parseSpaceName(patch.name) }
            : {}),
          ...(patch.publicLinks !== undefined
            ? { publicLinks: patch.publicLinks }
            : {}),
        },
        exec,
      );
      return { space };
    }
    case CONFIG_OP.SPACES_SET_MEMBER: {
      requireSpaces(env);
      requireTeamPlan(planOfMember(user));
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
      requireSpaces(env);
      requireTeamPlan(planOfMember(user));
      if (!targetId || !patch.userId)
        throw new ApiError("bad_request", "Missing space member details.");
      await deleteSpaceMember(env, caller, targetId, patch.userId, exec);
      return { removed: true, spaceId: targetId, userId: patch.userId };
    }
    case CONFIG_OP.MEMBERS_INVITE: {
      requireTeamPlan(planOfMember(user), { invite: true });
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
      const members = await listMembers(env);
      const target = members.find((m) => m.id === targetId);
      if (!target) throw new ApiError("not_found", "Member not found.");
      if (isOwnerRole(target.role)) {
        throw new ApiError(
          "forbidden",
          "Workspace ownership changes require direct browser security controls.",
        );
      }
      if (
        !orgCan(user, "members.manageAdmins", { cap }) &&
        (isAdminRole(patch.role) || isAdminOrOwnerRole(target.role))
      ) {
        throw new ApiError(
          "forbidden",
          "Only the workspace owner can change admin roles.",
        );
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
    case CONFIG_OP.SHARING_UPDATE_SETTINGS: {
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
    case CONFIG_OP.SHARING_UPDATE_LOGIN_DOMAINS: {
      const next = loginDomainsAfter(
        await loginSettings(env, user.id, null, planOfMember(user)),
        patch,
      );
      await changeLoginDomains(env, user, sessionHd, next);
      return { ...next, applying: true };
    }
    case CONFIG_OP.BILLING_UPDATE_AUTO_RELOAD: {
      await requireHostedAiBillingEnabled(env, user, exec);
      const credits = await getAiCreditsView(env);
      const currentPackUsd = credits.autoReload.packUsd;
      const nextEnabled = patch.autoReloadEnabled ?? credits.autoReload.enabled;
      if (
        nextEnabled &&
        patch.packUsd === undefined &&
        !isAiCreditPackUsd(currentPackUsd)
      ) {
        throw new ApiError(
          "bad_request",
          "Your previous auto-reload pack is retired. Select a current credit pack ($10 or $24) to enable auto-reload.",
          { path: "packUsd", reason: "legacy_pack_requires_reconsent" },
        );
      }
      const nextPackUsd = patch.packUsd ?? currentPackUsd;
      const nextThreshold =
        patch.thresholdMicroUsd ?? credits.autoReload.thresholdMicroUsd;
      const nextMonthlyCap =
        patch.monthlyCapMicroUsd ?? credits.autoReload.monthlyCapMicroUsd;
      if (nextEnabled && nextMonthlyCap < nextPackUsd * MICRO_USD_PER_USD) {
        throw new ApiError(
          "bad_request",
          "monthlyCapMicroUsd must be at least one reload pack",
          { path: "monthlyCapMicroUsd" },
        );
      }
      // Keep retired $5/$20 rows wire-safe on disable (matching routes/billing.ts, #5420).
      if (billingActive(env)) {
        const wirePackUsd = isAiCreditPackUsd(nextPackUsd)
          ? nextPackUsd
          : AI_CREDIT_AUTO_RELOAD_DEFAULTS.packUsd;
        await syncAutoReloadToBilling(env, {
          enabled: nextEnabled,
          thresholdMicroUsd: nextThreshold,
          packUsd: wirePackUsd,
          monthlyCapMicroUsd: nextMonthlyCap,
          userId: user.id,
        });
      }
      const saved = await updateAutoReloadConfig(env, {
        enabled: nextEnabled,
        thresholdMicroUsd: nextThreshold,
        ...(patch.packUsd !== undefined ? { packUsd: patch.packUsd } : {}),
        monthlyCapMicroUsd: nextMonthlyCap,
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
