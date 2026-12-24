// #5711: stateful MSW mock for workspace BYOK settings & passkey confirmation.
// Activated only when runtime flag `ai.byok` is true. Supports both hosted and
// self-hosted modes, plus deterministic error simulation via key/model strings.
import { type HttpHandler, HttpResponse, http } from "msw";
import {
  BYOK_CATALOG,
  type ByokChallengeInput,
  ByokChallengeInputSchema,
  type ByokDeleteInput,
  ByokDeleteInputSchema,
  type ByokEligibility,
  type ByokProvider,
  type ByokPublicSummary,
  type ByokPutInput,
  ByokPutInputSchema,
  type ByokSettings,
  type ByokTestInput,
  ByokTestInputSchema,
} from "../byok.js";
import type { RuntimeFlags } from "../flags.js";
import { R } from "../routes.js";
import type { Me } from "../schemas.js";

const err = (status: number, code: string, message: string) =>
  HttpResponse.json({ error: { code, message } }, { status });

export type ByokMockState = {
  configured: boolean;
  revision: number;
  provider: ByokProvider | null;
  endpoint: string | null;
  model: string | null;
  keyLast4: string | null;
  fallbackToOaCredits: boolean;
  updatedAt: string | null;
  storageReady: boolean;
  /** Override eligibility (e.g. simulate plan_inactive in tests). */
  eligibilityOverride?: ByokEligibility["reason"];
  /** Force the next PUT/DELETE/challenge to return a specific error code. */
  failNext?:
    | "conflict"
    | "no_passkey"
    | "passkey_cooling"
    | "server_error"
    | null;
};

