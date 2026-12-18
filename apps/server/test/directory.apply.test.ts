// P3 T14: applying directory state by identity (never by email). Group diffs
// recompute synced space roles and restriction flags; users are matched only
// through identities('google', id); a recycled address never inherits
// anything; sign-in refreshes one user's groups.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { withCap } from "../src/auth/authz.js";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import { authConfig } from "../src/auth/config.js";
import { setProviderEnabled } from "../src/auth/provider-sessions.js";
import { billingContactId } from "../src/billing/contact.js";
import {
  applyGroupDiff,
  DIFF_CHUNK,
  applyUsers as rawApplyUsers,
} from "../src/directory/apply.js";
import { bindPage as rawBindPage } from "../src/directory/binding.js";
import type { GoogleUser } from "../src/directory/google.js";
import { SignInRefused } from "../src/directory/signin.js";
import { SyncEngine } from "../src/directory/sync.js";
import type { DirectorySync } from "../src/directory/sync-do.js";
import type { Env } from "../src/env.js";
import {
  checkDirectorySignIn,
  SYNC_DO_NAME,
} from "../src/services/directory.js";
import {
  admit,
  codeEligibility,
  linkEligibility,
} from "../src/services/identity.js";
import { SYSTEM_ACTOR } from "../src/services/members.js";
import {
  getMismatchOwner,
  getUser,
  upsertOnLogin,
} from "../src/services/users.js";
import {
  completeDirectoryApplyFixture,
  direct,
  completeErasedCutoffFixture as eraseMember,
  mailer,
  completeRemovedCutoffFixture as removeMember,
  completeIdentityResetFixture as resetIdentity,
  seedShare,
  seedUser,
  completeStatusCutoffFixture as setUserStatus,
  uniq,
} from "./auth-helpers.js";
import {
  connect,
  directEnv,
  hostedEnv,
  hostedProps,
  registerInstall,
  resetDirectory,
} from "./directory-helpers.js";
import {
  type FakeDirectory,
  fakeDirectory,
} from "./fixtures/fake-directory.js";
import { login } from "./helpers.js";

const applyUsers = (...args: Parameters<typeof rawApplyUsers>) =>
  completeDirectoryApplyFixture(args[0], () => rawApplyUsers(...args));

const bindPage = (...args: Parameters<typeof rawBindPage>) =>
  completeDirectoryApplyFixture(args[0], () => rawBindPage(...args));

const MIN = 60_000;
const SYNC = { kind: "sync", id: null } as const;
let g: FakeDirectory;
let e: Env;
let owner: { cookie: string; userId: string; email: string };
let adminSub: string;

const stub = () => {
  const ns = env.DIRECTORY_SYNC as NonNullable<Env["DIRECTORY_SYNC"]>;
  return ns.get(
    ns.idFromName(SYNC_DO_NAME),
  ) as unknown as DurableObjectStub<DirectorySync>;
};
const inDo = <T>(f: (s: DurableObjectState) => T | Promise<T>) =>
  runInDurableObject(stub(), (_i, s) => f(s));
/**
 * Alarms at `now` until no lane may run (done, or backing off). One DO call
 * for the whole loop, a fresh engine per alarm (as the DO builds one): two
 * round-trips per alarm made directory.sync time out under suite load (#617).
 */
async function drain(now: number) {
  const done = await inDo(async (s) => {
    for (let i = 0; i < 80; i++) {
      await completeDirectoryApplyFixture(e, () =>
        new SyncEngine(e, s.storage).alarm(now),
      );
      if (!new SyncEngine(e, s.storage).due(now)) return true;
    }
    return false;
  });
  if (!done) throw new Error("run never finished");
}

const one = <T>(q: string, ...a: unknown[]) =>
  env.DB.prepare(q)
    .bind(...a)
    .first<T>();
const all = async <T>(q: string, ...a: unknown[]) =>
  (
    await env.DB.prepare(q)
      .bind(...a)
      .all<T>()
  ).results;

const userByIdentity = async (sub: string) =>
  one<{ id: string; email: string; status: string }>(
    `select u.id, u.email, u.status from identities i join users u on u.id = i.user_id
     where i.provider = 'google' and i.subject = ?`,
    sub,
  );
const sharesFor = (email: string) =>
  all<{ artifact_id: string }>(
    "select artifact_id from shares where email = ?",
    email,
  );
const listMine = (uid: string) =>
  all<{ id: string }>("select id from artifacts where space_id = ?", uid);
const spaceRolesOf = (uid: string) =>
  all<{ space_id: string; role: string; source: string }>(
    "select space_id, role, source from space_members where user_id = ? order by space_id, source",
    uid,
  );
const syncRole = async (space: string, uid: string) =>
  (
    await one<{ role: string }>(
      "select role from space_members where space_id = ? and user_id = ? and source = 'sync'",
      space,
      uid,
    )
  )?.role ?? null;
const restrictedSync = async (uid: string) =>
  (
    await one<{ r: number }>(
      "select restricted_sync r from users where id = ?",
      uid,
    )
  )?.r;
const statusOf = async (uid: string) =>
  (await one<{ status: string }>("select status from users where id = ?", uid))
    ?.status;
/** When the user's UserPresence recorded a revocation (0: never). */
const revokedAt = async (uid: string) => {
  const ns = env.USER_PRESENCE as NonNullable<Env["USER_PRESENCE"]>;
  const v = await runInDurableObject(ns.get(ns.idFromName(uid)), (_i, s) => {
    try {
      return s.storage.sql
        .exec("select revoked_at from state where id = 1")
        .toArray()[0]?.revoked_at;
    } catch {
      return 0;
    }
  });
  return Number(v ?? 0);
};

async function sharedSpace(): Promise<string> {
  const id = newId();
  await env.DB.prepare(
    "insert into spaces (id, kind, name, public_links, created_at) values (?, 'shared', ?, 0, ?)",
  )
    .bind(id, `s-${id}`, Date.now())
    .run();
  return id;
}
async function group(id = `grp-${crypto.randomUUID()}`) {
  await env.DB.prepare(
    "insert or ignore into directory_groups (group_id, email) values (?, ?)",
  )
    .bind(id, `${id}@a.com`)
    .run();
  return id;
}
const mapSpace = (space: string, gid: string, role: string) =>
  env.DB.prepare(
    "insert into group_mappings (space_id, group_id, group_email, role) values (?, ?, ?, ?)",
  )
    .bind(space, gid, `${gid}@a.com`, role)
    .run();
const mapOrg = (gid: string, role: string) =>
  env.DB.prepare(
    "insert into org_group_mappings (group_id, group_email, role) values (?, ?, ?)",
  )
    .bind(gid, `${gid}@a.com`, role)
    .run();
const restrict = (gid: string) =>
  env.DB.prepare(
    "insert into restricted_groups (group_id, group_email, created_at) values (?, ?, ?)",
  )
    .bind(gid, `${gid}@a.com`, Date.now())
    .run();

beforeEach(async () => {
  await resetDirectory();
  await env.DB.batch([
    // Each directory fixture starts with its own single active owner.
    env.DB.prepare("update users set role = 'member' where role = 'owner'"),
    env.DB.prepare("delete from settings where key = 'billing.contact_id'"),
    env.DB.prepare("delete from org_group_mappings"),
    env.DB.prepare("delete from group_mappings"),
    env.DB.prepare("delete from restricted_groups"),
    env.DB.prepare("delete from directory_members"),
    env.DB.prepare("delete from directory_groups"),
  ]);
  await inDo(async (s) => {
    for (const t of ["kv", "seen", "dirty", "held"])
      s.storage.sql.exec(`delete from ${t}`);
    await s.storage.deleteAlarm();
  });
  await registerInstall();
  g = fakeDirectory();
  e = directEnv(mailer().env);
  const email = uniq("apply-owner");
  owner = { ...(await login(email, "owner")), email };
  adminSub = `g-admin-${crypto.randomUUID()}`;
  g.addUser({ id: adminSub, primaryEmail: uniq("super"), isAdmin: true });
});
afterEach(() => vi.restoreAllMocks());

async function connected(t0: number) {
  const r = await connect(e, owner.cookie, g, { sub: adminSub });
  expect(r.ok).toBe(true);
  await drain(t0);
}

