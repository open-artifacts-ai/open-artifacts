import { env } from "cloudflare:workers";
import {
  APPLE_AUTHORIZE_URL,
  APPLE_ISSUER,
  APPLE_TOKEN_URL,
  BROKER_SIGN_IN_PROVIDERS,
  type BrokerSignInProvider,
  brokerNonce,
  brokerSignInRedeemRequest,
  connectorBrokerStateDomain,
  flowHash,
  GITHUB_AUTHORIZE_URL,
  GITHUB_EMAILS_URL,
  GITHUB_TOKEN_URL,
  GITHUB_USER_URL,
  GOOGLE_TOKEN_URL,
  keyId,
  MICROSOFT_AUTHORIZE_URL,
  MICROSOFT_TOKEN_URL,
  publicFromPkcs8,
  signInBrokerPaths,
  signInBrokerStateDomain,
  signRedeem,
  signRequest,
} from "@oa/auth-core";
import { MAX_BODY, readState, signState } from "@oa/broker-core";
import { GATE_ROUTES, passGate } from "@oa/broker-core/gate";
import { exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import broker, { type Env } from "../src/index.js";
import { clearRegistryCache } from "../src/registry.js";

const BROKER = "https://auth.hosted.test";
const CHALLENGE = "A".repeat(43);
const VERIFIER = "v".repeat(43);
const NONCE = "nonce-1";

const pk = (fill: number) =>
  Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.alloc(32, fill),
  ]).toString("base64url");
const KEY_A = pk(21);
const KEY_B = pk(22);

const challengeOf = async (v: string) =>
  Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)),
  ).toString("base64url");

const limiter = (max = 10_000) => {
  const keys: string[] = [];
  return {
    keys,
    limit: async ({ key }: { key: string }) => {
      keys.push(key);
      return { success: keys.length <= max };
    },
  };
};

let ipLimit: ReturnType<typeof limiter>;
let installLimit: ReturnType<typeof limiter>;
let appleKeyPair: CryptoKeyPair;
let applePrivatePem: string;

const baseEnv = (over: Partial<Env> = {}): Env =>
  ({
    ...env,
    BROKER_ORIGIN: BROKER,
    GITHUB_CLIENT_ID: "gh-signin-cid",
    GITHUB_CLIENT_SECRET: "gh-signin-secret",
    MICROSOFT_CLIENT_ID: "ms-signin-cid",
    MICROSOFT_CLIENT_SECRET: "ms-signin-secret",
    APPLE_CLIENT_ID: "com.openartifacts.signin.test",
    APPLE_TEAM_ID: "TEAM123456",
    APPLE_KEY_ID: "KEY1234567",
    APPLE_PRIVATE_KEY: applePrivatePem,
    RL_BROKER_IP: ipLimit,
    RL_BROKER_INSTALL: installLimit,
    ...over,
  }) as Env;

async function putInstall(
  installId: string,
  origin: string,
  key: string,
  disabled = false,
) {
  const x = await publicFromPkcs8(key);
  await env.BROKER_REGISTRY.put(
    `install:${installId}`,
    JSON.stringify({
      installId,
      origin,
      keys: [{ kid: await keyId(x), x }],
      disabled,
    }),
  );
}

const call = (path: string, init?: RequestInit, e: Env = baseEnv()) =>
  broker.fetch(new Request(`${BROKER}${path}`, init) as never, e);

type UpstreamHit = {
  url: string;
  method: string;
  body: URLSearchParams | null;
  auth: string | null;
};
let upstreamHits: UpstreamHit[] = [];
let upstreamHandler: (req: Request, body: URLSearchParams | null) => Response;

