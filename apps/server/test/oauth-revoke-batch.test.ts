import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  listAllUserGrants,
  oauthApi,
  revokeAllGrants,
  revokeGrantBounds,
} from "../src/mcp/oauth-api.js";
import {
  drainRevokeOutbox,
  GUEST_LAPSE_REASON,
} from "../src/runtime/revoke-outbox.js";
import { login } from "./helpers.js";
import { oauthToken } from "./mcp-helpers.js";

const tag = newId().slice(0, 6).toLowerCase();

describe("OAuth grant revocation batch cap & revoke_outbox guest_lapse retention", () => {
  it("keeps an unproven legacy outbox pending while bounded grant cleanup completes", async () => {
    const email = `gl-batch-${tag}@x.com`;
    const member = await login(email);

    // Issue 5 real OAuth grants for this user.
    for (let i = 0; i < 5; i++) {
      await oauthToken(email, `Batch Agent ${i}`, member);
    }
    const before = await listAllUserGrants(env, member.userId);
    expect(before.items.length).toBe(5);

    // Enqueue a guest_lapse entry in revoke_outbox for this user.
    const outboxId = newId();
    await env.DB.prepare(
      "insert into revoke_outbox (id, kind, target_id, reason, created_at) values (?, 'user', ?, ?, ?)",
    )
      .bind(outboxId, member.userId, GUEST_LAPSE_REASON, Date.now())
      .run();

    const origMaxPages = revokeGrantBounds.maxPages;
    const origPageSize = revokeGrantBounds.pageSize;
    revokeGrantBounds.maxPages = 2;
    revokeGrantBounds.pageSize = 2;

    try {
      // The legacy outbox stays pending. Explicit canonical cleanup below
      // revokes at most 2 * 2 = 4 grants and retains its continuation.
      const d1 = await drainRevokeOutbox(env);
      expect(d1).toMatchObject({ closed: 0, failed: 0, remaining: true });
      // A manually inserted legacy row has no captured cutoff authority.
      // Bounded canonical cleanup is explicit; absence cannot ACK that row.
      expect(await revokeAllGrants(env, member.userId)).toEqual({
        complete: false,
      });

      const midGrants = await oauthApi(env).listUserGrants(member.userId, {
        limit: 100,
      });
      expect(midGrants.items.length).toBe(1);

      const stillPending = await env.DB.prepare(
        "select id, attempts from revoke_outbox where id = ?",
      )
        .bind(outboxId)
        .first<{ id: string; attempts: number }>();
      expect(stillPending).toEqual({ id: outboxId, attempts: 0 });

      // Explicit cleanup completes; an unproven outbox is still not ACKed.
      expect(await revokeAllGrants(env, member.userId)).toEqual({
        complete: true,
      });
      const d2 = await drainRevokeOutbox(env);
      expect(d2).toMatchObject({ closed: 0, failed: 0, remaining: true });

      const afterGrants = await oauthApi(env).listUserGrants(member.userId, {
        limit: 100,
      });
      expect(afterGrants.items.length).toBe(0);

      const cleared = await env.DB.prepare(
        "select id from revoke_outbox where id = ?",
      )
        .bind(outboxId)
        .first();
      expect(cleared).toEqual({ id: outboxId });
    } finally {
      revokeGrantBounds.maxPages = origMaxPages;
      revokeGrantBounds.pageSize = origPageSize;
    }
  });

  it("advances past an empty page with a cursor to revoke live grants on subsequent pages", async () => {
    const email = `gl-empty-ok-${tag}@x.com`;
    const member = await login(email);

    // Issue 3 real OAuth grants in OAUTH_KV.
    for (let i = 0; i < 3; i++) {
      await oauthToken(email, `EmptyPage Agent ${i}`, member);
    }
    const listed = await env.OAUTH_KV.list({
      prefix: `grant:${member.userId}:`,
    });
    expect(listed.keys.length).toBe(3);

    // Simulate the first 2 grant keys disappearing between list() and get(),
    // so page 1 returns items: [] WITH a non-empty cursor pointing to key 3.
    const vanished = new Set(listed.keys.slice(0, 2).map((k) => k.name));
    const liveKey = listed.keys[2]?.name;
    expect(liveKey).toBeTruthy();

    const wrappedKv = new Proxy(env.OAUTH_KV, {
      get(target, prop) {
        if (prop === "get") {
          return (key: string, ...rest: unknown[]) => {
            if (vanished.has(key)) return Promise.resolve(null);
            return (target.get as (...a: unknown[]) => unknown)(key, ...rest);
          };
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const kvEnv = {
      ...env,
      OAUTH_STORE: "kv",
      OAUTH_KV: wrappedKv,
    } as typeof env;

    const origMaxPages = revokeGrantBounds.maxPages;
    const origPageSize = revokeGrantBounds.pageSize;
    revokeGrantBounds.maxPages = 3;
    revokeGrantBounds.pageSize = 2;

    try {
      const res = await revokeAllGrants(kvEnv, member.userId);
      expect(res).toEqual({ complete: true });

      // The live grant on page 2 MUST have been revoked!
      expect(await env.OAUTH_KV.get(liveKey as string)).toBeNull();
    } finally {
      revokeGrantBounds.maxPages = origMaxPages;
      revokeGrantBounds.pageSize = origPageSize;
    }
  });

  it("returns complete: false and keeps guest_lapse pending when empty pages with cursors exhaust maxPages", async () => {
    const email = `gl-empty-cap-${tag}@x.com`;
    const member = await login(email);

    // Issue 5 real OAuth grants; hide the first 4 from get() so 2 pages of size 2
    // are both empty with a cursor still pointing at the 5th live grant.
    for (let i = 0; i < 5; i++) {
      await oauthToken(email, `EmptyCap Agent ${i}`, member);
    }
    const listed = await env.OAUTH_KV.list({
      prefix: `grant:${member.userId}:`,
    });
    expect(listed.keys.length).toBe(5);
    const vanished = new Set(listed.keys.slice(0, 4).map((k) => k.name));
    const liveKey = listed.keys[4]?.name;
    expect(liveKey).toBeTruthy();

    const wrappedKv = new Proxy(env.OAUTH_KV, {
      get(target, prop) {
        if (prop === "get") {
          return (key: string, ...rest: unknown[]) => {
            if (vanished.has(key)) return Promise.resolve(null);
            return (target.get as (...a: unknown[]) => unknown)(key, ...rest);
          };
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const kvEnv = {
      ...env,
      OAUTH_STORE: "kv",
      OAUTH_KV: wrappedKv,
    } as typeof env;

    const outboxId = newId();
    await env.DB.prepare(
      "insert into revoke_outbox (id, kind, target_id, reason, created_at) values (?, 'user', ?, ?, ?)",
    )
      .bind(outboxId, member.userId, GUEST_LAPSE_REASON, Date.now())
      .run();

    const origMaxPages = revokeGrantBounds.maxPages;
    const origPageSize = revokeGrantBounds.pageSize;
    revokeGrantBounds.maxPages = 2;
    revokeGrantBounds.pageSize = 2;

    try {
      // Drain #1 hits maxPages=2 on empty pages with cursor -> MUST stay pending!
      const d1 = await drainRevokeOutbox(kvEnv);
      expect(d1).toMatchObject({ closed: 0, failed: 0, remaining: true });
      expect(await revokeAllGrants(kvEnv, member.userId)).toEqual({
        complete: false,
      });

      const pending = await env.DB.prepare(
        "select id, attempts from revoke_outbox where id = ?",
      )
        .bind(outboxId)
        .first<{ id: string; attempts: number }>();
      expect(pending).toEqual({ id: outboxId, attempts: 0 });
      // Live 5th grant is still present until reached.
      expect(await env.OAUTH_KV.get(liveKey as string)).not.toBeNull();

      // The explicit bounded retry reaches page3; unproven outbox stays pending.
      revokeGrantBounds.maxPages = 4;
      expect(await revokeAllGrants(kvEnv, member.userId)).toEqual({
        complete: true,
      });
      const d2 = await drainRevokeOutbox(kvEnv);
      expect(d2).toMatchObject({ closed: 0, failed: 0, remaining: true });
      expect(await env.OAUTH_KV.get(liveKey as string)).toBeNull();
      const cleared = await env.DB.prepare(
        "select id from revoke_outbox where id = ?",
      )
        .bind(outboxId)
        .first();
      expect(cleared).toEqual({ id: outboxId });
    } finally {
      revokeGrantBounds.maxPages = origMaxPages;
      revokeGrantBounds.pageSize = origPageSize;
    }
  });
});
