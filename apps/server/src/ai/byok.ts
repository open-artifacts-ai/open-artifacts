import {
  AI_BYOK_FLAG,
  BYOK_CATALOG,
  type ByokChallengeInput,
  type ByokDeleteInput,
  type ByokEligibility,
  type ByokProvider,
  type ByokPutInput,
  type ByokSettings,
  type ByokTestInput,
  type ByokTestResult,
  type Member,
  type PasskeyChallenge,
  type RuntimeFlags,
} from "@oa/shared";
import { callerOf, capOfCaller, planOfMember } from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { billingOn, planError } from "../billing/plan.js";
import { stmt } from "../db/stmt.js";
import { takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logError } from "../log.js";
import { audit, userActor } from "../services/audit.js";
import { byokChallenge, verifyByok } from "../services/passkeys.js";
import { getUser } from "../services/users.js";
import {
  admitTurn,
  assertNotSuspended,
  type HostedAiRateLimits,
  type TurnAdmission,
} from "./admission.js";
import {
  type ByokContext,
  byokDigest,
  byokRotation,
  byokStorageReady,
  openByokKey,
  sealByokKey,
} from "./byok-crypto.js";
import {
  ByokTransportError,
  byokEndpoint,
  byokErrorToApiError,
} from "./byok-endpoint.js";
import { probeByok } from "./byok-probe.js";
import { DEFAULT_CREDIT_SCOPE, resolvePlanForCredits } from "./credits.js";
import { isEligibleForHostedAi } from "./eligibility.js";
import { isModel, models } from "./models.js";
import type { ByokRouteMeta } from "./workers-ai.js";

// The workspace's own model key (#5711): who may use one, the saved
// credential, and Test Connection. The key goes in and never comes out: no
// answer, error, log line or audit row here carries it or its sealed form.

/** The one owner there is so far: the workspace. */
const SCOPE_OWNER = "workspace";

// --------------------------------------------------------------- eligibility

const resolveEligibility = async (env: Env, now: number) => {
  if (!billingOn(env))
    return {
      plan: null,
      view: { eligible: true, reason: "self_hosted", tier: null } as const,
    };
  const plan = await resolvePlanForCredits(env, now);
  const { tier } = plan;
  // Solo is also what an install is before billing has answered, and during
  // its free month: it counts only once billing says it is paid.
  const paid =
    tier === "team" ||
    tier === "business" ||
    (tier === "solo" && plan.soloPaid);
  const reason: ByokEligibility["reason"] =
    plan.suspended ||
    (!plan.allowanceEligible && tier !== "trial" && tier !== "free")
      ? "plan_inactive"
      : paid
        ? "paid_plan"
        : "needs_paid_plan";
  return { plan, view: { eligible: reason === "paid_plan", reason, tier } };
};

/** Self-hosted, or a paid hosted plan in good standing (Leo's pick self_hosted_and_all_paid). */
export async function byokEligibility(
  env: Env,
  now = Date.now(),
): Promise<ByokEligibility> {
  return (await resolveEligibility(env, now)).view;
}

/** Throws 403 plan_required or plan_read_only unless this workspace may use its own key. */
export async function requireByokPlan(
  env: Env,
  now = Date.now(),
): Promise<void> {
  const { plan, view } = await resolveEligibility(env, now);
  if (!plan || view.eligible) return;
  assertNotSuspended(plan);
  const details = { tier: plan.tier, reason: plan.lock?.reason ?? "solo" };
  throw view.reason === "needs_paid_plan"
    ? new ApiError(
        "plan_required",
        plan.tier === "solo"
          ? "Using your own model key starts once your Solo plan is paid, after the free month."
          : "Using your own model key needs a paid plan: Solo, Team or Business.",
        details,
      )
    : new ApiError(
        "plan_read_only",
        "Using your own model key is paused until the plan is paid.",
        details,
      );
}

/**
 * Admits a turn that runs on the workspace's own key: the plan, the
 * suspension check and the shared caps, with no credits held. End it with
 * admission.ts endTurn. The caps hold on a self-hosted instance too: they
 * protect the workspace's own provider bill.
 */
export async function admitByokTurn(
  env: Env,
  input: {
    userId: string;
    scopeId?: string;
    now?: number;
    ttlMs?: number;
    limits?: Partial<HostedAiRateLimits>;
  },
): Promise<TurnAdmission> {
  await requireByokPlan(env, input.now);
  return admitTurn(env, {
    ...input,
    scopeId: input.scopeId ?? DEFAULT_CREDIT_SCOPE,
  });
}

