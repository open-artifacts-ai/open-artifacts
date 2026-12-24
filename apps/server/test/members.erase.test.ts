// #1204: POST R.memberErase(id). An admin erases a removed person: one
// guarded batch wipes what points at them, keeps the row id (authorship) and
// their Google identity, and writes one user.erased audit row.
import { env } from "cloudflare:workers";
import {
  AUTH,
  AuditEventSchema,
  MemberOwnsArtifactsDetailsSchema,
  MemberSchema,
  newId,
  PageSchema,
  R,
} from "@oa/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { sessionCookieName } from "../src/auth/session.js";
import { getDb } from "../src/db/client.js";
import { artifacts } from "../src/db/schema.js";
import { applyUsers } from "../src/directory/apply.js";
import { bindPage } from "../src/directory/binding.js";
import type { GoogleUser } from "../src/directory/google.js";
import type { Env } from "../src/env.js";
import * as oauthApiModule from "../src/mcp/oauth-api.js";
import { artifactColumns } from "../src/page-reads/index.js";
import { runtimeStub } from "../src/runtime/do.js";
import { purgeNow } from "../src/services/artifacts.js";
import {
  claimErase,
  eraseMember,
  placeholder,
  reviveFromSync,
  SYSTEM_ACTOR,
  setUserStatus,
} from "../src/services/members.js";
import { getUser } from "../src/services/users.js";
import { direct, uniq } from "./auth-helpers.js";
import { hookAfterFirstD1 } from "./d1-hook.js";
import { type FakeGoogle, fakeGoogle } from "./fixtures/fake-google.js";
import { errOf, fetchAndWait, login } from "./helpers.js";
import { oauthToken } from "./mcp-helpers.js";

const app = createApp();
const OFF = env as Env;
const SPACES = { ...(env as object), FEATURES: "spaces" } as Env;

type U = { cookie: string; userId: string };
let owner: U;
let admin: U;
let adminEmail: string;
let member: U;
let guest: U;

beforeAll(async () => {
  owner = await login(uniq("er-owner"), "owner");
  adminEmail = uniq("er-admin");
  admin = await login(adminEmail, "admin");
  member = await login(uniq("er-member"), "member");
  guest = await login(uniq("er-guest", "x.com"), "guest");
});
afterEach(() => vi.restoreAllMocks());