describe("applyGroupDiff", () => {
  it("two groups → max role; removal from one keeps the other, no revoke", async () => {
    const s = await sharedSpace();
    const [ga, gb] = [await group(), await group()];
    await mapSpace(s, ga, "viewer");
    await mapSpace(s, gb, "editor");
    const u = await seedUser(uniq("two"), "member");
    await applyGroupDiff(env, ga, [u], [], SYNC);
    expect(await syncRole(s, u)).toBe("viewer");
    await applyGroupDiff(env, gb, [u], [], SYNC);
    expect(await syncRole(s, u)).toBe("editor");
    const out = await applyGroupDiff(env, ga, [], [u], SYNC);
    expect(out.narrowed).toEqual([]);
    expect(await syncRole(s, u)).toBe("editor");
    expect(await revokedAt(u)).toBe(0);
    // Then the editor group goes too: the row is gone and the user narrowed.
    const out2 = await applyGroupDiff(env, gb, [], [u], SYNC);
    expect(out2.narrowed).toEqual([u]);
    expect(await syncRole(s, u)).toBeNull();
    expect(await revokedAt(u)).toBeGreaterThan(0);
  });

  it("an Every-space group writes directory_members only, no space_members rows, and nothing for personal spaces", async () => {
    const go = await group();
    await mapOrg(go, "editor");
    const u = await seedUser(uniq("every"), "member");
    await applyGroupDiff(env, go, [u], [], SYNC);
    expect(
      await all(
        "select 1 from directory_members where group_id = ? and user_id = ?",
        go,
        u,
      ),
    ).toHaveLength(1);
    expect(await spaceRolesOf(u)).toEqual([]);
  });

  it("removal from an Every-space group narrows that user", async () => {
    const go = await group();
    await mapOrg(go, "viewer");
    const [u, v] = [
      await seedUser(uniq("everyr"), "member"),
      await seedUser(uniq("everyk"), "member"),
    ];
    await applyGroupDiff(env, go, [u, v], [], SYNC);
    const out = await applyGroupDiff(env, go, [], [u], SYNC);
    expect(out.narrowed).toEqual([u]);
    expect(await revokedAt(u)).toBeGreaterThan(0);
    expect(await revokedAt(v)).toBe(0);
  });

  it("restricted group membership (by groupId) sets users.restricted_sync and caps", async () => {
    const gr = await group();
    await restrict(gr);
    const u = await seedUser(uniq("restr"), "member");
    await applyGroupDiff(env, gr, [u], [], SYNC);
    expect(await restrictedSync(u)).toBe(1);
    expect(await revokedAt(u)).toBeGreaterThan(0);
    await applyGroupDiff(env, gr, [], [u], SYNC);
    expect(await restrictedSync(u)).toBe(0);
  });

  it("an owner or admin in a restricted group is skipped and logged", async () => {
    const gr = await group();
    await restrict(gr);
    const a = await seedUser(uniq("radmin"), "admin");
    await applyGroupDiff(env, gr, [a, owner.userId], [], SYNC);
    expect(await restrictedSync(a)).toBe(0);
    expect(await restrictedSync(owner.userId)).toBe(0);
    const rows = await all<{ target_id: string; detail: string }>(
      "select target_id, detail from audit_events where action = 'directory.sync' and target_type = 'user' and target_id in (?, ?)",
      a,
      owner.userId,
    );
    expect(rows.map((r) => r.target_id).sort()).toEqual(
      [a, owner.userId].sort(),
    );
    expect(JSON.parse(rows[0]?.detail ?? "{}")).toMatchObject({
      skipped: "restrict_admin",
      groupId: gr,
    });
  });
});