// ---------------------------------------------------------------- credential

type Row = {
  provider: ByokProvider;
  endpoint: string;
  model: string;
  key_ciphertext: string | null;
  key_version: string | null;
  key_last4: string | null;
  fallback_to_oa_credits: number;
  revision: number;
  tombstone: number;
  updated_at: number;
};
type LiveRow = Row & { key_ciphertext: string; key_version: string };

const readRow = (env: Env) =>
  stmt(env.DB, "select * from ai_byok_credentials where scope_owner = ?1")
    .bind(SCOPE_OWNER)
    .first<Row>();

const isLive = (r: Row | null): r is LiveRow =>
  r !== null && r.tombstone === 0 && r.key_ciphertext !== null;

const contextOf = (r: Pick<Row, "provider" | "endpoint">): ByokContext => ({
  scopeOwner: SCOPE_OWNER,
  provider: r.provider,
  endpoint: r.endpoint,
});

/** Under 16 characters, four of them give too much of the key away. */
const last4 = (apiKey: string) =>
  apiKey.length >= 16 ? apiKey.slice(-4) : null;

export async function byokSettings(
  env: Env,
  now = Date.now(),
): Promise<ByokSettings> {
  const [row, eligibility] = await Promise.all([
    readRow(env),
    byokEligibility(env, now),
  ]);
  const live = isLive(row) ? row : null;
  return {
    configured: live !== null,
    revision: row?.revision ?? 0,
    provider: live?.provider ?? null,
    endpoint: live?.endpoint ?? null,
    model: live?.model ?? null,
    keyLast4: live?.key_last4 ?? null,
    fallbackToOaCredits: live?.fallback_to_oa_credits === 1,
    updatedAt: row ? new Date(row.updated_at).toISOString() : null,
    storageReady: byokStorageReady(env),
    eligibility,
    providers: BYOK_CATALOG.map((p) => ({
      ...p,
      models: p.models.map((m) => ({ ...m })),
    })),
  };
}

const conflict = () =>
  new ApiError(
    "conflict",
    "The model key settings changed. Check them and try again.",
  );
const requireStorage = (env: Env) => {
  if (!byokStorageReady(env))
    throw new ApiError(
      "not_configured",
      "This server can't store a model key yet: BYOK_ENCRYPTION_KEY is not set.",
    );
};

/** The change as the passkey signs it. The key itself is in there only as part of a keyed digest. */
const saveBinding = (
  env: Env,
  c: Omit<ByokPutInput, "assertion">,
  endpoint: string,
) =>
  byokDigest(env, [
    "save",
    c.revision,
    c.provider,
    endpoint,
    c.model,
    c.fallbackToOaCredits,
    c.apiKey ?? null,
  ]);
const removeBinding = (revision: number) => `remove:${revision}`;

/** Everything that can refuse a save before the passkey is asked for. */
async function planSave(
  env: Env,
  c: Omit<ByokPutInput, "assertion">,
  now: number,
) {
  await requireByokPlan(env, now);
  requireStorage(env);
  const endpoint = byokEndpoint(env, c.provider, c.endpoint);
  const row = await readRow(env);
  if ((row?.revision ?? 0) !== c.revision) throw conflict();
  const live = isLive(row) ? row : null;
  // A stored key was given for one provider and one address. Sending it
  // anywhere else takes the key again.
  if (
    c.apiKey === undefined &&
    (live?.provider !== c.provider || live.endpoint !== endpoint)
  )
    throw new ApiError(
      "bad_request",
      live
        ? "Enter the key again to change the provider or its address."
        : "Enter a key.",
    );
  return { endpoint, live };
}

/** The passkey that approves this exact change: 403 passkey_required when there is none or it is stale. */
async function requirePasskey(
  env: Env,
  userId: string,
  binding: string,
  assertion: unknown,
  now: number,
): Promise<void> {
  if (assertion === undefined || assertion === null)
    throw new ApiError(
      "passkey_required",
      "Confirm this change with your passkey.",
    );
  try {
    await verifyByok(env, userId, binding, assertion, now);
  } catch (e) {
    if (e instanceof ApiError && e.code === "challenge_expired")
      throw new ApiError(
        "passkey_required",
        "That passkey check has expired. Confirm again.",
      );
    throw e;
  }
}