const call = (
  e: Env,
  path: string,
  cookie: string | null,
  init: { method?: string; body?: unknown; bearer?: string } = {},
) =>
  fetchAndWait(
    app,
    new Request(`http://app.localhost${path}`, {
      method: init.method ?? "GET",
      headers: {
        "x-oa-request": "1",
        ...(cookie ? { cookie } : {}),
        ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}),
        ...(init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    e,
  );
const erase = (id: string, cookie: string | null, e: Env = OFF) =>
  call(e, R.memberErase(id), cookie, { method: "POST" });
const remove = (id: string, cookie: string, e: Env = OFF) =>
  call(e, R.member(id), cookie, { method: "DELETE" });

const one = <T>(sql: string, ...args: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...args)
    .first<T>();
const count = async (sql: string, ...args: unknown[]) =>
  (await one<{ n: number }>(sql, ...args))?.n ?? -1;
const userRow = (id: string) =>
  one<Record<string, unknown>>(
    `select email, name, display_name, handle, last_seen_at, status, role,
      removed_by_sync, guest_lapsed, google_relink, restricted_manual,
      session_epoch, status_changed_at, erased_at from users where id = ?`,
    id,
  );
const erasedAudits = (id: string) =>
  env.DB.prepare(
    "select actor_kind, actor_id, target_type, detail from audit_events where target_id = ? and action = 'user.erased'",
  )
    .bind(id)
    .all<{
      actor_kind: string;
      actor_id: string | null;
      target_type: string;
      detail: string | null;
    }>()
    .then((r) => r.results);

/** An artifact `ownerId` owns in `spaceId`, live or trashed. */
async function art(ownerId: string, spaceId: string, deleted = false) {
  const id = newId();
  const now = Date.now();
  await getDb(env)
    .insert(artifacts)
    .values({
      id,
      ownerId,
      spaceId,
      title: "er",
      format: "html",
      createdAt: now,
      updatedAt: now,
      deletedAt: deleted ? now : null,
    });
  return id;
}

/** A fresh shared space (no members). */
async function sharedSpace() {
  const id = newId();
  await env.DB.prepare(
    "insert into spaces (id, kind, name, owner_user_id, public_links, created_at) values (?, 'shared', ?, null, 0, ?)",
  )
    .bind(id, `er-space-${id}`, Date.now())
    .run();
  return id;
}

const linkGoogle = (sub: string, uid: string) =>
  env.DB.prepare(
    "insert into identities (provider, subject, tenant, user_id, created_at, directory_bound) values ('google', ?, 'a.com', ?, ?, 1)",
  )
    .bind(sub, uid, Date.now())
    .run();

/** A fresh removed member (removed by the admin through the route). */
async function removed(
  role: "member" | "admin" | "guest" = "member",
  email = uniq("er", role === "guest" ? "x.com" : "a.com"),
): Promise<U & { email: string }> {
  const u = await login(email, role);
  const by = role === "admin" ? owner : admin;
  expect((await remove(u.userId, by.cookie)).status).toBe(204);
  return { ...u, email: email.toLowerCase() };
}

/**
 * Everything erase touches, seeded on a member then removed by the admin:
 * one row in every per-user table, plus what must stay (a share they
 * created, an artifact they own in a shared space, the Google identity).
 */
async function fullyLoaded() {
  const email = uniq("er-full", "a.com").toLowerCase();
  const u = await login(email, "member");
  const id = u.userId;
  const sub = `g-er-${newId()}`;
  const space = await sharedSpace();
  const group = `er-group-${newId()}`;
  const mine = await art(id, space);
  const theirs = await art(owner.userId, owner.userId);
  const other = await art(owner.userId, owner.userId);
  const now = Date.now();
  const machineId = newId();
  await env.DB.batch([
    env.DB.prepare(
      "insert into bus_machines (id, user_id, label, token_hash, created_at) values (?, ?, 'Laptop', ?, ?)",
    ).bind(machineId, id, newId(), now),
    env.DB.prepare(
      `insert into bus_send_keys (user_id, name, token_hash, epoch, machine_id, agent_id, namespace, agent_name, created_at)
       values (?, 'release-watch', ?, 0, ?, ?, 'project', 'Manager', ?)`,
    ).bind(id, newId(), machineId, newId(), now),
    env.DB.prepare(
      "update users set display_name = 'Erin Erased', handle = lower(id), last_seen_at = ?, google_relink = 1, restricted_manual = 1 where id = ?",
    ).bind(now, id),
    env.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at, directory_bound) values ('google', ?, 'a.com', ?, ?, 1)",
    ).bind(sub, id, now),
    env.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at, directory_bound) values ('test-idp', ?, 'a.com', ?, ?, 0)",
    ).bind(`t-${sub}`, id, now),
    env.DB.prepare(
      "insert into shares (artifact_id, email, role, created_by, created_at) values (?, ?, 'viewer', ?, ?)",
    ).bind(theirs, email, owner.userId, now),
    // A share they created, to someone else: kept (authorship).
    env.DB.prepare(
      "insert into shares (artifact_id, email, role, created_by, created_at) values (?, 'someone-else@a.com', 'viewer', ?, ?)",
    ).bind(other, id, now),
    env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'editor', 'manual', ?)",
    ).bind(space, id, now),
    env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'viewer', 'sync', ?)",
    ).bind(space, id, now),
    env.DB.prepare(
      "insert into frozen_edits (space_id, user_id, at, manual_role, kind) values (?, ?, ?, 'editor', 'override')",
    ).bind(space, id, now),
    env.DB.prepare(
      "insert into directory_groups (group_id, email) values (?, ?)",
    ).bind(group, `${group}@a.com`),
    env.DB.prepare(
      "insert into directory_members (group_id, user_id, gen) values (?, ?, 1)",
    ).bind(group, id),
    env.DB.prepare(
      "insert into agent_grants (grant_id, user_id, label) values (?, ?, 'My laptop agent')",
    ).bind(`grant-${newId()}`, id),
    env.DB.prepare(
      "insert into reserved_artifacts (id, user_id, created_at) values (?, ?, ?)",
    ).bind(newId(), id, now),
    // #2888: a request held for them (with an item) and one from them, and a listed delivery.
    env.DB.prepare(
      "insert into held_requests (id, receiver_id, sender_id, artifact_id, created_at, last_at) values (?, ?, ?, ?, ?, ?)",
    ).bind(`hr-${newId()}`, id, owner.userId, theirs, now, now),
    env.DB.prepare(
      "insert into held_requests (id, receiver_id, sender_id, artifact_id, created_at, last_at) values (?, ?, ?, ?, ?, ?)",
    ).bind(`hs-${newId()}`, owner.userId, id, other, now, now),
    env.DB.prepare(
      "insert into held_request_items (id, request_id, thread_id, comment_id, agent_key, way, state, created_at, expires_at) select ?, id, 't', ?, 'k', 'mention', 'held', ?, ? from held_requests where receiver_id = ?",
    ).bind(newId(), `c-${newId()}`, now, now + 1000, id),
    env.DB.prepare(
      "insert into listed_deliveries (id, receiver_id, sender_id, artifact_id, comment_id, agent_key, created_at) values (?, ?, ?, ?, ?, 'k', ?)",
    ).bind(newId(), owner.userId, id, other, `c-${newId()}`, now),
  ]);
  await env.DB.batch([
    env.DB.prepare(
      "insert into assistant_github_grants(owner,revision,app_id,updated_at) values(?1,?2,'100',1)",
    ).bind(id, newId()),
    // #5711: a turn that ran on the workspace's own key.
    env.DB.prepare(
      "insert into ai_turn_admissions(id,scope_id,user_id,created_at,expires_at) values(?1,'workspace',?2,1,2)",
    ).bind(newId(), id),
    // #5643: a proposal nobody decided.
    env.DB.prepare(
      "insert into memory_proposal_batches(id,owner_id,created_at,updated_at) values(?1,?2,1,1)",
    ).bind(`mpb-${id}`, id),
    env.DB.prepare(
      "insert into memory_proposals(id,batch_id,owner_id,source,title,summary,body,scope,cadence,created_at,updated_at) values(?1,?2,?3,'agent','t','s','b','global','onDemand',1,1)",
    ).bind(`mp-${id}`, `mpb-${id}`, id),
  ]);
  await createPat(env, id, "work laptop");
  expect((await remove(id, admin.cookie)).status).toBe(204);
  return { ...u, email, sub, space, group, mine, theirs, other };
}

