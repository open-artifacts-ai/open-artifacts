// P3 Task 7b: UserPresence closes a revoked user's live sockets at once
// (the DO class alone is in presence.class.test.ts).
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type Member, newId, R, retryAfterFromClose } from "@oa/shared";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { mw } from "../src/auth/route-policy.js";
import { listAllUserGrants } from "../src/mcp/oauth-api.js";
import type { AppType } from "../src/routes/index.js";
import { mountRoutes } from "../src/routes/index.js";
import {
  ACTOR_HEADER,
  type ArtifactRuntime,
  AUTHZ_AT_HEADER,
  EVENTS_VERSION_HEADER,
  runtimeStub,
} from "../src/runtime/do.js";
import {
  retryBackoffMs,
  SKEW_MS,
  type UserPresence,
} from "../src/runtime/presence.js";
import { REVOKE_RETRIES, revokeUserLive } from "../src/runtime/revoke.js";
import { patch, publish } from "../src/services/artifacts.js";
import { patchMember, SYSTEM_ACTOR } from "../src/services/members.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, deferred, login } from "./helpers.js";
import { oauthToken } from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
type U = { cookie: string; userId: string; member: Member; email: string };
let owner: U;
let member: U;

async function mk(prefix: string, role: Member["role"]): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

const pub = async () =>
  (
    await publish(
      env,
      owner.member,
      {
        title: "presence",
        format: "html",
        content: "<p>x</p>",
        visibility: "team",
        capabilities: { db: true, viewer: true, storage: true },
      } as never,
      null,
      undefined,
      "create",
    )
  ).id;

type Sock = { ws: WebSocket; closed: Promise<number>; isOpen: () => boolean };
function wrap(ws: WebSocket): Sock {
  let open = true;
  const closed = new Promise<number>((res) =>
    ws.addEventListener("close", (e) => {
      open = false;
      res((e as CloseEvent).code);
    }),
  );
  ws.accept();
  return { ws, closed, isOpen: () => open };
}
async function viaRoute(path: string, u: U, a = app): Promise<Sock> {
  const r = await api(a, path, u.cookie, {
    headers: { upgrade: "websocket", "cf-connecting-ip": "198.51.100.9" },
  });
  if (!r.webSocket) throw new Error(`no websocket (${r.status})`);
  return wrap(r.webSocket);
}
const openSockets = async (u: U, id: string) => ({
  data: await viaRoute(R.dataSubscribe(id, "c"), u),
  events: await viaRoute(R.events(id), u),
});

/** A data socket straight to the artifact DO, authorized at `authzAt`. */
async function direct(id: string, userId: string, authzAt: number) {
  const r = await runtimeStub(env, id).fetch(
    "https://runtime.invalid/subscribe?collection=c",
    {
      headers: {
        Upgrade: "websocket",
        [ACTOR_HEADER]: `u:${userId}`,
        [AUTHZ_AT_HEADER]: String(authzAt),
      },
    },
  );
  if (!r.webSocket) throw new Error(`no websocket (${r.status})`);
  return wrap(r.webSocket);
}

const presence = (userId: string) => {
  const ns = env.USER_PRESENCE;
  if (!ns) throw new Error("USER_PRESENCE unbound");
  return ns.get(ns.idFromName(userId));
};
const inPresence = <T>(
  userId: string,
  cb: (p: UserPresence) => T | Promise<T>,
) =>
  runInDurableObject(
    presence(userId) as unknown as DurableObjectStub<UserPresence>,
    cb,
  );
/**
 * Sockets the artifact's runtime still holds open. A socket the runtime
 * closes is closed in its own state before any client hears of it, so this is
 * the state to read, not a wait for a close that may never come.
 */
const openSocketCount = (id: string) =>
  runInDurableObject(
    runtimeStub(env, id) as unknown as DurableObjectStub<ArtifactRuntime>,
    (_i, state) =>
      state.getWebSockets().filter((w) => w.readyState === WebSocket.OPEN)
        .length,
  );

beforeAll(async () => {
  owner = await mk("pr-owner", "member");
  member = await mk("pr-member", "member");
});

