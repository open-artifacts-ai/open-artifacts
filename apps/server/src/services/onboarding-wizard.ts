import {
  deriveDefaultOrgName,
  getOnboardingStarterById,
  getOnboardingStartersForRole,
  HOSTED_AI_DEFAULT_MODEL,
  type Member,
  MICRO_USD_PER_AI_CREDIT,
  newId,
  ONBOARDING_STARTER_CATALOG,
  type OnboardingCompanySize,
  OnboardingEventSchema,
  type OnboardingFinishSetupItem,
  type OnboardingRole,
  type OnboardingStarterCreate,
  type OnboardingStarterResponse,
  type OnboardingUseCase,
  type OnboardingWizardPatch,
  type OnboardingWizardState,
  type OnboardingWizardStatus,
  type OnboardingWizardStep,
  onboardingHandleSuggestionsForRole,
  toStarterSummary,
} from "@oa/shared";
import { hostedAiAgentAttr } from "../ai/identity.js";
import { meetsLevel } from "../auth/authz.js";
import { isInstanceOwner } from "../auth/policy.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logWarn } from "../log.js";
import { CONNECTED_AGENTS } from "../onboarding/agent-connected.js";
import {
  authorizePage,
  ownsRealPage,
  pauseHostedAi,
  publishOrdinary,
  type RequestCaller,
} from "../page-reads/index.js";
import { analyticsOn, trackOnboardingEvent } from "./analytics.js";
import { userActor } from "./audit.js";
import { addThread, listComments } from "./comments.js";
import { LoginGateError, loginGateCall } from "./login-gate.js";
import { getSettingsKv, patchSettings, toSettings } from "./members.js";
import {
  COMPLETED_KEY,
  completedKey,
  DISMISSED_KEY,
  dismissedKey,
} from "./onboarding.js";
import { getProfile, setDisplayName } from "./users.js";

/** 7-day window so a new member who opens their starter artifact later still receives a live reply. */
const STARTER_ASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Bounded work-token budget for the single starter Ask live continuation reply. */
const STARTER_ASK_MAX_TOKENS = 20_000;
/** Exact 1-credit micro-USD ceiling matching the spec (1 included credit out of 200). */
export const STARTER_ASK_MICRO_USD_BUDGET = MICRO_USD_PER_AI_CREDIT;
/** Window after which an abandoned in-flight starter claim can be reclaimed by a retry. */
const STARTER_CLAIM_STALE_MS = 30_000;

/** Settings key storing the per-user atomic starter creation claim and recovery state. */
export const starterClaimKey = (userId: string) =>
  `onboarding:starter-claim:${userId}`;

type StarterClaim = {
  claimId: string;
  templateId: string;
  claimedAt: number;
  inFlight: boolean;
  artifactId: string | null;
  threadId: string | null;
  commentId: string | null;
  armed: boolean;
};

type UserOnboardingRow = {
  user_id: string;
  role: OnboardingRole | null;
  use_case: OnboardingUseCase | null;
  company_size: OnboardingCompanySize | null;
  current_step: number;
  completed_steps_json: string;
  starter_artifact_id: string | null;
  bg_memory_opt_in: number;
  completed_at: number | null;
  dismissed_at: number | null;
  updated_at: number;
};

// C0, DEL, C1, and bidi controls (matches routes/settings.ts).
const isControl = (cp: number) =>
  cp <= 0x1f ||
  (cp >= 0x7f && cp <= 0x9f) ||
  cp === 0x061c ||
  cp === 0x200e ||
  cp === 0x200f ||
  (cp >= 0x202a && cp <= 0x202e) ||
  (cp >= 0x2066 && cp <= 0x2069);

function cleanWizardName(raw: string, label: string): string {
  const name = raw.trim();
  if (!name) throw new ApiError("bad_request", `${label} must not be blank`);
  if ([...name].some((ch) => isControl(ch.codePointAt(0) ?? 0))) {
    throw new ApiError("bad_request", `${label} contains control characters`);
  }
  return name;
}

function parseCompletedSteps(
  raw: string | null | undefined,
): OnboardingWizardStep[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<OnboardingWizardStep>();
    for (const v of parsed) {
      if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 5) {
        seen.add(v as OnboardingWizardStep);
      }
    }
    return [...seen].sort((a, b) => a - b);
  } catch {
    return [];
  }
}

function normalizeSteps(steps: readonly number[]): OnboardingWizardStep[] {
  const seen = new Set<OnboardingWizardStep>();
  for (const v of steps) {
    if (Number.isInteger(v) && v >= 1 && v <= 5) {
      seen.add(v as OnboardingWizardStep);
    }
  }
  return [...seen].sort((a, b) => a - b);
}