/** Per-table counts of everything that points at `id` (or its old address). */
const leftovers = async (id: string, email: string) => ({
  githubGrants: await count(
    "select count(*) n from assistant_github_grants where owner=?",
    id,
  ),
  turnAdmissions: await count(
    "select count(*) n from ai_turn_admissions where user_id = ?",
    id,
  ),
  memoryProposals: await count(
    "select (select count(*) from memory_proposals where owner_id = ?1) + (select count(*) from memory_proposal_batches where owner_id = ?1) n",
    id,
  ),
  sharesTo: await count("select count(*) n from shares where email = ?", email),
  spaceMembers: await count(
    "select count(*) n from space_members where user_id = ?",
    id,
  ),
  frozenEdits: await count(
    "select count(*) n from frozen_edits where user_id = ?",
    id,
  ),
  directoryMembers: await count(
    "select count(*) n from directory_members where user_id = ?",
    id,
  ),
  tokens: await count("select count(*) n from tokens where user_id = ?", id),
  sendKeys: await count(
    "select count(*) n from bus_send_keys where user_id = ?",
    id,
  ),
  agentGrants: await count(
    "select count(*) n from agent_grants where user_id = ?",
    id,
  ),
  reserved: await count(
    "select count(*) n from reserved_artifacts where user_id = ?",
    id,
  ),
  heldRequests: await count(
    "select count(*) n from held_requests where receiver_id = ?1 or sender_id = ?1",
    id,
  ),
  heldItems: await count(
    "select count(*) n from held_request_items where request_id in (select id from held_requests where receiver_id = ?1 or sender_id = ?1)",
    id,
  ),
  listedDeliveries: await count(
    "select count(*) n from listed_deliveries where receiver_id = ?1 or sender_id = ?1",
    id,
  ),
  otherIdentities: await count(
    "select count(*) n from identities where user_id = ? and provider <> 'google'",
    id,
  ),
  googleIdentity: await count(
    "select count(*) n from identities where user_id = ? and provider = 'google'",
    id,
  ),
});
const NONE = {
  githubGrants: 0,
  turnAdmissions: 0,
  memoryProposals: 0,
  sharesTo: 0,
  spaceMembers: 0,
  frozenEdits: 0,
  directoryMembers: 0,
  tokens: 0,
  sendKeys: 0,
  agentGrants: 0,
  reserved: 0,
  heldRequests: 0,
  heldItems: 0,
  listedDeliveries: 0,
  otherIdentities: 0,
  googleIdentity: 1,
};
const ALL = {
  githubGrants: 1,
  turnAdmissions: 1,
  memoryProposals: 2,
  sharesTo: 1,
  spaceMembers: 2,
  frozenEdits: 1,
  directoryMembers: 1,
  tokens: 1,
  sendKeys: 1,
  agentGrants: 1,
  reserved: 1,
  heldRequests: 2,
  heldItems: 1,
  listedDeliveries: 1,
  otherIdentities: 1,
  googleIdentity: 1,
};
const personalName = async (id: string) =>
  (await one<{ name: string }>("select name from spaces where id = ?", id))
    ?.name;

describe("POST R.memberErase(id): authorization", () => {
  it("anonymous 401; a member or guest 404 (route hidden); nothing changes", async () => {
    const u = await removed();
    const before = await userRow(u.userId);
    expect((await erase(u.userId, null)).status).toBe(401);
    for (const who of [member, guest])
      expect((await erase(u.userId, who.cookie)).status).toBe(404);
    expect(await userRow(u.userId)).toEqual(before);
  });

  it("an unknown id is 404 for the owner and an admin", async () => {
    for (const who of [owner, admin])
      expect((await erase(newId(), who.cookie)).status).toBe(404);
  });

  it("an admin's PAT or an AI agent's OAuth grant never erases (cookie sessions only); nothing changes", async () => {
    const u = await removed();
    const before = await userRow(u.userId);
    const { token: pat } = await createPat(env, admin.userId, "admin pat");
    // The PAT reaches the route as the admin: R.me answers.
    expect((await call(OFF, R.me, null, { bearer: pat })).status).toBe(200);
    const r = await call(OFF, R.memberErase(u.userId), null, {
      method: "POST",
      bearer: pat,
    });
    expect(r.status).toBe(404);
    const { accessToken } = await oauthToken(adminEmail, "Agent", admin);
    const g = await call(OFF, R.memberErase(u.userId), null, {
      method: "POST",
      bearer: accessToken,
    });
    expect([401, 404]).toContain(g.status);
    // A bearer next to the admin's cookie is still a bearer.
    const both = await call(OFF, R.memberErase(u.userId), admin.cookie, {
      method: "POST",
      bearer: pat,
    });
    expect(both.status).toBe(404);
    expect(await userRow(u.userId)).toEqual(before);
    expect(await erasedAudits(u.userId)).toEqual([]);
  });

  it("an admin erasing a removed admin is 403 owner_only, nothing written; the owner may", async () => {
    const a = await removed("admin");
    const before = await userRow(a.userId);
    const r = await erase(a.userId, admin.cookie);
    expect(r.status).toBe(403);
    expect((await errOf(r)).code).toBe("owner_only");
    expect(await userRow(a.userId)).toEqual(before);
    expect((await erase(a.userId, owner.cookie)).status).toBe(204);
    expect(await userRow(a.userId)).toMatchObject({
      email: placeholder(a.userId),
    });
  });

  it("the caller themself, the owner and any active or suspended person are 409 member_active", async () => {
    for (const [who, target] of [
      [owner, owner.userId],
      [owner, admin.userId],
      [admin, member.userId],
      [admin, guest.userId],
    ] as const) {
      const r = await erase(target, who.cookie);
      expect(r.status).toBe(409);
      expect((await errOf(r)).code).toBe("member_active");
    }
    // An admin on themself: an admin target is the owner's.
    expect((await errOf(await erase(admin.userId, admin.cookie))).code).toBe(
      "owner_only",
    );
    const s = await login(uniq("er-susp", "a.com"), "member");
    await setUserStatus(
      env,
      s.userId,
      "suspended",
      "admin_suspend",
      SYSTEM_ACTOR,
    );
    const r = await erase(s.userId, admin.cookie);
    expect(r.status).toBe(409);
    expect((await errOf(r)).code).toBe("member_active");
  });

  it("the row at the configured owner address is 409 member_active, even removed", async () => {
    const u = await removed();
    const OWNED = {
      ...(env as object),
      OWNER_EMAIL: u.email.toUpperCase(),
    } as Env;
    const before = await userRow(u.userId);
    const r = await erase(u.userId, admin.cookie, OWNED);
    expect(r.status).toBe(409);
    expect((await errOf(r)).code).toBe("member_active");
    expect(await userRow(u.userId)).toEqual(before);
  });

  it("the SQL holds the owner-address rule too: an address move to it before the batch erases nothing", async () => {
    const u = await removed();
    const ownerAddr = uniq("er-owner-addr", "a.com").toLowerCase();
    const E = racing(() =>
      env.DB.prepare("update users set email = ? where id = ?")
        .bind(ownerAddr, u.userId)
        .run(),
    );
    const OWNED = { ...(E as object), OWNER_EMAIL: ownerAddr } as Env;
    await expect(
      eraseMember(OWNED, u.userId, await adminMember()),
    ).rejects.toMatchObject({ code: "member_active" });
    expect(await userRow(u.userId)).toMatchObject({
      email: ownerAddr,
      erased_at: null,
    });
    expect(await erasedAudits(u.userId)).toEqual([]);
  });

  it("works on a spaces-on install too", async () => {
    const u = await removed();
    expect((await erase(u.userId, admin.cookie, SPACES)).status).toBe(204);
  });
});

