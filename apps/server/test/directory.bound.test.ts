// Me.instance.directory.bound (#2149): a live binding exists; owners and
// admins only; absent when the mode is off.
import { env } from "cloudflare:workers";
import { type InstanceDirectory, R } from "@oa/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { bindPage } from "../src/directory/binding.js";
import { HK } from "../src/directory/health.js";
import { K, UPSERT } from "../src/directory/store.js";
import type { Env } from "../src/env.js";
import { directoryTenantAllowsSession } from "../src/services/directory.js";
import { direct, mailer, seedUser, uniq } from "./auth-helpers.js";
import { directEnv, resetDirectory } from "./directory-helpers.js";
import { fetchAndWait, login } from "./helpers.js";

const app = createApp();

const meDirectory = async (e: Env, cookie: string) =>
  (
    (await (
      await fetchAndWait(
        app,
        new Request(`http://app.localhost${R.me}`, {
          headers: { cookie, "x-oa-request": "1" },
        }),
        e,
      )
    ).json()) as { instance: { directory?: InstanceDirectory } }
  ).instance.directory;

const BINDING = JSON.stringify({
  provider: "google",
  customerId: "C01abc",
  domain: "a.com",
  connectedBy: "ada@a.com",
  connectedAt: "2026-10-25T15:30:00.000Z",
});
const bind = () => env.DB.prepare(UPSERT).bind(K.binding, BINDING).run();
const unbind = () =>
  env.DB.prepare("delete from directory_state where key = ?")
    .bind(K.binding)
    .run();

let e: Env;
beforeEach(async () => {
  await resetDirectory();
  e = directEnv(mailer().env);
});

