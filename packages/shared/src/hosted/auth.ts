// Hosted M1 sign-in (P2): providers, emailed codes, Google redirect errors.
// The SPA (/sign-in) owns the chooser and code forms; the server is JSON-only
// and redirect refusals land on SIGN_IN_PAGE?error=<SignInError>.
import { z } from "zod";
import { MemberSchema } from "../schemas.js";
import { SignInModeSchema } from "./core.js";

/** GET AUTH.providers (public, no-store). Only enabled, fully configured providers; empty = sign-in not set up. */
export const AuthProviderSchema = z.discriminatedUnion("id", [
  z.object({ id: z.literal("access"), start: z.string() }),
  z.object({
    id: z.literal("google"),
    /** AUTH.loginGoogle; navigate (full page) to `${start}?next=…`. */
    start: z.string(),
    /** Verified Workspace domains, for "Use your @acme.com account" copy. */
    domains: z.array(z.string()),
  }),
  z.object({ id: z.literal("microsoft"), start: z.string() }),
  z.object({ id: z.literal("github"), start: z.string() }),
  z.object({ id: z.literal("apple"), start: z.string() }),
  z.object({
    id: z.literal("email"),
    /** Domain members may sign in with codes (trial, or no Google). */
    domainCodes: z.boolean(),
    /** Invited guests outside the domains may sign in with codes. */
    guests: z.boolean(),
    /** Present whenever Turnstile is configured: code requests then need CodeRequest.turnstileToken. */
    turnstileSiteKey: z.string().optional(),
  }),
]);
export type AuthProvider = z.infer<typeof AuthProviderSchema>;

export const AuthProvidersSchema = z.object({
  mode: SignInModeSchema,
  providers: z.array(AuthProviderSchema),
  /**
   * True only on an install Open Artifacts hosts (HOSTED=1), for "Hosted by
   * Open Artifacts" copy; false on every self-hosted install, direct sign-in
   * included. The server always sends it; absent (an older server) reads as
   * false.
   */
  hosted: z.boolean().optional(),
});
export type AuthProviders = z.infer<typeof AuthProvidersSchema>;

/**
 * `?error=` on SIGN_IN_PAGE after a refused redirect sign-in.
 * tenant: Google account outside the verified domains; identity_conflict: the
 * account was replaced (admin resets the link); expired: attempt too old or in
 * another tab; failed: anything else; removed: the person was removed or
 * suspended; no_access: a valid identity that isn't admitted; seat_limit
 * (#2580): a new person at the login domains, refused because the domain
 * join's seat limit is reached. Direct mode
 * always sends refusals to SIGN_IN_PAGE?error=..., never PAGES.noAccess.
 */
export const SignInErrorSchema = z.enum([
  "tenant",
  "identity_conflict",
  "removed",
  "no_access",
  "needs_code",
  "invite_expired",
  "seat_limit",
  "expired",
  "failed",
]);
export type SignInError = z.infer<typeof SignInErrorSchema>;

/**
 * `?via=` next to `?error=no_access` on SIGN_IN_PAGE: the provider whose
 * valid identity wasn't admitted (access: the Access callback; google: the
 * Google callback). Present on every no_access redirect, absent otherwise.
 * Params: `error` (SignInError), `next` (a safe same-origin path), `via`.
 */
export const SignInViaSchema = z.enum([
  "access",
  "google",
  "microsoft",
  "github",
  "apple",
]);
export type SignInVia = z.infer<typeof SignInViaSchema>;

/** Code policy, as the server applies it and the UI shows it. */
export const CODE_POLICY = {
  length: 8,
  ttlSec: 600,
  resendAfterSec: 60,
  maxAttempts: 5,
} as const;

/**
 * POST AUTH.codeRequest (X-OA-Request: 1). 202 CodeRequested for every
 * well-formed address, eligible or not, and also when the code email pool is
 * full (the pool never causes a 429). Errors: 400 bad_request
 * (details { field: "email" }); 400 turnstile_required (TurnstileRequiredDetails)
 * when Turnstile is configured and no token was sent; 403 turnstile_failed
 * (token rejected); 403 csrf; 404 not_found (codes off); 429 rate_limited
 * (per address or IP; CodeRateLimitedDetails, Retry-After).
 * Sets __Host-oa_code. Resend = the same call again.
 */
