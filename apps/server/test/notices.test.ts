// #5619: guestsReadOnly applies only to hosted installs (HOSTED=1). Self-hosted
// guests with Editor shares can edit directly, so Me.notices never emits the
// Parity 2 "Guests can only view" migration banner on self-hosted installs (nor
// on direct sign-in or hosted installs). Dismiss endpoints keep their auth and
// idempotency contracts.
import { env } from "cloudflare:workers";
import { type Me, MeSchema, type NoticeId, newId, R } from "@oa/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { getSettingsKv } from "../src/services/members.js";
import { direct, uniq } from "./auth-helpers.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { login } from "./helpers.js";

const app = createApp();
const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
const ACCESS_ONLY = { ...env, AUTH_PROVIDERS: "access" } as Env;

const call = (e: Env, path: string, cookie: string, method = "GET") =>
  app.fetch(
    new Request(`http://app.localhost${path}`, {
      method,
      headers: { cookie, "x-oa-request": "1" },
    }),
    e,
    ctx,
  );

const me = async (e: Env, cookie: string): Promise<Me> => {
  const r = await call(e, R.me, cookie);
  expect(r.status).toBe(200);
  return MeSchema.parse(await r.json());
};
const notices = async (cookie: string, e: Env = ACCESS_ONLY) =>
  (await me(e, cookie)).notices;

const dismiss = (cookie: string, id: NoticeId = "guest_shares") =>
  call(ACCESS_ONLY, R.noticeDismiss(id), cookie, "POST");

type U = { cookie: string; userId: string; email: string };
const user = async (
  p: string,
  role: "owner" | "admin" | "member" | "guest" = "member",
): Promise<U> => {
  const email = uniq(p, role === "guest" ? "x.com" : "a.com").toLowerCase();
  return { ...(await login(email, role)), email };
};

/** A live (or soft-deleted) artifact in `ownerId`'s personal space. */
async function artifact(ownerId: string, title: string, deleted = false) {
  const id = newId();
  await env.DB.prepare(
    "insert into artifacts (id, owner_id, space_id, title, format, visibility, created_at, updated_at, deleted_at) values (?, ?, ?, ?, 'html', 'private', 1, 1, ?)",
  )
    .bind(id, ownerId, ownerId, title, deleted ? Date.now() : null)
    .run();
  return id;
}

let at = 1_000;
async function share(artifactId: string, email: string, role = "editor") {
  at += 1;
  await env.DB.prepare(
    "insert into shares (artifact_id, email, role, created_by, created_at) values (?, ?, ?, ?, ?)",
  )
    .bind(artifactId, email, role, owner.userId, at)
    .run();
}

let owner: U;
beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("delete from shares"),
    env.DB.prepare("delete from share_rows"),
    env.DB.prepare(
      "delete from settings where key like 'notice_dismissed:%' or key like 'notice_user:%'",
    ),
    env.DB.prepare("update users set role = 'member' where role = 'guest'"),
  ]);
  owner ??= await user("owner", "owner");
});

describe("Me.notices (#5619)", () => {
  it("never emits guest view-only notices on self-hosted Access-only, direct, or hosted installs", async () => {
    const a = await user("a");
    const g = await user("g", "guest");
    const plan = await artifact(a.userId, "Plan");
    await share(plan, g.email, "editor");
    await artifact(g.userId, "Guest-owned");

    const f = await insertFolder({ spaceId: a.userId, createdBy: a.userId });
    const inFolder = await artifact(a.userId, "In folder");
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(f, inFolder)
      .run();
    await insertShareRow({
      resourceId: f,
      granteeId: g.email,
      role: "editor",
      createdBy: a.userId,
    });

    // Self-hosted Access-only: guests with Editor can edit, so no view-only notice.
    expect(await notices(a.cookie)).toBeUndefined();
    expect(await notices(owner.cookie)).toBeUndefined();
    expect(await notices(g.cookie)).toBeUndefined();

    // Direct sign-in and hosted installs: still undefined.
    expect(await notices(a.cookie, direct())).toBeUndefined();
    expect(
      await notices(a.cookie, { ...ACCESS_ONLY, HOSTED: "1" } as Env),
    ).toBeUndefined();
    expect(
      await notices(owner.cookie, direct({ HOSTED: "1" } as Partial<Env>)),
    ).toBeUndefined();
  });

  it("dismiss guest_shares is per user, idempotent, allows restricted members and PATs, and refuses guests", async () => {
    const a = await user("a");
    const g = await user("g", "guest");
    expect((await dismiss(g.cookie)).status).toBe(404);

    const r = await dismiss(a.cookie);
    expect(r.status).toBe(204);
    expect(await r.text()).toBe("");
    const key = `notice_user:${a.userId}:guest_shares`;
    const first = await env.DB.prepare(
      "select value from settings where key = ?",
    )
      .bind(key)
      .first<{ value: string }>();
    expect(first).not.toBeNull();
    expect((await dismiss(a.cookie)).status).toBe(204);
    expect(
      (
        await env.DB.prepare("select value from settings where key = ?")
          .bind(key)
          .first<{ value: string }>()
      )?.value,
    ).toBe(first?.value);

    // Per-user dismissal rows stay out of install settings.
    const kv = await getSettingsKv(env);
    expect([...kv.keys()].some((k) => k.startsWith("notice_user:"))).toBe(
      false,
    );

    // Restricted member can dismiss their own notice, not summary.
    const restricted = await user("r");
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(restricted.userId)
      .run();
    expect((await dismiss(restricted.cookie)).status).toBe(204);
    expect((await dismiss(restricted.cookie, "guest_summary")).status).toBe(
      404,
    );

    // Member PAT can dismiss.
    const { token } = await createPat(env, a.userId, "n");
    const patRes = await app.fetch(
      new Request(`http://app.localhost${R.noticeDismiss("guest_shares")}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }),
      ACCESS_ONLY,
      ctx,
    );
    expect(patRes.status).toBe(204);
  });

  it("dismiss guest_summary is uncapped org owner only, idempotent, and rejects unknown notices", async () => {
    const a = await user("a");
    const admin = await user("ad", "admin");
    const g = await user("g", "guest");
    for (const u of [admin, a, g]) {
      expect((await dismiss(u.cookie, "guest_summary")).status).toBe(404);
    }
    expect(
      (
        await call(
          ACCESS_ONLY,
          "/api/v1/notices/nope/dismiss",
          owner.cookie,
          "POST",
        )
      ).status,
    ).toBe(404);
    expect((await dismiss(owner.cookie, "guest_summary")).status).toBe(204);
    expect((await dismiss(owner.cookie, "guest_summary")).status).toBe(204);
  });
});
