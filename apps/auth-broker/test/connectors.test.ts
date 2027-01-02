import { env } from "cloudflare:workers";
import {
  brokerConnectorRedeemRequest,
  brokerConnectorRefreshRequest,
  CONNECTOR_CALLBACK_PATH,
  CONNECTOR_OAUTH_SPECS,
  connectorBrokerPaths,
  connectorBrokerStateDomain,
  flowHash,
  keyId,
  publicFromPkcs8,
  type StaticOAuthConnectorPreset,
  signRedeem,
  signRequest,
} from "@oa/auth-core";
import { readState, signState } from "@oa/broker-core";
import { GATE_ROUTES, passGate } from "@oa/broker-core/gate";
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
const KEY_A = pk(11);
const KEY_B = pk(12);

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

const baseEnv = (over: Partial<Env> = {}): Env =>
  ({
    ...env,
    BROKER_ORIGIN: BROKER,
    GITHUB_MCP_CLIENT_ID: "gh-client-id",
    GITHUB_MCP_CLIENT_SECRET: "gh-client-secret",
    SLACK_MCP_CLIENT_ID: "slack-client-id",
    SLACK_MCP_CLIENT_SECRET: "slack-client-secret",
    GOOGLE_MCP_CLIENT_ID: "google-client-id",
    GOOGLE_MCP_CLIENT_SECRET: "google-client-secret",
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

let tokenRequests: {
  url: string;
  body: URLSearchParams;
  accept: string | null;
}[] = [];
let tokenHandler: (url: string, body: URLSearchParams) => Response = () =>
  Response.json({
    access_token: "tok-123",
    token_type: "bearer",
    expires_in: 3600,
    refresh_token: "ref-123",
    scope: "read",
    extra_leak: "should-be-dropped",
  });

beforeEach(async () => {
  clearRegistryCache();
  ipLimit = limiter();
  installLimit = limiter();
  tokenRequests = [];
  tokenHandler = () =>
    Response.json({
      access_token: "tok-123",
      token_type: "bearer",
      expires_in: 3600,
      refresh_token: "ref-123",
      scope: "read",
      extra_leak: "should-be-dropped",
    });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const body = new URLSearchParams(await req.text());
    tokenRequests.push({
      url: req.url,
      body,
      accept: req.headers.get("accept"),
    });
    return tokenHandler(req.url, body);
  });
  await putInstall("inst-a", "https://a.hosted.test", KEY_A);
  await putInstall("inst-b", "https://b.hosted.test", KEY_B);
  await putInstall("inst-off", "https://off.hosted.test", KEY_A, true);
});
afterEach(() => vi.restoreAllMocks());

async function mintState(
  preset: StaticOAuthConnectorPreset,
  install = "inst-a",
  verifier = VERIFIER,
  nonce = NONCE,
) {
  const paths = connectorBrokerPaths(preset);
  const res = await call(
    `${paths.authorize}?install=${install}&state=client-st&nonce=${nonce}&code_challenge=${await challengeOf(verifier)}`,
  );
  expect(res.status).toBe(302);
  const u = new URL(res.headers.get("location") ?? "");
  return { u, bstate: u.searchParams.get("state") ?? "" };
}