export function createByokMock(
  flags: () => Partial<RuntimeFlags>,
  getMe: () => Me,
  initial?: Partial<ByokMockState>,
): {
  handlers: HttpHandler[];
  getSummary: () => ByokPublicSummary | null;
  state: ByokMockState;
} {
  const state: ByokMockState = {
    configured: false,
    revision: 0,
    provider: null,
    endpoint: null,
    model: null,
    keyLast4: null,
    fallbackToOaCredits: false,
    updatedAt: null,
    storageReady: true,
    failNext: null,
    ...initial,
  };

  const flagOn = () => flags()["ai.byok"] === true;
  const isAdmin = () => {
    const role = getMe().user.role;
    return role === "owner" || role === "admin";
  };

  const eligibility = (): ByokEligibility => {
    const me = getMe();
    if (!me.instance.hosted) {
      return { eligible: true, reason: "self_hosted", tier: null };
    }
    const tier = me.instance.billing?.tier ?? "free";
    if (state.eligibilityOverride) {
      return {
        eligible: state.eligibilityOverride === "paid_plan",
        reason: state.eligibilityOverride,
        tier,
      };
    }
    if (me.instance.billing?.status === "suspended") {
      return { eligible: false, reason: "plan_inactive", tier };
    }
    const paid = tier === "solo" || tier === "team" || tier === "business";
    return {
      eligible: paid,
      reason: paid ? "paid_plan" : "needs_paid_plan",
      tier,
    };
  };

  const view = (): ByokSettings => ({
    configured: state.configured,
    revision: state.revision,
    provider: state.configured ? state.provider : null,
    endpoint: state.configured ? state.endpoint : null,
    model: state.configured ? state.model : null,
    keyLast4: state.configured ? state.keyLast4 : null,
    fallbackToOaCredits: state.configured ? state.fallbackToOaCredits : false,
    updatedAt: state.updatedAt,
    storageReady: state.storageReady,
    eligibility: eligibility(),
    providers: BYOK_CATALOG.map((p) => ({
      ...p,
      models: p.models.map((m) => ({ ...m })),
    })),
  });

  const getSummary = (): ByokPublicSummary | null => {
    if (!flagOn() || !state.configured || !state.provider || !state.model) {
      return null;
    }
    if (!eligibility().eligible) return null;
    return { provider: state.provider, model: state.model };
  };

  const last4Of = (key: string) => (key.length >= 16 ? key.slice(-4) : null);

  const mockChallenge = () => ({
    options: {
      challenge: "bW9jay1ieW9rLWNoYWxsZW5nZQ",
      rpId: typeof location === "undefined" ? "localhost" : location.hostname,
      allowCredentials: [],
      timeout: 60000,
      userVerification: "preferred",
    },
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  });

  const resolvedEndpoint = (provider: ByokProvider, endpoint?: string) => {
    if (provider === "custom") return endpoint ?? "";
    return BYOK_CATALOG.find((p) => p.id === provider)?.endpoint ?? "";
  };

  const handlers: HttpHandler[] = [
    http.get(`*${R.aiByok}`, () => {
      if (!flagOn()) return err(404, "not_found", "Not found");
      if (!isAdmin())
        return err(
          403,
          "admins_only",
          "Only workspace owners and admins can change this",
        );
      return HttpResponse.json(view());
    }),

    http.post(`*${R.aiByokChallenge}`, async ({ request }) => {
      if (!flagOn()) return err(404, "not_found", "Not found");
      if (!isAdmin())
        return err(
          403,
          "admins_only",
          "Only workspace owners and admins can change this",
        );
      const parsed = ByokChallengeInputSchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!parsed.success) {
        return err(
          400,
          "bad_request",
          "Check the provider, address, model and key, then try again.",
        );
      }
      const input: ByokChallengeInput = parsed.data;
      if (state.failNext === "no_passkey") {
        state.failNext = null;
        return err(409, "no_passkey", "Add a passkey in your settings first");
      }
      if (state.failNext === "passkey_cooling") {
        state.failNext = null;
        return err(
          409,
          "passkey_cooling",
          "A new passkey can approve 24 hours after it is added",
        );
      }
      if (state.failNext === "conflict" || input.revision !== state.revision) {
        state.failNext = null;
        return err(
          409,
          "conflict",
          "The model key settings changed. Check them and try again.",
        );
      }
      if (input.action === "save") {
        const elig = eligibility();
        if (!elig.eligible) {
          return err(
            403,
            elig.reason === "needs_paid_plan"
              ? "plan_required"
              : "plan_read_only",
            elig.reason === "needs_paid_plan"
              ? "Using your own model key needs a paid plan: Solo, Team or Business."
              : "Using your own model key is paused until the plan is paid.",
          );
        }
        if (!state.storageReady) {
          return err(
            503,
            "not_configured",
            "This server can't store a model key yet: BYOK_ENCRYPTION_KEY is not set.",
          );
        }
      }
      return HttpResponse.json(mockChallenge());
    }),

    http.put(`*${R.aiByok}`, async ({ request }) => {
      if (!flagOn()) return err(404, "not_found", "Not found");
      if (!isAdmin())
        return err(
          403,
          "admins_only",
          "Only workspace owners and admins can change this",
        );
      const parsed = ByokPutInputSchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!parsed.success) {
        return err(
          400,
          "bad_request",
          "Check the provider, address, model and key, then try again.",
        );
      }
      const input: ByokPutInput = parsed.data;
      const elig = eligibility();
      if (!elig.eligible) {
        return err(
          403,
          elig.reason === "needs_paid_plan"
            ? "plan_required"
            : "plan_read_only",
          elig.reason === "needs_paid_plan"
            ? "Using your own model key needs a paid plan: Solo, Team or Business."
            : "Using your own model key is paused until the plan is paid.",
        );
      }
      if (!state.storageReady) {
        return err(
          503,
          "not_configured",
          "This server can't store a model key yet: BYOK_ENCRYPTION_KEY is not set.",
        );
      }
      if (state.failNext === "server_error") {
        state.failNext = null;
        return err(500, "internal_error", "Internal server error");
      }
      if (state.failNext === "conflict" || input.revision !== state.revision) {
        state.failNext = null;
        return err(
          409,
          "conflict",
          "The model key settings changed. Check them and try again.",
        );
      }
      if (!input.assertion) {
        return err(
          403,
          "passkey_required",
          "Confirm this change with your passkey.",
        );
      }
      const nextEndpoint = resolvedEndpoint(input.provider, input.endpoint);
      if (
        input.apiKey === undefined &&
        (!state.configured ||
          state.provider !== input.provider ||
          state.endpoint !== nextEndpoint)
      ) {
        return err(
          400,
          "bad_request",
          state.configured
            ? "Enter the key again to change the provider or its address."
            : "Enter a key.",
        );
      }
      state.configured = true;
      state.provider = input.provider;
      state.endpoint = nextEndpoint;
      state.model = input.model;
      if (input.apiKey !== undefined) {
        state.keyLast4 = last4Of(input.apiKey);
      }
      state.fallbackToOaCredits = getMe().instance.hosted
        ? input.fallbackToOaCredits
        : false;
      state.revision += 1;
      state.updatedAt = new Date().toISOString();
      return HttpResponse.json(view());
    }),

    http.delete(`*${R.aiByok}`, async ({ request }) => {
      if (!flagOn()) return err(404, "not_found", "Not found");
      if (!isAdmin())
        return err(
          403,
          "admins_only",
          "Only workspace owners and admins can change this",
        );
      const parsed = ByokDeleteInputSchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!parsed.success) {
        return err(
          400,
          "bad_request",
          "Check the provider, address, model and key, then try again.",
        );
      }
      const input: ByokDeleteInput = parsed.data;
      if (
        state.failNext === "conflict" ||
        !state.configured ||
        input.revision !== state.revision
      ) {
        state.failNext = null;
        return err(
          409,
          "conflict",
          "The model key settings changed. Check them and try again.",
        );
      }
      if (!input.assertion) {
        return err(
          403,
          "passkey_required",
          "Confirm this change with your passkey.",
        );
      }
      state.configured = false;
      state.provider = null;
      state.endpoint = null;
      state.model = null;
      state.keyLast4 = null;
      state.fallbackToOaCredits = false;
      state.revision += 1;
      state.updatedAt = new Date().toISOString();
      return HttpResponse.json(view());
    }),

    http.post(`*${R.aiByokTest}`, async ({ request }) => {
      if (!flagOn()) return err(404, "not_found", "Not found");
      if (!isAdmin())
        return err(
          403,
          "admins_only",
          "Only workspace owners and admins can change this",
        );
      const parsed = ByokTestInputSchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!parsed.success) {
        return err(
          400,
          "bad_request",
          "Check the provider, address, model and key, then try again.",
        );
      }
      const elig = eligibility();
      if (!elig.eligible) {
        return err(
          403,
          elig.reason === "needs_paid_plan"
            ? "plan_required"
            : "plan_read_only",
          elig.reason === "needs_paid_plan"
            ? "Using your own model key needs a paid plan: Solo, Team or Business."
            : "Using your own model key is paused until the plan is paid.",
        );
      }
      const input: ByokTestInput = parsed.data;
      const model = input.model ?? state.model ?? "";
      const key = "apiKey" in input ? input.apiKey : "";
      if (key.includes("invalid") || key.includes("401")) {
        return HttpResponse.json({
          ok: false,
          outcome: "invalid_key",
          message: "The provider refused this key. Check it and try again.",
        });
      }
      if (model.includes("missing") || model.includes("404")) {
        return HttpResponse.json({
          ok: false,
          outcome: "model_not_found",
          message: "This model is unavailable. Check the model ID or access.",
        });
      }
      if (key.includes("429")) {
        return HttpResponse.json({
          ok: false,
          outcome: "rate_limited",
          message:
            "The provider reached a quota or rate limit. Try again later.",
        });
      }
      if (key.includes("timeout")) {
        return HttpResponse.json({
          ok: false,
          outcome: "timeout",
          message:
            "The connection timed out. Check status before trying again.",
        });
      }
      if ("endpoint" in input && input.endpoint?.includes("127.0.0.1")) {
        return HttpResponse.json({
          ok: false,
          outcome: "blocked",
          message:
            "This address is blocked. Use a public HTTPS endpoint without redirects.",
        });
      }
      return HttpResponse.json({
        ok: true,
        outcome: "ok",
        message: "Connection successful. The model responded.",
      });
    }),
  ];

  return { handlers, getSummary, state };
}