beforeEach(async () => {
  clearRegistryCache();
  ipLimit = limiter();
  installLimit = limiter();
  if (!appleKeyPair) {
    appleKeyPair = await generateKeyPair("ES256", { extractable: true });
    applePrivatePem = await exportPKCS8(appleKeyPair.privateKey);
  }
  upstreamHits = [];
  upstreamHandler = (req) => {
    if (req.url === GOOGLE_TOKEN_URL)
      return Response.json({ id_token: "raw.google.jwt" });
    if (req.url === MICROSOFT_TOKEN_URL)
      return Response.json({
        id_token: "raw.microsoft.jwt",
        access_token: "ms-access-should-not-leak",
        refresh_token: "ms-refresh-should-not-leak",
      });
    if (req.url === APPLE_TOKEN_URL)
      return Response.json({
        id_token: "raw.apple.jwt",
        access_token: "apple-access-should-not-leak",
      });
    if (req.url === GITHUB_TOKEN_URL)
      return Response.json({
        access_token: "gh-access-should-not-leak",
        token_type: "bearer",
      });
    if (req.url === GITHUB_USER_URL)
      return Response.json({
        id: 987654,
        login: "octocat",
        name: "Octo Cat",
        email: "untrusted-profile@example.com",
      });
    if (req.url === GITHUB_EMAILS_URL)
      return Response.json([
        { email: "secondary@example.com", primary: false, verified: true },
        { email: "Octo@Example.com", primary: true, verified: true },
      ]);
    throw new Error(`unexpected fetch ${req.url}`);
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const body =
      req.method === "POST" ? new URLSearchParams(await req.text()) : null;
    upstreamHits.push({
      url: req.url,
      method: req.method,
      body,
      auth: req.headers.get("authorization"),
    });
    return upstreamHandler(req, body);
  });
  await putInstall("inst-a", "https://a.hosted.test", KEY_A);
  await putInstall("inst-b", "https://b.hosted.test", KEY_B);
  await putInstall("inst-off", "https://off.hosted.test", KEY_A, true);
});
afterEach(() => vi.restoreAllMocks());

async function mintState(
  provider: BrokerSignInProvider,
  install = "inst-a",
  verifier = VERIFIER,
  nonce = NONCE,
  extra = "",
  e: Env = baseEnv(),
) {
  const paths = signInBrokerPaths(provider);
  const res = await call(
    `${paths.authorize}?install=${install}&state=client-st&nonce=${nonce}&code_challenge=${await challengeOf(verifier)}${extra}`,
    undefined,
    e,
  );
  expect(res.status).toBe(302);
  const u = new URL(res.headers.get("location") ?? "");
  return { res, u, bstate: u.searchParams.get("state") ?? "" };
}