export async function byokPasskeyChallenge(
  env: Env,
  user: Member,
  input: ByokChallengeInput,
  now = Date.now(),
): Promise<PasskeyChallenge> {
  // The route is open to an admin under the plan cap for a removal. A save
  // keeps the rule its own route has.
  if (
    input.action === "save" &&
    !orgCan(user, "settings.manage", { cap: capOfCaller(callerOf(user)) })
  ) {
    const lock = planOfMember(user)?.lock;
    throw lock
      ? planError(lock)
      : new ApiError(
          "admins_only",
          "Only workspace owners and admins can change this",
        );
  }
  if (input.action === "remove") {
    const row = await readRow(env);
    if (!isLive(row) || row.revision !== input.revision) throw conflict();
    return byokChallenge(env, user.id, removeBinding(input.revision), now);
  }
  const { endpoint } = await planSave(env, input, now);
  return byokChallenge(
    env,
    user.id,
    await saveBinding(env, input, endpoint),
    now,
  );
}

/** Still an owner or admin at the moment of the write, not only at the gate. */
const STILL_ADMIN = (id: string) =>
  `exists (select 1 from users where id = ${id} and status = 'active' and role in ('owner', 'admin') and erased_at is null and erase_claimed_at is null)`;

const SAVE = `insert into ai_byok_credentials
    (scope_owner, provider, endpoint, model, key_ciphertext, key_version, key_last4,
     fallback_to_oa_credits, revision, tombstone, created_at, updated_at)
  select ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, 0, ?9, ?9
  where ${STILL_ADMIN("?11")}
    and coalesce((select revision from ai_byok_credentials where scope_owner = ?1), 0) = ?10
  on conflict (scope_owner) do update set
    provider = excluded.provider, endpoint = excluded.endpoint, model = excluded.model,
    key_ciphertext = excluded.key_ciphertext, key_version = excluded.key_version,
    key_last4 = excluded.key_last4, fallback_to_oa_credits = excluded.fallback_to_oa_credits,
    revision = ai_byok_credentials.revision + 1, tombstone = 0, updated_at = excluded.updated_at
  where ai_byok_credentials.revision = ?10
  returning revision`;

/** The settings alone: the sealed key stays whatever the row holds now, so a rewrap in between is kept. */
const SAVE_SETTINGS = `update ai_byok_credentials set
    model = ?4, fallback_to_oa_credits = ?5, revision = revision + 1, updated_at = ?6
  where scope_owner = ?1 and provider = ?2 and endpoint = ?3 and tombstone = 0
    and revision = ?7 and ${STILL_ADMIN("?8")}
  returning revision`;

const CHANGED = { sql: "changes() > 0", args: [] };
const TARGET = { type: "settings", id: "ai.byok" } as const;

export async function saveByok(
  env: Env,
  user: Member,
  input: ByokPutInput,
  now = Date.now(),
): Promise<ByokSettings> {
  const { endpoint, live } = await planSave(env, input, now);
  await requirePasskey(
    env,
    user.id,
    await saveBinding(env, input, endpoint),
    input.assertion,
    now,
  );
  const fallback = input.fallbackToOaCredits ? 1 : 0;
  let write: D1PreparedStatement;
  if (input.apiKey === undefined) {
    write = stmt(env.DB, SAVE_SETTINGS).bind(
      SCOPE_OWNER,
      input.provider,
      endpoint,
      input.model,
      fallback,
      now,
      input.revision,
      user.id,
    );
  } else {
    const sealed = await sealByokKey(
      env,
      contextOf({ provider: input.provider, endpoint }),
      input.apiKey,
    );
    write = stmt(env.DB, SAVE).bind(
      SCOPE_OWNER,
      input.provider,
      endpoint,
      input.model,
      sealed.ciphertext,
      sealed.version,
      last4(input.apiKey),
      fallback,
      now,
      input.revision,
      user.id,
    );
  }
  const [saved] = await env.DB.batch([
    write,
    audit(env, "ai.byok.save", TARGET, userActor(user.id), {
      detail: {
        change: !live
          ? "created"
          : input.apiKey !== undefined
            ? "rotated"
            : "updated",
        provider: input.provider,
        model: input.model,
        fallbackToOaCredits: input.fallbackToOaCredits,
        revision: input.revision + 1,
        passkeyVerified: true,
      },
      when: CHANGED,
    }),
  ]);
  if (!saved?.results.length) throw conflict();
  return byokSettings(env, now);
}