function parseStarterClaim(
  raw: string | null | undefined,
): StarterClaim | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<StarterClaim>;
    if (
      typeof v.claimId !== "string" ||
      typeof v.templateId !== "string" ||
      typeof v.claimedAt !== "number"
    ) {
      return null;
    }
    return {
      claimId: v.claimId,
      templateId: v.templateId,
      claimedAt: v.claimedAt,
      inFlight: v.inFlight === true,
      artifactId: typeof v.artifactId === "string" ? v.artifactId : null,
      threadId: typeof v.threadId === "string" ? v.threadId : null,
      commentId: typeof v.commentId === "string" ? v.commentId : null,
      armed: v.armed === true,
    };
  } catch {
    return null;
  }
}

function deriveStatus(row: UserOnboardingRow | null): OnboardingWizardStatus {
  if (!row) return "not_started";
  if (row.completed_at !== null) return "completed";
  if (row.dismissed_at !== null) return "dismissed";
  return "in_progress";
}

function safeSurface(header: string | undefined): "web" | "desktop" | "mobile" {
  if (header === "desktop" || header === "mobile") return header;
  return "web";
}

/**
 * Best-effort, non-blocking sync of a hosted workspace owner's Screen 2 profile
 * to Cloud Admin (`POST https://login.oa.internal/onboarding/profile`, cloud#1192).
 * Never fails or delays the user's onboarding save.
 */
async function syncCloudOnboardingProfile(
  env: Env,
  payload: {
    use_case: OnboardingUseCase | null;
    primary_role: OnboardingRole | null;
    company_size: OnboardingCompanySize | null;
  },
): Promise<void> {
  try {
    await loginGateCall(env, "/onboarding/profile", payload);
  } catch (err) {
    logWarn("onboarding_cloud_profile_sync_failed", undefined, {
      why: err instanceof LoginGateError ? err.why : "error",
      ...(err instanceof LoginGateError && err.status !== undefined
        ? { status: err.status }
        : {}),
    });
  }
}

function scheduleBackground(
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  work: Promise<unknown>,
): void {
  const safe = work.catch(() => {});
  if (ctx) ctx.waitUntil(safe);
  else void safe;
}

const ALL_STARTER_SUMMARIES = ONBOARDING_STARTER_CATALOG.map(toStarterSummary);

/**
 * Reads the signed-in member's persisted `user_onboarding` state, pre-filled
 * identity defaults, `shouldShow` eligibility, `finishSetup` checklist items,
 * role-based `@handle` suggestions, and role-matched starter catalog.
 *
 * When `opts.excludeMemory` is true (non-interactive token/OAuth session or
 * explicit `?excludeMemory=true`), never queries `memory_proposals` or derives
 * memory-import completion from sealed Memory.
 */
