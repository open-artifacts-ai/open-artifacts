import {
  deriveDefaultOrgName,
  getOnboardingStarterById,
  getOnboardingStartersForRole,
  HOSTED_AI_DEFAULT_MODEL,
  type Member,
  MICRO_USD_PER_AI_CREDIT,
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
/** Single-credit micro-USD budget matching the 1-credit starter Ask reply allowance. */
const STARTER_ASK_MICRO_USD_BUDGET = MICRO_USD_PER_AI_CREDIT * 4;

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
 */
export async function getOnboardingWizardState(
  env: Env,
  user: Member,
): Promise<OnboardingWizardState> {
  const owner = isInstanceOwner(user);
  const [batch, kv, profile, hasRealPages] = await Promise.all([
    env.DB.batch([
      stmt(
        env.DB,
        `select user_id, role, use_case, company_size, current_step,
                completed_steps_json, starter_artifact_id, bg_memory_opt_in,
                completed_at, dismissed_at, updated_at
           from user_onboarding
          where user_id = ?1`,
      ).bind(user.id),
      stmt(
        env.DB,
        `select key from settings where key in (?1, ?2, ?3, ?4)`,
      ).bind(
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
      stmt(
        env.DB,
        `select 1 as x from memory_proposals where owner_id = ?1 and status = 'approved' limit 1`,
      ).bind(user.id),
    ]),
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
  const hasApprovedMemory = (batch[4]?.results?.length ?? 0) > 0;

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

  const role = row?.role ?? null;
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
    role,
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
    handleSuggestions: [...onboardingHandleSuggestionsForRole(role)],
    recommendedStarters:
      getOnboardingStartersForRole(role).map(toStarterSummary),
    allStarters: ALL_STARTER_SUMMARIES,
    finishSetup,
  };
}

/**
 * Updates Screen 1-5 onboarding wizard fields and progress for the caller.
 * Enforces owner-only guards on `orgName`, `useCase`, and `companySize`,
 * clears `companySize` when `useCase` switches away from `"team_docs"`, and
 * fires best-effort non-blocking Cloud Admin sync for hosted owner Screen 2 saves.
 */
export async function patchOnboardingWizard(
  env: Env,
  user: Member,
  patch: OnboardingWizardPatch,
  opts?: {
    ctx?: Pick<ExecutionContext, "waitUntil">;
    surface?: string;
    now?: number;
  },
): Promise<OnboardingWizardState> {
  const owner = isInstanceOwner(user);
  const now = opts?.now ?? Date.now();

  if (patch.orgName !== undefined && !owner) {
    throw new ApiError(
      "owner_only",
      "Only the workspace owner can change the workspace name",
    );
  }
  if (
    (patch.useCase !== undefined || patch.companySize !== undefined) &&
    !owner
  ) {
    throw new ApiError(
      "owner_only",
      "Only the workspace owner can set workspace use case or company size",
    );
  }

  const cleanedOrgName =
    patch.orgName !== undefined
      ? cleanWizardName(patch.orgName, "Workspace name")
      : undefined;
  const cleanedDisplayName =
    patch.displayName !== undefined
      ? cleanWizardName(patch.displayName, "Display name")
      : undefined;

  const existing = await stmt(
    env.DB,
    `select user_id, role, use_case, company_size, current_step,
            completed_steps_json, starter_artifact_id, bg_memory_opt_in,
            completed_at, dismissed_at, updated_at
       from user_onboarding
      where user_id = ?1`,
  )
    .bind(user.id)
    .first<UserOnboardingRow>();

  const nextRole: OnboardingRole | null =
    patch.role !== undefined ? patch.role : (existing?.role ?? null);
  const nextUseCase: OnboardingUseCase | null =
    patch.useCase !== undefined ? patch.useCase : (existing?.use_case ?? null);

  let nextCompanySize: OnboardingCompanySize | null =
    existing?.company_size ?? null;
  if (nextUseCase !== "team_docs") {
    if (patch.companySize !== undefined && patch.companySize !== null) {
      throw new ApiError(
        "bad_request",
        "companySize is only valid when useCase is team_docs",
      );
    }
    nextCompanySize = null;
  } else if (patch.companySize !== undefined) {
    nextCompanySize = patch.companySize;
  }

  const nextStep = (
    patch.currentStep !== undefined
      ? patch.currentStep
      : (existing?.current_step ?? 1)
  ) as OnboardingWizardStep;

  const nextCompletedSteps =
    patch.completedSteps !== undefined
      ? normalizeSteps(patch.completedSteps)
      : parseCompletedSteps(existing?.completed_steps_json);

  const nextBgMemoryOptIn =
    patch.bgMemoryOptIn !== undefined
      ? patch.bgMemoryOptIn
        ? 1
        : 0
      : (existing?.bg_memory_opt_in ?? 0);

  let nextCompletedAt = existing?.completed_at ?? null;
  if (patch.completed === true) {
    nextCompletedAt = existing?.completed_at ?? now;
  } else if (patch.completed === false) {
    nextCompletedAt = null;
  }

  let nextDismissedAt = existing?.dismissed_at ?? null;
  if (patch.dismissed === true) {
    nextDismissedAt = existing?.dismissed_at ?? now;
  } else if (patch.dismissed === false) {
    nextDismissedAt = null;
  }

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

  await stmt(
    env.DB,
    `insert into user_onboarding (
       user_id, role, use_case, company_size, current_step,
       completed_steps_json, starter_artifact_id, bg_memory_opt_in,
       completed_at, dismissed_at, updated_at
     ) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
     on conflict (user_id) do update set
       role = excluded.role,
       use_case = excluded.use_case,
       company_size = excluded.company_size,
       current_step = excluded.current_step,
       completed_steps_json = excluded.completed_steps_json,
       bg_memory_opt_in = excluded.bg_memory_opt_in,
       completed_at = excluded.completed_at,
       dismissed_at = excluded.dismissed_at,
       updated_at = excluded.updated_at`,
  )
    .bind(
      user.id,
      nextRole,
      nextUseCase,
      nextCompanySize,
      nextStep,
      JSON.stringify(nextCompletedSteps),
      existing?.starter_artifact_id ?? null,
      nextBgMemoryOptIn,
      nextCompletedAt,
      nextDismissedAt,
      now,
    )
    .run();

  // Best-effort, non-blocking Cloud Admin sync for hosted workspace owners
  // saving Screen 2 background profile (cloud#1192).
  const screen2Touched =
    patch.useCase !== undefined ||
    patch.role !== undefined ||
    patch.companySize !== undefined;
  if (env.HOSTED === "1" && owner && screen2Touched) {
    scheduleBackground(
      opts?.ctx,
      syncCloudOnboardingProfile(env, {
        use_case: nextUseCase,
        primary_role: nextRole,
        company_size: nextCompanySize,
      }),
    );
  }

  // Privacy-safe fixed-enum funnel telemetry (zero PII / free text).
  if (analyticsOn(env)) {
    const surface = safeSurface(opts?.surface);
    if (patch.dismissed === true && existing?.dismissed_at == null) {
      const ev = OnboardingEventSchema.parse({
        event: "onboarding_wizard_dismissed",
        surface,
        step: nextStep,
      });
      trackOnboardingEvent(env, user, ev, opts?.ctx);
    } else if (patch.completed === true && existing?.completed_at == null) {
      const ev = OnboardingEventSchema.parse({
        event: "onboarding_wizard_completed",
        surface,
        bg_memory_opt_in: nextBgMemoryOptIn === 1,
      });
      trackOnboardingEvent(env, user, ev, opts?.ctx);
    } else if (screen2Touched) {
      const ev = OnboardingEventSchema.parse({
        event: "onboarding_wizard_step_completed",
        surface,
        step: 2,
        ...(nextRole ? { role: nextRole } : {}),
        ...(nextUseCase ? { use_case: nextUseCase } : {}),
        ...(nextCompanySize ? { company_size: nextCompanySize } : {}),
        bg_memory_opt_in: nextBgMemoryOptIn === 1,
      });
      trackOnboardingEvent(env, user, ev, opts?.ctx);
    }
  }

  return getOnboardingWizardState(env, user);
}

function buildStarterPrompt(title: string, question: string): string {
  return `You published the onboarding starter artifact "${title}" for your user and asked: "${question}". Briefly acknowledge their pick in 2 to 3 crisp sentences, propose one concrete next edit or decision they can take on this page, and invite them to mention you anytime on this page. Avoid em dashes and provider names.`;
}

/**
 * Publishes the chosen role-matched private starter artifact, posts a live
 * Ask card authored by the member's personalized Assistant (#6108), registers
 * the live reply continuation hook (`live_assistant_reply`), and marks wizard
 * completion. Idempotent when the member already has a live starter artifact
 * unless `forceNew` is true.
 */
export async function createOnboardingStarter(
  env: Env,
  user: Member,
  caller: RequestCaller,
  input: OnboardingStarterCreate,
  opts?: {
    ctx?: Pick<ExecutionContext, "waitUntil">;
    surface?: string;
    now?: number;
  },
): Promise<OnboardingStarterResponse> {
  const tpl = getOnboardingStarterById(input.templateId);
  if (!tpl) {
    throw new ApiError("bad_request", "Unknown onboarding starter template.");
  }
  const now = opts?.now ?? Date.now();

  const existing = await stmt(
    env.DB,
    `select user_id, role, use_case, company_size, current_step,
            completed_steps_json, starter_artifact_id, bg_memory_opt_in,
            completed_at, dismissed_at, updated_at
       from user_onboarding
      where user_id = ?1`,
  )
    .bind(user.id)
    .first<UserOnboardingRow>();

  // Idempotency: if the user already created a live starter artifact they own,
  // return it cleanly without duplicating on double-click.
  if (existing?.starter_artifact_id && !input.forceNew) {
    const existingProof = await authorizePage(
      env,
      caller,
      existing.starter_artifact_id,
      "comments.read",
    ).catch((err: unknown) => {
      if (err instanceof ApiError) return null;
      throw err;
    });
    if (
      existingProof &&
      existingProof.artifact.ownerId === user.id &&
      existingProof.artifact.deletedAt == null
    ) {
      let threadId: string | null = null;
      let commentId: string | null = null;
      try {
        const listed = await listComments(env, existingProof, "all", {
          userId: user.id,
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
              threadId = t.id;
              commentId = askComment.id;
              break;
            }
          }
        }
      } catch {
        // Non-fatal: still return the existing artifact cleanly.
      }
      const onboarding = await getOnboardingWizardState(env, user);
      return {
        artifactId: existing.starter_artifact_id,
        url: `/a/${existing.starter_artifact_id}`,
        threadId,
        commentId,
        created: false,
        onboarding,
      };
    }
  }

  const published = await publishOrdinary(
    env,
    user,
    {
      title: tpl.title,
      description: tpl.description,
      format: tpl.format,
      content: tpl.body,
      visibility: "private",
    },
    null,
    opts?.ctx,
    "create",
  );
  const artifactId = published.id;

  const model = HOSTED_AI_DEFAULT_MODEL;
  const agent = hostedAiAgentAttr(model);
  let threadId: string | null = null;
  let commentId: string | null = null;

  const thread = await addThread(
    env,
    { id: artifactId, format: tpl.format, currentVersion: published.version },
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
      body: tpl.ask.question,
      notifyPageAgent: false,
      ask: {
        question: tpl.ask.question,
        options: tpl.ask.options.map((o) => ({ id: o.id, label: o.label })),
        to: [{ key: "me" }],
      },
    },
    {
      moderator: true,
      after: { version: published.version, ctx: opts?.ctx },
    },
  );
  threadId = thread.id;
  commentId = thread.comments[0]?.id ?? null;

  // Register the live reply hook so answering the Ask triggers a real live
  // Assistant reply turn (`live_assistant_reply`).
  if (threadId && commentId) {
    try {
      const writeProof = await authorizePage(
        env,
        caller,
        artifactId,
        "comments.write",
      );
      const starterPrompt = buildStarterPrompt(tpl.title, tpl.ask.question);
      await pauseHostedAi(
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
    }
  }

  const completedSteps = normalizeSteps([
    ...parseCompletedSteps(existing?.completed_steps_json),
    5,
  ]);
  await stmt(
    env.DB,
    `insert into user_onboarding (
       user_id, role, use_case, company_size, current_step,
       completed_steps_json, starter_artifact_id, bg_memory_opt_in,
       completed_at, dismissed_at, updated_at
     ) values (?1, ?2, ?3, ?4, 5, ?5, ?6, ?7, ?8, null, ?9)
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
      existing?.role ?? tpl.role,
      existing?.use_case ?? null,
      existing?.company_size ?? null,
      JSON.stringify(completedSteps),
      artifactId,
      existing?.bg_memory_opt_in ?? 0,
      existing?.completed_at ?? now,
      now,
    )
    .run();

  if (analyticsOn(env)) {
    const surface = safeSurface(opts?.surface);
    const ev = OnboardingEventSchema.parse({
      event: "onboarding_wizard_starter_published",
      surface,
      role: tpl.role,
      bg_memory_opt_in: existing?.bg_memory_opt_in === 1,
    });
    trackOnboardingEvent(env, user, ev, opts?.ctx);
  }

  const onboarding = await getOnboardingWizardState(env, user);
  return {
    artifactId,
    url: `/a/${artifactId}`,
    threadId,
    commentId,
    created: true,
    onboarding,
  };
}
