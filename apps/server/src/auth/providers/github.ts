import {
  brokerSignInRedeemRequest,
  GITHUB_AUTHORIZE_URL,
  GITHUB_EMAILS_URL,
  GITHUB_TOKEN_URL,
  GITHUB_USER_URL,
  normalizeEmail,
  parseGithubProfile,
} from "@oa/auth-core";
import { AUTH } from "@oa/shared";
import type { Env } from "../../env.js";
import { ApiError, appOrigin } from "../../http/errors.js";
import {
  BrokerGateRefusedError,
  BrokerGateStaleError,
  BrokerUnavailableError,
  brokerFetch,
} from "../broker-transport.js";
import { authConfig } from "../config.js";
import { fail, tag } from "../oidc.js";
import type { OidcProvider, VerifiedIdentity } from "./types.js";

// Sign in with GitHub (OAuth2, #3087).
// Subject is the numeric GitHub user id (stringified; never mutable `login`).
// Email is read ONLY from GET /user/emails where primary === true && verified
// === true; profile email (/user.email) and unverified emails are never used.
// - direct (self-hosted): exchanges code and calls GitHub APIs directly;
// - broker (hosted): the auth broker holds the shared GitHub client secret,
//   exchanges the code, fetches /user + /user/emails primary+verified email,
//   and returns only `{ subject, email, name }` (never an access_token).

export {
  GITHUB_AUTHORIZE_URL,
  GITHUB_EMAILS_URL,
  GITHUB_TOKEN_URL,
  GITHUB_USER_URL,
};

const MAX_NAME = 200;
const FETCH_TIMEOUT_MS = 10_000;
const GITHUB_SUBJECT_RE = /^[1-9]\d{0,19}$/;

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

export const githubProvider: OidcProvider = {
  id: "github",
  callbackPath: AUTH.callbackGithub,

  authorizeUrl(env, a) {
    const gh = githubConfig(env);
    if (gh.transport.kind === "broker") {
      const u = new URL(`${gh.transport.url}/github/authorize`);
      u.search = new URLSearchParams({
        install: gh.transport.installId,
        state: a.state,
        nonce: a.nonce,
        code_challenge: a.challenge,
      }).toString();
      return u.toString();
    }
    const u = new URL(GITHUB_AUTHORIZE_URL);
    u.search = new URLSearchParams({
      client_id: gh.transport.clientId,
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
    if (gh.transport.kind === "broker") {
      let res: Response;
      try {
        const req = await brokerSignInRedeemRequest(gh.transport, "github", a);
        res = await brokerFetch(env, "auth", req);
      } catch (e) {
        if (
          e instanceof BrokerUnavailableError ||
          e instanceof BrokerGateStaleError
        )
          return fail("broker_unavailable");
        if (e instanceof BrokerGateRefusedError)
          return fail("broker_gate_refused");
        if (e instanceof ApiError) throw e;
        return fail("token_fetch");
      }
      if (!res.ok) {
        if (res.status === 400) {
          const errBody = (await res.json().catch(() => null)) as {
            error?: unknown;
          } | null;
          if (errBody?.error === "email_unverified")
            return fail("email_unverified");
          return fail("broker_http_400");
        }
        await res.body?.cancel();
        return fail(`broker_http_${res.status}`);
      }
      let out: unknown;
      try {
        out = await res.json();
      } catch {
        return fail("token_bad_json");
      }
      const p = out as {
        subject?: unknown;
        email?: unknown;
        name?: unknown;
      } | null;
      const subject =
        typeof p?.subject === "string" && GITHUB_SUBJECT_RE.test(p.subject)
          ? p.subject
          : null;
      const email =
        typeof p?.email === "string" ? normalizeEmail(p.email) : null;
      if (!subject || !email) return fail("claims");
      const name =
        typeof p?.name === "string" && p.name.trim()
          ? p.name.trim().slice(0, MAX_NAME)
          : null;
      return {
        provider: "github",
        subject,
        email,
        emailVerified: true,
        name,
        tenant: null,
      };
    }

    let accessToken: string;
    try {
      const res = await fetch(GITHUB_TOKEN_URL, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          client_id: gh.transport.clientId,
          client_secret: gh.transport.secret,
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

    const parsed = parseGithubProfile(userJson, emailsJson);
    if (!parsed.ok) return fail(parsed.reason);

    return {
      provider: "github",
      subject: parsed.profile.subject,
      email: parsed.profile.email,
      emailVerified: true,
      name: parsed.profile.name,
      tenant: null,
    };
  },
};