export async function getOnboardingWizardState(
  env: Env,
  user: Member,
  opts?: { excludeMemory?: boolean },
): Promise<OnboardingWizardState> {
  const owner = isInstanceOwner(user);
  const excludeMemory = opts?.excludeMemory === true;
  const statements = [
    stmt(
      env.DB,
      `select user_id, role, use_case, company_size, current_step,
              completed_steps_json, starter_artifact_id, bg_memory_opt_in,
              completed_at, dismissed_at, updated_at
         from user_onboarding
        where user_id = ?1`,
    ).bind(user.id),
    stmt(env.DB, `select key from settings where key in (?1, ?2, ?3, ?4)`).bind(
      completedKey(user.id),
      dismissedKey(user.id),
      owner ? COMPLETED_KEY : "",
      owner ? DISMISSED_KEY : "",
    ),
    stmt(
      env.DB,
      `select handle, avatar_kind from assistant_prefs where user_id = ?1`,
    ).bind(user.id),
    stmt(
      env.DB,
      `select 1 as x from (${CONNECTED_AGENTS}) where id = ?1 limit 1`,
    ).bind(user.id),
    ...(excludeMemory
      ? []
      : [
          stmt(
            env.DB,
            `select 1 as x from memory_proposals where owner_id = ?1 and status = 'approved' limit 1`,
          ).bind(user.id),
        ]),
  ];

  const [batch, kv, profile, hasRealPages] = await Promise.all([
    env.DB.batch(statements),
    getSettingsKv(env),
    getProfile(env, user.id),
    ownsRealPage(env, user.id),
  ]);

  const row = (batch[0]?.results?.[0] as UserOnboardingRow | undefined) ?? null;
  const legacyKeys = new Set(
    ((batch[1]?.results ?? []) as { key: string }[]).map((r) => r.key),
  );
  const assistantPref =
    (batch[2]?.results?.[0] as
      | { handle: string | null; avatar_kind: string | null }
      | undefined) ?? null;
  const hasConnectedApp = (batch[3]?.results?.length ?? 0) > 0;
  const hasApprovedMemory =
    !excludeMemory && (batch[4]?.results?.length ?? 0) > 0;

  const settings = toSettings(kv);
  const orgName = deriveDefaultOrgName(settings.name, appOrigin(env));
  const displayName = profile.displayName || profile.suggestedName || "";
  const status = deriveStatus(row);
  const legacyDone =
    legacyKeys.has(completedKey(user.id)) ||
    legacyKeys.has(dismissedKey(user.id)) ||
    (owner && (legacyKeys.has(COMPLETED_KEY) || legacyKeys.has(DISMISSED_KEY)));

  // Existing users who already have real artifacts or already completed/dismissed
  // legacy onboarding are never trapped in the wizard. Once a user starts the
  // wizard (`in_progress`), keep showing until completed or dismissed so Web ->
  // Desktop handoff resumes cleanly even if an external tool published a page.
  const shouldShow =
    status === "in_progress"
      ? true
      : status === "not_started" && !hasRealPages && !legacyDone;

  const profileRole = row?.role ?? null;
  const useCase = row?.use_case ?? null;
  const companySize =
    useCase === "team_docs" ? (row?.company_size ?? null) : null;
  const currentStep = (
    row && row.current_step >= 1 && row.current_step <= 5 ? row.current_step : 1
  ) as OnboardingWizardStep;
  const completedSteps = parseCompletedSteps(row?.completed_steps_json);
  const bgMemoryOptIn = row?.bg_memory_opt_in === 1;
  const starterArtifactId = row?.starter_artifact_id ?? null;

  const finishSetup: OnboardingFinishSetupItem[] = [
    {
      id: "personalize_assistant",
      done: Boolean(
        assistantPref?.handle ||
          (assistantPref?.avatar_kind &&
            assistantPref.avatar_kind !== "default"),
      ),
    },
    {
      id: "connect_ai_apps",
      done: hasConnectedApp,
    },
    {
      id: "import_memory",
      done: bgMemoryOptIn || hasApprovedMemory,
    },
    {
      id: "publish_starter",
      done: Boolean(starterArtifactId) || hasRealPages,
    },
  ];

  return {
    status,
    shouldShow,
    isOwner: owner,
    currentStep,
    completedSteps,
    orgName,
    displayName,
    role: profileRole,
    useCase,
    companySize,
    starterArtifactId,
    bgMemoryOptIn,
    completedAt:
      row?.completed_at != null
        ? new Date(row.completed_at).toISOString()
        : null,
    dismissedAt:
      row?.dismissed_at != null
        ? new Date(row.dismissed_at).toISOString()
        : null,
    updatedAt:
      row?.updated_at != null ? new Date(row.updated_at).toISOString() : null,
    handleSuggestions: [...onboardingHandleSuggestionsForRole(profileRole)],
    recommendedStarters:
      getOnboardingStartersForRole(profileRole).map(toStarterSummary),
    allStarters: ALL_STARTER_SUMMARIES,
    finishSetup,
  };
}

/**
 * Updates Screen 1-5 onboarding wizard fields and progress atomically in SQL
 * (never erasing concurrently written unspecified columns). Enforces owner-only
 * guards on `orgName`, `useCase`, and `companySize`, clears `companySize` when
 * `useCase` switches away from `"team_docs"`, and fires best-effort non-blocking
 * Cloud Admin sync using the committed profile row.
 */
