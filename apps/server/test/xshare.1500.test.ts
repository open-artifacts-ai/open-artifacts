import { env } from "cloudflare:workers";
import { keyId, publicFromPkcs8 } from "@oa/auth-core";
import {
  NOTES_PATH,
  parseSharing,
  type ShareNote,
  sharingNonce,
  signSharing,
} from "@oa/auth-core/sharing";
import { MeSchema, newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import { withRetries } from "../src/db/retry.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import {
  maintenanceBudget,
  maintenanceUnit,
  withMaintenanceBudget,
} from "../src/services/maintenance-budget.js";
import { deleteShare, listShares, putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { receiveNote } from "../src/services/xshare-in.js";
import { drainSharing } from "../src/services/xshare-out.js";
import { receiveSharing } from "../src/services/xshare-receiver.js";
import { seconds } from "../src/services/xshare-transport.js";
import { b64urlEncode, sha256Hex } from "../src/util/crypto.js";
import {
  createTrackedExecutionContext,
  drainPendingWaitUntil,
  login,
} from "./helpers.js";

const homeUrl = "https://signup.open-artifacts-staging.app/sharing";
const origin = "https://bob.example.net";
const issuer = "https://alice.example.com";
const app = createApp();

async function fixture() {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const key = b64urlEncode(
    new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)),
  );
  const x = await publicFromPkcs8(key);
  const e: Env = {
    ...(env as unknown as Env),
    APP_HOST: "bob.example.net",
    CONTENT_HOST: "content.example.net",
    HOSTED: "1",
    ENVIRONMENT: "production",
    BROKER_SIGNING_KEY: key,
    FLAG_OVERRIDES: "sharing.cross_instance=true",
  };
  const email = `${newId().toLowerCase()}@example.net`;
  const { userId } = await login(email);
  await e.DB.prepare("update users set last_seen_at=1 where id=?")
    .bind(userId)
    .run();
  const cookie = `${sessionCookieName(e)}=${await signSession(e, userId, Date.now(), { provider: "access", epoch: 0, authAt: Date.now() })}`;
  let home = true;
  const requests: string[] = [];
  const notes: ShareNote[] = [];
  const props: Record<string, unknown> = {
    SHARING_HOME_URL: homeUrl,
    SHARING: {
      fetch: async (req: Request) => {
        const path = new URL(req.url).pathname;
        if (path === "/xshare/v1/home") {
          const { grants } = await req.json<{ grants: { email: string }[] }>();
          return Response.json({
            eligible: grants.map((g) => home && g.email === email),
          });
        }
        if (path === "/xshare/v1/confirm-home") {
          expect((await req.json<{ email: string }>()).email).toBe(email);
          return new Response(null, { status: 204 });
        }
        const p = parseSharing(await req.text());
        if (p?.type === "ShareNote") {
          notes.push(p);
          return new Response(null, { status: 202 });
        }
        if (p?.type !== "OnBehalfOf" || p.subject !== email || p.aud !== issuer)
          throw new Error("unexpected request");
        requests.push(p.op);
        return new Response(null, { status: p.op === "accept" ? 204 : 404 });
      },
    },
  };
  const note: ShareNote = {
    type: "ShareNote",
    v: 1,
    iss: issuer,
    aud: email,
    iat: seconds(),
    kid: await keyId(x),
    nonce: sharingNonce(),
    sender: "alice@example.com",
    grant: newId(),
    artifact: newId(),
    rev: 1,
    role: "editor",
    event: "grant",
    title: "<script>unsafe</script>",
  };
  const deliver = (n: ShareNote, verified = true) =>
    withBrokerProps({ props }, () => receiveNote(e, n, verified));
  const me = async () => {
    const response = await app.fetch(
      new Request(origin + R.me, { headers: { cookie } }),
      e,
      createTrackedExecutionContext(props),
    );
    await drainPendingWaitUntil();
    expect(response.status).toBe(200);
    return MeSchema.parse(await response.json()).instance;
  };
  const api = async (
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await app.fetch(
      new Request(`${origin}/api/v1/xshare/${path}`, {
        method,
        headers: {
          cookie,
          origin,
          "x-oa-request": "1",
          "content-type": "application/json",
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      e,
      createTrackedExecutionContext(props),
    );
    await drainPendingWaitUntil();
    return response;
  };
  const items = async () => {
    const response = await api("inbox");
    expect(response.status).toBe(200);
    return (
      await response.json<{
        items: {
          id: string;
          state: string;
          sender: string | null;
          network: boolean;
          title: string;
        }[];
      }>()
    ).items;
  };
  return {
    props,
    notes,
    cookie,
    e,
    x,
    key,
    userId,
    note,
    requests,
    deliver,
    api,
    me,
    items,
    move: () => {
      home = false;
    },
  };
}

describe("#1500 hosted tenant", () => {
  it("requires a live home capability in addition to the sharing relay (#4680)", async () => {
    const { api, props, me, items, e } = await fixture();
    const confirm = async () =>
      (
        await api("home/confirm", "POST", {
          installId: "i123456789ab",
          generation: 1,
        })
      ).status;
    for (const url of [
      undefined,
      true,
      "https://signup.open-artifacts.app.evil.test/sharing",
      "javascript:alert(1)",
    ]) {
      props.SHARING_HOME_URL = url;
      expect((await me()).sharingHomeUrl).toBeUndefined();
      expect(await confirm()).toBe(404);
    }
    expect(await items()).toEqual([]);
    props.SHARING_HOME_URL = homeUrl;
    expect((await me()).sharingHomeUrl).toBe(homeUrl);
    expect(await confirm()).toBe(204);
    const relay = props.SHARING;
    delete props.SHARING;
    expect((await me()).sharingHomeUrl).toBeUndefined();
    expect(await confirm()).toBe(404);
    props.SHARING = relay;
    e.FLAG_OVERRIDES = "sharing.cross_instance=false";
    expect((await me()).sharingHomeUrl).toBeUndefined();
    expect(await confirm()).toBe(404);
    e.FLAG_OVERRIDES = "sharing.cross_instance=true";
    e.HOSTED = "0";
    expect((await me()).sharingHomeUrl).toBeUndefined();
    expect(await confirm()).toBe(404);
  });
  it("hides disabled routes even from sessions and rejects cross-origin mutations", async () => {
    const { e, api, note, deliver, items } = await fixture();
    e.FLAG_OVERRIDES = "sharing.cross_instance=false";
    await deliver(note);
    for (const [method, path] of [
      ["GET", "inbox"],
      ["POST", "inbox/id/open"],
      ["PUT", "inbox/id/network"],
      ["DELETE", "network/id"],
    ] as const) {
      expect((await api(path, method)).status).toBe(404);
    }
    e.FLAG_OVERRIDES = "sharing.cross_instance=true";
    expect(await items()).toEqual([]);
    expect(
      (
        await api(
          "home/confirm",
          "POST",
          { installId: "i123456789ab", generation: 1 },
          { origin: issuer },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await api("home/confirm", "POST", {
          installId: "i123456789ab",
          generation: 1,
        })
      ).status,
    ).toBe(204);
    expect(
      (await api("inbox", "GET", undefined, { authorization: "Bearer bogus" }))
        .ok,
    ).toBe(false);
    e.HOSTED = "0";
    expect((await api("inbox")).status).toBe(404);
  });
  it("requires a fresh binding-only proof on the exact bytes and rejects a raced replay", async () => {
    const { props, e, note, key, x, items } = await fixture();
    const body = await signSharing(note, key);
    const proof = {
      source: issuer,
      destination: origin,
      x,
      digest: await sha256Hex(body),
      expires: seconds() + 30,
      home: true,
    };
    const post = async (p: unknown) =>
      withBrokerProps({ props: { ...props, SHARING_PROOF: p } }, () => {
        const ctx = createTrackedExecutionContext();
        return receiveSharing(
          new Request(origin + NOTES_PATH, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-proof": JSON.stringify(proof),
            },
            body,
          }),
          e,
          ctx,
        );
      });
    for (const bad of [
      undefined,
      { ...proof, source: origin },
      { ...proof, digest: "0".repeat(64) },
      { ...proof, expires: seconds() - 1 },
    ]) {
      expect((await post(bad)).status).toBe(404);
    }
    expect(await items()).toEqual([]);
    const responses = await Promise.all([post(proof), post(proof)]);
    expect(responses.map((r) => r.status).sort()).toEqual([202, 404]);
    await drainPendingWaitUntil();
    expect(await items()).toMatchObject([
      { state: "pending", title: note.title },
    ]);
  });
  it("does not contact the sender before acceptance, scopes trust and network, and checks current home", async () => {
    const { note, deliver, items, api, move, requests } = await fixture();
    await deliver(note);
    const [first] = await items();
    if (!first) throw new Error("missing invite");
    const path = `inbox/${first.id}`;
    expect((await api(`${path}/open`, "POST")).status).toBe(404);
    expect((await api(`${path}/network`, "PUT", { allow: true })).status).toBe(
      404,
    );
    expect(requests).toEqual([]);
    expect((await api(`${path}/accept`, "POST")).status).toBe(204);
    expect((await api(`${path}/network`, "PUT", { allow: true })).status).toBe(
      204,
    );
    await deliver({ ...note, grant: newId() });
    expect(requests).toEqual(["accept", "accept"]);
    expect(await items()).toMatchObject([
      { state: "accepted", network: true },
      { state: "accepted", network: true },
    ]);
    expect((await api(`network/${first.id}`, "DELETE")).status).toBe(204);
    expect(await items()).toMatchObject([
      { network: false },
      { network: false },
    ]);
    move();
    expect(await items()).toEqual([]);
    expect((await api(`${path}/open`, "POST")).status).toBe(404);
    expect(requests).toEqual(["accept", "accept"]);
  });
  it("keeps a revoked grant terminal and honors hide and block across repeated deliveries", async () => {
    const { note, deliver, items, api, requests } = await fixture();
    await deliver(note, false);
    const [first] = await items();
    expect(first?.sender).toBeNull();
    await deliver({ ...note, event: "revoke", role: null, title: "", rev: 2 });
    await deliver({ ...note, rev: 3 });
    expect(await items()).toMatchObject([
      { id: first?.id, state: "revoked", title: "", sender: null },
    ]);
    expect((await api(`inbox/${first?.id}/hide`, "POST")).status).toBe(204);
    expect(await items()).toEqual([]);
    await deliver({ ...note, grant: newId() });
    const [next] = await items();
    expect((await api(`inbox/${next?.id}/block`, "POST")).status).toBe(204);
    await deliver({ ...note, grant: newId() });
    expect(await items()).toEqual([]);
    expect(requests).toEqual([]);
  });
});

it("keeps local members and old guest grants local and queues a stable, revisioned external grant", async () => {
  const { props, e, userId, notes } = await fixture();
  const local = `${newId().toLowerCase()}@example.net`;
  await login(local);
  const member = await getUser(e, userId);
  if (!member) throw new Error("Missing test user");
  const { id } = await publish(
    e,
    member,
    { title: "Shared", format: "markdown", content: "test" } as never,
    null,
    undefined,
    "create",
  );
  const old = "old@example.org";
  const recipient = "new@example.org";
  await putShare(e, member, id, { email: old, role: "viewer" });
  await withBrokerProps({ props }, async () => {
    await putShare(e, member, id, { email: local, role: "viewer" });
    await putShare(e, member, id, { email: old, role: "editor" });
    expect(notes).toEqual([]);
    await putShare(e, member, id, { email: recipient, role: "commenter" });
    await putShare(e, member, id, { email: recipient, role: "commenter" });
    expect(notes).toMatchObject([
      { rev: 1, role: "commenter", aud: recipient },
    ]);
    const grant = notes[0]?.grant;
    const states = async () =>
      Object.fromEntries(
        (await listShares(e, member, id)).map((s) => [s.email, s.delivery]),
      );
    expect(await states()).toEqual({
      [local]: undefined,
      [old]: undefined,
      [recipient]: { state: "sent" },
    });
    await e.DB.prepare(
      "update xshare_out set since_s=since_s-86400 where artifact=?",
    )
      .bind(id)
      .run();
    expect((await states())[recipient]).toEqual({ state: "waiting" });
    await putShare(e, member, id, { email: recipient, role: "viewer" });
    await deleteShare(e, member, id, recipient);
    expect(notes.slice(1)).toMatchObject([
      { rev: 2, grant, role: "viewer" },
      { rev: 3, grant, event: "revoke", title: "", role: null },
    ]);
    await putShare(e, member, id, { email: recipient, role: "editor" });
    expect(notes[3]?.grant).toBeDefined();
    expect(notes[3]?.grant).not.toBe(grant);
  });
});

it("isolates grants by signed-in member and immediately enforces owner shutoff", async () => {
  const { deliver, note, items, api, e, requests } = await fixture();
  const other = await fixture();
  await deliver(note);
  const [row] = await items();
  if (!row) throw new Error("Missing grant");
  expect(
    (
      await api(`inbox/${row.id}/accept`, "POST", undefined, {
        cookie: other.cookie,
      })
    ).status,
  ).toBe(404);
  await e.DB.prepare(
    "update settings set value='false' where key='outside_sharing'",
  ).run();
  expect((await api("inbox")).status).toBe(404);
  expect(requests).toEqual([]);
});

it("drains only four real sharing rows in a fixed original-capability frame", async () => {
  const f = await fixture();
  await f.e.DB.prepare(
    "insert into settings(key,value) values ('outside_sharing','true') on conflict(key) do update set value='true'",
  ).run();
  const grants = Array.from({ length: 5 }, () => newId());
  for (const grant of grants)
    await f.e.DB.prepare(
      "insert into xshare_out(grant_id,artifact,recipient,sender,rev,event,since_s,next_s) values (?,?,?,?,1,'revoke',0,-9999999999)",
    )
      .bind(grant, newId(), "recipient@example.net", "sender@example.net")
      .run();
  const budget = maintenanceBudget(f.e.DB, 47);
  const e = withRetries({ ...f.e, DB: budget.DB });
  await withBrokerProps({ props: f.props }, () =>
    withMaintenanceBudget(budget, () =>
      maintenanceUnit(e, 40, (owned) => drainSharing(owned, 4)),
    ),
  );
  const sent = f.notes.filter((n) => grants.includes(n.grant));
  expect(sent).toHaveLength(4);
  const remaining = await f.e.DB.prepare(
    "select count(*) n from xshare_out where grant_id in (select value from json_each(?)) and next_s=-9999999999",
  )
    .bind(JSON.stringify(grants))
    .first<number>("n");
  expect(remaining).toBe(1);
  expect(budget.census.statements).toBeLessThanOrEqual(40);
  expect(budget.census.rejected).toBe(0);
  expect(budget.held).toBe(0);
});
