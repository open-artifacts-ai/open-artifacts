// Agent identity cards: approval facts on the grant, usage per grant and
// token (last use at most once a minute, client version, versions published)
// and owner labels (PATCH).
import { env } from "cloudflare:workers";
import {
  newId,
  type OAuthClient,
  OAuthClientSchema,
  OnboardingSchema,
  R,
  type Token,
  TokenSchema,
} from "@oa/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import {
  clientVersionOf,
  redirectInfo,
  resetTouchMemo,
  touchGrant,
  uaFamily,
} from "../src/services/agent-usage.js";
import { removeMember, SYSTEM_ACTOR } from "../src/services/members.js";
import { api, errOf, login } from "./helpers.js";
import {
  APP,
  callWorker,
  close,
  connect,
  nextIp,
  tool,
} from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

const CHROME_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const SAFARI_IOS =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

describe("redirectInfo: from the redirect URI only", () => {
  it.each([
    ["http://localhost:3333/cb", { redirectKind: "computer" }],
    ["http://127.0.0.1:8080/cb", { redirectKind: "computer" }],
    ["http://[::1]:9000/cb", { redirectKind: "computer" }],
    ["https://localhost/cb", { redirectKind: "computer" }],
    ["http://127.9.8.7/cb", { redirectKind: "computer" }],
    // Only loopback proves a local program: custom schemes and *.localhost
    // names give neither field.
    ["http://app.localhost/cb", {}],
    ["com.example.app:/cb", {}],
    ["myapp://cb", {}],
    ["cursor://anysphere.cursor-mcp/oauth", {}],
    // Unparseable: neither field (a hosted host would be shown as verified).
    ["not a uri", {}],
    ["", {}],
    ["https://", {}],
    [
      "https://Claude.AI/api/mcp/auth_callback",
      { redirectKind: "hosted", redirectHost: "claude.ai" },
    ],
  ])("%s", (uri, want) => {
    expect(redirectInfo(uri)).toEqual(want);
  });
});

describe("uaFamily: coarse families only", () => {
  it.each([
    [CHROME_MAC, { browser: "chrome", os: "macos" }],
    [SAFARI_IOS, { browser: "safari", os: "ios" }],
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
      { browser: "edge", os: "windows" },
    ],
    [
      "Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0",
      { browser: "firefox", os: "linux" },
    ],
    [
      "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
      { browser: "chrome", os: "android" },
    ],
    [
      "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
      { browser: "chrome", os: "chromeos" },
    ],
    [
      "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/114.0.0.0",
      { browser: "other", os: "windows" },
    ],
    ["curl/8.7.1", { browser: "other", os: "other" }],
    [null, { browser: "other", os: "other" }],
  ])("%s", (ua, want) => {
    expect(uaFamily(ua)).toEqual(want);
  });
});

// ------------------------------------------------------------------ OAuth

const b64url = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** Register (with `meta`) → consent approve (as `ua`) → token. */
async function grant(
  email: string,
  opts: {
    redirect?: string;
    meta?: Record<string, unknown>;
    ua?: string;
    member?: { cookie: string; userId: string };
  } = {},
) {
  const redirect = opts.redirect ?? "http://localhost:3333/cb";
  const member = opts.member ?? (await login(email));
  const reg = await callWorker(
    new Request(`${APP}/oauth/register`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": nextIp(),
      },
      body: JSON.stringify({
        client_name: "Card Agent",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        ...opts.meta,
      }),
    }),
  );
  expect(reg.status).toBe(201);
  const { client_id: clientId } = (await reg.json()) as { client_id: string };
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  const ua = opts.ua ?? CHROME_MAC;
  const page = await callWorker(
    new Request(
      `${APP}/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirect,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "s",
        resource: `${APP}/mcp`,
      })}`,
      { headers: { cookie: member.cookie, "user-agent": ua } },
    ),
  );
  expect(page.status).toBe(200);
  const html = await page.text();
  const field = (n: string) =>
    new RegExp(`name="${n}" value="([^"]*)"`).exec(html)?.[1] ?? "";
  const cookies = page.headers.getSetCookie().map((c) => c.split(";")[0] ?? "");
  const body = new URLSearchParams({
    csrf: field("csrf"),
    request: field("request"),
    decision: "approve",
  }).toString();
  const r = await callWorker(
    new Request(`${APP}/oauth/authorize`, {
      method: "POST",
      headers: {
        cookie: [member.cookie, ...cookies].join("; "),
        "content-type": "application/x-www-form-urlencoded",
        "content-length": String(body.length),
        "user-agent": ua,
        "cf-connecting-ip": "203.0.113.9",
      },
      body,
    }),
  );
  expect(r.status).toBe(302);
  const code = new URL(r.headers.get("location") ?? "").searchParams.get(
    "code",
  );
  const t = await callWorker(
    new Request(`${APP}/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": nextIp(),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code ?? "",
        redirect_uri: redirect,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${APP}/mcp`,
      }).toString(),
    }),
  );
  expect(t.status).toBe(200);
  const { access_token } = (await t.json()) as { access_token: string };
  const [card] = await clients(member.cookie);
  return { member, accessToken: access_token, card: card as OAuthClient };
}