export async function patchOnboardingWizard(
  env: Env,
  user: Member,
  patch: OnboardingWizardPatch,
  opts?: {
    ctx?: Pick<ExecutionContext, "waitUntil">;
    surface?: string;
    excludeMemory?: boolean;
    now?: number;
  },
): Promise<OnboardingWizardState> {
  const owner = isInstanceOwner(user);
  const now = opts?.now ?? Date.now();
  const {
    orgName,
    displayName,
    useCase: patchUseCase,
    role: profileRole,
    companySize: patchCompanySize,
    currentStep,
    completedSteps,
    bgMemoryOptIn,
    dismissed,
    completed,
  } = patch;

  if (orgName !== undefined && !owner) {
    throw new ApiError(
      "owner_only",
      "Only the workspace owner can change the workspace name",
    );
  }
  if (
    (patchUseCase !== undefined || patchCompanySize !== undefined) &&
    !owner
  ) {
    throw new ApiError(
      "owner_only",
      "Only the workspace owner can set workspace use case or company size",
    );
  }

  const cleanedOrgName =
    orgName !== undefined
      ? cleanWizardName(orgName, "Workspace name")
      : undefined;
  const cleanedDisplayName =
    displayName !== undefined
      ? cleanWizardName(displayName, "Display name")
      : undefined;

  const hasRole = profileRole !== undefined ? 1 : 0;
  const hasUseCase = patchUseCase !== undefined ? 1 : 0;
  const hasCompanySize = patchCompanySize !== undefined ? 1 : 0;
  const hasStep = currentStep !== undefined ? 1 : 0;
  const hasCompletedSteps = completedSteps !== undefined ? 1 : 0;
  const hasBgMemory = bgMemoryOptIn !== undefined ? 1 : 0;
  const hasCompleted = completed !== undefined ? 1 : 0;
  const hasDismissed = dismissed !== undefined ? 1 : 0;

  // Reject invalid `companySize` combined with a non-team `useCase` in the same PATCH.
  if (
    hasUseCase === 1 &&
    patchUseCase !== "team_docs" &&
    hasCompanySize === 1 &&
    patchCompanySize !== null
  ) {
    throw new ApiError(
      "bad_request",
      "companySize is only valid when useCase is team_docs",
    );
  }

  const roleVal: OnboardingRole | null = profileRole ?? null;
  const useCaseVal: OnboardingUseCase | null = patchUseCase ?? null;
  const companySizeVal: OnboardingCompanySize | null =
    hasUseCase === 1 && patchUseCase !== "team_docs"
      ? null
      : (patchCompanySize ?? null);
  const stepVal = currentStep ?? 1;
  const completedStepsVal = JSON.stringify(
    completedSteps !== undefined ? normalizeSteps(completedSteps) : [],
  );
  const bgMemoryVal = bgMemoryOptIn === true ? 1 : 0;
  const completedVal = completed === true ? 1 : 0;
  const dismissedVal = dismissed === true ? 1 : 0;

  // Atomically commit ONLY supplied fields in a single SQLite statement so
  // concurrent partial PATCHes (e.g. step-only vs profile) never overwrite each other.
  let committed: UserOnboardingRow | null;
  if (hasCompanySize === 1 && patchCompanySize !== null && hasUseCase === 0) {
    // Setting a non-null companySize without specifying useCase requires the
    // committed row to already have `use_case = 'team_docs'`.
    committed = await stmt(
      env.DB,
      `update user_onboarding set
         role = case when ?2 = 1 then ?3 else role end,
         company_size = ?4,
         current_step = case when ?5 = 1 then ?6 else current_step end,
         completed_steps_json = case when ?7 = 1 then ?8 else completed_steps_json end,
         bg_memory_opt_in = case when ?9 = 1 then ?10 else bg_memory_opt_in end,
         completed_at = case
           when ?11 = 1 then (case when ?12 = 1 then coalesce(completed_at, ?15) else null end)
           else completed_at
         end,
         dismissed_at = case
           when ?13 = 1 then (case when ?14 = 1 then coalesce(dismissed_at, ?15) else null end)
           else dismissed_at
         end,
         updated_at = ?15
       where user_id = ?1 and use_case = 'team_docs'
       returning user_id, role, use_case, company_size, current_step,
                 completed_steps_json, starter_artifact_id, bg_memory_opt_in,
                 completed_at, dismissed_at, updated_at`,
    )
      .bind(
        user.id,
        hasRole,
        roleVal,
        companySizeVal,
        hasStep,
        stepVal,
        hasCompletedSteps,
        completedStepsVal,
        hasBgMemory,
        bgMemoryVal,
        hasCompleted,
        completedVal,
        hasDismissed,
        dismissedVal,
        now,
      )
      .first<UserOnboardingRow>();
    if (!committed) {
      throw new ApiError(
        "bad_request",
        "companySize is only valid when useCase is team_docs",
      );
    }
  } else {
    committed = await stmt(
      env.DB,
      `insert into user_onboarding (
         user_id, role, use_case, company_size, current_step,
         completed_steps_json, starter_artifact_id, bg_memory_opt_in,
         completed_at, dismissed_at, updated_at
       ) values (
         ?1, ?2, ?3, ?4, ?5, ?6, null, ?7,
         case when ?8 = 1 and ?9 = 1 then ?18 else null end,
         case when ?10 = 1 and ?11 = 1 then ?18 else null end,
         ?18
       )
       on conflict (user_id) do update set
         role = case when ?12 = 1 then excluded.role else user_onboarding.role end,
         use_case = case when ?13 = 1 then excluded.use_case else user_onboarding.use_case end,
         company_size = case
           when (case when ?13 = 1 then excluded.use_case else user_onboarding.use_case end) is not 'team_docs' then null
           when ?14 = 1 then excluded.company_size
           else user_onboarding.company_size
         end,
         current_step = case when ?15 = 1 then excluded.current_step else user_onboarding.current_step end,
         completed_steps_json = case when ?16 = 1 then excluded.completed_steps_json else user_onboarding.completed_steps_json end,
         bg_memory_opt_in = case when ?17 = 1 then excluded.bg_memory_opt_in else user_onboarding.bg_memory_opt_in end,
         completed_at = case
           when ?8 = 1 then (case when ?9 = 1 then coalesce(user_onboarding.completed_at, ?18) else null end)
           else user_onboarding.completed_at
         end,
         dismissed_at = case
           when ?10 = 1 then (case when ?11 = 1 then coalesce(user_onboarding.dismissed_at, ?18) else null end)
           else user_onboarding.dismissed_at
         end,
         updated_at = excluded.updated_at
       returning user_id, role, use_case, company_size, current_step,
                 completed_steps_json, starter_artifact_id, bg_memory_opt_in,
                 completed_at, dismissed_at, updated_at`,
    )
      .bind(
        user.id,
        roleVal,
        useCaseVal,
        companySizeVal,
        stepVal,
        completedStepsVal,
        bgMemoryVal,
        hasCompleted,
        completedVal,
        hasDismissed,
        dismissedVal,
        hasRole,
        hasUseCase,
        hasCompanySize,
        hasStep,
        hasCompletedSteps,
        hasBgMemory,
        now,
      )
      .first<UserOnboardingRow>();
  }

  // Apply Screen 1 identity updates AFTER atomic onboarding validation succeeds.
  if (cleanedOrgName !== undefined) {
    await patchSettings(
      env,
      { name: cleanedOrgName },
      { by: userActor(user.id), ctx: opts?.ctx },
    );
  }
  if (cleanedDisplayName !== undefined) {
    await setDisplayName(env, user.id, { displayName: cleanedDisplayName });
  }

  const committedRole = committed?.role ?? null;
  const committedUseCase = committed?.use_case ?? null;
  const committedCompanySize =
    committedUseCase === "team_docs" ? (committed?.company_size ?? null) : null;
  const committedStep = (committed?.current_step ?? 1) as OnboardingWizardStep;
  const committedBgMemory = committed?.bg_memory_opt_in === 1;

  // Best-effort, non-blocking Cloud Admin sync for hosted workspace owners
  // saving Screen 2 background profile (cloud#1192), using the committed row.
  const screen2Touched =
    hasUseCase === 1 || hasRole === 1 || hasCompanySize === 1;
  if (env.HOSTED === "1" && owner && screen2Touched) {
    scheduleBackground(
      opts?.ctx,
      syncCloudOnboardingProfile(env, {
        use_case: committedUseCase,
        primary_role: committedRole,
        company_size: committedCompanySize,
      }),
    );
  }

  // Privacy-safe fixed-enum funnel telemetry (zero PII / free text).
  if (analyticsOn(env)) {
    const surface = safeSurface(opts?.surface);
    if (dismissed === true) {
      const ev = OnboardingEventSchema.parse({
        event: "onboarding_wizard_dismissed",
        surface,
        step: committedStep,
      });
      trackOnboardingEvent(env, user, ev, opts?.ctx);
    } else if (completed === true) {
      const ev = OnboardingEventSchema.parse({
        event: "onboarding_wizard_completed",
        surface,
        bg_memory_opt_in: committedBgMemory,
      });
      trackOnboardingEvent(env, user, ev, opts?.ctx);
    } else if (screen2Touched) {
      const ev = OnboardingEventSchema.parse({
        event: "onboarding_wizard_step_completed",
        surface,
        step: 2,
        ...(committedRole ? { role: committedRole } : {}),
        ...(committedUseCase ? { use_case: committedUseCase } : {}),
        ...(committedCompanySize ? { company_size: committedCompanySize } : {}),
        bg_memory_opt_in: committedBgMemory,
      });
      trackOnboardingEvent(env, user, ev, opts?.ctx);
    }
  }

  return getOnboardingWizardState(env, user, {
    excludeMemory: opts?.excludeMemory,
  });
}

