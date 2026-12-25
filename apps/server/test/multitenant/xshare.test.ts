import { waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { publicFromPkcs8 } from "@oa/auth-core";
import { NOTES_PATH, parseSharing, REQUESTS_PATH } from "@oa/auth-core/sharing";
import {
  MeSchema,
  newId,
  PublishResultSchema,
  R,
  type Share,
} from "@oa/shared";
import { expect, it } from "vitest";
import { sessionCookieName, signSession } from "../../src/auth/session.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import shared from "../../src/multitenant/index.js";
import { b64urlEncode, sha256Hex } from "../../src/util/crypto.js";
import { createTrackedExecutionContext } from "../helpers.js";
import { tenant } from "./fixture.js";

const base = env as unknown as SharedEnv;
const signup = "https://signup.open-artifacts-staging.app/sharing";
const inbox = "/api/v1/xshare/inbox";
const confirm = "/api/v1/xshare/home/confirm";

async function workspace(installId: string) {
  const config = tenant(installId);
  const pair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const key = b64urlEncode(
    new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)),
  );
  config.vars.BROKER_SIGNING_KEY = key;
  config.vars.FLAG_OVERRIDES = "sharing.cross_instance=true";
  const e = withTenantEnv(base, config);
  const uid = newId();
  const email = e.OWNER_EMAIL;
  const origin = `https://${e.APP_HOST}`;
  const now = Date.now();
  await e.DB.prepare(
    "INSERT INTO users(id,email,name,role,created_at,last_seen_at) VALUES(?,?,?,'owner',?4,?4)",
  )
    .bind(uid, email, installId, now)
    .run();
  const cookie = `${sessionCookieName(e)}=${await signSession(e, uid, now, {
    provider: "access",
    epoch: 0,
    authAt: now,
  })}`;
  const props: Record<string, unknown> = { TENANT: config };
  async function send(req: Request, proof?: unknown) {
    const ctx = createTrackedExecutionContext({
      ...props,
      SHARING_PROOF: proof,
    });
    const response = await shared.fetch(
      req as Parameters<typeof shared.fetch>[0],
      base,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
  }
  const api = (path: string, method = "GET", data?: unknown) =>
    send(
      new Request(origin + path, {
        method,
        headers: {
          cookie,
          origin,
          "content-type": "application/json",
          "x-oa-request": "1",
        },
        body: JSON.stringify(data),
      }),
    );
  return { origin, email, props, send, api, x: await publicFromPkcs8(key) };
}

type Workspace = Awaited<ReturnType<typeof workspace>>;