const clients = async (cookie: string) =>
  (await (await api(app, R.oauthClients, cookie)).json()) as OAuthClient[];

const usageRow = (grantId: string) =>
  env.DB.prepare(
    "select last_used_at as at, client_version as v, versions_published as n from agent_grants where grant_id = ?",
  )
    .bind(grantId)
    .first<{ at: number | null; v: string | null; n: number }>();

describe("approval facts on the grant", () => {
  it("a loopback redirect is a computer, with the approving browser family", async () => {
    const { card } = await grant(`card-loop-${tag}@x.com`);
    expect(OAuthClientSchema.parse(card)).toEqual({
      grantId: card.grantId,
      clientName: "Card Agent",
      createdAt: card.createdAt,
      redirectKind: "computer",
      approvedFrom: { browser: "chrome", os: "macos" },
      versionsPublished: 0,
      resource: "/mcp",
    });
  });

  it("an https client_uri never makes a loopback redirect hosted", async () => {
    const { card } = await grant(`card-meta-${tag}@x.com`, {
      meta: {
        client_uri: "https://evil.example",
        logo_uri: "https://evil.example/logo.png",
      },
      ua: SAFARI_IOS,
    });
    expect(card.redirectKind).toBe("computer");
    expect(card).not.toHaveProperty("redirectHost");
    expect(card.approvedFrom).toEqual({ browser: "safari", os: "ios" });
  });

  it("an https redirect is hosted, with its host", async () => {
    const { card } = await grant(`card-https-${tag}@x.com`, {
      redirect: "https://Agent.Example.com/oauth/cb",
    });
    expect(card.redirectKind).toBe("hosted");
    expect(card.redirectHost).toBe("agent.example.com");
  });

  it("no raw User-Agent or IP lands in the grant record", async () => {
    const { member } = await grant(`card-raw-${tag}@x.com`);
    const keys = await env.OAUTH_KV.list({ prefix: `grant:${member.userId}:` });
    expect(keys.keys).toHaveLength(1);
    const raw = await env.OAUTH_KV.get(keys.keys[0]?.name ?? "");
    expect(raw).not.toContain("Mozilla");
    expect(raw).not.toContain("203.0.113.9");
  });

  it("a grant from before identity cards lists without the new fields", async () => {
    const { member, card } = await grant(`card-old-${tag}@x.com`);
    const key = `grant:${member.userId}:${card.grantId}`;
    const rec = JSON.parse((await env.OAUTH_KV.get(key)) ?? "{}");
    rec.metadata = { clientName: "Old Agent" };
    await env.OAUTH_KV.put(key, JSON.stringify(rec));
    const [old] = await clients(member.cookie);
    expect(old).toEqual({
      grantId: card.grantId,
      clientName: "Old Agent",
      createdAt: card.createdAt,
      resource: "/mcp",
    });
  });
});

