import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { expect, it } from "vitest";
import type { Env } from "../../src/env.js";
import { migrate } from "../../src/multitenant/database.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import migrations from "../../src/multitenant/migrations.gen.json";
import { touchGrant } from "../../src/services/agent-usage.js";
import { getOnboarding, memberSetups } from "../../src/services/onboarding.js";
import { tenant } from "./fixture.js";

const target = "0121_artifacts_connection.sql";
const bindings = env as unknown as SharedEnv & {
  DEDICATED: D1Database;
  TEST_MIGRATIONS: D1Migration[];
};

// Stop the actual D1 and hosted SQLite migrators one release before #5090.
async function previousInstall(hosted: boolean) {
  if (!hosted) {
    const { DEDICATED: DB, TEST_MIGRATIONS: steps } = bindings;
    await applyD1Migrations(
      DB,
      steps.filter((m) => m.name < target),
    );
    return {
      e: { ...env, DB } as Env,
      upgrade: () =>
        applyD1Migrations(
          DB,
          steps.filter((m) => m.name <= target),
        ),
    };
  }
  const config = tenant("i5090upgrade");
  const db = bindings.WORKSPACE_DB.getByName(config.installId);
  await runInDurableObject(db, async (_, { storage }) => {
    // The test object's constructor installs the latest schema automatically.
    await storage.deleteAll();
    migrate(
      storage,
      migrations.filter((m) => m.name < target),
    );
  });
  return {
    e: withTenantEnv(bindings, config),
    upgrade: () =>
      runInDurableObject(db, (_, { storage }) =>
        migrate(
          storage,
          migrations.filter((m) => m.name <= target),
        ),
      ),
  };
}

it.each([false, true])(
  "preserves grants, personal credentials and older Desktop sessions (hosted=%s)",
  async (hosted) => {
    const { e, upgrade } = await previousInstall(hosted);
    expect(e.HOSTED === "1").toBe(hosted);
    const { DB } = e;
    const members = [
      "grant",
      "personal",
      "machine",
      "consent",
      "verified",
      "stale",
    ].map((id) => ({ id, role: "member" as const, lastSeenAt: null }));
    await DB.batch([
      ...members.map(({ id }) =>
        DB.prepare(
          "insert into users(id,email,name,role,created_at) values(?1,?1||'@example.org',?1,'member',1)",
        ).bind(id),
      ),
      DB.prepare(`insert into agent_grants(grant_id,user_id,label,last_used_at,client_version,versions_published,github_reads)
      values('old','grant','App',2,'1.2',3,1)`),
      DB.prepare(`insert into tokens(id,user_id,label,token_hash,created_at,last_used_at,desktop_client,revoked_at) values
      ('p','personal','Open Artifacts Desktop','p',1,2,null,null),
      ('m','machine','Renamed','m',1,2,null,null),
      ('c','consent','Renamed','c',1,2,null,null),
      ('v','verified','Desktop','v',1,2,'desktop',null),
      ('s','stale','Desktop','s',1,2,'desktop',3),
      ('new','stale','Desktop','new',4,5,'desktop',null)`),
      DB.prepare(`insert into audit_events(id,at,actor_kind,actor_id,actor_cred_kind,action,target_type,target_id,detail)
      select id,1,'user',user_id,case when id='p' then 'session' end,'token.create','token',id,
        '{"label":"Open Artifacts Desktop","scope":"full"}' from tokens where id in ('p','c')`),
      DB.prepare(`insert into bus_machines(id,user_id,label,token_hash,created_at,revoked_at,desktop_token_id)
      values('laptop','machine','Old','laptop',1,3,'m')`),
      DB.prepare(`insert into desktop_connections(token_id,user_id,origin,client,attempt,state,updated_at) values
      ('v','verified','here','codex','a','verified',2),
      ('s','stale','here','codex','b','verified',2),
      ('new','stale','here','memory','c','verified',5),
      ('new','consent','here','codex','d','verified',5)`),
    ]);
    const grants = () => DB.prepare("select * from agent_grants").first();
    const tokens = () => DB.prepare("select * from tokens order by id").raw();
    const before = await grants();
    const originals = await tokens();
    await upgrade();
    expect(await grants()).toEqual({ ...before, artifacts_connected: null });
    expect(await tokens()).toEqual(originals);
    const setups = await memberSetups(e, members);
    for (const member of members) {
      const connected = ["grant", "personal", "verified"].includes(member.id);
      expect((await getOnboarding(e, member)).agentConnected, member.id).toBe(
        connected,
      );
      expect(setups.get(member.id)?.done, member.id).toBe(connected ? 1 : 0);
    }
    // A client can stay open across an upgrade and call tools without
    // repeating its handshake. The call alone cannot classify a legacy row.
    await touchGrant(e, "old", "grant", null, 70_000);
    expect(await grants()).toMatchObject({
      last_used_at: 70_000,
      artifacts_connected: null,
    });
    await touchGrant(e, "old", "grant", null, 140_000, false);
    expect(await grants()).toEqual({
      ...before,
      last_used_at: 140_000,
      artifacts_connected: 0,
    });
    await touchGrant(e, "old", "grant", "2", 140_001, true);
    expect(await grants()).toMatchObject({
      client_version: "2",
      artifacts_connected: 1,
    });
    await touchGrant(e, "old", "grant", null, 210_000, false);
    expect(await grants()).toMatchObject({
      last_used_at: 210_000,
      artifacts_connected: 1,
    });
  },
);