describe.each([
  "github",
  "slack",
  "google-drive",
  "gmail",
  "google-calendar",
] as const)("connector broker (%s)", (preset) => {
  const spec = CONNECTOR_OAUTH_SPECS[preset];
  const paths = connectorBrokerPaths(preset);
  const domain = connectorBrokerStateDomain(preset);
  const otherPreset: StaticOAuthConnectorPreset =
    preset === "github"
      ? "slack"
      : preset === "slack"
        ? "github"
        : preset === "google-drive"
          ? "gmail"
          : preset === "gmail"
            ? "google-calendar"
            : "google-drive";
  const expectedClientId =
    preset === "github"
      ? "gh-client-id"
      : preset === "slack"
        ? "slack-client-id"
        : "google-client-id";
  const expectedClientSecret =
    preset === "github"
      ? "gh-client-secret"
      : preset === "slack"
        ? "slack-client-secret"
        : "google-client-secret";

  it("authorize redirects with fixed callback, PKCE challenge, and domain-separated state", async () => {
    const res = await broker.fetch(
      new Request(
        `${BROKER}${paths.authorize}?install=inst-a&state=s1&nonce=n1&code_challenge=${CHALLENGE}`,
        { headers: { host: "evil.example" } },
      ) as never,
      baseEnv(),
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location") ?? "");
    expect(`${loc.origin}${loc.pathname}`).toBe(spec.authorizeUrl);
    expect(loc.searchParams.get("client_id")).toBe(expectedClientId);
    expect(loc.searchParams.get("redirect_uri")).toBe(
      `${BROKER}${paths.callback}`,
    );
    expect(loc.searchParams.get("response_type")).toBe("code");
    expect(loc.searchParams.get("scope")).toBe(spec.scopes);
    expect(loc.searchParams.get("code_challenge")).toBe(CHALLENGE);
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
    if (spec.extraAuthorizeParams) {
      for (const [k, v] of Object.entries(spec.extraAuthorizeParams)) {
        expect(loc.searchParams.get(k)).toBe(v);
      }
    } else {
      expect(loc.searchParams.get("access_type")).toBeNull();
    }
    const rawState = loc.searchParams.get("state") ?? "";
    expect(
      await readState(env.BROKER_STATE_KEY, rawState, Date.now(), domain),
    ).toMatchObject({
      i: "inst-a",
      s: "s1",
      h: await flowHash("n1", CHALLENGE),
    });
    // Must NOT verify under Google's (undomained) or the other preset's domain.
    expect(
      await readState(env.BROKER_STATE_KEY, rawState, Date.now()),
    ).toBeNull();
    expect(
      await readState(
        env.BROKER_STATE_KEY,
        rawState,
        Date.now(),
        connectorBrokerStateDomain(otherPreset),
      ),
    ).toBeNull();
    expect(installLimit.keys).toContain(
      `connector:${preset}:authorize:install:inst-a`,
    );
  });

  it("authorize fails closed when unconfigured, unknown/disabled install, bad challenge, or rate limited", async () => {
    const unconfigured = baseEnv({
      [spec.clientIdVar]: undefined,
      [spec.clientSecretVar]: undefined,
    });
    // Registered install gets redirected back to callback with error=not_configured.
    const unconfRes = await call(
      `${paths.authorize}?install=inst-a&state=s1&nonce=n1&code_challenge=${CHALLENGE}`,
      undefined,
      unconfigured,
    );
    expect(unconfRes.status).toBe(302);
    const unconfLoc = new URL(unconfRes.headers.get("location") ?? "");
    expect(`${unconfLoc.origin}${unconfLoc.pathname}`).toBe(
      `https://a.hosted.test${CONNECTOR_CALLBACK_PATH}`,
    );
    expect(unconfLoc.searchParams.get("error")).toBe("not_configured");
    expect(unconfLoc.searchParams.get("state")).toBe("s1");

    // Platform principal ids are rejected.
    await putInstall("i00000signup", "https://signup.hosted.test", KEY_A);
    expect(
      (
        await call(
          `${paths.authorize}?install=i00000signup&state=s1&nonce=n1&code_challenge=${CHALLENGE}`,
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await call(
          `${paths.authorize}?install=unknown&state=s1&nonce=n1&code_challenge=${CHALLENGE}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          `${paths.authorize}?install=inst-off&state=s1&nonce=n1&code_challenge=${CHALLENGE}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          `${paths.authorize}?install=inst-a&state=s1&nonce=n1&code_challenge=short`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          `${paths.authorize}?install=inst-a&state=s1&nonce=n1&code_challenge=${CHALLENGE}`,
          undefined,
          baseEnv({ RL_BROKER_IP: undefined }),
        )
      ).status,
    ).toBe(503);
    ipLimit = limiter(0);
    expect(
      (
        await call(
          `${paths.authorize}?install=inst-a&state=s1&nonce=n1&code_challenge=${CHALLENGE}`,
        )
      ).status,
    ).toBe(429);
  });

  it("callback redirects only to registered origin and rejects forged or cross-preset states", async () => {
    const { bstate } = await mintState(preset);
    const ok = await call(
      `${paths.callback}?code=c1&state=${encodeURIComponent(bstate)}`,
    );
    expect(ok.status).toBe(302);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.headers.get("referrer-policy")).toBe("no-referrer");
    const loc = new URL(ok.headers.get("location") ?? "");
    expect(`${loc.origin}${loc.pathname}`).toBe(
      `https://a.hosted.test${CONNECTOR_CALLBACK_PATH}`,
    );
    expect(loc.searchParams.get("code")).toBe("c1");
    expect(loc.searchParams.get("state")).toBe("client-st");
    expect(loc.searchParams.get("bstate")).toBe(bstate);

    // Cross-preset callback must 404.
    const cross = await call(
      `${connectorBrokerPaths(otherPreset).callback}?code=c1&state=${encodeURIComponent(bstate)}`,
    );
    expect(cross.status).toBe(404);

    // Forged state must 404.
    expect((await call(`${paths.callback}?code=c1&state=forged`)).status).toBe(
      404,
    );

    // Expired authentic state redirects with error=expired and strips code.
    const expired = await signState(
      env.BROKER_STATE_KEY,
      {
        i: "inst-a",
        s: "client-st",
        h: await flowHash(NONCE, await challengeOf(VERIFIER)),
        exp: Date.now() - 1000,
      },
      domain,
    );
    const late = await call(
      `${paths.callback}?code=should-strip&state=${encodeURIComponent(expired)}`,
    );
    expect(late.status).toBe(302);
    const lateLoc = new URL(late.headers.get("location") ?? "");
    expect(lateLoc.searchParams.get("error")).toBe("expired");
    expect(lateLoc.searchParams.get("code")).toBeNull();
    expect(lateLoc.searchParams.get("bstate")).toBeNull();
  });

  it("redeem verifies signature, skew, state, and flow hash then returns sanitized tokens", async () => {
    const { bstate } = await mintState(preset);
    const req = await brokerConnectorRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      preset,
      { code: "code-1", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    const res = await broker.fetch(req as never, baseEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      access_token: "tok-123",
      token_type: "bearer",
      expires_in: 3600,
      refresh_token: "ref-123",
      scope: "read",
    });
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0].url).toBe(spec.tokenUrl);
    expect(tokenRequests[0].accept).toBe("application/json");
    expect(tokenRequests[0].body.get("client_id")).toBe(expectedClientId);
    expect(tokenRequests[0].body.get("client_secret")).toBe(
      expectedClientSecret,
    );
    expect(tokenRequests[0].body.get("code")).toBe("code-1");
    expect(tokenRequests[0].body.get("code_verifier")).toBe(VERIFIER);
    expect(tokenRequests[0].body.get("redirect_uri")).toBe(
      `${BROKER}${paths.callback}`,
    );

    // Mismatched nonce/flowHash -> 401 bad_flow.
    const badFlow = await brokerConnectorRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      preset,
      { code: "code-1", verifier: VERIFIER, nonce: "wrong-nonce", bstate },
    );
    expect((await broker.fetch(badFlow as never, baseEnv())).status).toBe(401);
    expect(await badFlow.json).toBeDefined();

    // Wrong install key -> 401 unauthorized.
    const wrongKey = await brokerConnectorRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_B },
      preset,
      { code: "code-1", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    expect((await broker.fetch(wrongKey as never, baseEnv())).status).toBe(401);

    // Cross-install bstate -> 401 bad_flow.
    const otherInstall = await mintState(preset, "inst-b");
    const steal = await brokerConnectorRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      preset,
      {
        code: "code-1",
        verifier: VERIFIER,
        nonce: NONCE,
        bstate: otherInstall.bstate,
      },
    );
    const stealRes = await broker.fetch(steal as never, baseEnv());
    expect(stealRes.status).toBe(401);
    expect(await stealRes.json()).toEqual({ error: "bad_flow" });

    // Cross-route signature replay (Google redeem signature sent to connector redeem).
    const kid = await keyId(await publicFromPkcs8(KEY_A));
    const body = JSON.stringify({
      install: "inst-a",
      code: "c",
      verifier: VERIFIER,
      ts: Date.now(),
      bstate,
      h: await flowHash(NONCE, await challengeOf(VERIFIER)),
    });
    const googleSig = await signRedeem(KEY_A, kid, body);
    expect(
      (
        await call(paths.redeem, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-oa-kid": kid,
            "x-oa-sig": googleSig,
          },
          body,
        })
      ).status,
    ).toBe(401);

    // Slack-style HTTP 200 { ok: false } -> 400 exchange_failed.
    tokenHandler = () => Response.json({ ok: false, error: "invalid_code" });
    const slackErr = await brokerConnectorRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      preset,
      { code: "code-1", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    const slackErrRes = await broker.fetch(slackErr as never, baseEnv());
    expect(slackErrRes.status).toBe(400);
    expect(await slackErrRes.json()).toEqual({ error: "exchange_failed" });

    // Forged verifier even when caller passes matching body.h -> 401 bad_flow.
    const kidA = await keyId(await publicFromPkcs8(KEY_A));
    const forgedVerifierBody = JSON.stringify({
      install: "inst-a",
      code: "code-1",
      verifier: "wrong-verifier-even-with-valid-h-value-1234",
      ts: Date.now(),
      bstate,
      h: await flowHash(NONCE, await challengeOf(VERIFIER)),
    });
    const forgedVerifierSig = await signRequest(
      KEY_A,
      paths.redeem,
      kidA,
      forgedVerifierBody,
    );
    const forgedVerifierRes = await call(paths.redeem, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-oa-kid": kidA,
        "x-oa-sig": forgedVerifierSig,
      },
      body: forgedVerifierBody,
    });
    expect(forgedVerifierRes.status).toBe(401);
    expect(await forgedVerifierRes.json()).toEqual({ error: "bad_flow" });

    // Platform principal id rejected on redeem.
    await putInstall("i00000signup", "https://signup.hosted.test", KEY_A);
    const platRedeem = await brokerConnectorRedeemRequest(
      { url: BROKER, installId: "i00000signup", signingKey: KEY_A },
      preset,
      { code: "code-1", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    expect((await broker.fetch(platRedeem as never, baseEnv())).status).toBe(
      401,
    );

    // Unconfigured machine redeem still returns 503.
    const unconfRedeem = await brokerConnectorRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      preset,
      { code: "code-1", verifier: VERIFIER, nonce: NONCE, bstate },
    );
    expect(
      (
        await broker.fetch(
          unconfRedeem as never,
          baseEnv({
            [spec.clientIdVar]: undefined,
            [spec.clientSecretVar]: undefined,
          }),
        )
      ).status,
    ).toBe(503);

    // Stale timestamp -> 401 stale.
    const stale = await brokerConnectorRedeemRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      preset,
      { code: "code-1", verifier: VERIFIER, nonce: NONCE, bstate },
      Date.now() - 120_000,
    );
    const staleRes = await broker.fetch(stale as never, baseEnv());
    expect(staleRes.status).toBe(401);
    expect(await staleRes.json()).toEqual({ error: "stale" });
  });

  it("refresh verifies assertion and exchanges refresh_token with broker secret", async () => {
    const req = await brokerConnectorRefreshRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      preset,
      { refreshToken: "rt-old" },
    );
    const res = await broker.fetch(req as never, baseEnv());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      access_token: "tok-123",
      token_type: "bearer",
      expires_in: 3600,
      refresh_token: "ref-123",
      scope: "read",
    });
    expect(tokenRequests[0].url).toBe(spec.tokenUrl);
    expect(tokenRequests[0].body.get("grant_type")).toBe("refresh_token");
    expect(tokenRequests[0].body.get("refresh_token")).toBe("rt-old");
    expect(tokenRequests[0].body.get("client_id")).toBe(expectedClientId);
    expect(tokenRequests[0].body.get("client_secret")).toBe(
      expectedClientSecret,
    );

    // Replay refresh signature against other preset -> 401.
    const kid = await keyId(await publicFromPkcs8(KEY_A));
    const body = JSON.stringify({
      install: "inst-a",
      refresh_token: "rt-old",
      ts: Date.now(),
    });
    const sig = await signRequest(KEY_A, paths.refresh, kid, body);
    expect(
      (
        await call(connectorBrokerPaths(otherPreset).refresh, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-oa-kid": kid,
            "x-oa-sig": sig,
          },
          body,
        })
      ).status,
    ).toBe(401);

    // Platform principal id rejected on refresh.
    await putInstall("i00000signup", "https://signup.hosted.test", KEY_A);
    const platRefresh = await brokerConnectorRefreshRequest(
      { url: BROKER, installId: "i00000signup", signingKey: KEY_A },
      preset,
      { refreshToken: "rt-old" },
    );
    expect((await broker.fetch(platRefresh as never, baseEnv())).status).toBe(
      401,
    );

    // GATE_ROUTES allows redeem, refresh, and status through BrokerGate.
    expect(GATE_ROUTES.auth).toContain(paths.redeem);
    expect(GATE_ROUTES.auth).toContain(paths.refresh);
    expect(GATE_ROUTES.auth).toContain(paths.status);
    const gateId = "i00000000001";
    await putInstall(gateId, "https://g.hosted.test", KEY_A);
    const gatedRefresh = await brokerConnectorRefreshRequest(
      { url: BROKER, installId: gateId, signingKey: KEY_A },
      preset,
      { refreshToken: "rt-old" },
    );
    const gateRes = await passGate(
      gatedRefresh,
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
    expect(gateRes.status).toBe(200);
    expect(gateRes.headers.get("x-oa-gate")).toBeNull();

    // Google-style refresh omitting refresh_token succeeds cleanly without inventing one.
    tokenHandler = () =>
      Response.json({
        access_token: "tok-refreshed",
        token_type: "Bearer",
        expires_in: 3599,
        scope: spec.scopes,
      });
    const noRtReq = await brokerConnectorRefreshRequest(
      { url: BROKER, installId: "inst-a", signingKey: KEY_A },
      preset,
      { refreshToken: "rt-keep" },
    );
    const noRtRes = await broker.fetch(noRtReq as never, baseEnv());
    expect(noRtRes.status).toBe(200);
    expect(await noRtRes.json()).toEqual({
      access_token: "tok-refreshed",
      token_type: "Bearer",
      expires_in: 3599,
      scope: spec.scopes,
    });

    // #6219: Upstream network failure, 429, 5xx, and non-revocation errors must
    // stay retryable (503 / 429 upstream_unavailable), never 400 invalid_grant.
    const sendRefresh = async () => {
      const r = await brokerConnectorRefreshRequest(
        { url: BROKER, installId: "inst-a", signingKey: KEY_A },
        preset,
        { refreshToken: "rt-old" },
      );
      return broker.fetch(r as never, baseEnv());
    };

    tokenHandler = () => {
      throw new TypeError("network down");
    };
    const netRes = await sendRefresh();
    expect(netRes.status).toBe(503);
    expect(await netRes.json()).toEqual({ error: "upstream_unavailable" });

    tokenHandler = () =>
      Response.json({ error: "rate_limit_exceeded" }, { status: 429 });
    const rlRes = await sendRefresh();
    expect(rlRes.status).toBe(429);
    expect(await rlRes.json()).toEqual({ error: "upstream_unavailable" });

    tokenHandler = () => new Response("Service Unavailable", { status: 503 });
    const s503Res = await sendRefresh();
    expect(s503Res.status).toBe(503);
    expect(await s503Res.json()).toEqual({ error: "upstream_unavailable" });

    tokenHandler = () =>
      Response.json({ error: "temporarily_unavailable" }, { status: 400 });
    const nonRevoke400 = await sendRefresh();
    expect(nonRevoke400.status).toBe(503);
    expect(await nonRevoke400.json()).toEqual({
      error: "upstream_unavailable",
    });

    // RFC 6749 §5.2 unauthorized_client is a client grant-type configuration
    // error, NOT user token revocation -> must stay retryable 503.
    tokenHandler = () =>
      Response.json({ error: "unauthorized_client" }, { status: 400 });
    const unauthClient400 = await sendRefresh();
    expect(unauthClient400.status).toBe(503);
    expect(await unauthClient400.json()).toEqual({
      error: "upstream_unavailable",
    });

    tokenHandler = () =>
      new Response("<html>Bad Request</html>", { status: 400 });
    const html400 = await sendRefresh();
    expect(html400.status).toBe(503);
    expect(await html400.json()).toEqual({ error: "upstream_unavailable" });

    tokenHandler = () => Response.json({ ok: true });
    const noTokRes = await sendRefresh();
    expect(noTokRes.status).toBe(502);
    expect(await noTokRes.json()).toEqual({ error: "upstream_unavailable" });

    // Slack-style 200 { ok: false, error: ... } explicit revocation -> 400 invalid_grant.
    for (const code of [
      "invalid_refresh_token",
      "token_revoked",
      "account_inactive",
    ] as const) {
      tokenHandler = () => Response.json({ ok: false, error: code });
      const slackRev = await sendRefresh();
      expect(slackRev.status, code).toBe(400);
      expect(await slackRev.json()).toEqual({ error: "invalid_grant" });
    }
    // Slack-style 200 { ok: false, error: "service_unavailable" } -> retryable 502.
    tokenHandler = () =>
      Response.json({ ok: false, error: "service_unavailable" });
    const slackTransient = await sendRefresh();
    expect(slackTransient.status).toBe(502);
    expect(await slackTransient.json()).toEqual({
      error: "upstream_unavailable",
    });

    // Explicit provider revocation codes on 400 / 401 map to 400 invalid_grant.
    for (const code of [
      "invalid_grant",
      "invalid_token",
      "access_denied",
      "invalid_rapt",
    ] as const) {
      tokenHandler = () => Response.json({ error: code }, { status: 400 });
      const revRes = await sendRefresh();
      expect(revRes.status, code).toBe(400);
      expect(await revRes.json()).toEqual({ error: "invalid_grant" });
    }
    tokenHandler = () =>
      Response.json({ error: "invalid_grant" }, { status: 401 });
    const rev401 = await sendRefresh();
    expect(rev401.status).toBe(400);
    expect(await rev401.json()).toEqual({ error: "invalid_grant" });
  });
});

it("fails closed for all three Google Workspace presets when GOOGLE_MCP credentials are partially configured", async () => {
  for (const preset of ["google-drive", "gmail", "google-calendar"] as const) {
    const paths = connectorBrokerPaths(preset);
    for (const partial of [
      baseEnv({ GOOGLE_MCP_CLIENT_SECRET: undefined }),
      baseEnv({ GOOGLE_MCP_CLIENT_ID: undefined }),
    ]) {
      const res = await call(
        `${paths.authorize}?install=inst-a&state=s1&nonce=n1&code_challenge=${CHALLENGE}`,
        undefined,
        partial,
      );
      expect(res.status).toBe(302);
      const loc = new URL(res.headers.get("location") ?? "");
      expect(loc.searchParams.get("error")).toBe("not_configured");
    }
  }
});

it("returns 404 for DCR presets on broker connector routes", async () => {
  expect(
    (
      await call(
        `/connectors/linear/authorize?install=inst-a&state=s&nonce=n&code_challenge=${CHALLENGE}`,
      )
    ).status,
  ).toBe(404);
});