describe("Me.instance.directory.bound", () => {
  it("true for an owner and an admin with a live binding", async () => {
    await bind();
    const owner = await login(uniq("bo"), "owner");
    const admin = await login(uniq("ba"), "admin");
    expect((await meDirectory(e, owner.cookie))?.bound).toBe(true);
    expect((await meDirectory(e, admin.cookie))?.bound).toBe(true);
  });

  it("false with no binding, and false again once it is removed", async () => {
    const owner = await login(uniq("bo"), "owner");
    expect((await meDirectory(e, owner.cookie))?.bound).toBe(false);
    await bind();
    expect((await meDirectory(e, owner.cookie))?.bound).toBe(true);
    await unbind();
    expect((await meDirectory(e, owner.cookie))?.bound).toBe(false);
  });

  it("absent for a member, even with a binding", async () => {
    await bind();
    const member = await login(uniq("bm"), "member");
    const d = await meDirectory(e, member.cookie);
    expect(d?.mode).toBe("google");
    expect(d).not.toHaveProperty("bound");
  });

  it("absent for a guest, even with a binding", async () => {
    await bind();
    const guest = await login(uniq("bg"), "guest");
    const d = await meDirectory(e, guest.cookie);
    expect(d).not.toHaveProperty("bound");
  });

  it("absent when the mode is off", async () => {
    await bind();
    const owner = await login(uniq("bo"), "owner");
    expect(await meDirectory(direct(mailer().env), owner.cookie)).toBe(
      undefined,
    );
  });

  it("true in frozen mode (Team) with a binding", async () => {
    await bind();
    const owner = await login(uniq("bo"), "owner");
    const d = await meDirectory(
      directEnv({ ...mailer().env, FEATURES: "spaces,sync_frozen" }),
      owner.cookie,
    );
    expect(d?.mode).toBe("frozen");
    expect(d?.bound).toBe(true);
  });

  it("true with only pending keys (pending_confirm), as the server's CONNECTED", async () => {
    await env.DB.prepare(UPSERT).bind(K.pendingRefresh, "sealed").run();
    const owner = await login(uniq("bo"), "owner");
    expect((await meDirectory(e, owner.cookie))?.bound).toBe(true);
    await resetDirectory();
    await env.DB.prepare(UPSERT).bind(K.confirm, "{}").run();
    expect((await meDirectory(e, owner.cookie))?.bound).toBe(true);
  });

  it("the real path: DELETE /directory wipes it, /me reads false", async () => {
    const owner = await login(uniq("bo"), "owner");
    for (const value of [BINDING]) {
      await env.DB.prepare(UPSERT).bind(K.binding, value).run();
      expect((await meDirectory(e, owner.cookie))?.bound).toBe(true);
      const r = await fetchAndWait(
        app,
        new Request(`http://app.localhost${R.directory}`, {
          method: "DELETE",
          headers: { cookie: owner.cookie, "x-oa-request": "1" },
        }),
        e,
      );
      expect(r.status).toBe(204);
      expect((await meDirectory(e, owner.cookie))?.bound).toBe(false);
    }
  });

  it("pending-only keys: DELETE /directory wipes them all and /me reads false", async () => {
    const owner = await login(uniq("bo"), "owner");
    for (const k of [K.pendingBinding, K.pendingRefresh, K.confirm])
      await env.DB.prepare(UPSERT).bind(k, "{}").run();
    expect((await meDirectory(e, owner.cookie))?.bound).toBe(true);
    const r = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.directory}`, {
        method: "DELETE",
        headers: { cookie: owner.cookie, "x-oa-request": "1" },
      }),
      e,
    );
    expect(r.status).toBe(204);
    const left = await env.DB.prepare(
      "select count(*) n from directory_state where key in (?, ?, ?)",
    )
      .bind(K.pendingBinding, K.pendingRefresh, K.confirm)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
    expect((await meDirectory(e, owner.cookie))?.bound).toBe(false);
  });

  it("a corrupt binding row with no tokens: DELETE /directory wipes it, no revoke, /me reads false", async () => {
    const owner = await login(uniq("bo"), "owner");
    await env.DB.prepare(UPSERT).bind(K.binding, "not json").run();
    expect((await meDirectory(e, owner.cookie))?.bound).toBe(true);
    const r = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.directory}`, {
        method: "DELETE",
        headers: { cookie: owner.cookie, "x-oa-request": "1" },
      }),
      e,
    );
    expect(r.status).toBe(204);
    const row = await env.DB.prepare(
      "select count(*) n from directory_state where key = ?",
    )
      .bind(K.binding)
      .first<{ n: number }>();
    expect(row?.n).toBe(0);
    expect((await meDirectory(e, owner.cookie))?.bound).toBe(false);
  });

  it("a corrupt binding row with the customer_mismatch tombstone: DELETE still returns 204 and wipes", async () => {
    const owner = await login(uniq("bo"), "owner");
    await env.DB.prepare(UPSERT).bind(K.binding, "not json").run();
    await env.DB.prepare(UPSERT).bind(HK.state, "customer_mismatch").run();
    const r = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.directory}`, {
        method: "DELETE",
        headers: { cookie: owner.cookie, "x-oa-request": "1" },
      }),
      e,
    );
    expect(r.status).toBe(204);
    const left = await env.DB.prepare(
      "select count(*) n from directory_state where key in (?, ?)",
    )
      .bind(K.binding, K.prior)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it("MARK_BOUND backfills empty tenant on pre-existing Google identities without overwriting non-empty tenants", async () => {
    const emptyEmail = uniq("legacy-empty", "a.com");
    const filledEmail = uniq("legacy-filled", "a.com");
    const emptySub = `sub-empty-${crypto.randomUUID()}`;
    const filledSub = `sub-filled-${crypto.randomUUID()}`;
    const emptyUid = await seedUser(emptyEmail, "member", {
      googleSub: emptySub,
      tenant: "",
    });
    const filledUid = await seedUser(filledEmail, "member", {
      googleSub: filledSub,
      tenant: "existing.example",
    });

    await bindPage(
      e,
      [
        {
          id: emptySub,
          primaryEmail: emptyEmail,
          suspended: false,
          deleted: false,
          isAdmin: false,
          customerId: "C01abc",
        },
        {
          id: filledSub,
          primaryEmail: filledEmail,
          suspended: false,
          deleted: false,
          isAdmin: false,
          customerId: "C01abc",
        },
      ],
      { tenant: "a.com", allowEmail: false },
    );

    const rows = await env.DB.prepare(
      "select user_id, tenant, directory_bound from identities where user_id in (?, ?) and provider = 'google'",
    )
      .bind(emptyUid, filledUid)
      .all<{ user_id: string; tenant: string; directory_bound: number }>();
    const byId = new Map(rows.results.map((r) => [r.user_id, r]));
    expect(byId.get(emptyUid)).toEqual({
      user_id: emptyUid,
      tenant: "a.com",
      directory_bound: 1,
    });
    expect(byId.get(filledUid)).toEqual({
      user_id: filledUid,
      tenant: "existing.example",
      directory_bound: 1,
    });
  });

  it("directoryTenantAllowsSession falls back to active binding domain for legacy empty-tenant bound Google rows", async () => {
    const email = uniq("legacy-bound", "a.com");
    const uid = await seedUser(email, "member", {
      googleSub: `sub-${crypto.randomUUID()}`,
      tenant: "",
    });
    await env.DB.prepare(
      "update identities set directory_bound = 1 where user_id = ? and provider = 'google'",
    )
      .bind(uid)
      .run();

    // No active directory binding -> fail closed when AUTH_DOMAINS is non-empty.
    expect(
      await directoryTenantAllowsSession(
        direct({ AUTH_DOMAINS: "a.com" }),
        uid,
      ),
    ).toBe(false);

    // Active binding domain matches AUTH_DOMAINS -> allowed.
    await bind();
    expect(
      await directoryTenantAllowsSession(
        direct({ AUTH_DOMAINS: "a.com" }),
        uid,
      ),
    ).toBe(true);

    // Active binding domain outside AUTH_DOMAINS -> refused.
    expect(
      await directoryTenantAllowsSession(
        direct({ AUTH_DOMAINS: "other.example" }),
        uid,
      ),
    ).toBe(false);

    // Explicit non-empty tenant outside AUTH_DOMAINS stays refused even when active binding matches.
    await env.DB.prepare(
      "update identities set tenant = 'old.example' where user_id = ? and provider = 'google'",
    )
      .bind(uid)
      .run();
    expect(
      await directoryTenantAllowsSession(
        direct({ AUTH_DOMAINS: "a.com" }),
        uid,
      ),
    ).toBe(false);
  });
});