describe.each(BROKER_SIGN_IN_PROVIDERS)("sign-in broker (%s)", (provider) => {
  const paths = signInBrokerPaths(provider);
  const domain = signInBrokerStateDomain(provider);
  const otherProviders = BROKER_SIGN_IN_PROVIDERS.filter((p) => p !== provider);

  it("authorize uses fixed BROKER_ORIGIN, PKCE, and provider-domain-separated state", async () => {
    const res = await broker.fetch(
      new Request(
        `${BROKER}${paths.authorize}?install=inst-a&state=s1&nonce=n1&code_challenge=${CHALLENGE}&reauth=1`,
        { headers: { host: "evil.example" } },
      ) as never,
      baseEnv(),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const loc = new URL(res.headers.get("location") ?? "");
    expect(loc.searchParams.get("redirect_uri")).toBe(
      `${BROKER}${paths.callback}`,
    );
    expect(loc.searchParams.get("code_challenge")).toBe(CHALLENGE);
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");

    if (provider === "github") {
      expect(`${loc.origin}${loc.pathname}`).toBe(GITHUB_AUTHORIZE_URL);
      expect(loc.searchParams.get("client_id")).toBe("gh-signin-cid");
      expect(loc.searchParams.get("scope")).toBe("read:user user:email");
      expect(loc.searchParams.get("max_age")).toBeNull();
    } else if (provider === "microsoft") {
      expect(`${loc.origin}${loc.pathname}`).toBe(MICROSOFT_AUTHORIZE_URL);
      expect(loc.searchParams.get("client_id")).toBe("ms-signin-cid");
      expect(loc.searchParams.get("nonce")).toBe(
        await brokerNonce("inst-a", "n1"),
      );
      expect(loc.searchParams.get("prompt")).toBe("login");
      expect(loc.searchParams.get("max_age")).toBe("0");
    } else {
      expect(`${loc.origin}${loc.pathname}`).toBe(APPLE_AUTHORIZE_URL);
      expect(loc.searchParams.get("client_id")).toBe(
        "com.openartifacts.signin.test",
      );
      expect(loc.searchParams.get("response_mode")).toBe("form_post");
      expect(loc.searchParams.get("scope")).toBe("name email");
      expect(loc.searchParams.get("nonce")).toBe(
        await brokerNonce("inst-a", "n1"),
      );
      expect(loc.searchParams.get("max_age")).toBe("0");
    }

    const rawState = loc.searchParams.get("state") ?? "";
    expect(
      await readState(env.BROKER_STATE_KEY, rawState, Date.now(), domain),
    ).toMatchObject({
      i: "inst-a",
      s: "s1",
      h: await flowHash("n1", CHALLENGE),
      c: CHALLENGE,
    });
    // Must NOT verify under Google (undomained), another sign-in provider, or connectors.
    expect(
      await readState(env.BROKER_STATE_KEY, rawState, Date.now()),
    ).toBeNull();
    for (const other of otherProviders) {
      expect(
        await readState(
          env.BROKER_STATE_KEY,
          rawState,
          Date.now(),
          signInBrokerStateDomain(other),
        ),
      ).toBeNull();
    }
    expect(
      await readState(
        env.BROKER_STATE_KEY,
        rawState,
        Date.now(),
        connectorBrokerStateDomain("github"),
      ),
    ).toBeNull();
    expect(installLimit.keys).toContain(
      `signin:${provider}:authorize:install:inst-a`,
    );
  });

  it("rejects unknown/disabled installs, malformed challenges, and platform principals on authorize", async () => {
    await putInstall("i00000signup", "https://signup.hosted.test", KEY_A);
    for (const q of [
      `install=nope&state=s&nonce=n&code_challenge=${CHALLENGE}`,
      `install=inst-off&state=s&nonce=n&code_challenge=${CHALLENGE}`,
      `install=i00000signup&state=s&nonce=n&code_challenge=${CHALLENGE}`,
      `install=inst-a&state=s&nonce=n&code_challenge=short`,
      `install=inst-a&state=&nonce=n&code_challenge=${CHALLENGE}`,
    ]) {
      expect((await call(`${paths.authorize}?${q}`)).status).toBe(404);
    }
  });

  it("fails closed per provider when credentials are missing without breaking Google or other providers", async () => {
    const missingEnv =
      provider === "github"
        ? baseEnv({
            GITHUB_CLIENT_ID: undefined,
            GITHUB_CLIENT_SECRET: undefined,
          })
        : provider === "microsoft"
          ? baseEnv({
              MICROSOFT_CLIENT_ID: undefined,
              MICROSOFT_CLIENT_SECRET: undefined,
            })
          : baseEnv({
              APPLE_PRIVATE_KEY: undefined,
              APPLE_CLIENT_SECRET: undefined,
            });

    // Authorize redirects back to registered origin with error=not_configured.
    const authRes = await call(
      `${paths.authorize}?install=inst-a&state=s1&nonce=n1&code_challenge=${CHALLENGE}`,
      undefined,
      missingEnv,
    );
    expect(authRes.status).toBe(302);
    expect(authRes.headers.get("cache-control")).toBe("no-store");
    expect(authRes.headers.get("referrer-policy")).toBe("no-referrer");
    const to = new URL(authRes.headers.get("location") ?? "");
    expect(`${to.origin}${to.pathname}`).toBe(
      `https://a.hosted.test${paths.installCallback}`,
    );
    expect(to.searchParams.get("error")).toBe("not_configured");
    expect(to.searchParams.get("state")).toBe("s1");

    // Authenticated redeem returns 503 not_configured.
    const { bstate } = await mintState(provider);
    const redeemReq = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      provider,
      { code: "code-1", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    const redeemRes = await broker.fetch(redeemReq as never, missingEnv);
    expect(redeemRes.status).toBe(503);
    expect(await redeemRes.json()).toEqual({ error: "not_configured" });

    // Unauthenticated redeem still returns 401 (never leaks provider config state).
    const unauthRes = await call(
      paths.redeem,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          install: "inst-a",
          code: "code-1",
          verifier: VERIFIER,
          ts: Date.now(),
          bstate,
          h: "x",
        }),
      },
      missingEnv,
    );
    expect(unauthRes.status).toBe(401);

    // Google authorize + other configured providers still succeed under missingEnv!
    const googleAuth = await call(
      `/google/authorize?install=inst-a&state=sg&nonce=ng&code_challenge=${CHALLENGE}`,
      undefined,
      missingEnv,
    );
    expect(googleAuth.status).toBe(302);
    for (const other of otherProviders) {
      const otherRes = await call(
        `${signInBrokerPaths(other).authorize}?install=inst-a&state=so&nonce=no&code_challenge=${CHALLENGE}`,
        undefined,
        missingEnv,
      );
      expect(otherRes.status).toBe(302);
      const otherLoc = new URL(otherRes.headers.get("location") ?? "");
      expect(otherLoc.searchParams.get("error")).toBeNull();
    }
  });

  it("rejects cross-provider state replay, cross-install replay, forged PKCE verifier, and cross-route signature", async () => {
    const { bstate } = await mintState(provider, "inst-a");

    // Cross-provider bstate from Google -> 401 bad_flow.
    const googleAuth = await call(
      `/google/authorize?install=inst-a&state=s&nonce=${NONCE}&code_challenge=${await challengeOf(VERIFIER)}`,
    );
    const googleBstate =
      new URL(googleAuth.headers.get("location") ?? "").searchParams.get(
        "state",
      ) ?? "";
    const googleReplay = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      provider,
      { code: "c", verifier: VERIFIER, nonce: NONCE, bstate: googleBstate },
    );
    const googleReplayRes = await broker.fetch(
      googleReplay as never,
      baseEnv(),
    );
    expect(googleReplayRes.status).toBe(401);
    expect(await googleReplayRes.json()).toEqual({ error: "bad_flow" });

    // Cross-provider bstate from sibling sign-in provider -> 401 bad_flow.
    const other = otherProviders[0] as BrokerSignInProvider;
    const { bstate: otherBstate } = await mintState(other, "inst-a");
    const siblingReplay = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      provider,
      { code: "c", verifier: VERIFIER, nonce: NONCE, bstate: otherBstate },
    );
    const siblingReplayRes = await broker.fetch(
      siblingReplay as never,
      baseEnv(),
    );
    expect(siblingReplayRes.status).toBe(401);
    expect(await siblingReplayRes.json()).toEqual({ error: "bad_flow" });

    // Cross-install replay (inst-b using inst-a's bstate) -> 401 bad_flow.
    const crossInstall = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "inst-b", signingKey: KEY_B },
      provider,
      { code: "c", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    const crossInstallRes = await broker.fetch(
      crossInstall as never,
      baseEnv(),
    );
    expect(crossInstallRes.status).toBe(401);
    expect(await crossInstallRes.json()).toEqual({ error: "bad_flow" });

    // Forged PKCE verifier with matching h -> 401 bad_flow (enforced on broker!).
    const forgedBody = JSON.stringify({
      install: "inst-a",
      code: "c",
      verifier: "wrong-verifier-not-matching-challenge",
      ts: Date.now(),
      bstate,
      h: await flowHash(NONCE, await challengeOf(VERIFIER)),
    });
    const kid = await keyId(await publicFromPkcs8(KEY_A));
    const forgedSig = await signRequest(KEY_A, paths.redeem, kid, forgedBody);
    const forgedRes = await call(paths.redeem, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-oa-kid": kid,
        "x-oa-sig": forgedSig,
      },
      body: forgedBody,
    });
    expect(forgedRes.status).toBe(401);
    expect(await forgedRes.json()).toEqual({ error: "bad_flow" });

    // Signature signed for /google/redeem replayed on /<provider>/redeem -> 401 unauthorized.
    const body = JSON.stringify({
      install: "inst-a",
      code: "c",
      verifier: VERIFIER,
      ts: Date.now(),
      bstate,
      h: await flowHash(NONCE, await challengeOf(VERIFIER)),
    });
    const googleSig = await signRedeem(KEY_A, kid, body);
    const transplantedRes = await call(paths.redeem, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-oa-kid": kid,
        "x-oa-sig": googleSig,
      },
      body,
    });
    expect(transplantedRes.status).toBe(401);
    expect(await transplantedRes.json()).toEqual({ error: "unauthorized" });

    // Stale timestamp -> 401 stale.
    const staleReq = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      provider,
      { code: "c", verifier: VERIFIER, nonce: NONCE, bstate },
      Date.now() - 120_000,
    );
    const staleRes = await broker.fetch(staleReq as never, baseEnv());
    expect(staleRes.status).toBe(401);
    expect(await staleRes.json()).toEqual({ error: "stale" });

    // Platform principal rejected on redeem -> 401.
    await putInstall("i00000signup", "https://signup.hosted.test", KEY_A);
    const platReq = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "i00000signup", signingKey: KEY_A },
      provider,
      { code: "c", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    expect((await broker.fetch(platReq as never, baseEnv())).status).toBe(401);

    expect(upstreamHits).toEqual([]);
  });

  it("passes through BrokerGate via GATE_ROUTES.auth", async () => {
    expect(GATE_ROUTES.auth).toContain(paths.redeem);
    const gateId = "i00000000007";
    await putInstall(gateId, "https://g.hosted.test", KEY_A);
    const { bstate } = await mintState(provider, gateId);
    const req = await brokerSignInRedeemRequest(
      { url: BROKER, installId: gateId, signingKey: KEY_A },
      provider,
      { code: "code-gate", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    const res = await passGate(
      req,
      { installId: gateId, kind: "auth" },
      {
        AUTH_BROKER: {
          fetch: (r: Request) => broker.fetch(r as never, baseEnv()),
        } as unknown as Fetcher,
        DIRECTORY_BROKER: {} as Fetcher,
        AUTH_BROKER_ORIGIN: BROKER,
        DIRECTORY_BROKER_ORIGIN: "https://directory.hosted.test",
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-oa-gate")).toBeNull();
  });
});

describe("GitHub broker specifics", () => {
  it("relays GET /github/callback and exchanges code + fetches /user and /user/emails without leaking access_token", async () => {
    const { bstate } = await mintState("github");

    // Callback relays code + state + bstate to registered origin only.
    const cb = await call(
      `/github/callback?code=gh-code-1&state=${encodeURIComponent(bstate)}`,
    );
    expect(cb.status).toBe(302);
    expect(cb.headers.get("cache-control")).toBe("no-store");
    expect(cb.headers.get("referrer-policy")).toBe("no-referrer");
    const loc = new URL(cb.headers.get("location") ?? "");
    expect(`${loc.origin}${loc.pathname}`).toBe(
      "https://a.hosted.test/auth/callback/github",
    );
    expect(loc.searchParams.get("code")).toBe("gh-code-1");
    expect(loc.searchParams.get("state")).toBe("client-st");
    expect(loc.searchParams.get("bstate")).toBe(bstate);

    // Late state -> error=expired, no code/bstate.
    const expiredState = await signState(
      env.BROKER_STATE_KEY,
      {
        i: "inst-a",
        s: "client-st",
        h: await flowHash(NONCE, await challengeOf(VERIFIER)),
        c: await challengeOf(VERIFIER),
        exp: Date.now() - 1000,
      },
      signInBrokerStateDomain("github"),
    );
    const lateCb = await call(
      `/github/callback?code=gh-code-late&state=${encodeURIComponent(expiredState)}`,
    );
    expect(lateCb.status).toBe(302);
    const lateLoc = new URL(lateCb.headers.get("location") ?? "");
    expect(lateLoc.searchParams.get("error")).toBe("expired");
    expect(lateLoc.searchParams.get("code")).toBeNull();
    expect(lateLoc.searchParams.get("bstate")).toBeNull();

    // Cross-provider state on /github/callback -> 404.
    const { bstate: msState } = await mintState("microsoft");
    expect(
      (
        await call(
          `/github/callback?code=x&state=${encodeURIComponent(msState)}`,
        )
      ).status,
    ).toBe(404);

    // Redeem exchanges code and returns ONLY { subject, email, name } (no access_token).
    const req = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      "github",
      { code: "gh-code-1", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    const res = await broker.fetch(req as never, baseEnv());
    expect(res.status).toBe(200);
    const jsonBody = (await res.json()) as Record<string, unknown>;
    expect(jsonBody).toEqual({
      subject: "987654",
      email: "octo@example.com",
      name: "Octo Cat",
    });
    expect(jsonBody).not.toHaveProperty("access_token");
    expect(upstreamHits.map((h) => h.url)).toEqual([
      GITHUB_TOKEN_URL,
      GITHUB_USER_URL,
      GITHUB_EMAILS_URL,
    ]);
    expect(upstreamHits[0]?.body?.get("client_secret")).toBe(
      "gh-signin-secret",
    );
    expect(upstreamHits[0]?.body?.get("redirect_uri")).toBe(
      `${BROKER}/github/callback`,
    );
  });

  it("refuses GitHub accounts without a primary+verified email and GitHub 200 error payloads", async () => {
    const { bstate } = await mintState("github");

    // Unverified primary email -> 400 email_unverified.
    upstreamHandler = (req) => {
      if (req.url === GITHUB_TOKEN_URL)
        return Response.json({ access_token: "tok" });
      if (req.url === GITHUB_USER_URL)
        return Response.json({ id: 55, email: "profile@example.com" });
      if (req.url === GITHUB_EMAILS_URL)
        return Response.json([
          { email: "primary@example.com", primary: true, verified: false },
          { email: "secondary@example.com", primary: false, verified: true },
        ]);
      throw new Error(`unexpected ${req.url}`);
    };
    const req1 = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      "github",
      { code: "c1", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    const res1 = await broker.fetch(req1 as never, baseEnv());
    expect(res1.status).toBe(400);
    expect(await res1.json()).toEqual({ error: "email_unverified" });

    // GitHub 200 with { error: "bad_verification_code" } -> 400 exchange_failed.
    upstreamHandler = (req) => {
      if (req.url === GITHUB_TOKEN_URL)
        return Response.json({
          error: "bad_verification_code",
          error_description: "The code passed is incorrect or expired.",
        });
      throw new Error(`unexpected ${req.url}`);
    };
    const req2 = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      "github",
      { code: "c2", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    const res2 = await broker.fetch(req2 as never, baseEnv());
    expect(res2.status).toBe(400);
    expect(await res2.json()).toEqual({ error: "exchange_failed" });
  });

  it("cancels the fulfilled GitHub response body when the sibling profile/emails fetch rejects", async () => {
    const { bstate } = await mintState("github");
    let userBodyCanceled = false;
    upstreamHandler = (req) => {
      if (req.url === GITHUB_TOKEN_URL)
        return Response.json({ access_token: "tok" });
      if (req.url === GITHUB_USER_URL) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"id":1}'));
          },
          cancel() {
            userBodyCanceled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (req.url === GITHUB_EMAILS_URL) {
        throw new Error("network failure on /user/emails");
      }
      throw new Error(`unexpected ${req.url}`);
    };
    const req = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      "github",
      { code: "c3", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    const res = await broker.fetch(req as never, baseEnv());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "exchange_failed" });
    expect(userBodyCanceled).toBe(true);
  });
});

describe("Microsoft broker specifics", () => {
  it("relays GET /microsoft/callback and returns raw id_token only on /microsoft/redeem", async () => {
    const { bstate } = await mintState("microsoft");
    const cb = await call(
      `/microsoft/callback?code=ms-code-1&state=${encodeURIComponent(bstate)}`,
    );
    expect(cb.status).toBe(302);
    const loc = new URL(cb.headers.get("location") ?? "");
    expect(`${loc.origin}${loc.pathname}`).toBe(
      "https://a.hosted.test/auth/callback/microsoft",
    );
    expect(loc.searchParams.get("code")).toBe("ms-code-1");
    expect(loc.searchParams.get("bstate")).toBe(bstate);

    const req = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      "microsoft",
      { code: "ms-code-1", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    const res = await broker.fetch(req as never, baseEnv());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id_token: "raw.microsoft.jwt" });
    expect(upstreamHits[0]?.url).toBe(MICROSOFT_TOKEN_URL);
    expect(upstreamHits[0]?.body?.get("client_id")).toBe("ms-signin-cid");
    expect(upstreamHits[0]?.body?.get("client_secret")).toBe(
      "ms-signin-secret",
    );
    expect(upstreamHits[0]?.body?.get("redirect_uri")).toBe(
      `${BROKER}/microsoft/callback`,
    );
  });
});

describe("Apple broker specifics (POST form_post + ES256 client_secret)", () => {
  it("enforces POST form_post with strict Origin, Content-Type, body cap, and 303 See Other relay", async () => {
    const { bstate } = await mintState("apple");

    // GET /apple/callback MUST be rejected (404).
    expect(
      (
        await call(
          `/apple/callback?code=ap-code&state=${encodeURIComponent(bstate)}`,
        )
      ).status,
    ).toBe(404);

    // Wrong Origin (evil host and literal "null") -> 403.
    for (const badOrigin of ["https://evil.example", "null"]) {
      expect(
        (
          await call("/apple/callback", {
            method: "POST",
            headers: {
              origin: badOrigin,
              "content-type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({ code: "c", state: bstate }).toString(),
          })
        ).status,
      ).toBe(403);
    }

    // Missing Origin header is accepted (some privacy proxies strip Origin on form_post).
    const noOriginCb = await call("/apple/callback", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        code: "ap-no-origin",
        state: bstate,
      }).toString(),
    });
    expect(noOriginCb.status).toBe(303);
    expect(noOriginCb.headers.get("cache-control")).toBe("no-store");
    expect(noOriginCb.headers.get("referrer-policy")).toBe("no-referrer");
    const noOriginLoc = new URL(noOriginCb.headers.get("location") ?? "");
    expect(noOriginLoc.searchParams.get("code")).toBe("ap-no-origin");
    expect(noOriginLoc.searchParams.get("state")).toBe("client-st");
    expect(noOriginLoc.searchParams.get("bstate")).toBe(bstate);

    // Bad Content-Type -> 400.
    for (const ct of [
      "application/json",
      "text/plain",
      "application/x-www-form-urlencoded-evil",
    ]) {
      expect(
        (
          await call("/apple/callback", {
            method: "POST",
            headers: { origin: APPLE_ISSUER, "content-type": ct },
            body: new URLSearchParams({ code: "c", state: bstate }).toString(),
          })
        ).status,
      ).toBe(400);
    }

    // Oversized body (> 32 KiB) -> 413.
    expect(
      (
        await call("/apple/callback", {
          method: "POST",
          headers: {
            origin: APPLE_ISSUER,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: `state=${"x".repeat(40_000)}`,
        })
      ).status,
    ).toBe(413);

    // Cross-provider state in form_post -> 404.
    const { bstate: ghState } = await mintState("github");
    expect(
      (
        await call("/apple/callback", {
          method: "POST",
          headers: {
            origin: APPLE_ISSUER,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ code: "c", state: ghState }).toString(),
        })
      ).status,
    ).toBe(404);

    // Valid Apple form_post -> 303 See Other with no-store & no-referrer, ignoring id_token/user.
    const cb = await call("/apple/callback", {
      method: "POST",
      headers: {
        origin: APPLE_ISSUER,
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: new URLSearchParams({
        code: "ap-code-1",
        state: bstate,
        id_token: "untrusted-frontchannel-token",
        user: '{"name":{"firstName":"Ada"}}',
      }).toString(),
    });
    expect(cb.status).toBe(303);
    expect(cb.headers.get("cache-control")).toBe("no-store");
    expect(cb.headers.get("referrer-policy")).toBe("no-referrer");
    const loc = new URL(cb.headers.get("location") ?? "");
    expect(`${loc.origin}${loc.pathname}`).toBe(
      "https://a.hosted.test/auth/callback/apple",
    );
    expect(loc.searchParams.get("code")).toBe("ap-code-1");
    expect(loc.searchParams.get("state")).toBe("client-st");
    expect(loc.searchParams.get("bstate")).toBe(bstate);
    expect(loc.searchParams.get("id_token")).toBeNull();
    expect(loc.searchParams.get("user")).toBeNull();

    // Error callback (e.g. user_cancelled_authorize) -> 303 with sanitized error.
    const errCb = await call("/apple/callback", {
      method: "POST",
      headers: {
        origin: APPLE_ISSUER,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        error: "user_cancelled_authorize",
        state: bstate,
      }).toString(),
    });
    expect(errCb.status).toBe(303);
    const errLoc = new URL(errCb.headers.get("location") ?? "");
    expect(errLoc.searchParams.get("error")).toBe("user_cancelled_authorize");
    expect(errLoc.searchParams.get("code")).toBeNull();

    // Hostile error values -> sanitized to access_denied.
    for (const hostile of [
      "../../evil?x=1",
      "<script>alert(1)</script>",
      "UPPERCASE",
      "a".repeat(65),
    ]) {
      const hostileCb = await call("/apple/callback", {
        method: "POST",
        headers: {
          origin: APPLE_ISSUER,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ error: hostile, state: bstate }).toString(),
      });
      expect(hostileCb.status).toBe(303);
      const hostileLoc = new URL(hostileCb.headers.get("location") ?? "");
      expect(hostileLoc.searchParams.get("error")).toBe("access_denied");
      expect(hostileLoc.searchParams.get("code")).toBeNull();
    }
  });

  it("signs a fresh ES256 client_secret JWT on /apple/redeem and returns raw id_token only", async () => {
    const { bstate } = await mintState("apple");
    const req = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      "apple",
      { code: "ap-code-1", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    const res = await broker.fetch(req as never, baseEnv());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id_token: "raw.apple.jwt" });

    expect(upstreamHits[0]?.url).toBe(APPLE_TOKEN_URL);
    expect(upstreamHits[0]?.body?.get("client_id")).toBe(
      "com.openartifacts.signin.test",
    );
    expect(upstreamHits[0]?.body?.get("redirect_uri")).toBe(
      `${BROKER}/apple/callback`,
    );
    const clientSecret = upstreamHits[0]?.body?.get("client_secret") ?? "";
    const verified = await jwtVerify(clientSecret, appleKeyPair.publicKey, {
      algorithms: ["ES256"],
      issuer: "TEAM123456",
      subject: "com.openartifacts.signin.test",
      audience: APPLE_ISSUER,
    });
    expect(verified.protectedHeader.kid).toBe("KEY1234567");
  });

  it("returns 500 server_error without leaking key material when APPLE_PRIVATE_KEY is malformed", async () => {
    const badEnv = baseEnv({ APPLE_PRIVATE_KEY: "not-a-valid-pem" });
    const { bstate } = await mintState(
      "apple",
      "inst-a",
      VERIFIER,
      NONCE,
      "",
      badEnv,
    );
    const req = await brokerSignInRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      "apple",
      { code: "ap-code-1", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    const res = await broker.fetch(req as never, badEnv);
    expect(res.status).toBe(500);
    const bodyText = await res.text();
    expect(JSON.parse(bodyText)).toEqual({ error: "server_error" });
    expect(bodyText).not.toContain("not-a-valid-pem");
  });
});

