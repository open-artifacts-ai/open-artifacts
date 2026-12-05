// #3593 incident check (#3758): a directory sync that changes nothing must
// leave every owner's OAuth grants valid. A grant is refused once
// users.status_changed_at reaches its issuedAt (mcp/oauth.ts apiHandler), and
// sessions end on a session_epoch bump, so a no-op sync must write neither,
// nor flip an owner's role or status. Alarms run on an explicit clock; no
// sleeps.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { RECONCILE_MS, SyncEngine } from "../src/directory/sync.js";
import type { DirectorySync } from "../src/directory/sync-do.js";
import type { Env } from "../src/env.js";
import { SYNC_DO_NAME } from "../src/services/directory.js";
import { getUserWithEpoch } from "../src/services/users.js";
import { mailer, uniq } from "./auth-helpers.js";
import {
  connect,
  directEnv,
  registerInstall,
  resetDirectory,
} from "./directory-helpers.js";
import {
  type FakeDirectory,
  fakeDirectory,
} from "./fixtures/fake-directory.js";
import { login } from "./helpers.js";

const MIN = 60_000;
let g: FakeDirectory;
let e: Env;
let owner: { cookie: string; userId: string; email: string };
let adminSub: string;

const stub = () => {
  const ns = env.DIRECTORY_SYNC;
  if (!ns) throw new Error("DIRECTORY_SYNC unbound");
  return ns.get(
    ns.idFromName(SYNC_DO_NAME),
  ) as unknown as DurableObjectStub<DirectorySync>;
};
const inDo = <T>(f: (s: DurableObjectState) => T | Promise<T>) =>
  runInDurableObject(stub(), (_i, s) => f(s));
async function drain(now: number) {
  const done = await inDo(async (s) => {
    for (let i = 0; i < 80; i++) {
      await new SyncEngine(e, s.storage).alarm(now);
      if (!new SyncEngine(e, s.storage).due(now)) return true;
    }
    return false;
  });
  if (!done) throw new Error("run never finished");
}
const uidOf = async (sub: string) =>
  (
    await env.DB.prepare(
      "select user_id from identities where provider = 'google' and subject = ?",
    )
      .bind(sub)
      .first<{ user_id: string }>()
  )?.user_id as string;

type Row = {
  id: string;
  role: string;
  status: string;
  status_changed_at: number | null;
  session_epoch: number;
};
const rows = async (ids: string[]) =>
  (
    await env.DB.prepare(
      `select id, role, status, status_changed_at, session_epoch from users
       where id in (select value from json_each(?)) order by id`,
    )
      .bind(JSON.stringify(ids))
      .all<Row>()
  ).results;

beforeEach(async () => {
  await resetDirectory();
  await env.DB.batch([
    env.DB.prepare("delete from org_group_mappings"),
    env.DB.prepare("delete from restricted_groups"),
    env.DB.prepare("delete from directory_members"),
    env.DB.prepare("delete from directory_groups"),
    env.DB.prepare("delete from counters where key = 'email:*'"),
  ]);
  await inDo(async (s) => {
    for (const t of ["kv", "seen", "dirty", "held"])
      s.storage.sql.exec(`delete from ${t}`);
    await s.storage.deleteAlarm();
  });
  await registerInstall();
  g = fakeDirectory();
  e = directEnv(mailer().env);
  const email = uniq("grant-owner");
  owner = { ...(await login(email, "owner")), email };
  adminSub = `g-admin-${crypto.randomUUID()}`;
  g.addUser({ id: adminSub, primaryEmail: uniq("super"), isAdmin: true });
});

describe("a directory sync that changes nothing (#3593, #3758)", () => {
  for (const owners of ["one owner", "two owners, both directory-bound"]) {
    it(`leaves every owner's grants valid: ${owners}`, async () => {
      const co = g.addUser({
        id: `g-co-${crypto.randomUUID()}`,
        primaryEmail: uniq("co-owner"),
      });
      const t0 = Date.now();
      const r = await connect(e, owner.cookie, g, { sub: adminSub });
      expect(r.ok).toBe(true);
      await drain(t0);
      const coId = await uidOf(co.id);
      expect(coId).toBeTruthy();
      const ids = [owner.userId];
      if (owners !== "one owner") {
        // A promoted co-owner bound to the directory (#3758's new case).
        await env.DB.prepare("update users set role = 'owner' where id = ?")
          .bind(coId)
          .run();
        ids.push(coId);
      }
      const before = await rows(ids);
      expect(before.every((u) => u.role === "owner")).toBe(true);
      expect(before.every((u) => u.status === "active")).toBe(true);
      // A grant issued now (after every earlier status change).
      const issuedAt = Date.now();

      // Fast ticks, then a full reconcile, with nothing changed in Google.
      for (const at of [2 * MIN, 4 * MIN, RECONCILE_MS + MIN])
        await drain(t0 + at);

      expect(await rows(ids)).toEqual(before);
      for (const id of ids) {
        const u = await getUserWithEpoch(e, id);
        expect(u).not.toBeNull();
        // mcp/oauth.ts: refused unless issuedAt > statusChangedAt.
        const changed = u?.statusChangedAt ?? null;
        expect(changed === null || issuedAt > changed).toBe(true);
      }
    });
  }
});