describe("users by identity", () => {
  it("recycled email: new Bob gets a new row and an empty personal space, no shares, no memberships", async () => {
    const bob = uniq("bob");
    const oldSub = `g-oldbob-${crypto.randomUUID()}`;
    g.addUser({ id: oldSub, primaryEmail: bob });
    const s = await sharedSpace();
    const gid = `grp-bob-${crypto.randomUUID()}`;
    g.addGroup({ id: gid, email: `${gid}@a.com`, members: [oldSub] });
    await group(gid);
    await mapSpace(s, gid, "editor");
    const t0 = Date.now();
    await connected(t0);
    const oldBob = await userByIdentity(oldSub);
    expect(oldBob?.email).toBe(bob);
    expect(await syncRole(s, oldBob?.id as string)).toBe("editor");
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'viewer', 'manual', ?)",
    )
      .bind(s, oldBob?.id, Date.now())
      .run();
    await seedShare(bob);
    // Old Bob deleted in Google; a new Bob gets the address.
    (g.users.get(oldSub) as { deleted?: boolean }).deleted = true;
    g.removeMember(gid, oldSub);
    g.addUser({ id: "g-new", primaryEmail: bob });
    await drain(t0 + 61 * MIN);
    const nb = await userByIdentity("g-new");
    expect(nb?.id).toBeDefined();
    expect(nb?.id).not.toBe(oldBob?.id);
    expect(nb?.email).toBe(bob);
    expect(await sharesFor(bob)).toEqual([]);
    expect(await listMine(nb?.id as string)).toEqual([]);
    expect(await spaceRolesOf(nb?.id as string)).toEqual([]);
    // The old row got the deletion treatment.
    const ob = await one<{ email: string; status: string }>(
      "select email, status from users where id = ?",
      oldBob?.id,
    );
    expect(ob).toEqual({
      email: `removed+${oldBob?.id}@invalid`,
      status: "removed",
    });
    expect(await spaceRolesOf(oldBob?.id as string)).toEqual([]);
    expect(
      await one(
        "select id from spaces where id = ? and kind = 'personal'",
        nb?.id,
      ),
    ).not.toBeNull();
    await env.DB.prepare(
      "delete from identities where subject = 'g-new'",
    ).run();
  });

  it("recycled email of a renamed user: the old row follows them, the address's shares are cut", async () => {
    const [bob, bob2] = [uniq("rbob"), uniq("rbob2")];
    const oldSub = `g-rbob-${crypto.randomUUID()}`;
    const newSub = `g-rnew-${crypto.randomUUID()}`;
    g.addUser({ id: oldSub, primaryEmail: bob });
    const t0 = Date.now();
    await connected(t0);
    const oldBob = (await userByIdentity(oldSub))?.id as string;
    const s = await sharedSpace();
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'viewer', 'manual', ?)",
    )
      .bind(s, oldBob, Date.now())
      .run();
    await seedShare(bob);
    Object.assign(g.users.get(oldSub) as object, { primaryEmail: bob2 });
    g.addUser({ id: newSub, primaryEmail: bob });
    await drain(t0 + 61 * MIN);
    expect(await userByIdentity(oldSub)).toEqual({
      id: oldBob,
      email: bob2,
      status: "active",
    });
    const nb = await userByIdentity(newSub);
    expect(nb?.email).toBe(bob);
    expect(nb?.id).not.toBe(oldBob);
    expect(await sharesFor(bob)).toEqual([]);
    expect(await spaceRolesOf(nb?.id as string)).toEqual([]);
    expect((await spaceRolesOf(oldBob)).map((r) => r.space_id)).toEqual([s]);
  });

  it.each(["removed", "suspended"] as const)(
    "offboards a promoted directory owner (%s), audits it and alerts the remaining owners",
    async (status) => {
      const mail = mailer();
      e = directEnv(mail.env);
      const email = uniq("offboard-owner");
      const second = uniq("another-owner");
      await login(second, "owner");
      const sub = `g-${crypto.randomUUID()}`;
      g.addUser({ id: sub, primaryEmail: email });
      const t0 = Date.now();
      await connected(t0);
      const id = (await userByIdentity(sub))?.id as string;
      await env.DB.prepare("update users set role = 'owner' where id = ?")
        .bind(id)
        .run();
      const deleted = status === "removed";
      Object.assign(
        g.users.get(sub) as object,
        deleted ? { deleted: true } : { suspended: true },
      );
      g.activity("admin", deleted ? "DELETE_USER" : "SUSPEND_USER", {
        USER_EMAIL: email,
      });
      await drain(t0 + 2 * MIN);
      expect(
        await one("select role, status from users where id = ?", id),
      ).toEqual({ role: "member", status });
      expect(
        await one(
          "select actor_kind, json_extract(detail, '$.reason') as reason from audit_events where target_id = ? and action = 'user.status'",
          id,
        ),
      ).toEqual({
        actor_kind: "sync",
        reason: deleted ? "directory_delete" : "directory_suspend",
      });
      expect(
        await one(
          "select json_extract(detail, '$.from') as old, json_extract(detail, '$.to') as current from audit_events where target_id = ? and action = 'user.role'",
          id,
        ),
      ).toEqual({ old: "owner", current: "member" });
      const recipients = mail.sent
        .filter((m) => m.text.includes("offboarded an instance owner"))
        .map((m) => m.to)
        .sort();
      expect(recipients).toEqual([owner.email, second].sort());
    },
  );

  it("concurrent directory suspensions preserve the last active owner", async () => {
    const second = await login(uniq("concurrent-owner"), "owner");
    const ids = [owner.userId, second.userId];
    await Promise.all(
      ids.map((id) =>
        setUserStatus(e, id, "suspended", "directory_suspend", SYSTEM_ACTOR),
      ),
    );
    expect((await Promise.all(ids.map(statusOf))).sort()).toEqual([
      "active",
      "suspended",
    ]);
  });

  it("the hosted billing contact keeps ownership through directory suspension and deletion", async () => {
    await login(uniq("remaining-owner"), "owner");
    const hosted = { ...e, HOSTED: "1", OWNER_EMAIL: owner.email };
    await setUserStatus(
      hosted,
      owner.userId,
      "suspended",
      "directory_suspend",
      SYSTEM_ACTOR,
    );
    await setUserStatus(
      hosted,
      owner.userId,
      "removed",
      "directory_delete",
      SYSTEM_ACTOR,
    );
    expect(
      await one("select role, status from users where id = ?", owner.userId),
    ).toEqual({ role: "owner", status: "active" });
  });

  it("DELETE_USER: removed, placeholder email, shares and memberships gone, never the owner", async () => {
    const del = uniq("deluser");
    const sub = `g-del-${crypto.randomUUID()}`;
    g.addUser({ id: sub, primaryEmail: del });
    const t0 = Date.now();
    await connected(t0);
    const u = (await userByIdentity(sub))?.id as string;
    const s = await sharedSpace();
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'editor', 'manual', ?)",
    )
      .bind(s, u, Date.now())
      .run();
    await seedShare(del);
    // The owner linked to a directory id that is also deleted: never removed.
    const ownerSub = `g-owner-${crypto.randomUUID()}`;
    await env.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at, directory_bound) values ('google', ?, 'a.com', ?, ?, 1)",
    )
      .bind(ownerSub, owner.userId, Date.now())
      .run();
    g.addUser({ id: ownerSub, primaryEmail: owner.email, deleted: true });
    (g.users.get(sub) as { deleted?: boolean }).deleted = true;
    g.activity("admin", "DELETE_USER", { USER_EMAIL: del });
    await drain(t0 + 2 * MIN);
    expect(await statusOf(u)).toBe("removed");
    expect(
      (await one<{ email: string }>("select email from users where id = ?", u))
        ?.email,
    ).toBe(`removed+${u}@invalid`);
    expect(await sharesFor(del)).toEqual([]);
    expect(await spaceRolesOf(u)).toEqual([]);
    expect(await revokedAt(u)).toBeGreaterThan(0);
    expect(await statusOf(owner.userId)).toBe("active");
    expect(
      (
        await one<{ email: string }>(
          "select email from users where id = ?",
          owner.userId,
        )
      )?.email,
    ).toBe(owner.email);
  });

  it("directory UNSUSPEND_USER sets status active, never revives a removed row", async () => {
    const [a, b] = [uniq("unsus"), uniq("unrem")];
    const [sa, sb] = [
      `g-us-${crypto.randomUUID()}`,
      `g-ur-${crypto.randomUUID()}`,
    ];
    g.addUser({ id: sa, primaryEmail: a });
    g.addUser({ id: sb, primaryEmail: b });
    const t0 = Date.now();
    await connected(t0);
    const ua = (await userByIdentity(sa))?.id as string;
    const ub = (await userByIdentity(sb))?.id as string;
    // Suspended in Google: the next reconcile applies it.
    (g.users.get(sa) as { suspended?: boolean }).suspended = true;
    await drain(t0 + 61 * MIN);
    expect(await statusOf(ua)).toBe("suspended");
    await env.DB.prepare("update users set status = 'removed' where id = ?")
      .bind(ub)
      .run();
    (g.users.get(sa) as { suspended?: boolean }).suspended = false;
    const at = t0 + 62 * MIN;
    g.activity("admin", "UNSUSPEND_USER", { USER_EMAIL: a }, at);
    g.activity("admin", "UNSUSPEND_USER", { USER_EMAIL: b }, at);
    await drain(t0 + 63 * MIN);
    expect(await statusOf(ua)).toBe("active");
    expect(await statusOf(ub)).toBe("removed");
    const why = await one<{ detail: string }>(
      "select detail from audit_events where action = 'user.status' and target_id = ? order by at desc limit 1",
      ua,
    );
    expect(JSON.parse(why?.detail ?? "{}")).toMatchObject({
      status: "active",
      reason: "directory_unsuspend",
    });
  });

  it("RENAME_USER: shares follow the person, alias or not (the higher role on a conflict); a later user at the old address gets none", async () => {
    const [a1, a2] = [uniq("ren-a"), uniq("ren-a2")];
    const sa = `g-ra-${crypto.randomUUID()}`;
    g.addUser({ id: sa, primaryEmail: a1 });
    const t0 = Date.now();
    await connected(t0);
    const ua = (await userByIdentity(sa))?.id as string;
    const artA = await seedShare(a1);
    // One artifact shared to both addresses: editor on the old, viewer on the new.
    const artX = await seedShare(a2);
    await env.DB.prepare(
      "insert into shares (artifact_id, email, role, created_by, created_at) select artifact_id, ?, 'editor', created_by, created_at from shares where artifact_id = ?",
    )
      .bind(a1, artX)
      .run();
    // Renamed without keeping the old address as an alias.
    Object.assign(g.users.get(sa) as object, { primaryEmail: a2 });
    g.activity("admin", "RENAME_USER", { USER_EMAIL: a1, NEW_VALUE: a2 });
    await drain(t0 + 2 * MIN);
    expect((await userByIdentity(sa))?.email).toBe(a2);
    expect(await sharesFor(a1)).toEqual([]);
    expect((await sharesFor(a2)).map((r) => r.artifact_id).sort()).toEqual(
      [artA, artX].sort(),
    );
    expect(
      (
        await one<{ role: string }>(
          "select role from shares where artifact_id = ? and email = ?",
          artX,
          a2,
        )
      )?.role,
    ).toBe("editor");
    // A later pass: someone new gets the old address.
    const nsub = `g-ren-new-${crypto.randomUUID()}`;
    g.addUser({ id: nsub, primaryEmail: a1 });
    await drain(t0 + 61 * MIN);
    const nu = await userByIdentity(nsub);
    expect(nu?.email).toBe(a1);
    expect(nu?.id).not.toBe(ua);
    expect(await sharesFor(a1)).toEqual([]);
    expect(await sharesFor(a2)).toHaveLength(2);
  });

  it("a recycled address held by a removed row whose user was renamed: deletion treatment, then the new row", async () => {
    const [x, x2] = [uniq("rmx"), uniq("rmx2")];
    const oldSub = `g-rmx-${crypto.randomUUID()}`;
    g.addUser({ id: oldSub, primaryEmail: x });
    const t0 = Date.now();
    await connected(t0);
    const old = (await userByIdentity(oldSub))?.id as string;
    await setUserStatus(e, old, "removed", "admin_remove", SYSTEM_ACTOR);
    await seedShare(x);
    Object.assign(g.users.get(oldSub) as object, { primaryEmail: x2 });
    const nsub = `g-rmx-new-${crypto.randomUUID()}`;
    g.addUser({ id: nsub, primaryEmail: x });
    await drain(t0 + 61 * MIN);
    expect(await userByIdentity(oldSub)).toEqual({
      id: old,
      email: `removed+${old}@invalid`,
      status: "removed",
    });
    expect((await userByIdentity(nsub))?.email).toBe(x);
    expect(await sharesFor(x)).toEqual([]);
  });

  it("same page, new holder listed before the renamed old user: the new holder's shares stay on the address", async () => {
    const [bob, bob2] = [uniq("pg-bob"), uniq("pg-bob2")];
    const oldSub = `g-pg-old-${crypto.randomUUID()}`;
    const newSub = `g-pg-new-${crypto.randomUUID()}`;
    const old = await seedUser(bob, "member", { googleSub: oldSub });
    const oldArt = await seedShare(bob);
    let newArt: string | null = null;
    // Someone shares with the new holder once their row exists (mid-page).
    const DB = new Proxy(env.DB, {
      get(t, p) {
        if (p === "batch")
          return async (ss: D1PreparedStatement[]) => {
            const out = await t.batch(ss);
            if (!newArt && (await userByIdentity(newSub)))
              newArt = await seedShare(bob);
            return out;
          };
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const en = { ...e, DB } as Env;
    const gu = (id: string, primaryEmail: string): GoogleUser => ({
      id,
      primaryEmail,
      suspended: false,
      deleted: false,
      isAdmin: false,
      customerId: "C0123",
    });
    const renamed = gu(oldSub, bob2);
    // One page, read once: new Bob first, then old Bob (stale address).
    await applyUsers(en, [gu(newSub, bob), renamed], {
      tenant: "a.com",
      lookup: async () => renamed,
    });
    expect((await userByIdentity(oldSub))?.email).toBe(bob2);
    expect((await userByIdentity(newSub))?.email).toBe(bob);
    expect(newArt).not.toBeNull();
    expect(await sharesFor(bob)).toEqual([{ artifact_id: newArt }]);
    expect(await sharesFor(bob2)).toEqual([{ artifact_id: oldArt }]);
    expect(old).toBe((await userByIdentity(oldSub))?.id);
  });

  it("the recycled-address lookup checks the customer: another customer's user fails closed", async () => {
    const y = uniq("cust");
    const oldSub = `g-cust-${crypto.randomUUID()}`;
    g.addUser({ id: oldSub, primaryEmail: y });
    const t0 = Date.now();
    await connected(t0);
    const old = (await userByIdentity(oldSub))?.id as string;
    // users.get on the old id now answers for another customer.
    Object.assign(g.users.get(oldSub) as object, {
      primaryEmail: uniq("cust2"),
      customerId: "C-other",
    });
    const nsub = `g-cust-new-${crypto.randomUUID()}`;
    g.addUser({ id: nsub, primaryEmail: y });
    await drain(t0 + 61 * MIN);
    expect(
      (
        await one<{ value: string }>(
          "select value from directory_state where key = 'sync.state'",
        )
      )?.value,
    ).toBe("customer_mismatch");
    expect(await userByIdentity(oldSub)).toEqual({
      id: old,
      email: y,
      status: "active",
    });
    expect(await userByIdentity(nsub)).toBeNull();
  });
});

describe("checkDirectorySignIn", () => {
  async function signedUp(tag: string) {
    const email = uniq(tag);
    const sub = `g-${tag}-${crypto.randomUUID()}`;
    g.addUser({ id: sub, primaryEmail: email });
    return { email, sub };
  }
  const member = async (sub: string) => {
    const id = (await userByIdentity(sub))?.id as string;
    const m = await getUser(env, id);
    if (!m) throw new Error("no member");
    return m;
  };

  it("login group diff adds and removes for that user only", async () => {
    const me = await signedUp("si-me");
    const other = await signedUp("si-other");
    const s = await sharedSpace();
    const [gAdd, gDrop, gChild] = [
      `grp-add-${crypto.randomUUID()}`,
      `grp-drop-${crypto.randomUUID()}`,
      `grp-child-${crypto.randomUUID()}`,
    ];
    g.addGroup({ id: gAdd, email: `${gAdd}@a.com`, members: [other.sub] });
    g.addGroup({
      id: gDrop,
      email: `${gDrop}@a.com`,
      members: [me.sub, other.sub],
    });
    g.addGroup({ id: gChild, email: `${gChild}@a.com`, members: [] });
    for (const x of [gAdd, gDrop]) {
      await group(x);
      await mapSpace(s, x, x === gAdd ? "editor" : "viewer");
    }
    const t0 = Date.now();
    await connected(t0);
    const u = await member(me.sub);
    const o = (await userByIdentity(other.sub))?.id as string;
    expect(await syncRole(s, u.id)).toBe("viewer");
    // Google now: me joins gAdd through a nested child group, leaves gDrop.
    g.addMember(gAdd, gChild);
    g.addMember(gChild, me.sub);
    await env.DB.prepare(
      "insert into directory_groups (group_id, email, parent_ids) values (?, ?, json_array(?))",
    )
      .bind(gChild, `${gChild}@a.com`, gAdd)
      .run();
    g.removeMember(gDrop, me.sub);
    g.removeMember(gDrop, other.sub);
    await checkDirectorySignIn(e, u);
    expect(
      (
        await all<{ group_id: string }>(
          "select group_id from directory_members where user_id = ?",
          u.id,
        )
      ).map((r) => r.group_id),
    ).toEqual([gAdd]);
    expect(await syncRole(s, u.id)).toBe("editor");
    // The other user's rows are untouched (only the reconcile changes them).
    expect(
      (
        await all<{ group_id: string }>(
          "select group_id from directory_members where user_id = ? order by group_id",
          o,
        )
      ).map((r) => r.group_id),
    ).toEqual([gAdd, gDrop].sort());
  });

  it("checks the bound directory record on a returning GitHub sign-in", async () => {
    await setProviderEnabled(e, "github", true, { kind: "system", id: null });
    const me = await signedUp("linked-suspended");
    await connected(Date.now());
    const u = await member(me.sub);
    const subject = crypto.randomUUID();
    await env.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at) values ('github', ?, '', ?, ?)",
    )
      .bind(subject, u.id, Date.now())
      .run();
    (g.users.get(me.sub) as { suspended?: boolean }).suspended = true;
    const result = await admit(e, authConfig(e), {
      provider: "github",
      subject,
      email: u.email,
      emailVerified: true,
      tenant: null,
      name: null,
    });
    expect(result.ok).toBe(false);
    expect(await statusOf(u.id)).toBe("suspended");
  });

  it.each(["member", "owner"] as const)(
    "a suspended directory %s is refused on sign-in and loses ownership",
    async (role) => {
      const me = await signedUp("si-susp");
      const t0 = Date.now();
      await connected(t0);
      const u = await member(me.sub);
      await env.DB.prepare("update users set role = ? where id = ?")
        .bind(role, u.id)
        .run();
      (g.users.get(me.sub) as { suspended?: boolean }).suspended = true;
      await expect(checkDirectorySignIn(e, u)).rejects.toBeInstanceOf(
        SignInRefused,
      );
      expect(
        await one("select role, status from users where id = ?", u.id),
      ).toEqual({ role: "member", status: "suspended" });
      expect(g.adminCalls).toContain(`/users/${me.sub}`);
    },
  );

  it("Google unreachable: proceeds (fail static), unless customer_mismatch", async () => {
    const me = await signedUp("si-down");
    const t0 = Date.now();
    await connected(t0);
    const u = await member(me.sub);
    g.fail(new RegExp(`/users/${me.sub}`), 503, { times: 2 });
    await expect(checkDirectorySignIn(e, u)).resolves.toBeUndefined();
    await env.DB.prepare(
      "insert or replace into directory_state (key, value) values ('sync.state', 'customer_mismatch')",
    ).run();
    await expect(checkDirectorySignIn(e, u)).rejects.toBeInstanceOf(
      SignInRefused,
    );
  });
  const setMismatch = () =>
    env.DB.prepare(
      "insert or replace into directory_state (key, value) values ('sync.state', 'customer_mismatch')",
    ).run();
  /** `e` with a DB whose batch, or prepare of matching SQL, throws. */
  const brokenDb = (o: { batch?: boolean; sql?: RegExp }): Env => {
    const DB = new Proxy(env.DB, {
      get(t, p) {
        if (p === "batch" && o.batch)
          return async () => {
            throw new Error("D1 down");
          };
        if (p === "prepare" && o.sql) {
          const re = o.sql;
          return (q: string) => {
            if (re.test(q)) throw new Error("D1 down");
            return t.prepare(q);
          };
        }
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    return { ...e, DB } as Env;
  };
  /** The owner, bound to a directory user in a mapped group they aren't synced into. */
  async function boundOwner(customerId?: string) {
    const ownerSub = `g-owner-${crypto.randomUUID()}`;
    g.addUser({
      id: ownerSub,
      primaryEmail: owner.email,
      ...(customerId ? { customerId } : {}),
    });
    await env.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at, directory_bound) values ('google', ?, 'a.com', ?, ?, 1)",
    )
      .bind(ownerSub, owner.userId, Date.now())
      .run();
    const gid = `grp-own-${crypto.randomUUID()}`;
    g.addGroup({ id: gid, email: `${gid}@a.com`, members: [ownerSub] });
    await group(gid);
    await mapOrg(gid, "viewer");
    const m = await getUser(env, owner.userId);
    if (!m) throw new Error("no owner");
    return m;
  }
  const groupsOf = async (uid: string) =>
    (
      await all<{ group_id: string }>(
        "select group_id from directory_members where user_id = ?",
        uid,
      )
    ).map((r) => r.group_id);

  it("the owner gets in during customer_mismatch with Google reachable, without a group diff", async () => {
    const t0 = Date.now();
    await connected(t0);
    const m = await boundOwner();
    await env.DB.prepare("delete from directory_members").run();
    await setMismatch();
    await expect(checkDirectorySignIn(e, m)).resolves.toBeUndefined();
    expect(await groupsOf(owner.userId)).toEqual([]);
  });

  it.each(["missing", "configured", "pinned", "last"] as const)(
    "uses one hosted exemption for sign-in, recovery and status writes (%s contact)",
    async (contact) => {
      e = hostedEnv({
        OWNER_EMAIL: contact === "configured" ? owner.email : uniq("missing"),
      });
      expect((await connect(e, owner.cookie, g, { sub: adminSub })).ok).toBe(
        true,
      );
      const m = await boundOwner();
      if (contact !== "last") await login(uniq("other"), "owner");
      if (contact === "pinned")
        await env.DB.prepare(
          "insert into settings(key,value) values ('billing.contact_id', ?)",
        )
          .bind(m.id)
          .run();
      const protectedOwner = contact !== "missing";
      expect(await billingContactId(e)).toBe(protectedOwner ? m.id : null);
      if (contact === "missing") {
        // The directory fallback must not loosen voluntary leave on hosted.
        await expect(
          removeMember(e, m.id, withCap(m, null), undefined, true),
        ).rejects.toMatchObject({ code: "bad_request" });
      }
      await setMismatch();
      const signIn = withBrokerProps({ props: hostedProps() }, () =>
        checkDirectorySignIn(e, m),
      );
      if (protectedOwner) await expect(signIn).resolves.toBeUndefined();
      else
        await expect(signIn).rejects.toMatchObject({
          why: "customer_mismatch",
        });
      // Outside a billing invocation the contact must still be protected.
      expect((await getMismatchOwner(e, m.id))?.user.id).toBe(
        protectedOwner ? m.id : undefined,
      );
      await setUserStatus(
        e,
        m.id,
        "suspended",
        "directory_suspend",
        SYSTEM_ACTOR,
      );
      expect(
        await one("select role, status from users where id = ?", m.id),
      ).toEqual(
        protectedOwner
          ? { role: "owner", status: "active" }
          : { role: "member", status: "suspended" },
      );
    },
  );

  it("the owner gets in when Google answers for another customer, without a group diff", async () => {
    const t0 = Date.now();
    await connected(t0);
    const m = await boundOwner("C-other");
    await env.DB.prepare("delete from directory_members").run();
    await expect(checkDirectorySignIn(e, m)).resolves.toBeUndefined();
    expect(await groupsOf(owner.userId)).toEqual([]);
  });

  it("suspended in Google: refused even when the suspension write fails", async () => {
    const me = await signedUp("si-suspfail");
    const t0 = Date.now();
    await connected(t0);
    const u = await member(me.sub);
    (g.users.get(me.sub) as { suspended?: boolean }).suspended = true;
    await expect(
      checkDirectorySignIn(brokenDb({ batch: true }), u),
    ).rejects.toBeInstanceOf(SignInRefused);
    expect(await statusOf(u.id)).toBe("active");
  });

  it("during customer_mismatch any later failure refuses a non-owner", async () => {
    const me = await signedUp("si-mmfail");
    const t0 = Date.now();
    await connected(t0);
    const u = await member(me.sub);
    await setMismatch();
    g.fail(/\/groups\?userKey/, 503);
    await expect(checkDirectorySignIn(e, u)).rejects.toBeInstanceOf(
      SignInRefused,
    );
  });

  it("a D1 error reading the binding or state refuses a non-owner; the owner proceeds", async () => {
    const me = await signedUp("si-d1");
    const t0 = Date.now();
    await connected(t0);
    const u = await member(me.sub);
    const m = await boundOwner();
    const bad = brokenDb({ sql: /directory_state/ });
    await expect(checkDirectorySignIn(bad, u)).rejects.toBeInstanceOf(
      SignInRefused,
    );
    await expect(checkDirectorySignIn(bad, m)).resolves.toBeUndefined();
    // Reading who this is fails too: refused.
    await expect(
      checkDirectorySignIn(brokenDb({ sql: /from identities/ }), u),
    ).rejects.toBeInstanceOf(SignInRefused);
  });

  it("another customer's user in Google is refused even when userGroups would fail", async () => {
    const me = await signedUp("si-cust");
    const t0 = Date.now();
    await connected(t0);
    const u = await member(me.sub);
    Object.assign(g.users.get(me.sub) as object, { customerId: "C-other" });
    g.fail(/\/groups\?userKey/, 503);
    await expect(checkDirectorySignIn(e, u)).rejects.toBeInstanceOf(
      SignInRefused,
    );
    expect(g.adminCalls).not.toContain("/groups");
  });

  it("hasMember failing writes no drops", async () => {
    const me = await signedUp("si-hm");
    const s = await sharedSpace();
    const gid = `grp-hm-${crypto.randomUUID()}`;
    g.addGroup({ id: gid, email: `${gid}@a.com`, members: [me.sub] });
    await group(gid);
    await mapSpace(s, gid, "editor");
    const t0 = Date.now();
    await connected(t0);
    const u = await member(me.sub);
    expect(await groupsOf(u.id)).toEqual([gid]);
    g.removeMember(gid, me.sub);
    g.fail(/\/hasMember\//, 503);
    await expect(checkDirectorySignIn(e, u)).resolves.toBeUndefined();
    expect(await groupsOf(u.id)).toEqual([gid]);
    expect(await syncRole(s, u.id)).toBe("editor");
  });
});

describe("T14 security review", () => {
  const gu = (
    id: string,
    primaryEmail: string,
    o: Partial<GoogleUser> = {},
  ): GoogleUser => ({
    id,
    primaryEmail,
    suspended: false,
    deleted: false,
    isAdmin: false,
    customerId: "C0123",
    ...o,
  });

  it("initial binding resumes an owner notice only after its actual cutoff completes", async () => {
    const mail = mailer();
    e = directEnv(mail.env);
    const email = uniq("bound-owner");
    const sub = `g-${newId()}`;
    const id = await seedUser(email, "owner", {
      googleSub: sub,
      tenant: "a.com",
    });
    const listed = gu(sub, email, { suspended: true });
    await bindPage(e, [listed], { tenant: "a.com", allowEmail: true });
    expect(await one("select role,status from users where id=?", id)).toEqual({
      role: "member",
      status: "suspended",
    });
    const notices = () =>
      mail.sent.filter((m) => m.text.includes("offboarded an instance owner"));
    expect(notices().map((m) => m.to)).toEqual([owner.email]);
    await bindPage(e, [listed], { tenant: "a.com", allowEmail: true });
    expect(notices().map((m) => m.to)).toEqual([owner.email]);
  });

  async function recycledOwner(kind: "co-owner" | "last" | "billing") {
    const mail = mailer();
    const email = owner.email;
    const id = owner.userId;
    const old = gu(`old-${newId()}`, email);
    const fresh = gu(`new-${newId()}`, email);
    const rest = uniq("remaining");
    if (kind !== "last") await login(rest, "owner");
    const hosted = kind === "billing";
    e = directEnv({
      ...mail.env,
      OWNER_EMAIL: email,
      HOSTED: hosted ? "1" : "0",
    });
    if (hosted)
      await env.DB.prepare(
        "insert into settings(key, value) values ('billing.contact_id', ?)",
      )
        .bind(id)
        .run();
    const start = Date.now();
    if (kind === "co-owner") {
      g.addUser({ id: old.id, primaryEmail: email });
      await connected(start);
    } else {
      await bindPage(e, [old], { tenant: "a.com", allowEmail: true });
    }
    expect((await userByIdentity(old.id))?.id).toBe(id);
    const art = await seedShare(email);
    const space = await sharedSpace();
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'manager', 'manual', 1)",
    )
      .bind(space, id)
      .run();
    const signIn = () =>
      admit(e, authConfig(e), {
        provider: "google",
        subject: fresh.id,
        email,
        emailVerified: true,
        tenant: "a.com",
        name: null,
      });
    const refusal = { ok: false, reason: "identity_conflict" };
    expect(await signIn()).toEqual(refusal);
    return { id, email, old, fresh, rest, art, signIn, refusal, mail, start };
  }

  async function reassignmentAudits(id: string) {
    const audits = await all<{ action: string; detail: string }>(
      "select action, detail from audit_events where target_id = ? and actor_kind = 'sync' order by action",
      id,
    );
    expect(audits.map((a) => JSON.parse(a.detail).reason)).toEqual(
      audits.map(() => "directory_new_id"),
    );
    expect(JSON.stringify(audits)).not.toContain(owner.email);
    return audits;
  }

  it("a new Google subject gets a fresh member after the previous co-owner disappears", async () => {
    const { id, email, old, fresh, rest, signIn, mail, start } =
      await recycledOwner("co-owner");
    // No DELETE_USER event or deleted listing. Only users.get(old.id) returns 404.
    g.users.delete(old.id);
    g.addUser({ id: fresh.id, primaryEmail: email });
    await drain(start + 61 * MIN);
    await drain(start + 122 * MIN);
    const audits = await reassignmentAudits(id);
    expect(await getUser(e, id)).toBeNull();
    expect(await userByIdentity(old.id)).toEqual({
      id,
      email: `removed+${id}@invalid`,
      status: "removed",
    });
    expect(
      await one(
        "select role, session_epoch as epoch from users where id = ?",
        id,
      ),
    ).toEqual({ role: "member", epoch: 1 });
    const replacement = await userByIdentity(fresh.id);
    assert(replacement);
    expect(replacement).toMatchObject({ email, status: "active" });
    expect(replacement.id).not.toBe(id);
    expect(await signIn()).toMatchObject({
      ok: true,
      user: { id: replacement.id, role: "member" },
    });
    expect(await sharesFor(email)).toEqual([]);
    expect(await spaceRolesOf(id)).toEqual([]);
    expect(await spaceRolesOf(replacement.id)).toEqual([]);
    expect(await revokedAt(id)).toBeGreaterThan(0);
    expect(audits.map((a) => a.action)).toEqual(["user.role", "user.status"]);
    expect(mail.sent.map((m) => m.to)).toEqual([rest]);
  });

  it.each(["last", "billing"] as const)(
    "a recycled %s owner's address stays blocked until the original subject reclaims it",
    async (kind) => {
      const { id, email, old, fresh, art, signIn, refusal, mail } =
        await recycledOwner(kind);
      const lookup = vi.fn(async (_sub: string) => ({ ...old, deleted: true }));
      for (let pass = 0; pass < 2; pass++)
        await applyUsers(e, [fresh], { tenant: "a.com", lookup });
      expect(lookup).toHaveBeenCalledWith(old.id);
      const audits = await reassignmentAudits(id);
      expect(await getUser(e, id)).toMatchObject({ email, role: "owner" });
      expect(await userByIdentity(old.id)).toEqual({
        id,
        email,
        status: "active",
      });
      expect(await userByIdentity(fresh.id)).toBeNull();
      expect(await signIn()).toEqual(refusal);
      expect(await codeEligibility(e, authConfig(e), email)).toMatchObject({
        kind: "none",
      });
      expect(await linkEligibility(e, email, "github")).toMatchObject({
        kind: "none",
      });
      expect(await upsertOnLogin(e, email, null)).toBeNull();
      expect(await sharesFor(email)).toEqual([{ artifact_id: art }]);
      expect(await spaceRolesOf(id)).toHaveLength(1);
      expect(await revokedAt(id)).toBe(0);
      expect(audits.map((a) => a.action)).toEqual(["directory.sync"]);
      expect(JSON.parse(audits[0]?.detail ?? "{}")).toMatchObject({
        skipped: "recycled_owner_address",
      });
      expect(mail.sent).toEqual([]);
      // Only a new listing of the original active subject restores this mailbox.
      await applyUsers(e, [old], { tenant: "a.com" });
      expect(await codeEligibility(e, authConfig(e), email)).toMatchObject({
        kind: "member",
        userId: id,
      });
    },
  );

  it("protects the last owner at write time and rechecks protection on the next pass", async () => {
    const { id, email, fresh, mail } = await recycledOwner("last");
    const other = await login(uniq("leaving"), "owner");
    await applyUsers(e, [fresh], {
      tenant: "a.com",
      lookup: async () => {
        await env.DB.prepare("update users set role = 'member' where id = ?")
          .bind(other.userId)
          .run();
        return null;
      },
    });
    expect(await getUser(e, id)).toMatchObject({ role: "owner", email });
    expect(await userByIdentity(fresh.id)).toBeNull();
    expect(mail.sent).toEqual([]);
    const remaining = uniq("successor");
    await login(remaining, "owner");
    await applyUsers(e, [fresh], { tenant: "a.com", lookup: async () => null });
    expect(await statusOf(id)).toBe("removed");
    const replacement = await userByIdentity(fresh.id);
    assert(replacement);
    expect(replacement.email).toBe(email);
    expect(replacement.id).not.toBe(id);
    expect((await reassignmentAudits(id)).map((a) => a.action)).toEqual([
      "directory.sync",
      "user.role",
      "user.status",
    ]);
    expect(mail.sent.map((m) => m.to)).toEqual([remaining]);
  });

  it("rechecks the subject after lookup before demoting or auditing an owner", async () => {
    const email = uniq("stale-owner");
    const old = gu(`old-${newId()}`, email);
    const fresh = gu(`new-${newId()}`, email);
    const id = await seedUser(email, "owner", { googleSub: old.id });
    const mail = mailer();
    e = directEnv(mail.env);
    await applyUsers(e, [fresh], {
      tenant: "a.com",
      lookup: async () => {
        // A concurrent identity correction invalidates this lookup.
        await env.DB.prepare(
          "update identities set subject = ? where user_id = ?",
        )
          .bind(`corrected-${newId()}`, id)
          .run();
        return null;
      },
    });
    expect(await getUser(e, id)).toMatchObject({ role: "owner", email });
    expect(await userByIdentity(fresh.id)).toBeNull();
    expect(await reassignmentAudits(id)).toEqual([]);
    expect(await revokedAt(id)).toBe(0);
    expect(mail.sent).toEqual([]);
  });

  it("a stale deletion cannot drop shares at an address changed during lookup", async () => {
    const email = uniq("previous");
    const changed = uniq("changed");
    const id = await seedUser(email, "owner", { googleSub: newId() });
    const art = await seedShare(changed);
    await applyUsers(e, [gu(newId(), email)], {
      tenant: "a.com",
      lookup: async () => {
        // A rename and a manual removal happened while Google answered.
        // Manual removals retain shares and the address for restore.
        await env.DB.prepare(
          "update users set email = ?, role = 'member', status = 'removed' where id = ?",
        )
          .bind(changed, id)
          .run();
        return null;
      },
    });
    expect(await one("select email from users where id = ?", id)).toEqual({
      email: changed,
    });
    expect(await sharesFor(changed)).toEqual([{ artifact_id: art }]);
    expect(await reassignmentAudits(id)).toEqual([]);
  });

  it("a replacement with its own Google link keeps its own membership when it takes the co-owner's address", async () => {
    const email = uniq("reused");
    const old = gu(`old-${newId()}`, email);
    const fresh = gu(`new-${newId()}`, email);
    const previous = await seedUser(email, "owner", { googleSub: old.id });
    const member = await seedUser(uniq("existing"), "member", {
      googleSub: fresh.id,
    });
    await seedShare(email);
    await applyUsers(e, [fresh], { tenant: "a.com", lookup: async () => null });
    expect(await statusOf(previous)).toBe("removed");
    expect(await getUser(e, member)).toMatchObject({ role: "member", email });
    expect(await sharesFor(email)).toEqual([]);
  });

  it("only a confirmed deletion can offboard a linked owner and a rename keeps their shares", async () => {
    const email = uniq("renamed");
    const old = gu(`old-${newId()}`, email);
    const fresh = gu(`new-${newId()}`, email);
    const id = await seedUser(email, "owner", { googleSub: old.id });
    const art = await seedShare(email);
    for (const result of [
      undefined,
      old,
      fresh,
      { ...old, primaryEmail: "" },
    ]) {
      await applyUsers(e, [fresh], {
        tenant: "a.com",
        lookup: result && (async () => result),
      });
      expect(await userByIdentity(fresh.id)).toBeNull();
      expect(await getUser(e, id)).toMatchObject({ role: "owner", email });
    }
    // A verified rename to an occupied destination cannot release the old
    // address yet. Mailbox proof is unsafe even while the move is blocked.
    await applyUsers(e, [fresh], {
      tenant: "a.com",
      lookup: async () => ({ ...old, primaryEmail: owner.email }),
    });
    expect(await getUser(e, id)).toMatchObject({ role: "owner", email });
    expect(await userByIdentity(fresh.id)).toBeNull();
    expect(await codeEligibility(e, authConfig(e), email)).toMatchObject({
      kind: "none",
    });
    const renamed = uniq("still-owner");
    await applyUsers(e, [fresh], {
      tenant: "a.com",
      lookup: async () => ({ ...old, primaryEmail: renamed }),
    });
    expect(await getUser(e, id)).toMatchObject({
      role: "owner",
      email: renamed,
    });
    expect(await sharesFor(renamed)).toEqual([{ artifact_id: art }]);
    expect(await codeEligibility(e, authConfig(e), renamed)).toMatchObject({
      userId: id,
    });
    expect(await sharesFor(email)).toEqual([]);
    expect(await userByIdentity(fresh.id)).toMatchObject({
      email,
      status: "active",
    });
    expect(
      await getUser(e, (await userByIdentity(fresh.id))?.id as string),
    ).toMatchObject({ role: "member" });
  });

  it("login drift moves the shares: A drifts, then C gets A's old address with zero shares", async () => {
    const [a1, a2] = [uniq("drift-a"), uniq("drift-a2")];
    const sa = `g-drift-a-${crypto.randomUUID()}`;
    const a = await seedUser(a1, "member", { googleSub: sa });
    const art = await seedShare(a1);
    const cfg = authConfig(direct());
    const r = await admit(env, cfg, {
      provider: "google",
      emailVerified: true,
      subject: sa,
      email: a2,
      name: null,
      tenant: "a.com",
    });
    expect(r.ok && r.user.id).toBe(a);
    expect(r.ok && r.user.email).toBe(a2);
    expect(await sharesFor(a2)).toEqual([{ artifact_id: art }]);
    const c = await admit(env, cfg, {
      provider: "google",
      emailVerified: true,
      subject: `g-drift-c-${crypto.randomUUID()}`,
      email: a1,
      name: null,
      tenant: "a.com",
    });
    expect(c.ok).toBe(true);
    expect(c.ok && c.user.id).not.toBe(a);
    expect(await sharesFor(a1)).toEqual([]);
    expect(await sharesFor(a2)).toEqual([{ artifact_id: art }]);
  });

  it("a group diff above the chunk size applies in several batches, removals included", async () => {
    const s = await sharedSpace();
    const gid = await group();
    await mapSpace(s, gid, "viewer");
    const n = DIFF_CHUNK + 5;
    const ids = Array.from({ length: n }, () => newId());
    await env.DB.prepare(
      `insert into users (id, email, name, role, created_at)
       select value, value || '@chunk.a.com', 'c', 'member', 0 from json_each(?)`,
    )
      .bind(JSON.stringify(ids))
      .run();
    let batches = 0;
    const DB = new Proxy(env.DB, {
      get(t, p) {
        if (p === "batch")
          return (ss: D1PreparedStatement[]) => {
            batches++;
            return t.batch(ss);
          };
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const en = { ...env, DB } as Env;
    const count = async (q: string) =>
      (await one<{ n: number }>(q, gid))?.n ?? 0;
    const add = await applyGroupDiff(en, gid, ids, [], SYNC);
    expect(add.narrowed).toEqual([]);
    expect(batches).toBe(2);
    expect(
      await count(
        "select count(*) n from directory_members where group_id = ?",
      ),
    ).toBe(n);
    expect(
      await count(
        "select count(*) n from space_members sm join group_mappings gm on gm.space_id = sm.space_id where gm.group_id = ? and sm.source = 'sync'",
      ),
    ).toBe(n);
    batches = 0;
    const rem = await applyGroupDiff(en, gid, [], ids, SYNC);
    expect(batches).toBe(2);
    expect(rem.narrowed.sort()).toEqual([...ids].sort());
    expect(
      await count(
        "select count(*) n from directory_members where group_id = ?",
      ),
    ).toBe(0);
  });

  it("deleted and suspended users apply by id even when their listed address is unusable", async () => {
    const [sd, ss] = [
      `g-bad-d-${crypto.randomUUID()}`,
      `g-bad-s-${crypto.randomUUID()}`,
    ];
    const d = await seedUser(uniq("bad-d"), "member", { googleSub: sd });
    const su = await seedUser(uniq("bad-s"), "member", { googleSub: ss });
    await applyUsers(
      e,
      [
        gu(sd, "not an address", { deleted: true }),
        gu(ss, "", { suspended: true }),
      ],
      { tenant: "a.com" },
    );
    expect(await statusOf(d)).toBe("removed");
    expect(await statusOf(su)).toBe("suspended");
  });

  it("an unlinked row at a new directory id's address: a pure invite is linked, a row with login history is recycled", async () => {
    const [inv, used] = [uniq("inv"), uniq("used")];
    const invite = await seedUser(inv, "member");
    const signedIn = await seedUser(used, "member");
    await env.DB.prepare("update users set last_seen_at = ? where id = ?")
      .bind(Date.now(), signedIn)
      .run();
    const usedArt = await seedShare(used);
    const invArt = await seedShare(inv);
    const [si, su] = [
      `g-inv-${crypto.randomUUID()}`,
      `g-used-${crypto.randomUUID()}`,
    ];
    await applyUsers(e, [gu(si, inv), gu(su, used)], { tenant: "a.com" });
    // The invite became the directory user's row, with its invite.
    expect((await userByIdentity(si))?.id).toBe(invite);
    expect(await sharesFor(inv)).toEqual([{ artifact_id: invArt }]);
    // The used row got the deletion treatment; a new row took the address.
    expect(
      await one<{ email: string; status: string }>(
        "select email, status from users where id = ?",
        signedIn,
      ),
    ).toEqual({ email: `removed+${signedIn}@invalid`, status: "removed" });
    const nu = await userByIdentity(su);
    expect(nu?.email).toBe(used);
    expect(nu?.id).not.toBe(signedIn);
    expect(await sharesFor(used)).toEqual([]);
    expect(usedArt).toBeDefined();
  });
});

describe("P2 item 4: an admin's link reset is never a recycled address", () => {
  const gu = (id: string, primaryEmail: string): GoogleUser => ({
    id,
    primaryEmail,
    suspended: false,
    deleted: false,
    isAdmin: false,
    customerId: "C0123",
  });
  const actor = async () =>
    withCap((await getUser(e, owner.userId)) as Member, null);
  const relinkFlag = async (uid: string) =>
    (
      await one<{ f: number }>(
        "select google_relink f from users where id = ?",
        uid,
      )
    )?.f;

  it("reset, then sync: the same user is relinked by email and keeps their id, shares, spaces and artifacts", async () => {
    const bob = uniq("rsbob");
    const sub = `g-rsbob-${crypto.randomUUID()}`;
    g.addUser({ id: sub, primaryEmail: bob });
    const s = await sharedSpace();
    const gid = `grp-rs-${crypto.randomUUID()}`;
    g.addGroup({ id: gid, email: `${gid}@a.com`, members: [sub] });
    await group(gid);
    await mapSpace(s, gid, "editor");
    const t0 = Date.now();
    await connected(t0);
    const before = await userByIdentity(sub);
    const uid = before?.id as string;
    expect(uid).toBeDefined();
    // Signed in before (sign-in history: a recycled address without the fix).
    await env.DB.prepare("update users set last_seen_at = ? where id = ?")
      .bind(Date.now(), uid)
      .run();
    const manual = await sharedSpace();
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'viewer', 'manual', ?)",
    )
      .bind(manual, uid, Date.now())
      .run();
    const art = await seedShare(bob);
    const mine = newId();
    await env.DB.prepare(
      "insert into artifacts (id, owner_id, space_id, title, format, visibility, created_at, updated_at) values (?, ?, ?, 't', 'html', 'private', 1, 1)",
    )
      .bind(mine, uid, uid)
      .run();
    const roles = await spaceRolesOf(uid);
    expect(roles).toHaveLength(2);

    await resetIdentity(e, await actor(), uid);
    expect(await userByIdentity(sub)).toBeNull();
    expect(await relinkFlag(uid)).toBe(1);

    // The next listing (Google still has the same person at the address).
    await drain(t0 + 61 * MIN);
    const after = await userByIdentity(sub);
    expect(after).toEqual({ id: uid, email: bob, status: "active" });
    expect(await relinkFlag(uid)).toBe(0);
    expect(await sharesFor(bob)).toEqual([{ artifact_id: art }]);
    expect(await spaceRolesOf(uid)).toEqual(roles);
    expect(await listMine(uid)).toEqual([{ id: mine }]);
    expect(
      await one<{ n: number }>(
        "select count(*) n from users where email = ?",
        bob,
      ),
    ).toEqual({ n: 1 });
  });

  it("a reset row is relinked to a new directory id at its address too (applyUsers), once", async () => {
    const addr = uniq("rsnew");
    const uid = await seedUser(addr, "member", { googleSub: `old-${newId()}` });
    await env.DB.prepare("update users set last_seen_at = ? where id = ?")
      .bind(Date.now(), uid)
      .run();
    const art = await seedShare(addr);
    await resetIdentity(e, await actor(), uid);
    const sub = `g-rsnew-${crypto.randomUUID()}`;
    await applyUsers(e, [gu(sub, addr)], { tenant: "a.com" });
    expect(await userByIdentity(sub)).toEqual({
      id: uid,
      email: addr,
      status: "active",
    });
    expect(await sharesFor(addr)).toEqual([{ artifact_id: art }]);
    expect(await relinkFlag(uid)).toBe(0);
  });

  it("never onto a row that has a Google identity again, nor a removed row", async () => {
    // Re-linked by a Google sign-in after the reset: another subject now.
    const addr = uniq("rsheld");
    const uid = await seedUser(addr, "member", { googleSub: `old-${newId()}` });
    await resetIdentity(e, await actor(), uid);
    const signedIn = `g-signin-${newId()}`;
    await env.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at) values ('google', ?, 'a.com', ?, ?)",
    )
      .bind(signedIn, uid, Date.now())
      .run();
    const other = `g-other-${crypto.randomUUID()}`;
    // No lookup: the new-id signal on a Google-linked row changes nothing.
    await applyUsers(e, [gu(other, addr)], { tenant: "a.com" });
    expect(await userByIdentity(other)).toBeNull();
    expect((await userByIdentity(signedIn))?.id).toBe(uid);

    // A removed row is never relinked (nor revived).
    const gone = uniq("rsgone");
    const gid = await seedUser(gone, "member", { googleSub: `old-${newId()}` });
    await resetIdentity(e, await actor(), gid);
    await setUserStatus(e, gid, "removed", "admin_remove", SYSTEM_ACTOR);
    const fresh = `g-fresh-${crypto.randomUUID()}`;
    await applyUsers(e, [gu(fresh, gone)], { tenant: "a.com" });
    expect((await userByIdentity(fresh))?.id).not.toBe(gid);
    expect(await statusOf(gid)).toBe("removed");
  });
});