describe("redeem bounded UTF-8 body limits (Codex R2 security fix)", () => {
  it.each(["github", "microsoft", "apple", "google"] as const)(
    "enforces declared Content-Length, streamed oversize, multibyte UTF-8 byte cap, invalid UTF-8, stream read failure, and exact MAX_BODY boundary on /%s/redeem",
    async (provider) => {
      const redeemPath = `/${provider}/redeem`;
      const kid = await keyId(await publicFromPkcs8(KEY_A));

      // 1. Declared Content-Length > MAX_BODY -> 401 refused without reading/calling upstream.
      const declaredRes = await call(redeemPath, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(MAX_BODY + 1),
        },
        body: "{}",
      });
      expect(declaredRes.status).toBe(401);
      expect(await declaredRes.json()).toEqual({ error: "unauthorized" });

      // 2. Streamed oversize without Content-Length -> 401 refused and stream canceled early.
      let chunksPulled = 0;
      let streamCanceled = false;
      const hugeStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled++;
          controller.enqueue(new Uint8Array(1024).fill(0x61));
        },
        cancel() {
          streamCanceled = true;
        },
      });
      const streamedRes = await call(redeemPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: hugeStream,
      });
      expect(streamedRes.status).toBe(401);
      expect(await streamedRes.json()).toEqual({ error: "unauthorized" });
      expect(streamCanceled).toBe(true);
      expect(chunksPulled).toBeLessThanOrEqual(6);

      // 3. Multibyte UTF-8 overflow: UTF-16 code units < MAX_BODY, but UTF-8 bytes > MAX_BODY.
      // "é" is 1 UTF-16 code unit and 2 UTF-8 bytes -> 2500 chars = 2500 UTF-16, 5000 UTF-8 bytes.
      const multibyte = JSON.stringify({ pad: "é".repeat(2500) });
      expect(multibyte.length).toBeLessThan(MAX_BODY);
      expect(new TextEncoder().encode(multibyte).byteLength).toBeGreaterThan(
        MAX_BODY,
      );
      const mbRes = await call(redeemPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: multibyte,
      });
      expect(mbRes.status).toBe(401);
      expect(await mbRes.json()).toEqual({ error: "unauthorized" });

      // 4. Invalid UTF-8 bytes -> 401 refused (fatal UTF-8 decoder).
      const invalidUtf8 = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);
      const badUtf8Res = await call(redeemPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: invalidUtf8,
      });
      expect(badUtf8Res.status).toBe(401);
      expect(await badUtf8Res.json()).toEqual({ error: "unauthorized" });

      // 5. Failed stream read -> 401 refused cleanly (never uncaught 500).
      const brokenStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("connection reset"));
        },
      });
      const errStreamRes = await call(redeemPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: brokenStream,
      });
      expect(errStreamRes.status).toBe(401);
      expect(await errStreamRes.json()).toEqual({ error: "unauthorized" });

      expect(upstreamHits).toEqual([]);

      // 6. Exact MAX_BODY UTF-8 byte boundary (valid signed JSON padded to 4096 bytes) -> 200 OK!
      let bstate: string;
      if (provider === "google") {
        const gRes = await call(
          `/google/authorize?install=inst-a&state=s&nonce=${NONCE}&code_challenge=${await challengeOf(VERIFIER)}`,
        );
        bstate =
          new URL(gRes.headers.get("location") ?? "").searchParams.get(
            "state",
          ) ?? "";
      } else {
        ({ bstate } = await mintState(provider));
      }
      const baseJson = JSON.stringify({
        install: "inst-a",
        code: "exact-max",
        verifier: VERIFIER,
        ts: Date.now(),
        bstate,
        h: await flowHash(NONCE, await challengeOf(VERIFIER)),
      });
      const exactBody =
        baseJson +
        " ".repeat(MAX_BODY - new TextEncoder().encode(baseJson).byteLength);
      expect(new TextEncoder().encode(exactBody).byteLength).toBe(MAX_BODY);
      const sig =
        provider === "google"
          ? await signRedeem(KEY_A, kid, exactBody)
          : await signRequest(KEY_A, redeemPath, kid, exactBody);
      const exactRes = await call(redeemPath, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-oa-kid": kid,
          "x-oa-sig": sig,
        },
        body: exactBody,
      });
      expect(exactRes.status).toBe(200);
    },
  );
});