describe("UserPresence", () => {
  it("suspending a user closes their data and events sockets with 4403", async () => {
    const u = await mk(`pr-s-${newId().slice(0, 4)}`, "member");
    const art = await pub();
    const ws = await openSockets(u, art);
    await env.DB.prepare("update users set status = 'suspended' where id = ?")
      .bind(u.userId)
      .run();
    await revokeUserLive(env, u.userId, "suspended");
    expect(await ws.data.closed).toBe(4403);
    expect(await ws.events.closed).toBe(4403);
  });

  it("socket accepted after revocation started is closed (authzAt <= revokedAt)", async () => {
    const uid = `pr-race-${newId()}`;
    const art = await pub();
    await revokeUserLive(env, uid, "removed");
    const revokedAt = await inPresence(uid, (p) => p.revokedAt());
    expect(revokedAt).not.toBeNull();
    const at = revokedAt as number;
    const before = await direct(art, uid, at - 5);
    const same = await direct(art, uid, at);
    // The skew-margin boundary: revokedAt + SKEW_MS is refused, + 1 ms more is not.
    expect(SKEW_MS).toBe(2000);
    const edge = await direct(art, uid, at + SKEW_MS);
    expect(await before.closed).toBe(4403);
    expect(await same.closed).toBe(4403);
    expect(await edge.closed).toBe(4403);
    // Authorized after the revocation plus the skew margin (a reactivated
    // user): stays open.
    const after = await direct(art, uid, at + SKEW_MS + 1);
    expect(await openSocketCount(art)).toBe(1);
    expect(after.isOpen()).toBe(true);
    after.ws.close();
  });

  it("other users' sockets stay open", async () => {
    const u = await mk(`pr-o-${newId().slice(0, 4)}`, "member");
    const art = await pub();
    const mine = await openSockets(u, art);
    const other = await mk(`pr-t-${newId().slice(0, 4)}`, "member");
    const theirs = await openSockets(other, art);
    await revokeUserLive(env, u.userId, "suspended");
    expect(await mine.data.closed).toBe(4403);
    expect(await mine.events.closed).toBe(4403);
    // Nothing of the fan-out is left to land later: closeAll awaits every
    // close before it resolves (src/runtime/presence.ts:283-296; the runtime's
    // closeActor closes synchronously, src/runtime/do.ts:2089-2106) and only
    // closes past CLOSE_FANOUT or failed ones go to an alarm-driven retry
    // queue (presence.ts:284-295). That queue is empty for the revoked user.
    expect(await inPresence(u.userId, (p) => p.pendingRetries())).toEqual([]);
    // The negative window is that queue's: put the revoked user's presence
    // clock past the longest backoff and run its alarm, so any queued close
    // would be re-sent now.
    await inPresence(u.userId, (p) => {
      const at = Date.now() + retryBackoffMs(99);
      p.now = () => at;
    });
    await runDurableObjectAlarm(presence(u.userId));
    // So the runtime still holds the other user's two sockets open.
    expect(await openSocketCount(art)).toBe(2);
    expect(theirs.data.isOpen()).toBe(true);
    expect(theirs.events.isOpen()).toBe(true);
    // And they were live all along: revoking that user closes them too.
    await revokeUserLive(env, other.userId, "suspended");
    expect(await theirs.data.closed).toBe(4403);
    expect(await theirs.events.closed).toBe(4403);
  });

  it("a failed closeActor is retried from the queue", async () => {
    const uid = `pr-retry-${newId()}`;
    const art = await pub();
    const s = await direct(art, uid, Date.now());
    let calls = 0;
    // Within the socket TTL of the touch above, still far from due.
    const base = Date.now() + 300_000;
    await inPresence(uid, async (p) => {
      p.now = () => base;
      const real = p.closer;
      p.closer = async (...a) => {
        if (++calls === 1) throw new Error("boom");
        return real(...a);
      };
      expect(await p.closeAll("suspended")).toBe(0);
      expect(p.pendingRetries()).toMatchObject([
        { artifactId: art, attempts: 1 },
      ]);
    });
    expect(s.isOpen()).toBe(true);
    // Make the queued retry due, then fire the alarm.
    await inPresence(uid, (p) => {
      p.now = () => base + retryBackoffMs(1);
    });
    expect(await runDurableObjectAlarm(presence(uid))).toBe(true);
    expect(await s.closed).toBe(4403);
    expect(calls).toBe(2);
    expect(await inPresence(uid, (p) => p.pendingRetries())).toEqual([]);
  });

  it("revokeUserLive never throws", async () => {
    await expect(
      revokeUserLive({ USER_PRESENCE: undefined }, "u1", "x"),
    ).resolves.toBeUndefined();
    const broken = {
      USER_PRESENCE: {
        idFromName: () => {
          throw new Error("boom");
        },
      } as never,
    };
    await expect(revokeUserLive(broken, "u1", "x")).resolves.toBeUndefined();
    const ctx = {
      waitUntil: () => {
        throw new Error("no ctx");
      },
    };
    await expect(
      revokeUserLive(broken, "u1", "x", ctx),
    ).resolves.toBeUndefined();
  });

  it("revokeUserLive retries a failed closeAll, then gives up quietly", async () => {
    let calls = 0;
    const flaky = (failures: number) => ({
      USER_PRESENCE: {
        idFromName: (n: string) => n,
        get: () => ({
          closeAll: async () => {
            if (++calls <= failures) throw new Error("transient");
            return 0;
          },
        }),
      } as never,
    });
    await revokeUserLive(flaky(2), "u1", "x");
    expect(calls).toBe(3);
    calls = 0;
    await expect(revokeUserLive(flaky(99), "u1", "x")).resolves.toBeUndefined();
    expect(calls).toBe(REVOKE_RETRIES + 1);
  });

  it("closeAll failing after the retries alerts and still writes revokedAt", async () => {
    let marked = 0;
    const down = {
      USER_PRESENCE: {
        idFromName: (n: string) => n,
        get: () => ({
          closeAll: async () => {
            throw new Error("down");
          },
          markRevoked: async () => ++marked,
        }),
      } as never,
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await revokeUserLive(down, "u-down", "x");
      expect(marked).toBe(1);
      const alerts = warn.mock.calls.filter((c) =>
        String(c[0]).includes("presence_revoke_failed"),
      );
      expect(alerts).toHaveLength(1);
    } finally {
      warn.mockRestore();
      err.mockRestore();
    }
  });

  it("markRevoked alone refuses later accepts", async () => {
    const uid = `pr-mark-${newId()}`;
    const art = await pub();
    const at = await inPresence(uid, (p) => p.markRevoked());
    const s = await direct(art, uid, at - 1);
    expect(await s.closed).toBe(4403);
  });

  it("revokeUserLive logs presence_unbound on every call", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await revokeUserLive({ USER_PRESENCE: undefined }, "u1", "x");
      await revokeUserLive({ USER_PRESENCE: undefined }, "u2", "x");
      const n = spy.mock.calls.filter((c) =>
        String(c[0]).includes("presence_unbound"),
      ).length;
      expect(n).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("a revocation between the session read and the handler closes the socket 4403", async () => {
    const u = await mk(`pr-mid-${newId().slice(0, 4)}`, "member");
    const art = await pub();
    // Only Date is faked: the middleware moves the clock past the skew margin.
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    // Runs after the policy gate (session read, prefetched access) and
    // before the socket handlers: the revocation lands in between.
    const revokeNow = mw(async (_c: unknown, next: () => Promise<void>) => {
      await revokeUserLive(env, u.userId, "suspended");
      // Past the skew margin: only an authzAt stamped before the session
      // read (not at the handler) is still refused.
      vi.setSystemTime(Date.now() + SKEW_MS + 200);
      await next();
    });
    const racing = createApp((a: AppType) => {
      a.use("/api/v1/artifacts/:id/data-subscribe", revokeNow);
      a.use("/api/v1/artifacts/:id/events", revokeNow);
      mountRoutes(a);
    });
    const data = await viaRoute(R.dataSubscribe(art, "c"), u, racing);
    const events = await viaRoute(R.events(art), u, racing);
    expect(await data.closed).toBe(4403);
    expect(await events.closed).toBe(4403);
  }, 20_000);

  it("removeMember closes the member's sockets on team artifacts", async () => {
    await mk("pr-instance-owner", "owner"); // removeMember reassigns to them
    const u = await mk(`pr-rm-${newId().slice(0, 4)}`, "member");
    const art = await pub();
    const ws = await openSockets(u, art);
    await removeMember(env, u.userId, SYSTEM_ACTOR);
    expect(await ws.data.closed).toBe(4403);
    expect(await ws.events.closed).toBe(4403);
  });

  it("suspending a user closes their data and events sockets (setUserStatus)", async () => {
    const u = await mk(`pr-susp-${newId().slice(0, 4)}`, "member");
    const art = await pub();
    const ws = await openSockets(u, art);
    await setUserStatus(
      env,
      u.userId,
      "suspended",
      "admin_suspend",
      SYSTEM_ACTOR,
    );
    expect(await ws.data.closed).toBe(4403);
    expect(await ws.events.closed).toBe(4403);
  });

  it.each(["held", "background", "failed"])(
    "a %s owner alert cannot delay credential revocation or live socket closure",
    async (delivery) => {
      await mk(`pr-remaining-${delivery}`, "owner");
      const former = await mk(`pr-former-${delivery}`, "owner");
      const id = former.userId;
      await oauthToken(former.email, "Owner Agent", former);
      await createPat(env, id, "before removal");
      expect((await listAllUserGrants(env, id)).items).toHaveLength(1);
      const art = await pub();
      const ws = await openSockets(former, art);
      expect(await openSocketCount(art)).toBe(2);

      const started = deferred<void>();
      const release = deferred<void>();
      const send = vi.fn(async () => {
        started.resolve();
        if (delivery === "failed") throw new Error("mail failed");
        await release.promise;
        return { messageId: "delivered" };
      });
      const tasks: Promise<unknown>[] = [];
      const removing = setUserStatus(
        {
          ...env,
          EMAIL_FROM: "from@example.org",
          EMAIL: { send } as unknown as SendEmail,
        },
        id,
        "removed",
        "directory_delete",
        SYSTEM_ACTOR,
        delivery === "background"
          ? {
              waitUntil: (task) => {
                tasks.push(task);
              },
            }
          : undefined,
      );
      try {
        if (delivery === "failed") await removing;
        else await started.promise;
        if (delivery === "background") {
          expect(tasks).toHaveLength(1);
          await removing;
        }
        expect(send).toHaveBeenCalled();
        expect((await listAllUserGrants(env, id)).items).toEqual([]);
        expect(
          await env.DB.prepare(
            "select revoked_at from tokens where user_id = ?",
          )
            .bind(id)
            .first("revoked_at"),
        ).toEqual(expect.any(Number));
        expect(await openSocketCount(art)).toBe(0);
        expect(await ws.data.closed).toBe(4403);
        expect(await ws.events.closed).toBe(4403);
      } finally {
        release.resolve();
        await removing;
        await Promise.all(tasks);
      }
      const sentBeforeRetry = send.mock.calls.length;
      await setUserStatus(
        {
          ...env,
          EMAIL_FROM: "from@example.org",
          EMAIL: { send } as unknown as SendEmail,
        },
        id,
        "removed",
        "directory_delete",
        SYSTEM_ACTOR,
      );
      expect(send.mock.calls.length).toBe(sentBeforeRetry);
    },
  );

  it("a role change closes the member's sockets", async () => {
    const u = await mk(`pr-role-${newId().slice(0, 4)}`, "member");
    const art = await pub();
    const ws = await openSockets(u, art);
    await patchMember(env, u.userId, { role: "admin" }, SYSTEM_ACTOR);
    expect(await ws.data.closed).toBe(4403);
    expect(await ws.events.closed).toBe(4403);
  });

  it("a failing grant revocation still closes the suspended user's sockets", async () => {
    const u = await mk(`pr-kvdown-${newId().slice(0, 4)}`, "member");
    const art = await pub();
    const ws = await openSockets(u, art);
    const down = new Proxy(
      {},
      { get: () => () => Promise.reject(new Error("kv down")) },
    );
    const e = { ...env, OAUTH_KV: down } as typeof env;
    await expect(
      setUserStatus(e, u.userId, "suspended", "admin_suspend", SYSTEM_ACTOR),
    ).rejects.toThrow(/kv down/);
    expect(await ws.data.closed).toBe(4403);
    expect(await ws.events.closed).toBe(4403);
  });

  it("a share downgraded from editor to viewer closes the artifact's sockets", async () => {
    const u = await mk(`pr-down-${newId().slice(0, 4)}`, "member");
    const id = (
      await publish(
        env,
        owner.member,
        {
          title: "d",
          format: "html",
          content: "<p>d</p>",
          visibility: "private",
          capabilities: { db: true, viewer: true, storage: true },
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    await putShare(env, owner.member, id, { email: u.email, role: "editor" });
    const ws = await openSockets(u, id);
    // Same role: nothing narrows, nothing closes.
    await putShare(env, owner.member, id, { email: u.email, role: "editor" });
    expect(ws.data.isOpen()).toBe(true);
    await putShare(env, owner.member, id, { email: u.email, role: "viewer" });
    expect(await ws.data.closed).toBe(4403);
    expect(await ws.events.closed).toBe(4403);
  });

  it("a guest deactivated by their last unshare is revoked in presence", async () => {
    const g = await mk(`pr-g-${newId().slice(0, 4)}`, "guest");
    const id = (
      await publish(
        env,
        owner.member,
        {
          title: "g",
          format: "html",
          content: "<p>g</p>",
          visibility: "private",
          capabilities: { db: true, viewer: true, storage: true },
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    await putShare(env, owner.member, id, { email: g.email, role: "viewer" });
    await deleteShare(env, owner.member, id, g.email);
    expect(await inPresence(g.userId, (p) => p.revokedAt())).toEqual(
      expect.any(Number),
    );
  });

  it("an artifact's access change refuses sockets authorized before it (any actor)", async () => {
    const art = await pub();
    const before = Date.now();
    await patch(env, owner.member, art, { visibility: "private" });
    const at = await runInDurableObject(
      runtimeStub(env, art) as unknown as DurableObjectStub<ArtifactRuntime>,
      (i) => i.accessChangedAt(),
    );
    expect(at).toEqual(expect.any(Number));
    const user = await direct(art, `pr-v-${newId()}`, before);
    expect(await user.closed).toBe(4403);
    const r = await runtimeStub(env, art).fetch(
      "https://runtime.invalid/subscribe?collection=c",
      {
        headers: {
          Upgrade: "websocket",
          [ACTOR_HEADER]: "ip:198.51.100.77",
          [AUTHZ_AT_HEADER]: String(before),
        },
      },
    );
    if (!r.webSocket) throw new Error(`no websocket (${r.status})`);
    expect(await wrap(r.webSocket).closed).toBe(4403);
    // Authorized after the change plus the skew margin: accepted.
    const later = await direct(
      art,
      `pr-v2-${newId()}`,
      (at as number) + SKEW_MS + 1,
    );
    expect(await openSocketCount(art)).toBe(1);
    expect(later.isOpen()).toBe(true);
    later.ws.close();
  });

  it("a socket refused as stale gets a gone frame with retryAfterMs, and a reconnect after it passes (item 38)", async () => {
    const art = await pub();
    await patch(env, owner.member, art, { visibility: "private" });
    const at = (await runInDurableObject(
      runtimeStub(env, art) as unknown as DurableObjectStub<ArtifactRuntime>,
      (i) => i.accessChangedAt(),
    )) as number;
    const r = await runtimeStub(env, art).fetch(
      "https://runtime.invalid/events",
      {
        headers: {
          Upgrade: "websocket",
          [ACTOR_HEADER]: "ip:198.51.100.78",
          [AUTHZ_AT_HEADER]: String(at),
          [EVENTS_VERSION_HEADER]: "1",
        },
      },
    );
    if (!r.webSocket) throw new Error(`no websocket (${r.status})`);
    const frames: string[] = [];
    let reason = "";
    r.webSocket.addEventListener("message", (e) =>
      frames.push(String((e as MessageEvent).data)),
    );
    r.webSocket.addEventListener("close", (e) => {
      reason = (e as CloseEvent).reason;
    });
    const s = wrap(r.webSocket);
    expect(await s.closed).toBe(4403);
    expect(frames).toHaveLength(1);
    const g = JSON.parse(frames[0]!) as {
      type: string;
      reason: string;
      retryAfterMs?: number;
    };
    expect(g).toMatchObject({ type: "gone", reason: "changed" });
    expect(g.retryAfterMs).toBeGreaterThan(0);
    expect(g.retryAfterMs).toBeLessThanOrEqual(SKEW_MS + 250);
    expect(retryAfterFromClose(reason)).toBe(g.retryAfterMs);
    // A reconnect authorized once retryAfterMs has passed is accepted.
    const later = await direct(
      art,
      `pr-v3-${newId()}`,
      Date.now() + g.retryAfterMs!,
    );
    expect(await openSocketCount(art)).toBe(1);
    expect(later.isOpen()).toBe(true);
    later.ws.close();
  });

  it("a logged-in socket without an authorization time is refused", async () => {
    const art = await pub();
    const r = await runtimeStub(env, art).fetch(
      "https://runtime.invalid/subscribe?collection=c",
      { headers: { Upgrade: "websocket", [ACTOR_HEADER]: "u:someone" } },
    );
    expect(r.status).toBe(400);
  });

  it("closeActor closes only that actor's data and events sockets", async () => {
    const art = await pub();
    const a = await openSockets(member, art);
    const bUser = `pr-b-${newId()}`;
    const b = await direct(art, bUser, Date.now());
    const n = await runtimeStub(env, art).closeActor(`u:${member.userId}`, "x");
    expect(n).toBe(2);
    expect(await a.data.closed).toBe(4403);
    expect(await a.events.closed).toBe(4403);
    // closeActor closes synchronously, inside the call (src/runtime/do.ts:2089-
    // 2106), so nothing can land after it returned (it counted two); the other
    // actor's socket is still open in the runtime, and closing that actor
    // closes it.
    expect(await openSocketCount(art)).toBe(1);
    expect(b.isOpen()).toBe(true);
    expect(await runtimeStub(env, art).closeActor(`u:${bUser}`, "x")).toBe(1);
    expect(await b.closed).toBe(4403);
  });
});

import {
  establishDeletedShareCutoff as deleteShare,
  establishRemovedCutoff as removeMember,
  completeStatusCutoffFixture as setUserStatus,
} from "./auth-helpers.js";