describe("parity 1 round 2: sync revives a row it removed (same directory id only)", () => {
  const gu = (
    id: string,
    primaryEmail: string,
    o: Partial<GoogleUser> = {},
  ): GoogleUser => ({
    id,
    primaryEmail,
    suspended: false,
    deleted: false,
    isAdmin: false,
    customerId: "C0123",
    ...o,
  });
  /** One listing page, as DirectorySync applies it (bindPage, then applyUsers). */
  const list = async (...page: GoogleUser[]) => {
    const live = page.filter((u) => !u.deleted);
    if (live.length)
      await bindPage(e, live, { tenant: "a.com", allowEmail: false });
    await applyUsers(e, page, { tenant: "a.com" });
  };
  const row = (id: string) =>
    one<{
      email: string;
      status: string;
      role: string;
      rm: number;
      bySync: number;
      e: number;
      sc: number | null;
    }>(
      "select email, status, role, restricted_manual rm, removed_by_sync bySync, session_epoch e, status_changed_at sc from users where id = ?",
      id,
    );
  const statusAudits = (id: string) =>
    all<{ actor_kind: string; actor_id: string | null; detail: string }>(
      "select actor_kind, actor_id, detail from audit_events where target_id = ? and action = 'user.status' order by at, id",
      id,
    );

  it("the same directory id active again: revived under the restore rules (an admin as a member, manual restriction kept, sessions end), address back, audited sync_revive; never while suspended", async () => {
    const addr = uniq("rv-same");
    const sub = `g-rv-${crypto.randomUUID()}`;
    const uid = await seedUser(addr, "admin", { googleSub: sub });
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(uid)
      .run();
    await list(gu(sub, addr, { deleted: true }));
    const gone = await row(uid);
    expect(gone).toMatchObject({
      status: "removed",
      bySync: 1,
      email: `removed+${uid}@invalid`,
    });
    // Suspended in Google: not active, so not revived.
    await list(gu(sub, addr, { suspended: true }));
    expect(await row(uid)).toEqual(gone);
    await list(gu(sub, addr));
    const now = await row(uid);
    expect(now).toMatchObject({
      email: addr,
      status: "active",
      role: "member",
      rm: 1,
      bySync: 0,
    });
    expect(now?.e).toBe((gone?.e ?? 0) + 1);
    expect(now?.sc).toBeGreaterThanOrEqual(gone?.sc ?? 0);
    expect(await userByIdentity(sub)).toEqual({
      id: uid,
      email: addr,
      status: "active",
    });
    const audits = await statusAudits(uid);
    expect(audits.at(-1)).toMatchObject({ actor_kind: "sync", actor_id: null });
    expect(JSON.parse(audits.at(-1)?.detail ?? "{}")).toEqual({
      status: "active",
      reason: "sync_revive",
    });
    // Steady: a later listing writes nothing more.
    await list(gu(sub, addr));
    expect(await statusAudits(uid)).toHaveLength(audits.length);
    expect(await revokedAt(uid)).toBeGreaterThan(0);
  });

  it("a guest sync removed comes back as a guest", async () => {
    const addr = uniq("rv-guest");
    const sub = `g-rvg-${crypto.randomUUID()}`;
    const uid = await seedUser(addr, "guest", { googleSub: sub });
    await list(gu(sub, addr, { deleted: true }));
    expect((await row(uid))?.status).toBe("removed");
    await list(gu(sub, addr));
    expect(await row(uid)).toMatchObject({ status: "active", role: "guest" });
  });

  it("a new Workspace account reusing the address (another id) gets a fresh row; the old row stays removed, and its id coming back later never takes the address", async () => {
    const addr = uniq("rv-reuse");
    const [oldSub, newSub] = [
      `g-rvo-${crypto.randomUUID()}`,
      `g-rvn-${crypto.randomUUID()}`,
    ];
    const old = await seedUser(addr, "member", { googleSub: oldSub });
    await env.DB.prepare("update users set last_seen_at = ? where id = ?")
      .bind(Date.now(), old)
      .run();
    await list(gu(oldSub, addr, { deleted: true }));
    // deleteUser freed the address (placeholder), so the new account's row
    // can be created.
    const gone = await row(old);
    expect(gone).toMatchObject({
      status: "removed",
      bySync: 1,
      email: `removed+${old}@invalid`,
    });
    await list(gu(newSub, addr));
    const fresh = await userByIdentity(newSub);
    expect(fresh).toMatchObject({ email: addr, status: "active" });
    expect(fresh?.id).not.toBe(old);
    expect(await row(old)).toEqual(gone);
    expect((await userByIdentity(oldSub))?.id).toBe(old);
    // The old id listed active again while the fresh row holds the address:
    // the old row stays removed, the fresh row keeps it.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await list(gu(oldSub, addr));
    expect(await row(old)).toEqual(gone);
    expect(await userByIdentity(newSub)).toEqual(fresh);
    // Not silent: the blocked revive is logged, with the id only.
    const logged = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(logged.some((l) => l.includes("directory_revive_blocked"))).toBe(
      true,
    );
    expect(logged.join("")).not.toContain(addr);
    expect(
      (await statusAudits(old)).map((a) => JSON.parse(a.detail).reason),
    ).not.toContain("sync_revive");
  });

  it("an admin removal (removed_by_sync = 0) is never revived by sync", async () => {
    const addr = uniq("rv-admin");
    const sub = `g-rva-${crypto.randomUUID()}`;
    const uid = await seedUser(addr, "member", { googleSub: sub });
    await setUserStatus(e, uid, "removed", "admin_remove", SYSTEM_ACTOR);
    const gone = await row(uid);
    expect(gone).toMatchObject({ status: "removed", bySync: 0, email: addr });
    await list(gu(sub, addr));
    expect(await row(uid)).toEqual(gone);
    // A directory suspension, then an admin removal: still never revived.
    const addr2 = uniq("rv-admin2");
    const sub2 = `g-rva2-${crypto.randomUUID()}`;
    const u2 = await seedUser(addr2, "member", { googleSub: sub2 });
    await list(gu(sub2, addr2, { suspended: true }));
    expect((await row(u2))?.status).toBe("suspended");
    await setUserStatus(e, u2, "removed", "admin_remove", SYSTEM_ACTOR);
    await list(gu(sub2, addr2));
    expect(await row(u2)).toMatchObject({ status: "removed", bySync: 0 });
  });

  // #1145: Workspace undeletes a user sync removed, but a row with no Google
  // link took their address meanwhile. The blocked revive is audited once
  // (ids only), and the recovery is the admin's explicit choice: remove that
  // row, erase it, and the next sync revives the Workspace user.
  const blocked = (id: string) =>
    all<{
      actor_kind: string;
      actor_id: string | null;
      target_type: string;
      detail: string;
    }>(
      "select actor_kind, actor_id, target_type, detail from audit_events where action = 'user.revive_blocked' and target_id = ? order by at, id",
      id,
    );

  it("a revive blocked by an unlinked row at the address: audited user.revive_blocked once (ids only); remove, then erase that row, and the next sync revives them", async () => {
    const addr = uniq("rv-held");
    const sub = `g-rvh-${crypto.randomUUID()}`;
    const old = await seedUser(addr, "member", { googleSub: sub });
    await list(gu(sub, addr, { deleted: true }));
    const gone = await row(old);
    expect(gone).toMatchObject({ status: "removed", bySync: 1 });
    // An admin invites the freed address; the invitee signs in by code.
    const holder = await seedUser(addr, "member");
    await env.DB.prepare("update users set last_seen_at = ? where id = ?")
      .bind(Date.now(), holder)
      .run();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Workspace undeletes the old user: blocked, the holder untouched.
    await list(gu(sub, addr));
    await list(gu(sub, addr));
    warn.mockRestore();
    expect(await row(old)).toEqual(gone);
    expect(await row(holder)).toMatchObject({ status: "active", email: addr });
    const rows = await blocked(old);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_kind: "sync",
      actor_id: null,
      target_type: "user",
    });
    expect(JSON.parse(rows[0]?.detail ?? "{}")).toEqual({
      holderUserId: holder,
    });
    expect(rows[0]?.detail).not.toContain("@");
    // The admin removes the holder: its row still holds the address.
    const admin = (await getUser(e, owner.userId)) as Member;
    await removeMember(e, holder, admin);
    await list(gu(sub, addr));
    expect(await row(old)).toEqual(gone);
    // A different holder is a new blocked case; the same one is not.
    expect(await blocked(old)).toHaveLength(1);
    // Erase releases the address: the next sync revives the old user.
    await eraseMember(e, holder, admin);
    await list(gu(sub, addr));
    expect(await row(old)).toMatchObject({
      status: "active",
      email: addr,
      bySync: 0,
    });
    expect(await userByIdentity(sub)).toEqual({
      id: old,
      email: addr,
      status: "active",
    });
    expect(
      (await statusAudits(old)).map((a) => JSON.parse(a.detail).reason),
    ).toContain("sync_revive");
    expect(await row(holder)).toMatchObject({ status: "removed" });
    expect(await blocked(old)).toHaveLength(1);
  });

  // #1146: an admin removed someone with no Google link; Workspace lists
  // their address, so sync gives the old row the deletion treatment and
  // creates a new one there. That re-admission is audited.
  const readmits = () =>
    all<{
      actor_kind: string;
      actor_id: string | null;
      target_type: string;
      target_id: string;
      detail: string;
    }>(
      "select actor_kind, actor_id, target_type, target_id, detail from audit_events where action = 'user.readmitted_by_sync' order by at, id",
    );

  it("an admin removal with no Google link, its address listed: a new row, audited user.readmitted_by_sync once (actor sync, ids only); a steady listing writes no more", async () => {
    const addr = uniq("ra-plain");
    const sub = `g-ra-${crypto.randomUUID()}`;
    const old = await seedUser(addr, "member");
    await env.DB.prepare("update users set last_seen_at = ? where id = ?")
      .bind(Date.now(), old)
      .run();
    await setUserStatus(e, old, "removed", "admin_remove", SYSTEM_ACTOR);
    const before = (await readmits()).length;
    await list(gu(sub, addr));
    const fresh = await userByIdentity(sub);
    expect(fresh).toMatchObject({ email: addr, status: "active" });
    expect(fresh?.id).not.toBe(old);
    expect(await row(old)).toMatchObject({
      status: "removed",
      email: `removed+${old}@invalid`,
    });
    const rows = (await readmits()).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_kind: "sync",
      actor_id: null,
      target_type: "user",
      target_id: fresh?.id,
    });
    expect(JSON.parse(rows[0]?.detail ?? "{}")).toEqual({
      previousUserId: old,
    });
    // Ids only: never an address.
    expect(rows[0]?.detail).not.toContain("@");
    // Steady: the new row is linked, so later listings write nothing more.
    await list(gu(sub, addr));
    expect((await readmits()).slice(before)).toHaveLength(1);
  });

  it("no user.readmitted_by_sync for a brand-new address, an active row's recycled address, or a sync revive", async () => {
    const before = (await readmits()).length;
    // A new address: just created.
    await list(gu(`g-ra-new-${crypto.randomUUID()}`, uniq("ra-new")));
    // An active row with sign-in history and no link: the recycled-address
    // treatment, not a re-admission of someone removed.
    const busy = uniq("ra-active");
    const was = await seedUser(busy, "member");
    await env.DB.prepare("update users set last_seen_at = ? where id = ?")
      .bind(Date.now(), was)
      .run();
    await list(gu(`g-ra-act-${crypto.randomUUID()}`, busy));
    expect(await row(was)).toMatchObject({ status: "removed" });
    // A sync removal revived by the same id: audited sync_revive instead.
    const addr = uniq("ra-rv");
    const sub = `g-ra-rv-${crypto.randomUUID()}`;
    const uid = await seedUser(addr, "member", { googleSub: sub });
    await list(gu(sub, addr, { deleted: true }));
    await list(gu(sub, addr));
    expect((await row(uid))?.status).toBe("active");
    expect((await readmits()).slice(before)).toEqual([]);
  });

  it("a batch that creates no row writes no user.readmitted_by_sync (the address still held)", async () => {
    const addr = uniq("ra-held");
    const sub = `g-ra-held-${crypto.randomUUID()}`;
    const holder = await seedUser(addr, "member");
    const before = (await readmits()).length;
    await bindPage(e, [gu(sub, addr)], {
      tenant: "a.com",
      allowEmail: false,
      readmit: { sub, previousUserId: holder },
    });
    expect(await userByIdentity(sub)).toBeNull();
    expect((await readmits()).slice(before)).toEqual([]);
  });
});