function buildStarterPrompt(title: string, question: string): string {
  return `You published the onboarding starter artifact "${title}" for your user and asked: "${question}". Briefly acknowledge their pick in 2 to 3 crisp sentences, propose one concrete next edit or decision they can take on this page, and invite them to mention you anytime on this page. Avoid em dashes and provider names.`;
}

export interface OnboardingStarterDeps {
  publish?: typeof publishOrdinary;
  addThread?: typeof addThread;
  pauseHostedAi?: typeof pauseHostedAi;
}

async function readClaimRow(
  env: Env,
  userId: string,
): Promise<{ raw: string | null; claim: StarterClaim | null }> {
  const row = await stmt(env.DB, "select value from settings where key = ?1")
    .bind(starterClaimKey(userId))
    .first<{ value: string }>();
  const raw = row?.value ?? null;
  return { raw, claim: parseStarterClaim(raw) };
}

async function findExistingStarterAsk(
  env: Env,
  caller: RequestCaller,
  userId: string,
  artifactId: string,
): Promise<{ threadId: string | null; commentId: string | null }> {
  try {
    const readProof = await authorizePage(
      env,
      caller,
      artifactId,
      "comments.read",
    );
    const listed = await listComments(env, readProof, "all", {
      userId,
      short: null,
      agent: null,
      caller,
      moderator: true,
      guest: false,
      capped: false,
    });
    if ("threads" in listed) {
      for (const t of listed.threads) {
        const askComment = t.comments.find((c) => c.ask != null);
        if (askComment) {
          return { threadId: t.id, commentId: askComment.id };
        }
      }
    }
  } catch {
    // Non-fatal fallback; callers handle null thread/comment IDs.
  }
  return { threadId: null, commentId: null };
}

