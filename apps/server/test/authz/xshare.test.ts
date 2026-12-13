// #1500. Both installs execute the actual Worker with separate D1, signing
// keys, session cookies and content hosts. Only the private platform gate is
// simulated here. Keep revocation delivery paused to prove live denial.
import { env } from "cloudflare:workers";
import { publicFromPkcs8 } from "@oa/auth-core";
import {
  NOTES_PATH,
  type OnBehalfOf,
  parseSharing,
  REQUESTS_PATH,
  sharingNonce,
  signSharing,
  verifySharing,
} from "@oa/auth-core/sharing";
import { newId, R } from "@oa/shared";
import { expect, it, vi } from "vitest";
import { sessionCookieName, signSession } from "../../src/auth/session.js";
import type { Env } from "../../src/env.js";
import * as flags from "../../src/flags/index.js";
import worker from "../../src/index.js";
import { publish } from "../../src/services/artifacts.js";
import { getUser } from "../../src/services/users.js";
import { b64urlEncode, sha256HexBytes } from "../../src/util/crypto.js";
import { fetchAndWait } from "../helpers.js";
import { installA, seedSubjectAtA } from "./foreign.ts";

async function tenant(base: Env, name: string) {
  const key = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const pkcs8 = b64urlEncode(
    new Uint8Array(await crypto.subtle.exportKey("pkcs8", key.privateKey)),
  );
  const email = `${name}@example.com`;
  const user = { id: newId(), email, epoch: 1 };
  const e: Env = {
    ...base,
    APP_HOST: `${name}.example.com`,
    CONTENT_HOST: `${name}.example.net`,
    ENVIRONMENT: "production",
    OWNER_EMAIL: email,
    HOSTED: "1",
    PLAN: "paid",
    BROKER_SIGNING_KEY: pkcs8,
    FLAG_OVERRIDES: "sharing.cross_instance=true",
  };
  await seedSubjectAtA(e, user);
  await e.DB.prepare("UPDATE users SET last_seen_at=? WHERE id=?")
    .bind(Date.now(), user.id)
    .run();
  const cookie = `${sessionCookieName(e)}=${await signSession(e, user.id, Date.now(), { provider: "access", epoch: 1 })}`;
  return {
    env: e,
    origin: `https://${e.APP_HOST}`,
    user,
    cookie,
    x: await publicFromPkcs8(pkcs8),
  };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

it("shows only the invitation until accept and refuses the very next open and file after removal", async () => {
  const alice = await tenant(await installA(env), "alice");
  const bob = await tenant(env, "bob");
  const owner = await getUser(alice.env, alice.user.id);
  if (!owner) throw new Error("owner missing");
  const page = await publish(
    alice.env,
    owner,
    {
      title: "Budget",
      format: "html",
      content:
        '<h1>Balance 42</h1><img src="https://tracking.example.org/pixel"><script>steal()</script>',
    } as never,
    null,
    undefined,
    "create",
  );
  const seen = new Set<string>();
  const ops: string[] = [];
  let withheld = false;
  const files: OnBehalfOf[] = [];

  const props = (from: Tenant) => ({
    SHARING: {
      async fetch(req: Request): Promise<Response> {
        const path = new URL(req.url).pathname;
        if (path === "/xshare/v1/home") {
          const { grants } = await req.json<{ grants: { email: string }[] }>();
          return Response.json({
            eligible: grants.map(
              (g) => from === bob && g.email === bob.user.email,
            ),
          });
        }
        const to = from === alice ? bob : alice;
        const body = new Uint8Array(await req.arrayBuffer());
        const now = Math.floor(Date.now() / 1000);
        const p = parseSharing(body);
        if (!p) throw new Error("invalid envelope");
        const verified = await verifySharing(body, {
          path,
          issuer: from.origin,
          audience: path === NOTES_PATH ? to.user.email : to.origin,
          now,
          vouch: {
            key: async () => from.x,
            home: async (_, email) => email === from.user.email,
          },
          claim: async (iss, n) => {
            const k = iss + n;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          },
        });
        if (!verified?.verifiedHome) throw new Error("unverified");
        if (p.type === "OnBehalfOf" && p.op === "file") files.push(p);
        ops.push(p.type === "ShareNote" ? p.event : p.op);
        if (p.type === "ShareNote" && p.event === "revoke" && withheld)
          return new Response(null, { status: 202 });
        return fetchAndWait(
          worker as never,
          new Request(to.origin + path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          }),
          to.env,
          {
            ...props(to),
            SHARING_PROOF: {
              source: from.origin,
              destination: to.origin,
              x: from.x,
              digest: await sha256HexBytes(body),
              expires: now + 60,
              home: true,
            },
          },
        );
      },
    },
  });
  const api = (t: Tenant, path: string, method = "GET", body?: unknown) =>
    fetchAndWait(
      worker as never,
      new Request(t.origin + path, {
        method,
        headers: {
          cookie: t.cookie,
          origin: t.origin,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      t.env,
      props(t),
    );
  const inbox = "/api/v1/xshare/inbox";
  const getItems = async () => {
    const r = await api(bob, inbox);
    expect(r.status).toBe(200);
    return (await r.json<{ items: { id: string; state: string }[] }>()).items;
  };
  const grant = await api(alice, R.shares(page.id), "PUT", {
    email: bob.user.email,
    role: "editor",
  });
  expect(grant.status).toBe(200);
  const delivery = async () =>
    (
      await (
        await api(alice, R.shares(page.id))
      ).json<{ delivery: unknown }[]>()
    )[0].delivery;
  expect(await delivery()).toEqual({ state: "sent" });
  const items = await getItems();
  expect(items).toMatchObject([
    { title: "Budget", state: "pending", role: "editor", network: false },
  ]);
  const root = `${inbox}/${items[0].id}`;
  expect((await api(bob, `${root}/open`, "POST")).status).toBe(404);
  expect(ops).toEqual(["grant"]);
  expect((await api(bob, `${root}/accept`, "POST")).status).toBe(204);
  expect(await delivery()).toEqual({ state: "accepted", origin: bob.origin });
  const open = () => api(bob, `${root}/open`, "POST");
  const opened = await open();
  expect(opened.status).toBe(200);
  const { url } = await opened.json<{ url: string }>();
  expect(new URL(url).origin).toBe(`https://${bob.env.CONTENT_HOST}`);
  const frame = (viewer = bob) =>
    fetchAndWait(
      worker as never,
      new Request(url, { headers: { "sec-fetch-dest": "iframe" } }),
      viewer.env,
      props(viewer),
    );
  // A role- or domain-targeted rollout must evaluate the real viewer on
  // both reads. A synthetic guest would make a valid ticket unusable.
  const calls = vi.spyOn(flags, "runtimeFlags");
  const rendered = await frame();
  const checks = calls.mock.calls.filter(
    ([e]) => e.APP_HOST === bob.env.APP_HOST,
  );
  calls.mockRestore();
  expect(checks.length).toBeGreaterThanOrEqual(2);
  for (const [, member, ctx] of checks) {
    expect(member).toMatchObject({
      id: bob.user.id,
      email: bob.user.email,
      role: expect.stringMatching(/^(owner|admin|member)$/),
    });
    expect(ctx?.waitUntil).toBeTypeOf("function");
  }
  expect(rendered.status).toBe(200);
  expect(rendered.headers.get("content-security-policy")).toContain(
    "default-src 'none'",
  );
  const html = await rendered.text();
  expect(html).toContain("Balance 42");
  expect(html).not.toMatch(/tracking\.example|steal\(/);
  expect(ops).toContain("file");
  expect(
    await bob.env.DB.prepare("select id from artifacts where id=?")
      .bind(page.id)
      .first(),
  ).toBeNull();
  expect(
    await alice.env.DB.prepare("select id from users where email=?")
      .bind(bob.user.email)
      .first(),
  ).toBeNull();
  const disabled = {
    ...bob,
    env: { ...bob.env, FLAG_OVERRIDES: "sharing.cross_instance=false" },
  };
  expect((await api(disabled, inbox)).status).toBe(404);
  expect((await api(disabled, `${root}/open`, "POST")).status).toBe(404);
  const before = ops.length;
  expect((await frame(disabled)).status).toBe(404);
  expect(ops).toHaveLength(before);
  withheld = true;
  expect(
    (await api(alice, R.share(page.id, bob.user.email), "DELETE")).status,
  ).toBe(204);
  expect((await getItems())[0]?.state).toBe("accepted");
  expect((await frame()).status).toBe(404);
  expect((await open()).status).toBe(404);
  // A fresh signature and nonce exclude replay rejection as the reason
  // that a direct request for the previously visible file fails.
  const signingKey = bob.env.BROKER_SIGNING_KEY;
  if (!signingKey) throw new Error("Missing test key");
  const body = await signSharing(
    { ...files[0], nonce: sharingNonce(), iat: Math.floor(Date.now() / 1000) },
    signingKey,
  );
  const retry = await props(bob).SHARING.fetch(
    new Request(`https://sharing.oa.internal${REQUESTS_PATH}`, {
      method: "POST",
      body,
    }),
  );
  expect(retry.status).toBe(404);
});