/** Removes the key on any plan: a workspace that stopped paying can still take it back. */
export async function removeByok(
  env: Env,
  user: Member,
  input: ByokDeleteInput,
  now = Date.now(),
): Promise<ByokSettings> {
  const row = await readRow(env);
  if (!isLive(row) || row.revision !== input.revision) throw conflict();
  await requirePasskey(
    env,
    user.id,
    removeBinding(input.revision),
    input.assertion,
    now,
  );
  const [removed] = await env.DB.batch([
    stmt(
      env.DB,
      `update ai_byok_credentials set tombstone = 1, key_ciphertext = null, key_version = null,
         key_last4 = null, fallback_to_oa_credits = 0, revision = revision + 1, updated_at = ?2
       where scope_owner = ?1 and revision = ?3 and tombstone = 0 and ${STILL_ADMIN("?4")}
       returning revision`,
    ).bind(SCOPE_OWNER, now, input.revision, user.id),
    audit(env, "ai.byok.remove", TARGET, userActor(user.id), {
      detail: {
        provider: row.provider,
        revision: input.revision + 1,
        passkeyVerified: true,
      },
      when: CHANGED,
    }),
  ]);
  if (!removed?.results.length) throw conflict();
  return byokSettings(env, now);
}

/** What a turn needs to call the provider. Server side only: never put it in an answer or a log. */
export type ByokCredential = {
  provider: ByokProvider;
  endpoint: string;
  model: string;
  apiKey: string;
  revision: number;
  fallbackToOaCredits: boolean;
};

/** Metadata-only route for a turn running on the workspace's own key. */
export type ByokRoute = ByokRouteMeta;

export const BYOK_DEFAULT_CONTEXT_TOKENS = 128_000;
export const BYOK_DEFAULT_OUTPUT_TOKENS = 16_384;

/** Context window, output cap, and vision capability for a BYOK route. */
export function byokModelLimits(route: Pick<ByokRoute, "provider" | "model">): {
  vision: boolean;
  provider: ByokProvider;
  contextTokens: number;
  outputTokens: number;
} {
  if (isModel(route.model)) {
    const m = models[route.model];
    return {
      vision: m.vision,
      provider: route.provider,
      contextTokens: m.contextTokens,
      outputTokens: m.outputTokens,
    };
  }
  const lower = route.model.toLowerCase();
  const vision =
    route.provider === "anthropic" ||
    route.provider === "openai" ||
    (route.provider === "openrouter" &&
      /(?:claude|gpt-|gemini|vision|\bvl\b)/.test(lower));
  return {
    vision,
    provider: route.provider,
    contextTokens: BYOK_DEFAULT_CONTEXT_TOKENS,
    outputTokens: BYOK_DEFAULT_OUTPUT_TOKENS,
  };
}

/**
 * Resolves whether a turn should use the workspace's own key BEFORE admission.
 * Returns null immediately (zero DB reads) when `ai.byok` is off.
 * Returns null when no live key exists or when the hosted plan is ineligible
 * with `needs_paid_plan` (Free, Trial, unpaid Solo).
 * Throws `plan_read_only` (`plan_inactive`) when a live key exists on a
 * lapsed, payment-failed, or suspended workspace so it fails closed instead of
 * silently spending OA credits.
 * Never decrypts the key.
 */
export async function resolveByokRoute(
  env: Env,
  flags: Partial<RuntimeFlags> | null | undefined,
  now = Date.now(),
): Promise<ByokRoute | null> {
  if (flags?.[AI_BYOK_FLAG] !== true) return null;
  const row = await readRow(env);
  if (!isLive(row)) return null;
  const elig = await byokEligibility(env, now);
  if (!elig.eligible) {
    if (elig.reason === "plan_inactive") {
      throw byokErrorToApiError({ kind: "plan_inactive" });
    }
    return null;
  }
  return {
    payer: "byok",
    provider: row.provider,
    endpoint: row.endpoint,
    model: row.model,
    revision: row.revision,
    fallbackToOaCredits: row.fallback_to_oa_credits === 1,
  };
}

/**
 * Re-verifies active team membership, plan eligibility, and exact credential
 * revision/provider/endpoint immediately before a BYOK provider call.
 */