const CodeRequestCommon = {
  next: z.string().optional(),
  /** Required when AuthProviders' email entry has turnstileSiteKey. */
  turnstileToken: z.string().min(1).optional(),
};
export const CodeRequestSchema = z.union([
  z.strictObject({
    email: z.string().trim().pipe(z.email()),
    ...CodeRequestCommon,
  }),
  /**
   * The code that finishes a provider link (AUTH.codeLink): the address is the
   * one sealed in this browser's own cookie (#2590 G2), except for an Apple
   * "Hide my email" relay link where the user supplies their real address to
   * confirm (#3087).
   */
  z.strictObject({
    link: z.literal(true),
    email: z.string().trim().pipe(z.email()).optional(),
    ...CodeRequestCommon,
  }),
  /**
   * A code for the address a signed invite link names (#5958): the server
   * reads it from the token's user row, so the page never holds it.
   */
  z.strictObject({
    invite: z.string().min(1).max(256),
    ...CodeRequestCommon,
  }),
]);
export type CodeRequest = z.infer<typeof CodeRequestSchema>;

/** AUTH.inviteInfo (#5958): what a named invite page shows. */
export const InviteInfoSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("active"),
    inviter: z.string(),
    workspace: z.string(),
    /** "d•••@acme.com" */
    maskedEmail: z.string(),
    /** The methods that admit this address, of the two the page draws. */
    methods: z.array(z.enum(["google", "email"])),
  }),
  z.object({ status: z.literal("expired"), workspace: z.string() }),
]);
export type InviteInfo = z.infer<typeof InviteInfoSchema>;

/** AUTH.refused (#5958): the account this browser was just refused, if known. */
export const RefusedAccountSchema = z.strictObject({
  email: z.string().optional(),
});
export type RefusedAccount = z.infer<typeof RefusedAccountSchema>;

export const CodeRequestedSchema = z.object({
  /** "b***@acme.com" */
  maskedEmail: z.string(),
  expiresIn: z.number().int(),
  resendAfter: z.number().int(),
  codeLength: z.number().int(),
});
export type CodeRequested = z.infer<typeof CodeRequestedSchema>;

/** ApiError.details on 400 turnstile_required. */
export const TurnstileRequiredDetailsSchema = z.object({
  field: z.literal("turnstile"),
  required: z.literal(true),
});
export type TurnstileRequiredDetails = z.infer<
  typeof TurnstileRequiredDetailsSchema
>;

/**
 * ApiError.details on 401 break_glass_required from GET R.me: the session is
 * the org owner's, refused by a directory customer_mismatch (P3 T18).
 * `fresh`: the session already meets break-glass (a forced Google sign-in
 * within 10 min), so the directory settings open; false: sign in again with
 * `AUTH.loginGoogle?reauth=1` first.
 */
export const BreakGlassRequiredDetailsSchema = z.object({
  fresh: z.boolean(),
});
export type BreakGlassRequiredDetails = z.infer<
  typeof BreakGlassRequiredDetailsSchema
>;

/** ApiError.details on 429 rate_limited from the code routes. */
export const CodeRateLimitedDetailsSchema = z.object({
  retryAfter: z.number().int(),
  scope: z.enum(["email", "ip"]),
});
export type CodeRateLimitedDetails = z.infer<
  typeof CodeRateLimitedDetailsSchema
>;

/** Strip whitespace and hyphens ("1234 5678"); then exactly 8 digits or it's invalid_code. */
export const normalizeCode = (code: string): string =>
  code.replace(/[\s-]/g, "");

/**
 * POST AUTH.codeVerify (X-OA-Request: 1, __Host-oa_code). 200 CodeVerified
 * (sets __Host-oa_session). 401 unauthorized (CodeVerifyFailureDetails);
 * 429 rate_limited when locked ({ retryAfter, scope: "ip" }: a per-address
 * lock would let anyone lock a victim out).
 */
export const CodeVerifySchema = z.strictObject({ code: z.string().max(64) });
export type CodeVerify = z.infer<typeof CodeVerifySchema>;