async function resolveOwnedLiveArtifact(
  env: Env,
  caller: RequestCaller,
  artifactId: string | null,
) {
  if (!artifactId) return null;
  const proof = await authorizePage(
    env,
    caller,
    artifactId,
    "comments.write",
  ).catch((err: unknown) => {
    if (err instanceof ApiError) return null;
    throw err;
  });
  if (!proof || !meetsLevel(proof.level, "owner")) return null;
  return proof;
}

async function saveClaimCas(
  env: Env,
  userId: string,
  prevRaw: string | null,
  next: StarterClaim,
): Promise<{ ok: boolean; raw: string }> {
  const nextRaw = JSON.stringify(next);
  const key = starterClaimKey(userId);
  const res =
    prevRaw === null
      ? await stmt(
          env.DB,
          "insert into settings (key, value) values (?1, ?2) on conflict (key) do nothing",
        )
          .bind(key, nextRaw)
          .run()
      : await stmt(
          env.DB,
          "update settings set value = ?2 where key = ?1 and value = ?3",
        )
          .bind(key, nextRaw, prevRaw)
          .run();
  return { ok: (res.meta.changes ?? 0) > 0, raw: nextRaw };
}

/**
 * Publishes the chosen role-matched private starter artifact, posts a live
 * Ask card authored by the member's personalized Assistant (#6108), confirms
 * `pauseHostedAi` registration (`live_assistant_reply`), and marks wizard
 * completion.
 *
 * Guarantees:
 * - Atomic per-member claim prevents duplicate publishes under concurrent submits.
 * - Intermediate checkpoints (`artifactId`, `threadId`, `commentId`) persist
 *   durably so retries after partial failure reuse the exact artifact and Ask.
 * - `pauseHostedAi` failures are never swallowed and never mark completion;
 *   retrying re-arms the exact same Ask before reporting success.
 * - If the user deletes their starter artifact, a subsequent call replaces it cleanly.
 */