/** The admin as a Member (for the service calls the race tests make). */
async function adminMember() {
  const m = await getUser(env, admin.userId);
  if (!m) throw new Error("no admin");
  return m;
}

describe("POST R.memberErase(id): what goes and what stays", () => {
  it.each([
    ["spaces off", OFF],
    ["spaces on", SPACES],
  ] as const)(
    "%s: every per-user row goes; the row id, Google link and authorship stay",
    async (_, E) => {
      const u = await fullyLoaded();
      const readMine = () =>
        getDb(E)
          .select(artifactColumns)
          .from(artifacts)
          .where(eq(artifacts.id, u.mine))
          .get();
      const mineBefore = await readMine();
      expect(mineBefore?.ownerId).toBe(u.userId);
      const created = await one(
        "select * from shares where artifact_id = ? and created_by = ?",
        u.other,
        u.userId,
      );
      const before = await userRow(u.userId);
      expect(await leftovers(u.userId, u.email)).toEqual(ALL);
      expect(await personalName(u.userId)).toBe(u.email.split("@")[0]);

      const r = await erase(u.userId, admin.cookie, E);
      expect(r.status).toBe(204);

      expect(await leftovers(u.userId, u.email)).toEqual(NONE);
      const after = await userRow(u.userId);
      expect(after).toMatchObject({
        email: placeholder(u.userId),
        name: "",
        display_name: null,
        handle: null,
        last_seen_at: null,
        status: "removed",
        role: "member",
        removed_by_sync: 0,
        guest_lapsed: 0,
        google_relink: 0,
        restricted_manual: 0,
        session_epoch: (before?.session_epoch as number) + 1,
      });
      expect(after?.erased_at).toEqual(expect.any(Number));
      expect(after?.status_changed_at).toBe(after?.erased_at);
      expect(await personalName(u.userId)).toBe("");
      // The personal space row itself stays (every user has one).
      expect(
        await count("select count(*) n from spaces where id = ?", u.userId),
      ).toBe(1);
      // Authorship and every other active page field stay intact.
      expect(await readMine()).toEqual(mineBefore);
      expect(
        await one(
          "select * from shares where artifact_id = ? and created_by = ?",
          u.other,
          u.userId,
        ),
      ).toEqual(created);
      // The Google identity: the same subject, still on this row.
      expect(
        await one(
          "select user_id from identities where provider = 'google' and subject = ?",
          u.sub,
        ),
      ).toEqual({ user_id: u.userId });
    },
  );

  it("erases indexed words, skips their old comments on replay, and purges the remaining page keywords", async () => {
    const u = await login(uniq("er-words"), "member");
    const page = await art(owner.userId, owner.userId);
    const stub = runtimeStub(OFF, page);
    for (const [ref, body] of [
      [u.userId, "saffron"],
      [owner.userId, "cobalt"],
    ] as const) {
      await stub.commentsAdd({
        actor: { kind: "user", ref, typed: true },
        rate: ref,
        anchor: { kind: "note" },
        version: 1,
        body,
      });
    }
    const words = (userId: string) =>
      count(
        "select count(*) n from user_words where artifact_id=? and user_id=?",
        page,
        userId,
      );
    // Read the child table directly so orphan keywords would also fail.
    const terms = (term: string) =>
      count("select count(*) n from user_words_search where term=?", term);
    expect(await words(u.userId)).toBe(1);
    expect(await terms("saffron")).toBe(2);
    expect((await remove(u.userId, admin.cookie)).status).toBe(204);
    expect((await erase(u.userId, admin.cookie)).status).toBe(204);
    expect(await words(u.userId)).toBe(0);
    expect(await terms("saffron")).toBe(0);

    expect(await words(owner.userId)).toBe(1);
    expect(await terms("cobalt")).toBe(2);
    for (let retry = 0; retry < 2; retry++) {
      expect(await stub.backfillWords(0)).toBeNull();
      expect(await words(u.userId)).toBe(0);
      expect(await terms("saffron")).toBe(0);
      expect(await words(owner.userId)).toBe(1);
      expect(await terms("cobalt")).toBe(2);
    }
    // A repeat erase also cleans up entries written by a pre-fix installation.
    await env.DB.prepare(
      `insert into user_words(artifact_id,thread_id,comment_id,kind,user_id,at,text,guest_text,eligible,keywords,guest_keywords)
       values(?,'old','old','typed_comment',?,'now','saffron','saffron',0,'["saffron"]','["saffron"]')`,
    )
      .bind(page, u.userId)
      .run();
    expect(await terms("saffron")).toBe(2);
    expect((await erase(u.userId, admin.cookie)).status).toBe(204);
    expect(await terms("saffron")).toBe(0);
    expect(await words(u.userId)).toBe(0);
    expect(await terms("cobalt")).toBe(2);
    expect(await purgeNow(OFF, page)).toBe(true);
    expect(await words(owner.userId)).toBe(0);
    expect(await terms("cobalt")).toBe(0);
  });

  it("audited once as user.erased by the admin, with no address or name in the row", async () => {
    const u = await fullyLoaded();
    expect((await erase(u.userId, admin.cookie)).status).toBe(204);
    const rows = await erasedAudits(u.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_kind: "user",
      actor_id: admin.userId,
      target_type: "user",
    });
    const raw = await one<Record<string, unknown>>(
      "select * from audit_events where target_id = ? and action = 'user.erased'",
      u.userId,
    );
    const text = JSON.stringify(raw);
    expect(text).not.toContain("@");
    expect(text).not.toContain("Erin");
    expect(text).not.toContain(u.email.split("@")[0]);
    // Through the log: the schema knows the action.
    const log = PageSchema(AuditEventSchema).parse(
      await (await call(OFF, `${R.audit}?limit=100`, owner.cookie)).json(),
    );
    expect(
      log.items.find(
        (e) => e.action === "user.erased" && e.target.id === u.userId,
      ),
    ).toBeTruthy();
  });

  it("idempotent: a second erase is 204 with no second audit row and no change", async () => {
    const u = await removed();
    expect((await erase(u.userId, admin.cookie)).status).toBe(204);
    const once = await userRow(u.userId);
    expect((await erase(u.userId, admin.cookie)).status).toBe(204);
    expect((await erase(u.userId, owner.cookie)).status).toBe(204);
    expect(await userRow(u.userId)).toEqual(once);
    expect(await erasedAudits(u.userId)).toHaveLength(1);
  });

  it("a lapsed guest and a directory-deleted row can be erased; the flags clear", async () => {
    const g = await login(uniq("er-lapsed", "x.com"), "guest");
    await env.DB.prepare(
      "update users set status = 'removed', guest_lapsed = 1 where id = ?",
    )
      .bind(g.userId)
      .run();
    expect((await erase(g.userId, admin.cookie)).status).toBe(204);
    expect(await userRow(g.userId)).toMatchObject({ guest_lapsed: 0 });
    const d = await login(uniq("er-dir", "a.com"), "member");
    await setUserStatus(
      env,
      d.userId,
      "removed",
      "directory_delete",
      SYSTEM_ACTOR,
    );
    expect((await userRow(d.userId))?.removed_by_sync).toBe(1);
    expect((await erase(d.userId, admin.cookie)).status).toBe(204);
    expect(await userRow(d.userId)).toMatchObject({
      removed_by_sync: 0,
      email: placeholder(d.userId),
    });
  });

  it("erased people leave the Departed list; restore is 409 member_erased", async () => {
    const u = await removed();
    const listed = async () =>
      MemberSchema.array()
        .parse(
          await (
            await call(OFF, `${R.members}?status=removed`, admin.cookie)
          ).json(),
        )
        .map((m) => m.id);
    expect(await listed()).toContain(u.userId);
    expect((await erase(u.userId, admin.cookie)).status).toBe(204);
    expect(await listed()).not.toContain(u.userId);
    const r = await call(OFF, R.memberRestore(u.userId), admin.cookie, {
      method: "POST",
    });
    expect(r.status).toBe(409);
    expect((await errOf(r)).code).toBe("member_erased");
    expect((await userRow(u.userId))?.status).toBe("removed");
  });

  it("grant revocation failing after the batch still leaves the row erased (logged)", async () => {
    const u = await removed();
    vi.spyOn(oauthApiModule, "revokeAllGrants").mockRejectedValue(
      new Error("kv down"),
    );
    expect((await erase(u.userId, admin.cookie)).status).toBe(204);
    expect((await userRow(u.userId))?.erased_at).toEqual(expect.any(Number));
  });
});