export const CodeVerifiedSchema = z.object({
  /** safeNext; the UI does a full page load there. */
  next: z.string(),
  user: MemberSchema,
  /** Capped: a guest while guests_read_only, or a restricted member. */
  readOnly: z.boolean(),
});
export type CodeVerified = z.infer<typeof CodeVerifiedSchema>;

/** ApiError.details on 401 from AUTH.codeVerify. */
export const CodeVerifyFailureDetailsSchema = z.discriminatedUnion("reason", [
  z.object({
    reason: z.literal("invalid_code"),
    attemptsLeft: z.number().int(),
  }),
  /** Expired or killed after maxAttempts: request a new code. */
  z.object({ reason: z.literal("expired") }),
  /** No or bad __Host-oa_code cookie: start over. */
  z.object({ reason: z.literal("no_pending") }),
  /** #2580: a new person at the login domains; the join's seat limit is reached. */
  z.object({ reason: z.literal("seat_limit") }),
]);
export type CodeVerifyFailureDetails = z.infer<
  typeof CodeVerifyFailureDetailsSchema
>;

/**
 * Reference only (server-internal): the __Host-oa_session payload. p is the
 * sign-in method; t the tenant (the verified Google hd, or the email domain
 * of a domain-code session); e the per-user session epoch.
 */
export type SessionPayload = {
  /** Stable across renewals. Older cookies derive this from the signed payload. */
  sid: string;
  /** Most recent issuance of a rolling session. Fixed-duration cookies omit it. */
  renewedAt?: number;
  uid: string;
  exp: number;
  iat: number;
  /** microsoft, github, apple: a code-verified link of that account (#3087). */
  p:
    | "access"
    | "google"
    | "microsoft"
    | "github"
    | "apple"
    | "code"
    | "dev"
    | "test"
    | "reviewer";
  t?: string;
  /**
   * The signature-checked Google token's `hd` (lowercase), set at the Google
   * callback whenever the token carries one, even when `t` is absent (no
   * domains, or an email-bound login). The proof of a domain for login
   * settings (#2520). It never grants access: only `t` is checked against
   * AUTH_DOMAINS.
   */
  h?: string;
  /** Generation of an enabled Microsoft, GitHub or Apple method, checked on every read. */
  g?: string;
  e: number;
  /**
   * When a forced re-authentication (?reauth=1) completed (ms), set at that
   * sign-in: P3 T18's break-glass. Not Google's auth_time (#2470).
   */
  a?: number;
  /**
   * 1 on a code session of an owner, admin or member row (no `t`; #3082 set
   * it for invited members only, #3184 for every non-guest row, same value).
   * The server lifts the code session's guest cap for it only while the row
   * is still active and not a guest and the install still offers codes,
   * checked every request; otherwise the session is refused.
   */
  m?: 1;
};

/** Every sign-in method GET R.meSignInMethods may list (#3087 slice 7). */
export const SignInMethodProviderSchema = z.enum([
  "google",
  "microsoft",
  "github",
  "apple",
  "access",
  "email",
]);
export type SignInMethodProvider = z.infer<typeof SignInMethodProviderSchema>;

/** One sign-in method on the caller's own account (GET R.meSignInMethods). */
export const SignInMethodSchema = z.object({
  provider: SignInMethodProviderSchema,
  /** ISO timestamp when the identity was linked; always null for "email". */
  linkedAt: z.string().nullable(),
  /** True when the current request's session signed in with this provider. */
  current: z.boolean(),
  /** True when this method can sign in now (provider on, entry point, codes sendable). */
  usable: z.boolean(),
  /** True when Me may remove it: a link that is not directory-managed. */
  removable: z.boolean(),
});
export type SignInMethod = z.infer<typeof SignInMethodSchema>;

/** GET R.meSignInMethods response (#3087 slice 7). */
export const SignInMethodsSchema = z.object({
  methods: z.array(SignInMethodSchema),
});
export type SignInMethods = z.infer<typeof SignInMethodsSchema>;

/** DELETE R.meSignInMethod(provider) response (#3087 slice 7). */
export const SignInMethodRemovedSchema = z.object({
  /** True when removing the method also ended the caller's current session. */
  signedOut: z.boolean(),
});
export type SignInMethodRemoved = z.infer<typeof SignInMethodRemovedSchema>;