describe("grant usage", () => {
  beforeEach(() => resetTouchMemo());

  it.each([false, true])(
    "counts a direct Artifacts handshake even in the probe's minute (#5090, modern=%s)",
    async (modern) => {
      const { member, accessToken, card } = await grant(
        `connect-${modern}-${tag}@x.com`,
      );
      const connected = async () =>
        OnboardingSchema.parse(
          await (await api(app, R.onboarding, member.cookie)).json(),
        ).agentConnected;
      const named = await api(app, R.oauthClient(card.grantId), member.cookie, {
        method: "PATCH",
        body: { label: "Codex" },
      });
      expect(named.status).toBe(200);
      expect(await connected()).toBe(false);
      const probe = await connect(accessToken, {
        modern,
        clientInfo: { name: "open-artifacts-desktop-probe", version: "1" },
      });
      await close(probe);
      expect((await usageRow(card.grantId))?.at).toBeGreaterThan(0);
      expect(await connected()).toBe(false);
      const client = await connect(accessToken, {
        modern,
        clientInfo: { name: "OpenCode", version: "2" },
      });
      await close(client);
      expect(await connected()).toBe(true);
      expect((await usageRow(card.grantId))?.v).toBe("2");
    },
  );

  it("MCP requests record last use and clientInfo.version", async () => {
    const { member, accessToken, card } = await grant(`card-use-${tag}@x.com`);
    expect(await usageRow(card.grantId)).toBeNull();
    const c = await connect(accessToken, {
      clientInfo: { name: "x", version: "2.1.0" },
    });
    await c.listTools();
    await c.close();
    const row = await usageRow(card.grantId);
    expect(row?.v).toBe("2.1.0");
    expect(row?.at).toBeGreaterThan(Date.now() - 60_000);
    const [listed] = await clients(member.cookie);
    expect(listed?.clientVersion).toBe("2.1.0");
    expect(listed?.lastUsedAt).toBe(new Date(row?.at ?? 0).toISOString());
  });

  it("last use is written at most once a minute; a new version waits for it", async () => {
    const { member, card } = await grant(`card-min-${tag}@x.com`);
    const t0 = Date.now();
    const write = async (at: number, v: string | null) => {
      const before = await usageRow(card.grantId);
      resetTouchMemo();
      await touchGrant(env, card.grantId, member.userId, v, at);
      return { before, after: await usageRow(card.grantId) };
    };
    await write(t0, "1.0.0");
    expect((await usageRow(card.grantId))?.at).toBe(t0);
    // Within the minute: the conditional upsert changes nothing.
    expect((await write(t0 + 30_000, "1.0.0")).after?.at).toBe(t0);
    expect((await write(t0 + 30_000, null)).after).toMatchObject({
      at: t0,
      v: "1.0.0",
    });
    // A minute on: written.
    expect((await write(t0 + 60_000, null)).after).toMatchObject({
      at: t0 + 60_000,
      v: "1.0.0",
    });
    // A version change within the minute: not written yet.
    expect((await write(t0 + 70_000, "1.1.0")).after).toMatchObject({
      at: t0 + 60_000,
      v: "1.0.0",
    });
    // It lands with the next minute's write.
    expect((await write(t0 + 120_000, "1.1.0")).after).toMatchObject({
      at: t0 + 120_000,
      v: "1.1.0",
    });
  });

  it("alternating versions within a minute write at most once; the latest lands next minute", async () => {
    const { member, card } = await grant(`card-alt-${tag}@x.com`);
    resetTouchMemo();
    const t0 = Date.now();
    let written = 0;
    let writes = 0;
    for (let i = 0; i < 10; i++) {
      const n = await touchGrant(
        env,
        card.grantId,
        member.userId,
        i % 2 ? "2.0.0" : "1.0.0",
        t0 + i * 1000,
      );
      written += n;
      if (n > 0) writes++;
    }
    expect(writes).toBe(1);
    // Memo cleared too (another isolate): the SQL alone holds the minute.
    for (let i = 0; i < 4; i++) {
      resetTouchMemo();
      expect(
        await touchGrant(
          env,
          card.grantId,
          member.userId,
          i % 2 ? "1.0.0" : "2.0.0",
          t0 + 20_000 + i * 1000,
        ),
      ).toBe(0);
    }
    expect(written).toBeGreaterThan(0);
    // Same isolate: the last version seen (2.0.0) goes with the next write.
    resetTouchMemo();
    await touchGrant(env, card.grantId, member.userId, "1.0.0", t0 + 9000);
    await touchGrant(env, card.grantId, member.userId, "2.0.0", t0 + 9500);
    await touchGrant(env, card.grantId, member.userId, null, t0 + 70_000);
    expect(await usageRow(card.grantId)).toMatchObject({
      at: t0 + 70_000,
      v: "2.0.0",
    });
  });

  it("a clientInfo.version with a bidi override is stored and listed without it", async () => {
    const { member, accessToken, card } = await grant(`card-bidi-${tag}@x.com`);
    const c = await connect(accessToken, {
      clientInfo: { name: "x", version: "1.0\u202e.9\u2066" },
    });
    await c.listTools();
    await c.close();
    expect((await usageRow(card.grantId))?.v).toBe("1.0.9");
    // Even a row written before the strip is cleaned at the list boundary.
    await env.DB.prepare(
      "update agent_grants set client_version = ? where grant_id = ?",
    )
      .bind("2.0\u202e", card.grantId)
      .run();
    expect((await clients(member.cookie))[0]?.clientVersion).toBe("2.0");
    expect(clientVersionOf("\u202e\u200b")).toBeNull();
  });

  it("listing deletes usage rows of grants no longer in KV", async () => {
    const { member, card } = await grant(`card-orphan-${tag}@x.com`);
    await touchGrant(env, card.grantId, member.userId, "1", Date.now());
    await env.DB.prepare(
      "insert into agent_grants (grant_id, user_id, label) values (?, ?, 'gone')",
    )
      .bind(`orphan-${tag}`, member.userId)
      .run();
    const other = await login(`card-orphan2-${tag}@x.com`);
    await env.DB.prepare(
      "insert into agent_grants (grant_id, user_id, label) values (?, ?, 'theirs')",
    )
      .bind(`other-${tag}`, other.userId)
      .run();
    expect(await clients(member.cookie)).toHaveLength(1);
    expect(await usageRow(`orphan-${tag}`)).toBeNull();
    expect(await usageRow(card.grantId)).not.toBeNull();
    expect(await usageRow(`other-${tag}`)).not.toBeNull();
  });

  it("the per-isolate memo skips D1 within the minute", async () => {
    const { member, card } = await grant(`card-memo-${tag}@x.com`);
    const t0 = Date.now();
    let runs = 0;
    const DB = new Proxy(env.DB, {
      get(t, p) {
        const v = Reflect.get(t, p);
        if (p === "prepare")
          return (sql: string) => {
            runs++;
            return t.prepare(sql);
          };
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const e = { ...(env as object), DB } as typeof env;
    await touchGrant(e, card.grantId, member.userId, "1", t0);
    const first = runs;
    expect(first).toBe(1);
    for (let i = 1; i <= 5; i++)
      await touchGrant(e, card.grantId, member.userId, "1", t0 + i * 1000);
    await touchGrant(e, card.grantId, member.userId, null, t0 + 6000);
    expect(runs).toBe(first);
  });

  it("someone else's grant id never moves another user's row", async () => {
    const { member, card } = await grant(`card-iso-${tag}@x.com`);
    const t0 = Date.now();
    await touchGrant(env, card.grantId, member.userId, "1", t0);
    resetTouchMemo();
    await touchGrant(env, card.grantId, "someone-else", "9", t0 + 120_000);
    expect(await usageRow(card.grantId)).toMatchObject({ at: t0, v: "1" });
  });
});

// ------------------------------------------------------- versionsPublished

const viaOf = (id: string, v: number) =>
  env.DB.prepare(
    "select agent_via as via from versions where artifact_id = ? and version = ?",
  )
    .bind(id, v)
    .first<{ via: string | null }>();

describe("versions published", () => {
  it("counts publishes and restores through the grant, and attributes each version", async () => {
    const { member, accessToken, card } = await grant(`card-pub-${tag}@x.com`);
    const c = await connect(accessToken);
    const pub = (
      await tool(c, "publish_artifact", {
        title: "p",
        format: "markdown",
        content: "# 1",
      })
    ).structuredContent as { id: string };
    await tool(c, "publish_artifact", {
      id: pub.id,
      format: "markdown",
      content: "# 2",
    });
    await tool(c, "restore_version", { id: pub.id, version: 1 });
    await c.close();
    expect(await viaOf(pub.id, 1)).toEqual({ via: `g:${card.grantId}` });
    expect(await viaOf(pub.id, 3)).toEqual({ via: `g:${card.grantId}` });
    expect((await usageRow(card.grantId))?.n).toBe(3);
    const [listed] = await clients(member.cookie);
    expect(listed?.versionsPublished).toBe(3);
  });

  it("a failed publish through the grant counts nothing", async () => {
    const { accessToken, card } = await grant(`card-fail-${tag}@x.com`);
    const c = await connect(accessToken);
    const r = await tool(c, "publish_artifact", {
      id: "nonexistent00000",
      format: "markdown",
      content: "# x",
    });
    expect(r.isError).toBe(true);
    await c.close();
    expect((await usageRow(card.grantId))?.n ?? 0).toBe(0);
  });

  it("counts publishes with a token, over REST and MCP; a session counts nothing", async () => {
    const u = await login(`card-pat-${tag}@x.com`);
    const { id: tokenId, token } = await createPat(env, u.userId, "ci");
    const r = await api(app, R.artifacts, token, {
      method: "POST",
      body: { title: "t", format: "markdown", content: "# t" },
    });
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as { id: string };
    expect(await viaOf(id, 1)).toEqual({ via: `t:${tokenId}` });
    const c = await connect(token);
    await tool(c, "publish_artifact", {
      id,
      format: "markdown",
      content: "# t2",
    });
    await c.close();
    await api(app, R.versions(id), u.cookie, {
      method: "POST",
      body: { format: "markdown", content: "# t3" },
    });
    expect(await viaOf(id, 3)).toEqual({ via: null });
    const list = (await (await api(app, R.tokens, u.cookie)).json()) as Token[];
    expect(TokenSchema.parse(list[0])).toMatchObject({
      id: tokenId,
      versionsPublished: 2,
    });
  });
});

// ------------------------------------------------------------------ labels

describe("PATCH labels", () => {
  it("grant: owner sets a cleaned label, null clears it, others get 404", async () => {
    const { member, card } = await grant(`card-lbl-${tag}@x.com`);
    const patch = (cookie: string, body: unknown, id = card.grantId) =>
      api(app, R.oauthClient(id), cookie, { method: "PATCH", body });
    const set = await patch(member.cookie, {
      label: " \u202eWork\u200b laptop ",
    });
    expect(set.status).toBe(200);
    expect(OAuthClientSchema.parse(await set.json()).label).toBe("Work laptop");
    expect((await clients(member.cookie))[0]?.label).toBe("Work laptop");
    const other = await login(`card-lbl2-${tag}@x.com`);
    expect((await patch(other.cookie, { label: "mine" })).status).toBe(404);
    expect((await patch(member.cookie, { label: "x" }, "nope")).status).toBe(
      404,
    );
    expect((await clients(member.cookie))[0]?.label).toBe("Work laptop");
    const cleared = await patch(member.cookie, { label: null });
    expect(await cleared.json()).not.toHaveProperty("label");
    expect((await clients(member.cookie))[0]).not.toHaveProperty("label");
    for (const bad of [
      { label: "x".repeat(61) },
      { label: "\u2066" },
      {},
      { label: "a", clientName: "spoof" },
    ]) {
      const r = await patch(member.cookie, bad);
      expect(r.status).toBe(400);
      expect((await errOf(r)).code).toBe("bad_request");
    }
  });

  it("grant: revoking drops its usage row", async () => {
    const { member, card } = await grant(`card-rv-${tag}@x.com`);
    await api(app, R.oauthClient(card.grantId), member.cookie, {
      method: "PATCH",
      body: { label: "l" },
    });
    expect(await usageRow(card.grantId)).not.toBeNull();
    const d = await api(app, R.oauthClient(card.grantId), member.cookie, {
      method: "DELETE",
    });
    expect(d.status).toBe(204);
    expect(await usageRow(card.grantId)).toBeNull();
  });

  it("token: owner renames 1-80 characters; others, revoked and null are refused", async () => {
    const u = await login(`card-tl-${tag}@x.com`);
    const { id } = await createPat(env, u.userId, "old");
    const patch = (cookie: string, body: unknown) =>
      api(app, R.token(id), cookie, { method: "PATCH", body });
    const ok = await patch(u.cookie, { label: ` ${"y".repeat(80)}\u0007 ` });
    expect(ok.status).toBe(200);
    expect(TokenSchema.parse(await ok.json())).toMatchObject({
      id,
      label: "y".repeat(80),
      versionsPublished: 0,
    });
    expect((await patch(u.cookie, { label: "y".repeat(81) })).status).toBe(400);
    expect((await patch(u.cookie, { label: null })).status).toBe(400);
    const other = await login(`card-tl2-${tag}@x.com`);
    expect((await patch(other.cookie, { label: "z" })).status).toBe(404);
    await api(app, R.token(id), u.cookie, { method: "DELETE" });
    expect((await patch(u.cookie, { label: "z" })).status).toBe(404);
  });

  it("grant & token: githubReads defaults off and toggles only via browser session", async () => {
    const { member, card } = await grant(`card-gh-${tag}@x.com`);
    expect(card.githubReads).toBeUndefined();

    const pat = await createPat(env, member.userId, "pat-gh");
    // PAT bearer cannot enable githubReads on an OAuth grant or on itself
    const patOnGrant = await api(app, R.oauthClient(card.grantId), pat.token, {
      method: "PATCH",
      body: { githubReads: true },
    });
    expect(patOnGrant.status).toBe(403);

    // Member browser session enables on OAuth grant without clearing label
    await api(app, R.oauthClient(card.grantId), member.cookie, {
      method: "PATCH",
      body: { label: "My Agent" },
    });
    const enabled = await api(app, R.oauthClient(card.grantId), member.cookie, {
      method: "PATCH",
      body: { githubReads: true },
    });
    expect(enabled.status).toBe(200);
    expect(OAuthClientSchema.parse(await enabled.json())).toMatchObject({
      grantId: card.grantId,
      label: "My Agent",
      githubReads: true,
    });
    expect((await clients(member.cookie))[0]?.githubReads).toBe(true);

    const disabled = await api(
      app,
      R.oauthClient(card.grantId),
      member.cookie,
      { method: "PATCH", body: { githubReads: false } },
    );
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).not.toHaveProperty("githubReads");
  });
});

describe("member removal", () => {
  it("soft removal (parity 1) keeps the grant usage row; the user row it references stays", async () => {
    const { member, card } = await grant(`card-rm-${tag}@x.com`);
    await api(app, R.oauthClient(card.grantId), member.cookie, {
      method: "PATCH",
      body: { label: "doomed" },
    });
    expect(await usageRow(card.grantId)).not.toBeNull();
    await login(`card-rm-owner-${tag}@x.com`, "owner");
    await removeMember(env, member.userId, SYSTEM_ACTOR);
    expect(await usageRow(card.grantId)).not.toBeNull();
    expect(
      await env.DB.prepare("select status from users where id = ?")
        .bind(member.userId)
        .first(),
    ).toEqual({ status: "removed" });
  });
});

describe("capped callers", () => {
  const codeCookie = async (userId: string) =>
    `${sessionCookieName(env)}=${await signSession(env, userId, Date.now(), { provider: "code", epoch: 0 })}`;

  it("can't rename a grant or a token (404), but can still revoke both", async () => {
    const { member, card } = await grant(`card-cap-${tag}@x.com`);
    const { id: tokenId } = await createPat(env, member.userId, "cap");
    const capped = await codeCookie(member.userId);
    const g = await api(app, R.oauthClient(card.grantId), capped, {
      method: "PATCH",
      body: { label: "x" },
    });
    expect(g.status).toBe(404);
    const t = await api(app, R.token(tokenId), capped, {
      method: "PATCH",
      body: { label: "x" },
    });
    expect(t.status).toBe(404);
    expect(await usageRow(card.grantId)).toBeNull();
    const tok = await env.DB.prepare("select label from tokens where id = ?")
      .bind(tokenId)
      .first<{ label: string }>();
    expect(tok?.label).toBe("cap");
    expect(
      (
        await api(app, R.oauthClient(card.grantId), capped, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect(
      (await api(app, R.token(tokenId), capped, { method: "DELETE" })).status,
    ).toBe(204);
  });
});

// Review item 40: the list, label and revoke routes saw only the first 100
// grants (KV order), and a grant fresh enough to miss KV's listing lost its
// usage row to the prune.
describe("many grants, and KV list lag", () => {
  /** A grant record as the provider stores it (KV `grant:<user>:<id>`). */
  const putGrant = (userId: string, id: string) =>
    env.OAUTH_KV.put(
      `grant:${userId}:${id}`,
      JSON.stringify({
        id,
        clientId: `client-${id}`,
        userId,
        scope: [],
        metadata: { clientName: `Agent ${id}` },
        encryptedProps: "",
        createdAt: Math.floor(Date.now() / 1000),
      }),
    );

  it("lists every grant, and labels and revokes one past the first 100", async () => {
    const member = await login(`card-many-${tag}@x.com`);
    const ids = Array.from(
      { length: 105 },
      (_, i) => `m${String(i).padStart(3, "0")}${tag}`,
    );
    await Promise.all(ids.map((id) => putGrant(member.userId, id)));
    const listed = await clients(member.cookie);
    expect(listed.map((c) => c.grantId).sort()).toEqual(ids);
    const last = ids[104] as string;
    const p = await api(app, R.oauthClient(last), member.cookie, {
      method: "PATCH",
      body: { label: "far" },
    });
    expect(p.status).toBe(200);
    expect(OAuthClientSchema.parse(await p.json())).toMatchObject({
      grantId: last,
      label: "far",
    });
    const d = await api(app, R.oauthClient(last), member.cookie, {
      method: "DELETE",
    });
    expect(d.status).toBe(204);
    expect(await env.OAUTH_KV.get(`grant:${member.userId}:${last}`)).toBeNull();
    expect(await clients(member.cookie)).toHaveLength(104);
  });

  it("someone else's grant id is 404 on PATCH and DELETE", async () => {
    const a = await login(`card-own-a-${tag}@x.com`);
    const b = await login(`card-own-b-${tag}@x.com`);
    const id = `own${tag}`;
    await putGrant(a.userId, id);
    for (const method of ["PATCH", "DELETE"] as const)
      expect(
        (
          await api(app, R.oauthClient(id), b.cookie, {
            method,
            ...(method === "PATCH" ? { body: { label: "x" } } : {}),
          })
        ).status,
      ).toBe(404);
    expect(await env.OAUTH_KV.get(`grant:${a.userId}:${id}`)).not.toBeNull();
  });

  it("the prune keeps a recently used row the listing can't see yet", async () => {
    const { member } = await grant(`card-lag-${tag}@x.com`);
    const ins = (id: string, at: number) =>
      env.DB.prepare(
        "insert into agent_grants (grant_id, user_id, last_used_at) values (?, ?, ?)",
      )
        .bind(id, member.userId, at)
        .run();
    await ins(`fresh-${tag}`, Date.now());
    await ins(`stale-${tag}`, Date.now() - 2 * 3600_000);
    await clients(member.cookie);
    expect(await usageRow(`fresh-${tag}`)).not.toBeNull();
    expect(await usageRow(`stale-${tag}`)).toBeNull();
  });
});