export async function assertByokRouteCurrent(
  env: Env,
  route: ByokRoute,
  userId: string,
  now = Date.now(),
): Promise<LiveRow> {
  const user = await getUser(env, userId);
  if (!user || !isEligibleForHostedAi(env, user)) {
    throw new ByokTransportError("membership_revoked");
  }
  const elig = await byokEligibility(env, now);
  if (!elig.eligible) {
    throw new ByokTransportError("plan_inactive");
  }
  const row = await readRow(env);
  if (
    !isLive(row) ||
    row.revision !== route.revision ||
    row.provider !== route.provider ||
    row.endpoint !== route.endpoint
  ) {
    throw new ByokTransportError("credential_changed");
  }
  return row;
}

/**
 * Rechecks membership, plan eligibility and credential revision, then opens
 * the saved key strictly inside the provider transport right before the call.
 */
export async function loadByokCredentialForRoute(
  env: Env,
  route: ByokRoute,
  userId: string,
  now = Date.now(),
): Promise<ByokCredential> {
  const row = await assertByokRouteCurrent(env, route, userId, now);
  let apiKey: string;
  try {
    apiKey = await openByokKey(env, contextOf(row), row.key_ciphertext);
  } catch {
    throw new ByokTransportError(
      "invalid_key",
      undefined,
      "The saved workspace model key cannot be read. Ask a workspace admin to enter it again.",
    );
  }
  return {
    provider: row.provider,
    endpoint: row.endpoint,
    model: row.model,
    apiKey,
    revision: row.revision,
    fallbackToOaCredits: row.fallback_to_oa_credits === 1,
  };
}

/** The saved credential with its key opened, or null when none is saved. Throws when it can't be opened. */
export async function loadByokCredential(
  env: Env,
): Promise<ByokCredential | null> {
  const row = await readRow(env);
  if (!isLive(row)) return null;
  return {
    provider: row.provider,
    endpoint: row.endpoint,
    model: row.model,
    apiKey: await openByokKey(env, contextOf(row), row.key_ciphertext),
    revision: row.revision,
    fallbackToOaCredits: row.fallback_to_oa_credits === 1,
  };
}

/**
 * Seals the saved key again under the current BYOK_ENCRYPTION_KEY_VERSION
 * when the previous version sealed it (the nightly job). Reads nothing unless
 * a rotation is under way: both keys set, with different versions. The
 * settings did not change, so the revision stays; a save or removal that lands
 * first wins.
 * Returns whether a row was rewritten.
 */
export async function rewrapByok(env: Env): Promise<boolean> {
  const rotation = byokRotation(env);
  if (!rotation) return false;
  const row = await readRow(env);
  if (!isLive(row) || row.key_version !== rotation.from) return false;
  const ctx = contextOf(row);
  const sealed = await sealByokKey(
    env,
    ctx,
    await openByokKey(env, ctx, row.key_ciphertext),
  );
  const r = await stmt(
    env.DB,
    `update ai_byok_credentials set key_ciphertext = ?2, key_version = ?3
     where scope_owner = ?1 and revision = ?4 and key_ciphertext = ?5`,
  )
    .bind(
      SCOPE_OWNER,
      sealed.ciphertext,
      sealed.version,
      row.revision,
      row.key_ciphertext,
    )
    .run();
  return r.meta.changes > 0;
}

// ----------------------------------------------------------- test connection

const TESTS_PER_10_MINUTES = 10;

export async function testByok(
  env: Env,
  user: Member,
  input: ByokTestInput,
  now = Date.now(),
): Promise<ByokTestResult> {
  await requireByokPlan(env, now);
  let target: Parameters<typeof probeByok>[1];
  if ("apiKey" in input) {
    target = {
      provider: input.provider,
      endpoint: byokEndpoint(env, input.provider, input.endpoint),
      apiKey: input.apiKey,
      model: input.model,
    };
  } else {
    const saved = await loadByokCredential(env).catch((e) => {
      logError("byok_open_failed", e);
      throw new ApiError(
        "not_configured",
        "The saved key can't be read any more. Enter it again.",
      );
    });
    if (!saved) throw new ApiError("bad_request", "Enter a key to test.");
    target = { ...saved, model: input.model ?? saved.model };
  }
  const refused = await takeAll(env, [
    [
      `byok:test:${user.id}`,
      TESTS_PER_10_MINUTES,
      new Date(now).toISOString().slice(0, 15),
    ],
  ]);
  if (refused !== -1)
    throw new ApiError(
      "rate_limited",
      "Too many connection tests. Wait a few minutes.",
      undefined,
      { "retry-after": "600" },
    );
  return probeByok(env, target);
}