describe("POST R.memberErase(id): artifacts left", () => {
  it.each([
    ["live", false, { live: 1, deleted: 0 }],
    ["in the trash", true, { live: 0, deleted: 1 }],
  ] as const)(
    "%s: 409 member_owns_artifacts with counts, nothing changed",
    async (_, deleted, want) => {
      const u = await fullyLoaded();
      await art(u.userId, u.userId, deleted);
      const before = await userRow(u.userId);
      const r = await erase(u.userId, admin.cookie);
      expect(r.status).toBe(409);
      const e = await errOf(r);
      expect(e.code).toBe("member_owns_artifacts");
      expect(MemberOwnsArtifactsDetailsSchema.parse(e.details)).toEqual(want);
      expect(await userRow(u.userId)).toEqual(before);
      expect(await leftovers(u.userId, u.email)).toEqual(ALL);
      expect(await erasedAudits(u.userId)).toEqual([]);
    },
  );
});

/**
 * `env` whose next DB.batch first runs `race` (on the real env): something
 * that commits between erase's prechecks and its batch.
 */
function racing(race: () => Promise<unknown>): Env {
  let fired = false;
  const db = new Proxy(env.DB, {
    get(t, k) {
      if (k === "batch")
        return async (stmts: D1PreparedStatement[]) => {
          if (!fired) {
            fired = true;
            await race();
          }
          return t.batch(stmts);
        };
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { ...(env as object), DB: db } as Env;
}

describe("races: each rule is re-checked inside the batch", () => {
  /** A directory-removed member with a Google link, as sync leaves them. */
  async function syncRemoved() {
    const u = await fullyLoaded();
    await env.DB.prepare("update users set removed_by_sync = 1 where id = ?")
      .bind(u.userId)
      .run();
    return u;
  }

  it("a sync revive commits first: 409 member_active, nothing wiped", async () => {
    const u = await syncRemoved();
    // Between erase's read of the row and its claim: the first claim wins
    // for whoever commits first (a revive after it is refused).
    const E = hookAfterFirstD1(env, async () => {
      await reviveFromSync(env, u.userId, u.sub, u.email);
    });
    await expect(
      eraseMember(E, u.userId, await adminMember()),
    ).rejects.toMatchObject({ code: "member_active" });
    expect(await userRow(u.userId)).toMatchObject({
      status: "active",
      email: u.email,
      erased_at: null,
    });
    // Their memberships, credentials rows and shares are untouched.
    expect(await leftovers(u.userId, u.email)).toEqual(ALL);
    expect(await personalName(u.userId)).toBe(u.email.split("@")[0]);
    expect(await erasedAudits(u.userId)).toEqual([]);
  });

  it("the claim commits first: a sync revive changes nothing, and erase finishes", async () => {
    const u = await syncRemoved();
    expect(await claimErase(env, u.userId, 1, "")).toBe(true);
    expect(await reviveFromSync(env, u.userId, u.sub, u.email)).toBe(false);
    expect((await userRow(u.userId))?.status).toBe("removed");
    expect((await erase(u.userId, admin.cookie)).status).toBe(204);
    expect((await userRow(u.userId))?.erased_at).toEqual(expect.any(Number));
  });

  it("erase commits first: the revive changes nothing, the row stays erased", async () => {
    const u = await syncRemoved();
    expect((await erase(u.userId, admin.cookie)).status).toBe(204);
    const erased = await userRow(u.userId);
    expect(await reviveFromSync(env, u.userId, u.sub, u.email)).toBe(false);
    expect(await userRow(u.userId)).toEqual(erased);
  });

  it("an artifact lands in their personal space first: 409 member_owns_artifacts, nothing wiped", async () => {
    const u = await fullyLoaded();
    const before = await userRow(u.userId);
    const E = racing(() => art(u.userId, u.userId, true));
    await expect(
      eraseMember(E, u.userId, await adminMember()),
    ).rejects.toMatchObject({
      code: "member_owns_artifacts",
      details: { live: 0, deleted: 1 },
    });
    expect(await userRow(u.userId)).toEqual(before);
    expect(await leftovers(u.userId, u.email)).toEqual(ALL);
  });

  it("a promotion to admin lands first: 403 owner_only for an admin, nothing wiped", async () => {
    const u = await fullyLoaded();
    const E = racing(() =>
      env.DB.prepare("update users set role = 'admin' where id = ?")
        .bind(u.userId)
        .run(),
    );
    await expect(
      eraseMember(E, u.userId, await adminMember()),
    ).rejects.toMatchObject({ code: "owner_only" });
    expect(await leftovers(u.userId, u.email)).toEqual(ALL);
    expect((await userRow(u.userId))?.erased_at).toBeNull();
  });

  it("another erase lands first: 204, one audit row", async () => {
    const u = await removed();
    const me = await adminMember();
    const E = racing(() => eraseMember(env, u.userId, me));
    await eraseMember(E, u.userId, me);
    expect(await erasedAudits(u.userId)).toHaveLength(1);
  });

  it("an invite of the address before erase restores them; after erase it makes a new person with nothing of theirs", async () => {
    const u = await fullyLoaded();
    const invite = () =>
      call(OFF, R.members, admin.cookie, {
        method: "POST",
        body: { email: u.email, role: "member" },
      });
    // #2520: before erase an invite restores them; remove them again to erase.
    const first = await invite();
    expect(first.status).toBe(200);
    await env.DB.prepare("update users set status = 'removed' where id = ?")
      .bind(u.userId)
      .run();
    expect((await erase(u.userId, admin.cookie)).status).toBe(204);
    const second = await invite();
    expect(second.status).toBe(201);
    const fresh = MemberSchema.parse(await second.json()).id;
    expect(fresh).not.toBe(u.userId);
    expect(await leftovers(fresh, u.email)).toMatchObject({
      sharesTo: 0,
      spaceMembers: 0,
      tokens: 0,
      googleIdentity: 0,
    });
    // The old row is untouched by the invite.
    expect(await userRow(u.userId)).toMatchObject({
      email: placeholder(u.userId),
      status: "removed",
    });
  });
});

describe("directory sync after erase", () => {
  const D = direct();
  const gu = (id: string, primaryEmail: string): GoogleUser => ({
    id,
    primaryEmail,
    suspended: false,
    deleted: false,
    isAdmin: false,
    customerId: "C0123",
  });
  /** Directory sync's listing of one page (bindPage, then applyUsers). */
  const list = async (u: GoogleUser) => {
    await bindPage(D, [u], { tenant: "a.com", allowEmail: false });
    await applyUsers(D, [u], { tenant: "a.com" });
  };
  const idsAt = (email: string) =>
    env.DB.prepare("select id from users where email = ?")
      .bind(email)
      .all<{ id: string }>()
      .then((r) => r.results.map((x) => x.id));

  it.each([
    ["an admin's removal", false],
    ["a directory removal", true],
  ] as const)(
    "%s: the same Google account still listed active is blocked, as a new row or a revive, until the link is reset",
    async (_, bySync) => {
      const email = uniq("er-sync", "a.com").toLowerCase();
      const sub = `g-er-sync-${newId()}`;
      const u = await login(email, "member");
      await linkGoogle(sub, u.userId);
      if (bySync)
        await setUserStatus(
          env,
          u.userId,
          "removed",
          "directory_delete",
          SYSTEM_ACTOR,
        );
      else expect((await remove(u.userId, admin.cookie)).status).toBe(204);
      expect((await erase(u.userId, admin.cookie)).status).toBe(204);
      const erased = await userRow(u.userId);
      await list(gu(sub, email));
      await list(gu(sub, email));
      expect(await idsAt(email)).toEqual([]);
      expect(await userRow(u.userId)).toEqual(erased);
      expect(
        await count(
          "select count(*) n from identities where provider = 'google' and subject = ?",
          sub,
        ),
      ).toBe(1);
    },
  );

  it("a different Google account at the same address gets a fresh row with none of theirs", async () => {
    const u = await fullyLoaded();
    expect((await erase(u.userId, admin.cookie)).status).toBe(204);
    const newSub = `g-er-new-${newId()}`;
    await list(gu(newSub, u.email));
    const ids = await idsAt(u.email);
    expect(ids).toHaveLength(1);
    const fresh = ids[0] ?? "";
    expect(fresh).not.toBe(u.userId);
    expect(await leftovers(fresh, u.email)).toEqual({
      ...NONE,
      googleIdentity: 1,
    });
    expect(
      await one(
        "select user_id from identities where provider = 'google' and subject = ?",
        newSub,
      ),
    ).toEqual({ user_id: fresh });
    // The erased row keeps its own identity and stays erased.
    expect(await userRow(u.userId)).toMatchObject({
      email: placeholder(u.userId),
      status: "removed",
    });
  });
});

describe("Google login after erase, and the way back (reset the Google link)", () => {
  const SESSION = sessionCookieName(env);
  const D = direct();
  const raw = (path: string, cookie: string | null) =>
    fetchAndWait(
      app,
      new Request(`http://app.localhost${path}`, {
        redirect: "manual",
        headers: {
          "x-oa-request": "1",
          "sec-fetch-site": "same-origin",
          ...(cookie ? { cookie } : {}),
        },
      }),
      D,
    );
  /** A full Google sign-in by subject `sub-<email>` (the fake Google). */
  async function googleSignIn(g: FakeGoogle, email: string) {
    const start = await raw(`${AUTH.loginGoogle}?next=/a/x`, null);
    expect(start.status).toBe(302);
    const u = new URL(start.headers.get("location") ?? "");
    const state =
      start.headers
        .getSetCookie()
        .find((c) => /oa_oidc_/.test(c))
        ?.split(";")[0] ?? "";
    const code = g.issueCode(
      { nonce: u.searchParams.get("nonce"), email, sub: `sub-${email}` },
      u.searchParams.get("code_challenge") as string,
    );
    const r = await raw(
      `${AUTH.callbackGoogle}?state=${u.searchParams.get("state")}&code=${code}`,
      state,
    );
    const admitted =
      r.headers.get("location") === "/a/x" &&
      r.headers
        .getSetCookie()
        .some((c) => c.startsWith(`${SESSION}=`) && !/Max-Age=0/i.test(c));
    return admitted;
  }
  const idsAt = (email: string) =>
    env.DB.prepare("select id from users where email = ?")
      .bind(email)
      .all<{ id: string }>()
      .then((r) => r.results.map((x) => x.id));
  const resetLink = (id: string, who: U) =>
    call(D, R.memberIdentity(id, "google"), who.cookie, { method: "DELETE" });

  it("a newly signed-in Google member gets one Welcome, at that first sign-in only (#2632)", async () => {
    const g = await fakeGoogle();
    const email = uniq("wl-g", "a.com").toLowerCase();
    expect(await googleSignIn(g, email)).toBe(true);
    const [id] = await idsAt(email);
    const welcomes = () =>
      count(
        "select count(*) n from artifacts where owner_id = ? and title = 'Welcome'",
        id ?? "",
      );
    expect(await welcomes()).toBe(1);
    // Their own sign-ins afterwards never seed another.
    expect(await googleSignIn(g, email)).toBe(true);
    expect(await welcomes()).toBe(1);
  });

  /** A person who signed in with Google, then was removed and erased. */
  async function erasedGoogleUser(g: FakeGoogle) {
    const email = uniq("er-g", "a.com").toLowerCase();
    expect(await googleSignIn(g, email)).toBe(true);
    const [id] = await idsAt(email);
    if (!id) throw new Error("no row");
    expect((await remove(id, admin.cookie, D)).status).toBe(204);
    expect((await erase(id, admin.cookie, D)).status).toBe(204);
    return { email, id };
  }

  it("the kept link refuses that Google account on login; no new row at the address", async () => {
    const g = await fakeGoogle();
    const { email, id } = await erasedGoogleUser(g);
    expect(await googleSignIn(g, email)).toBe(false);
    expect(await idsAt(email)).toEqual([]);
    expect(await userRow(id)).toMatchObject({
      email: placeholder(id),
      status: "removed",
    });
  });

  it("an admin resets the erased row's Google link: the next Google login makes a new, empty row; the erased row stays erased", async () => {
    const g = await fakeGoogle();
    const { email, id } = await erasedGoogleUser(g);
    const before = await userRow(id);
    expect((await resetLink(id, admin)).status).toBe(204);
    const after = await userRow(id);
    // Still erased: placeholder, erased_at, and no relink flag that could
    // ever bind the address back to this row.
    expect(after).toMatchObject({
      email: placeholder(id),
      status: "removed",
      name: "",
      erased_at: before?.erased_at,
      google_relink: 0,
    });
    expect(
      await count("select count(*) n from identities where user_id = ?", id),
    ).toBe(0);
    expect(await googleSignIn(g, email)).toBe(true);
    const ids = await idsAt(email);
    expect(ids).toHaveLength(1);
    const fresh = ids[0] ?? "";
    expect(fresh).not.toBe(id);
    expect(await leftovers(fresh, email)).toEqual({
      ...NONE,
      googleIdentity: 1,
    });
    expect(
      await count(
        "select count(*) n from artifacts where owner_id = ? or space_id = ?",
        fresh,
        fresh,
      ),
      // Empty but for their own Welcome, seeded at their first sign-in (#2632).
    ).toBe(1);
    expect(await userRow(id)).toEqual(after);
  });

  it("after a reset, the next sync listing that Google user makes a new row too", async () => {
    const g = await fakeGoogle();
    const { email, id } = await erasedGoogleUser(g);
    expect((await resetLink(id, owner)).status).toBe(204);
    const gu: GoogleUser = {
      id: `sub-${email}`,
      primaryEmail: email,
      suspended: false,
      deleted: false,
      isAdmin: false,
      customerId: "C0123",
    };
    await bindPage(D, [gu], { tenant: "a.com", allowEmail: false });
    await applyUsers(D, [gu], { tenant: "a.com" });
    const ids = await idsAt(email);
    expect(ids).toHaveLength(1);
    expect(ids[0]).not.toBe(id);
    expect(
      await one(
        "select user_id from identities where provider = 'google' and subject = ?",
        `sub-${email}`,
      ),
    ).toEqual({ user_id: ids[0] });
    expect(await userRow(id)).toMatchObject({
      email: placeholder(id),
      status: "removed",
      google_relink: 0,
    });
  });
});

it("reclaims a member's assigned share without reducing purchased credits (#5579)", async () => {
  const { userId } = await removed();
  const scope = newId();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO ai_credit_accounts(scope_id, prepaid_balance_micro_usd, updated_at) VALUES (?, 7500000, ?)",
    ).bind(scope, Date.now()),
    ...[userId, owner.userId].map((id) =>
      env.DB.prepare(
        "INSERT INTO ai_credit_allocations(scope_id, user_id, remaining_micro_usd, revision, updated_at) VALUES (?, ?, 500000, ?, ?)",
      ).bind(scope, id, newId(), Date.now()),
    ),
  ]);
  expect((await erase(userId, admin.cookie)).status).toBe(204);
  expect(
    (
      await env.DB.prepare(
        "SELECT user_id, remaining_micro_usd FROM ai_credit_allocations WHERE scope_id = ?",
      )
        .bind(scope)
        .all()
    ).results,
  ).toEqual([{ user_id: owner.userId, remaining_micro_usd: 500000 }]);
  expect(
    await env.DB.prepare(
      "SELECT prepaid_balance_micro_usd FROM ai_credit_accounts WHERE scope_id = ?",
    )
      .bind(scope)
      .first("prepaid_balance_micro_usd"),
  ).toBe(7500000);
});

