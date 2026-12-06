import { normalizeEmail } from "@oa/auth-core";
import { AUTH } from "@oa/shared";
import type { Env } from "../../env.js";
import { ApiError, appOrigin } from "../../http/errors.js";
import { authConfig } from "../config.js";
import { fail, tag } from "../oidc.js";
import type { OidcProvider, VerifiedIdentity } from "./types.js";

// Sign in with GitHub (OAuth2, #3087).
// Subject is the numeric GitHub user id (stringified; never mutable `login`).
// Email is read ONLY from GET /user/emails where primary === true && verified
// === true; profile email (/user.email) and unverified emails are never used.

export const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
export const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const GITHUB_USER_URL = "https://api.github.com/user";
export const GITHUB_EMAILS_URL = "https://api.github.com/user/emails";

const MAX_NAME = 200;
const FETCH_TIMEOUT_MS = 10_000;

const redirectUri = (env: Env) => `${appOrigin(env)}${AUTH.callbackGithub}`;

function githubConfig(env: Env) {
  const cfg = authConfig(env);
  if (!cfg.github) throw new ApiError("not_found", "Not found");
  return cfg.github;
}

const apiHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "user-agent": "open-artifacts",
  "x-github-api-version": "2022-11-28",
});

type GithubEmailEntry = {
  email?: unknown;
  primary?: unknown;
  verified?: unknown;
};

export const githubProvider: OidcProvider = {
  id: "github",
  callbackPath: AUTH.callbackGithub,

  authorizeUrl(env, a) {
    const gh = githubConfig(env);
    const u = new URL(GITHUB_AUTHORIZE_URL);
    u.search = new URLSearchParams({
      client_id: gh.clientId,
      redirect_uri: redirectUri(env),
      scope: "read:user user:email",
      state: a.state,
      code_challenge: a.challenge,
      code_challenge_method: "S256",
    }).toString();
    return u.toString();
  },

  async redeem(env, a): Promise<VerifiedIdentity> {
    const gh = githubConfig(env);
    let accessToken: string;
    try {
      const res = await fetch(GITHUB_TOKEN_URL, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          client_id: gh.clientId,
          client_secret: gh.secret,
          code: a.code,
          redirect_uri: redirectUri(env),
          code_verifier: a.verifier,
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel();
        return fail(`token_http_${res.status}`);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return fail("token_bad_json");
      }
      const o = body as { access_token?: unknown; error?: unknown } | null;
      if (o?.error) return fail("idp_error", { error: tag(o.error) });
      if (typeof o?.access_token !== "string" || !o.access_token)
        return fail("claims");
      accessToken = o.access_token;
    } catch (e) {
      if (e instanceof ApiError) throw e;
      return fail("token_fetch");
    }

    let userJson: unknown;
    let emailsJson: unknown;
    try {
      const headers = apiHeaders(accessToken);
      const [userRes, emailsRes] = await Promise.all([
        fetch(GITHUB_USER_URL, {
          headers,
          redirect: "manual",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        }),
        fetch(GITHUB_EMAILS_URL, {
          headers,
          redirect: "manual",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        }),
      ]);
      if (!userRes.ok) {
        await userRes.body?.cancel();
        await emailsRes.body?.cancel();
        return fail(`token_http_${userRes.status}`);
      }
      if (!emailsRes.ok) {
        await userRes.body?.cancel();
        await emailsRes.body?.cancel();
        return fail(`token_http_${emailsRes.status}`);
      }
      try {
        [userJson, emailsJson] = await Promise.all([
          userRes.json(),
          emailsRes.json(),
        ]);
      } catch {
        return fail("token_bad_json");
      }
    } catch (e) {
      if (e instanceof ApiError) throw e;
      return fail("token_fetch");
    }

    const user = userJson as { id?: unknown; name?: unknown } | null;
    if (
      typeof user?.id !== "number" ||
      !Number.isSafeInteger(user.id) ||
      user.id <= 0
    )
      return fail("claims");

    if (!Array.isArray(emailsJson)) return fail("claims");
    const primary = (emailsJson as GithubEmailEntry[]).find(
      (e) =>
        e &&
        typeof e === "object" &&
        e.primary === true &&
        e.verified === true &&
        typeof e.email === "string",
    );
    const email =
      primary && typeof primary.email === "string"
        ? normalizeEmail(primary.email)
        : null;
    if (!email) return fail("email_unverified");

    const name =
      typeof user.name === "string" && user.name.trim()
        ? user.name.trim().slice(0, MAX_NAME)
        : null;

    return {
      provider: "github",
      subject: String(user.id),
      email,
      emailVerified: true,
      name,
      tenant: null,
    };
  },
};
