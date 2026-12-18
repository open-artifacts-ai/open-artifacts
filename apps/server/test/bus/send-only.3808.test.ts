import { describe, expect, it } from "vitest";
import { createPat } from "../../src/auth/pat.js";
import { RL_KEYS } from "../../src/bus/routes.js";
import { MAX_SEND_KEYS } from "../../src/bus/send-only.js";
import { clearSuspended, markSuspended } from "../../src/services/suspend.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { limiter, oauthToken } from "../mcp-helpers.js";
import {
  e,
  fence,
  framesSeen,
  member,
  up,
  waitFor,
  workerFetch,
} from "./helpers.js";
import {
  ALERT,
  enabled,
  issue,
  KEY_PATH,
  manage,
  receiver,
  SCOPE,
  send,
} from "./send-only.js";

describe("#3808 send-only Worker routes", () => {
  it("isolates the digest, rotates atomically and revokes only the caller's key", async () => {
    const { who, mach, d } = await receiver();
    const first = await issue(who);
    const digest = await sha256Hex(first);
    const row = await e.DB.prepare(
      "select * from bus_send_keys where user_id = ?",
    )
      .bind(who.userId)
      .first();
    expect(row).toMatchObject({
      token_hash: digest,
      name: "release-watch",
      machine_id: mach.id,
      agent_name: SCOPE.agent,
      namespace: SCOPE.namespace,
    });
    expect(JSON.stringify(row)).not.toContain(first);
    for (const table of ["tokens", "bus_machines", "stream_keys"]) {
      expect(
        await e.DB.prepare(`select id from ${table} where token_hash = ?`)
          .bind(digest)
          .first(),
      ).toBeNull();
    }
    const second = await issue(who);
    expect(second).not.toBe(first);
    expect((await send(first)).status).toBe(401);
    expect((await manage(await member("owner"), "DELETE")).status).toBe(204);
    expect((await send(second)).status).toBe(202);
    expect((await waitFor(d, "deliver")).to_ref).toBe("manager-ref");
    for (let i = 0; i < 2; i++)
      expect((await manage(who, "DELETE")).status).toBe(204);
    expect((await send(second)).status).toBe(401);
    await fence(d);
    expect(framesSeen(d).filter((f) => f.type === "deliver")).toHaveLength(1);
  });

  it("requires a CSRF-protected interactive session and never accepts other credentials for sending", async () => {
    const { who, mach } = await receiver();
    const pat = await createPat(e, who.userId, "CI setup");
    const read = await createPat(e, who.userId, "Read", "read");
    const oauth = await oauthToken("oauth-bus-send@example.com");
    const key = await issue(who);
    for (const method of ["PUT", "DELETE"] as const) {
      expect(
        (await manage(who, method, { headers: { "x-oa-request": "" } })).status,
      ).toBe(403);
      expect(
        (await manage(who, method, { headers: { cookie: "" } })).status,
      ).toBe(401);
      for (const token of [
        mach.token,
        pat.token,
        read.token,
        oauth.accessToken,
        key,
      ]) {
        const res = await manage(who, method, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect([401, 403, 404]).toContain(res.status);
      }
    }
    expect((await manage(await member("guest"), "PUT")).status).toBe(404);
    for (const token of [
      "",
      mach.token,
      pat.token,
      read.token,
      oauth.accessToken,
      "oa_send_invalid",
      key.slice(0, -1),
      `${key}x`,
      await sha256Hex(key),
      `oa_send_${"x".repeat(43)}`,
    ]) {
      expect(
        (await send(token, ALERT, undefined, { cookie: who.cookie })).status,
      ).toBe(401);
    }
    expect((await send(key)).status).toBe(202);
  });

  it("requires a live exact name and namespace and does not let rotation change recipients", async () => {
    const { who, d } = await receiver();
    const token = await issue(who);
    d.send(up("alt", "alternate-ref", "Other", SCOPE.namespace));
    await waitFor(d, "agent_ok");
    for (const body of [
      { ...SCOPE, agent: "Other" },
      { ...SCOPE, agent: "manager" },
      { ...SCOPE, namespace: "another-project" },
    ])
      expect((await manage(who, "PUT", { body })).status).toBe(409);
    expect((await manage(await member(), "PUT")).status).toBe(409);
    for (const body of [
      { ...SCOPE, agent: "open-artifacts" },
      { ...SCOPE, namespace: "*" },
      { ...SCOPE, scope: "read" },
      { ...SCOPE, userId: who.userId },
      { agent: "Manager" },
      { ...SCOPE, agent: ["Manager", "Other"] },
    ])
      expect((await manage(who, "PUT", { body })).status).toBe(400);
    for (const name of [
      "bad%20name",
      "a%40b.com",
      "oa_send_key",
      "z".repeat(24),
    ])
      expect(
        (await manage(who, "PUT", { path: `/api/v1/bus/send-keys/${name}` }))
          .status,
      ).toBe(400);
    expect((await send(token)).status).toBe(202);
    expect((await waitFor(d, "deliver")).to_ref).toBe("manager-ref");
  });

  it("accepts only a bounded single-line message, with no target overrides, framing or routing metadata", async () => {
    const { who, d } = await receiver();
    const token = await issue(who);
    for (const field of [
      "agent",
      "to",
      "to_name",
      "to_namespace",
      "namespace",
      "to_id",
      "from",
      "from_name",
      "userId",
      "machineId",
      "meta",
      "type",
      "notice",
      "roleId",
      "method",
    ]) {
      expect(
        (await send(token, { ...ALERT, [field]: "Other" })).status,
        field,
      ).toBe(400);
    }
    for (const message of [
      null,
      1,
      [],
      {},
      "",
      "  ",
      "a\nb",
      "a\u0000",
      "\u202eabc",
      "\ud800",
      "a".repeat(1025),
      "é".repeat(513),
    ]) {
      expect((await send(token, { message })).status).toBe(400);
    }
    expect((await send(token, { message: "x".repeat(5000) })).status).toBe(413);
    expect(
      (await send(token, ALERT, undefined, {}, "/bus/send?to=Other")).status,
    ).toBe(400);
    expect(
      (await send(token, ALERT, undefined, { upgrade: "websocket" })).status,
    ).toBe(400);
    expect((await send(token, { message: "é".repeat(512) })).status).toBe(202);
    const frame = await waitFor(d, "deliver");
    expect(frame.body).toContain("é".repeat(512));
    await fence(d);
    expect(framesSeen(d).filter((f) => f.type === "deliver")).toHaveLength(1);
  });

  it("defaults off and fails closed when disabled, unbound, suspended or presented on a different host", async () => {
    const { who, d, hub } = await receiver();
    const token = await issue(who);
    for (const env of [
      e,
      enabled({ FLAG_OVERRIDES: "bus.send_only=false" }),
      enabled({ BUS_HUB: undefined }),
      enabled({ HOSTED: "1", FEATURES: "" }),
    ]) {
      expect((await manage(who, "PUT", { env })).status).toBe(404);
      expect((await manage(who, "DELETE", { env })).status).toBe(404);
      expect((await send(token, ALERT, env)).status).toBe(404);
    }
    const hosted = enabled({ HOSTED: "1", FEATURES: "bus" });
    await markSuspended(e);
    try {
      expect((await send(token, ALERT, hosted)).status).toBe(503);
      expect(
        await hub.deliverAlert(await sha256Hex(token), ALERT.message),
      ).toBe("unauthorized");
    } finally {
      await clearSuspended(e);
    }
    const foreign = await workerFetch(
      new Request("https://stray.example/bus/send", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(ALERT),
      }),
      hosted,
    );
    expect(foreign.status).toBe(404);
    await fence(d);
    expect(framesSeen(d).some((f) => f.type === "deliver")).toBe(false);
  });

  it.each([
    "update users set session_epoch = session_epoch + 1 where id = ?",
    "update users set restricted_manual = 1 where id = ?",
    "update users set restricted_sync = 1 where id = ?",
    "update users set role = 'guest' where id = ?",
    "update users set status = 'suspended' where id = ?",
    "update bus_machines set revoked_at = 1 where user_id = ?",
  ])("cuts off a live key without reconnecting after %s", async (change) => {
    const { who, hub, d } = await receiver();
    const token = await issue(who);
    await e.DB.prepare(change).bind(who.userId).run();
    expect((await send(token)).status).toBe(401);
    expect(await hub.deliverAlert(await sha256Hex(token), ALERT.message)).toBe(
      "unauthorized",
    );
    await fence(d);
    expect(framesSeen(d).some((f) => f.type === "deliver")).toBe(false);
  });

  it("limits the IP before even an unknown digest and fails closed without production rate limiting", async () => {
    const { who } = await receiver();
    const token = await issue(who);
    const limit = limiter(1);
    const env = enabled({ RL_ANON: limit.RL_ANON });
    expect((await send("bad", ALERT, env)).status).toBe(401);
    const res = await send(token, ALERT, env);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect([...limit.counts.keys()]).toEqual([`${RL_KEYS.send}203.0.113.8`]);
    expect(
      (
        await send(
          token,
          ALERT,
          enabled({ ENVIRONMENT: "production", RL_ANON: undefined }),
        )
      ).status,
    ).toBe(503);
    expect(
      (
        await manage(who, "PUT", {
          env: enabled({ RL_ANON: limiter(0).RL_ANON }),
        })
      ).status,
    ).toBe(429);
    expect(
      (await send(token, ALERT, env, { "cf-connecting-ip": "203.0.113.9" }))
        .status,
    ).toBe(202);
  });

  it("bounds active names without locking out rotation or revocation at the cap", async () => {
    const { who } = await receiver();
    const token = await issue(who);
    for (let i = 1; i < MAX_SEND_KEYS; i++)
      expect((await manage(who, "PUT", { path: KEY_PATH + i })).status).toBe(
        200,
      );
    expect(
      (await manage(who, "PUT", { path: `${KEY_PATH}-extra` })).status,
    ).toBe(409);
    await issue(who);
    expect((await send(token)).status).toBe(401);
    expect((await manage(who, "DELETE")).status).toBe(204);
    expect(
      (await manage(who, "PUT", { path: `${KEY_PATH}-extra` })).status,
    ).toBe(200);
  });
});