it("wipes Knowledge Graph PII and nulls actor references on member erasure (#5718)", async () => {
  const email = `kg-erase-${newId().slice(0, 8).toLowerCase()}@acme.example`;
  const { userId } = await login(email, "member");
  const artId = newId();
  const targetId = newId();
  const emailEntId = newId();
  const domainEntId = newId();
  const linkId = newId();
  const ruleId = newId();
  const now = Date.now();

  await env.DB.batch([
    env.DB.prepare("UPDATE users SET status = 'removed' WHERE id = ?").bind(
      userId,
    ),
    env.DB.prepare(
      "INSERT INTO artifacts(id, owner_id, title, format, current_version, created_at, updated_at) VALUES (?, ?, 'Owner Doc', 'markdown', 1, ?, ?), (?, ?, 'Target Doc', 'markdown', 1, ?, ?)",
    ).bind(artId, owner.userId, now, now, targetId, owner.userId, now, now),
    env.DB.prepare(
      "INSERT INTO entities(id, kind, canonical_key, display_name, created_at, updated_at) VALUES (?, 'person', ?, 'Erase Me', ?, ?)",
    ).bind(emailEntId, `email:${email}`, now, now),
    env.DB.prepare(
      "INSERT INTO entities(id, kind, canonical_key, display_name, created_at, updated_at) VALUES (?, 'company', 'domain:kg-erase-co.example', 'kg-erase-co.example', ?, ?)",
    ).bind(domainEntId, now, now),
    env.DB.prepare(
      "INSERT INTO artifact_entities(artifact_id, entity_id, source, status, confidence, evidence, created_by, reviewed_by, reviewed_at, created_at, updated_at) VALUES (?, ?, 'explicit', 'confirmed', 1.0, ?, ?, ?, ?, ?, ?)",
    ).bind(artId, emailEntId, email, userId, userId, now, now, now),
    env.DB.prepare(
      "INSERT INTO artifact_entities(artifact_id, entity_id, source, status, confidence, evidence, created_by, reviewed_by, reviewed_at, created_at, updated_at) VALUES (?, ?, 'auto_domain', 'confirmed', 1.0, ?, ?, ?, ?, ?, ?)",
    ).bind(artId, domainEntId, email, userId, userId, now, now, now),
    env.DB.prepare(
      "INSERT INTO artifact_links(id, source_artifact_id, target_artifact_id, link_kind, created_by, created_at, updated_at) VALUES (?, ?, ?, 'supersedes_decision', ?, ?, ?)",
    ).bind(linkId, artId, targetId, userId, now, now),
    env.DB.prepare(
      "INSERT INTO kg_auto_extract_rules(id, scope_kind, scope_id, enabled, updated_by, created_at, updated_at) VALUES (?, 'channel', 'kg-erase-ch', 1, ?, ?, ?)",
    ).bind(ruleId, userId, now, now),
  ]);

  expect((await erase(userId, admin.cookie)).status).toBe(204);

  // Person email entity is deleted (cascading its artifact_entities link).
  expect(
    await env.DB.prepare("SELECT count(*) as n FROM entities WHERE id = ?")
      .bind(emailEntId)
      .first("n"),
  ).toBe(0);
  // Domain entity stays, but evidence + actor references are wiped.
  expect(
    await env.DB.prepare(
      "SELECT evidence, created_by, reviewed_by FROM artifact_entities WHERE artifact_id = ? AND entity_id = ?",
    )
      .bind(artId, domainEntId)
      .first(),
  ).toEqual({ evidence: null, created_by: null, reviewed_by: null });
  expect(
    await env.DB.prepare("SELECT created_by FROM artifact_links WHERE id = ?")
      .bind(linkId)
      .first(),
  ).toEqual({ created_by: null });
  expect(
    await env.DB.prepare(
      "SELECT updated_by FROM kg_auto_extract_rules WHERE id = ?",
    )
      .bind(ruleId)
      .first(),
  ).toEqual({ updated_by: null });
});