// Only the platform is simulated. Forward the actual signed bytes, never
// the caller's session. Each tenant verifies the envelope in its own Worker.
async function relay(req: Request, from: Workspace, to: Workspace) {
  const body = await req.text();
  return to.send(
    new Request(to.origin + new URL(req.url).pathname, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
    {
      source: from.origin,
      destination: to.origin,
      x: from.x,
      home: true,
      digest: await sha256Hex(body),
      expires: Math.floor(Date.now() / 1000) + 60,
    },
  );
}

it("shares between two hosted workspaces, confirms a home move and revokes live access (#4680)", async () => {
  const a = await workspace("iaaaaaaaaaaa");
  const b = await workspace("ibbbbbbbbbbb");
  const confirmations: unknown[] = [];
  const reads: string[] = [];
  a.props.SHARING = {
    fetch: (req: Request) => {
      expect(new URL(req.url).pathname).toBe(NOTES_PATH);
      return relay(req, a, b);
    },
  };
  b.props.SHARING = {
    async fetch(req: Request) {
      const path = new URL(req.url).pathname;
      if (path === "/xshare/v1/home") {
        const { grants } = await req.json<{
          grants: { email: string; issuer: string }[];
        }>();
        return Response.json({
          eligible: grants.map(
            (g) => g.email === b.email && g.issuer === a.origin,
          ),
        });
      }
      if (path === "/xshare/v1/confirm-home") {
        confirmations.push(await req.json());
        return new Response(null, { status: 204 });
      }
      expect(path).toBe(REQUESTS_PATH);
      const payload = parseSharing(await req.clone().text());
      if (payload?.type !== "OnBehalfOf")
        throw new Error("Missing signed request");
      reads.push(payload.op);
      return relay(req, b, a);
    },
  };
  const title = "Project <img src=x>";
  const published = await a.api(R.artifacts, "POST", {
    title,
    format: "html",
    content: "<h1>Private draft</h1><script>alert(1)</script>",
  });
  expect(published.status).toBe(201);
  const { id } = PublishResultSchema.parse(await published.json());
  const shares = R.shares(id);
  const delivery = async () =>
    (await (await a.api(shares)).json<Share[]>())[0]?.delivery;
  expect(
    (await a.api(shares, "PUT", { email: b.email, role: "viewer" })).status,
  ).toBe(200);
  // The issuer must not learn which home received a pending grant.
  expect(await delivery()).toEqual({ state: "sent" });
  const items = async () =>
    (await (await b.api(inbox)).json<{ items: { id: string }[] }>()).items;
  const pending = await items();
  expect(pending).toMatchObject([
    { title, sender: a.email, state: "pending", network: false },
  ]);
  const row = `${inbox}/${pending[0]?.id}`;
  const open = () => b.api(`${row}/open`, "POST");
  expect((await open()).status).toBe(404);
  expect(reads).toEqual([]);
  expect((await b.api(`${row}/accept`, "POST")).status).toBe(204);
  expect(reads).toEqual(["accept"]);
  expect(await delivery()).toEqual({ state: "accepted", origin: b.origin });
  expect(await items()).toMatchObject([{ state: "accepted", network: false }]);
  const frame = (url: string) =>
    b.send(new Request(url, { headers: { "sec-fetch-dest": "iframe" } }));
  const ticket = async () => {
    const result = await open();
    expect(result.status).toBe(200);
    return (await result.json<{ url: string }>()).url;
  };
  const off = await ticket();
  const preview = await frame(off);
  expect(preview.status).toBe(200);
  expect(preview.headers.get("content-security-policy")).toContain(
    "connect-src 'none'",
  );
  const html = await preview.text();
  expect(reads).toContain("read");
  expect(reads).toContain("file");
  expect(html).toContain("<h1>Private draft</h1>");
  expect(html).not.toContain("<script");
  expect((await b.api(`${row}/network`, "PUT", { allow: true })).status).toBe(
    204,
  );
  expect(await items()).toMatchObject([{ network: true }]);
  expect((await frame(off)).status).toBe(404);
  const on = await ticket();
  expect((await frame(on)).status).toBe(200);
  expect(
    (await b.api(`/api/v1/xshare/network/${pending[0]?.id}`, "DELETE")).status,
  ).toBe(204);
  expect(await items()).toMatchObject([{ network: false }]);
  expect((await frame(on)).status).toBe(404);

  const home = async () =>
    MeSchema.parse(await (await b.api(R.me)).json()).instance.sharingHomeUrl;
  const move = {
    installId: "iccccccccccc",
    appHost: "third.example.com",
    generation: 1,
  };
  expect(await home()).toBeUndefined();
  b.props.SHARING_HOME_URL = signup;
  expect(await home()).toBe(signup);
  expect(confirmations).toEqual([]);
  expect((await b.api(confirm, "POST", move)).status).toBe(204);
  delete b.props.SHARING_HOME_URL;
  expect(await home()).toBeUndefined();
  expect((await b.api(confirm, "POST", move)).status).toBe(404);
  expect(confirmations).toEqual([{ ...move, email: b.email }]);

  const last = await ticket();
  expect((await a.api(R.share(id, b.email), "DELETE")).status).toBe(204);
  expect(await items()).toMatchObject([
    { state: "revoked", title: "Project <img src=x>" },
  ]);
  expect((await open()).status).toBe(404);
  expect((await frame(last)).status).toBe(404);
});