export async function createOnboardingStarter(
  env: Env,
  user: Member,
  caller: RequestCaller,
  input: OnboardingStarterCreate,
  opts?: {
    ctx?: Pick<ExecutionContext, "waitUntil">;
    surface?: string;
    excludeMemory?: boolean;
    now?: number;
    deps?: OnboardingStarterDeps;
  },
): Promise<OnboardingStarterResponse> {
  const tpl = getOnboardingStarterById(input.templateId);
  if (!tpl) {
    throw new ApiError("bad_request", "Unknown onboarding starter template.");
  }
  const now = opts?.now ?? Date.now();
  const forceNew = input.forceNew === true;
  const publishFn = opts?.deps?.publish ?? publishOrdinary;
  const addThreadFn = opts?.deps?.addThread ?? addThread;
  const pauseFn = opts?.deps?.pauseHostedAi ?? pauseHostedAi;

  const [{ raw: prevClaimRaw, claim: prevClaim }, existingRow] =
    await Promise.all([
      readClaimRow(env, user.id),
      stmt(
        env.DB,
        `select user_id, role, use_case, company_size, current_step,
                completed_steps_json, starter_artifact_id, bg_memory_opt_in,
                completed_at, dismissed_at, updated_at
           from user_onboarding
          where user_id = ?1`,
      )
        .bind(user.id)
        .first<UserOnboardingRow>(),
    ]);

  const candidateArtifactId = forceNew
    ? null
    : (prevClaim?.artifactId ?? existingRow?.starter_artifact_id ?? null);
  const liveProof = await resolveOwnedLiveArtifact(
    env,
    caller,
    candidateArtifactId,
  );

  // Idempotent replay: live owned starter already exists AND Ask hook is armed.
  if (
    liveProof &&
    candidateArtifactId &&
    !forceNew &&
    (prevClaim?.armed === true ||
      (prevClaim === null && existingRow?.completed_at != null))
  ) {
    let threadId = prevClaim?.threadId ?? null;
    let commentId = prevClaim?.commentId ?? null;
    if (!threadId || !commentId) {
      const found = await findExistingStarterAsk(
        env,
        caller,
        user.id,
        candidateArtifactId,
      );
      threadId = found.threadId;
      commentId = found.commentId;
    }
    const onboarding = await getOnboardingWizardState(env, user, {
      excludeMemory: opts?.excludeMemory,
    });
    return {
      artifactId: candidateArtifactId,
      url: `/a/${candidateArtifactId}`,
      threadId,
      commentId,
      created: false,
      onboarding,
    };
  }

  // Concurrent in-flight guard: refuse duplicate creation while another
  // non-stale claim is actively running (zero cross-request promise sharing).
  if (
    prevClaim?.inFlight === true &&
    now - prevClaim.claimedAt < STARTER_CLAIM_STALE_MS
  ) {
    throw new ApiError(
      "conflict",
      "Starter artifact creation is already in progress. Try again in a moment.",
    );
  }

  // Recoverable checkpoint: if a live owned starter exists from a prior
  // partial failure (unarmed), resume from it instead of publishing a duplicate.
  const recoverableArtifactId =
    !forceNew && liveProof && candidateArtifactId ? candidateArtifactId : null;
  const recoverableTemplateId =
    recoverableArtifactId && prevClaim?.templateId
      ? prevClaim.templateId
      : tpl.id;
  const activeTpl = getOnboardingStarterById(recoverableTemplateId) ?? tpl;

  let claim: StarterClaim = {
    claimId: newId(),
    templateId: activeTpl.id,
    claimedAt: now,
    inFlight: true,
    artifactId: recoverableArtifactId,
    threadId:
      recoverableArtifactId && prevClaim?.artifactId === recoverableArtifactId
        ? prevClaim.threadId
        : null,
    commentId:
      recoverableArtifactId && prevClaim?.artifactId === recoverableArtifactId
        ? prevClaim.commentId
        : null,
    armed: false,
  };

  const acquired = await saveClaimCas(env, user.id, prevClaimRaw, claim);
  if (!acquired.ok) {
    // Lost race to a concurrent request: return settled starter if armed, else 409.
    const latest = await readClaimRow(env, user.id);
    if (latest.claim?.armed && latest.claim.artifactId && !forceNew) {
      const latestLive = await resolveOwnedLiveArtifact(
        env,
        caller,
        latest.claim.artifactId,
      );
      if (latestLive) {
        const onboarding = await getOnboardingWizardState(env, user, {
          excludeMemory: opts?.excludeMemory,
        });
        return {
          artifactId: latest.claim.artifactId,
          url: `/a/${latest.claim.artifactId}`,
          threadId: latest.claim.threadId,
          commentId: latest.claim.commentId,
          created: false,
          onboarding,
        };
      }
    }
    throw new ApiError(
      "conflict",
      "Starter artifact creation is already in progress. Try again in a moment.",
    );
  }
  let currentClaimRaw = acquired.raw;

  const persistClaim = async (next: StarterClaim) => {
    const updated = await saveClaimCas(env, user.id, currentClaimRaw, next);
    if (updated.ok) {
      claim = next;
      currentClaimRaw = updated.raw;
    }
  };

  const releaseClaimOnError = async () => {
    if (!claim.artifactId) {
      await stmt(env.DB, "delete from settings where key = ?1 and value = ?2")
        .bind(starterClaimKey(user.id), currentClaimRaw)
        .run()
        .catch(() => {});
    } else {
      await persistClaim({ ...claim, inFlight: false }).catch(() => {});
    }
  };

  try {
    let artifactId = claim.artifactId;
    let version = liveProof?.artifact.currentVersion ?? 1;

    if (!artifactId) {
      const published = await publishFn(
        env,
        user,
        {
          title: activeTpl.title,
          description: activeTpl.description,
          format: activeTpl.format,
          content: activeTpl.body,
          visibility: "private",
        },
        null,
        opts?.ctx,
        "create",
      );
      artifactId = published.id;
      version = published.version;

      await persistClaim({ ...claim, artifactId });
      // Persist starter_artifact_id durably without overwriting profile fields or marking complete yet.
      await stmt(
        env.DB,
        `insert into user_onboarding (
           user_id, role, use_case, company_size, current_step,
           completed_steps_json, starter_artifact_id, bg_memory_opt_in,
           completed_at, dismissed_at, updated_at
         ) values (?1, ?2, null, null, 5, '[]', ?3, 0, null, null, ?4)
         on conflict (user_id) do update set
           starter_artifact_id = excluded.starter_artifact_id,
           updated_at = excluded.updated_at`,
      )
        .bind(user.id, activeTpl.role, artifactId, now)
        .run();
    }

    const model = HOSTED_AI_DEFAULT_MODEL;
    const agent = hostedAiAgentAttr(model);
    let threadId = claim.threadId;
    let commentId = claim.commentId;

    // Recover an Ask already seeded on the artifact if a previous crash
    // happened between `addThread` and saving the claim.
    if (!threadId || !commentId) {
      const found = await findExistingStarterAsk(
        env,
        caller,
        user.id,
        artifactId,
      );
      if (found.threadId && found.commentId) {
        threadId = found.threadId;
        commentId = found.commentId;
        await persistClaim({ ...claim, threadId, commentId });
      }
    }

    if (!threadId || !commentId) {
      const thread = await addThreadFn(
        env,
        { id: artifactId, format: activeTpl.format, currentVersion: version },
        { kind: "user", id: user.id, agent },
        {
          userId: user.id,
          short: null,
          agent,
          caller,
          moderator: true,
          guest: false,
          capped: false,
        },
        {
          anchor: { kind: "note" },
          body: activeTpl.ask.question,
          notifyPageAgent: false,
          ask: {
            question: activeTpl.ask.question,
            options: activeTpl.ask.options.map((o) => ({
              id: o.id,
              label: o.label,
            })),
            to: [{ key: "me" }],
          },
        },
        {
          moderator: true,
          after: { version, ctx: opts?.ctx },
        },
      );
      threadId = thread.id;
      commentId = thread.comments[0]?.id ?? null;
      if (!threadId || !commentId) {
        throw new ApiError(
          "storage_unavailable",
          "Couldn't seed the starter Ask card. Try again in a moment.",
        );
      }
      await persistClaim({ ...claim, threadId, commentId });
    }

    // Require confirmed `pauseHostedAi` registration before marking complete.
    try {
      const writeProof = await authorizePage(
        env,
        caller,
        artifactId,
        "comments.write",
      );
      const starterPrompt = buildStarterPrompt(
        activeTpl.title,
        activeTpl.ask.question,
      );
      await pauseFn(
        env,
        writeProof,
        {
          threadId,
          requestId: "",
          userId: user.id,
          commentId,
          model,
          expiresAt: now + STARTER_ASK_TTL_MS,
          tokensLeft: STARTER_ASK_MAX_TOKENS,
          microUsdLeft: STARTER_ASK_MICRO_USD_BUDGET,
          starterPrompt,
        },
        starterPrompt,
      );
    } catch (err) {
      logWarn("onboarding_starter_ask_hook_failed", undefined, {
        code: err instanceof Error ? err.name : "error",
      });
      throw new ApiError(
        "storage_unavailable",
        "Couldn't arm the starter Ask reply right now. Try again in a moment.",
      );
    }

    await persistClaim({
      ...claim,
      inFlight: false,
      armed: true,
      artifactId,
      threadId,
      commentId,
    });

    // Atomically mark completion while preserving any concurrently written profile columns.
    const latestRow = await stmt(
      env.DB,
      "select completed_steps_json, bg_memory_opt_in from user_onboarding where user_id = ?1",
    )
      .bind(user.id)
      .first<{ completed_steps_json: string; bg_memory_opt_in: number }>();
    const completedSteps = normalizeSteps([
      ...parseCompletedSteps(latestRow?.completed_steps_json),
      5,
    ]);

    await stmt(
      env.DB,
      `insert into user_onboarding (
         user_id, role, use_case, company_size, current_step,
         completed_steps_json, starter_artifact_id, bg_memory_opt_in,
         completed_at, dismissed_at, updated_at
       ) values (?1, ?2, null, null, 5, ?3, ?4, 0, ?5, null, ?5)
       on conflict (user_id) do update set
         current_step = 5,
         completed_steps_json = excluded.completed_steps_json,
         starter_artifact_id = excluded.starter_artifact_id,
         completed_at = coalesce(user_onboarding.completed_at, excluded.completed_at),
         dismissed_at = null,
         updated_at = excluded.updated_at`,
    )
      .bind(
        user.id,
        activeTpl.role,
        JSON.stringify(completedSteps),
        artifactId,
        now,
      )
      .run();

    if (analyticsOn(env)) {
      const surface = safeSurface(opts?.surface);
      const ev = OnboardingEventSchema.parse({
        event: "onboarding_wizard_starter_published",
        surface,
        role: activeTpl.role,
        bg_memory_opt_in: latestRow?.bg_memory_opt_in === 1,
      });
      trackOnboardingEvent(env, user, ev, opts?.ctx);
    }

    const onboarding = await getOnboardingWizardState(env, user, {
      excludeMemory: opts?.excludeMemory,
    });
    return {
      artifactId,
      url: `/a/${artifactId}`,
      threadId,
      commentId,
      created: true,
      onboarding,
    };
  } catch (err) {
    await releaseClaimOnError();
    throw err;
  }
}
