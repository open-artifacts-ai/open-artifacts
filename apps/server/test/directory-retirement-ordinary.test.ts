import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeEach, expect, it } from "vitest";
import { bindPage } from "../src/directory/binding.js";
import { disconnectDirectoryMaintenance } from "../src/directory/connect.js";
import { advanceDisconnectNotice } from "../src/directory/disconnect-notices.js";
import {
  retireTenant,
  startTenantRetirement,
} from "../src/directory/retire.js";
import { K } from "../src/directory/store.js";
import type { Env } from "../src/env.js";
import { resetOAuthStoreMarkers } from "../src/mcp/oauth-store.js";
import {
  maintenanceBudget,
  maintenanceUnit,
  withMaintenanceBudget,
} from "../src/services/maintenance-budget.js";
import { mailer, seedUser, settlePostCutoffDemand } from "./auth-helpers.js";

beforeEach(async () => {
  resetOAuthStoreMarkers();
  await env.DB.prepare(
    "delete from directory_state where key like 'tenant.retire%' or key='binding' or key='disconnect.notice' or key like 'disconnect.notice.member:%'",
  ).run();
});

it("journals every selected member, keeps the contact owner, and retains the marker through definite cleanup", async ({
  task,
}) => {
  const ownerEmail = `journal-owner-${newId()}@example.test`;
  const mail = mailer();
  const e: Env = {
    ...env,
    ...mail.env,
    HOSTED: "1",
    OWNER_EMAIL: ownerEmail,
    OAUTH_STORE: "d1",
    OAUTH_KV: undefined,
  };
  const owner = await seedUser(ownerEmail, "owner", { googleSub: newId() });
  const people = [
    await seedUser(`journal-a-${newId()}@example.test`, "owner", {
      googleSub: newId(),
    }),
    await seedUser(`journal-b-${newId()}@example.test`, "member", {
      googleSub: newId(),
    }),
  ];
  await e.DB.prepare(
    "update identities set directory_bound=1 where user_id in (select value from json_each(?))",
  )
    .bind(JSON.stringify([owner, ...people]))
    .run();
  const binding = JSON.stringify({
    customerId: "C-new",
    domain: "example.test",
  });
  await e.DB.batch([
    e.DB.prepare("insert into directory_state(key,value) values(?,?)").bind(
      K.binding,
      binding,
    ),
    e.DB.prepare("insert into directory_state(key,value) values(?,?)").bind(
      K.retire,
      "C-old",
    ),
    startTenantRetirement(e, "C-old", binding),
  ]);
  const census: number[] = [];
  const frame = async () => {
    const budget = maintenanceBudget(e.DB, 47);
    const result = await withMaintenanceBudget(budget, () =>
      retireTenant(e, "C-old"),
    );
    census.push(budget.census.statements);
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
    expect(budget.census.statements).toBeLessThanOrEqual(40);
    return result;
  };
  for (let n = 0; n < 4; n++) expect((await frame()).done).toBe(false);
  expect(
    await e.DB.prepare(
      "select count(*) n from directory_state where key like 'tenant.retire-member:%'",
    ).first("n"),
  ).toBe(3);
  expect(
    await e.DB.prepare("select status from users where id=?")
      .bind(owner)
      .first("status"),
  ).toBe("active");
  for (const id of people) {
    expect(
      await e.DB.prepare("select status from users where id=?")
        .bind(id)
        .first("status"),
    ).toBe("suspended");
    await settlePostCutoffDemand(e, id, "directory");
  }
  let done = false;
  for (let n = 0; n < 20 && !done; n++) done = (await frame()).done;
  expect(done).toBe(true);
  expect(
    await e.DB.prepare("select value from directory_state where key=?")
      .bind(K.retire)
      .first(),
  ).toBeNull();
  expect(
    await e.DB.prepare(
      "select count(*) n from directory_state where key like 'tenant.retire-member:%'",
    ).first("n"),
  ).toBe(0);
  expect(
    await e.DB.prepare(
      "select count(*) n from identities where user_id in (select value from json_each(?)) and directory_bound=1",
    )
      .bind(JSON.stringify([owner, ...people]))
      .first("n"),
  ).toBe(0);
  // The former owner's retirement requires the surviving owner's definite
  // ordinary alert acceptance before root-last completion.
  expect(mail.sent.map((m) => m.to)).toEqual([ownerEmail]);
  Object.assign(task.meta, { directoryFrameStatements: census });
});

it("does not turn an old capped journal plus an empty bound page into completion", async () => {
  const e: Env = { ...env, OAUTH_STORE: "d1", OAUTH_KV: undefined };
  await e.DB.batch([
    e.DB.prepare("insert into directory_state(key,value) values(?,?)").bind(
      K.retire,
      "C-old",
    ),
    e.DB.prepare("insert into directory_state(key,value) values(?,?)").bind(
      K.retired,
      JSON.stringify([newId()]),
    ),
  ]);
  for (let n = 0; n < 3; n++) {
    const budget = maintenanceBudget(e.DB, 47);
    const out = await withMaintenanceBudget(budget, () =>
      retireTenant(e, "C-old"),
    );
    expect(out.done).toBe(false);
    expect(budget.census.rejected).toBe(0);
  }
  expect(
    await e.DB.prepare("select value from directory_state where key=?")
      .bind(K.retire)
      .first("value"),
  ).toBe("C-old");
  expect(
    await e.DB.prepare("select value from directory_state where key=?")
      .bind(K.retired)
      .first("value"),
  ).not.toBeNull();
});

it("retains the initial directory page while an already-applied suspension still owns cleanup", async () => {
  const e: Env = { ...env, OAUTH_STORE: "d1", OAUTH_KV: undefined };
  const subject = newId();
  const userId = await seedUser(
    `initial-pending-${newId()}@example.test`,
    "member",
    { googleSub: subject },
  );
  const page = [
    {
      id: subject,
      primaryEmail: `initial-pending-${newId()}@example.test`,
      suspended: true,
      deleted: false,
      isAdmin: false,
      customerId: "C-original",
    },
  ];
  const bind = () =>
    bindPage(e, page, { tenant: "example.test", allowEmail: false });
  await expect(bind()).rejects.toMatchObject({ code: "storage_unavailable" });
  expect(
    await e.DB.prepare("select status from users where id=?")
      .bind(userId)
      .first("status"),
  ).toBe("suspended");
  await expect(bind()).rejects.toMatchObject({ code: "storage_unavailable" });
  await settlePostCutoffDemand(e, userId, "status");
  await expect(bind()).resolves.toBeUndefined();
});

it("advances past a full batch of 25 pending owner-offboard notices without starving later active users on the same page", async () => {
  const e: Env = {
    ...env,
    OAUTH_STORE: "d1",
    OAUTH_KV: undefined,
    HOSTED: "1",
  };
  // Keep one surviving owner so all 25 co-owners are offboardable.
  const survivor = await seedUser(
    `surviving-owner-${newId()}@example.test`,
    "owner",
  );
  const tag = newId();
  const pendingIds: string[] = [];
  const pendingPage = [];
  for (let i = 0; i < 25; i++) {
    const uid = `00-${tag}-${String(i).padStart(2, "0")}`;
    const sub = `sub-pending-${tag}-${i}`;
    const email = `pending-owner-${tag}-${i}@example.test`;
    pendingIds.push(uid);
    await e.DB.batch([
      e.DB.prepare(
        "insert into users(id,email,name,role,status,created_at) values(?,?,?,'owner','active',?)",
      ).bind(uid, email, `Owner ${i}`, Date.now()),
      e.DB.prepare(
        "insert into identities(provider,subject,tenant,user_id,created_at,directory_bound) values('google',?,'example.test',?,?,1)",
      ).bind(sub, uid, Date.now()),
    ]);
    pendingPage.push({
      id: sub,
      primaryEmail: email,
      suspended: true,
      deleted: false,
      isAdmin: false,
      customerId: "C-original",
    });
  }
  // Pass 1: commit all 25 co-owners as suspended with pending offboard notices
  // and unsettled OAuth cutoff demands.
  await expect(
    bindPage(e, pendingPage, { tenant: "example.test", allowEmail: false }),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
  expect(
    await e.DB.prepare(
      "select count(*) n from settings where key like 'directory:owner-offboard:%' and json_extract(value,'$.state')='pending'",
    ).first<number>("n"),
  ).toBeGreaterThanOrEqual(25);
  // Add a 26th active member whose user_id sorts after all 25 pending rows.
  const activeId = `zz-${tag}-active`;
  const activeSub = `sub-active-${tag}`;
  const activeEmail = `active-tail-${tag}@example.test`;
  await e.DB.batch([
    e.DB.prepare(
      "insert into users(id,email,name,role,status,created_at) values(?,?,?,'member','active',?)",
    ).bind(activeId, activeEmail, "Tail Member", Date.now()),
    e.DB.prepare(
      "insert into identities(provider,subject,tenant,user_id,created_at,directory_bound) values('google',?,'example.test',?,?,1)",
    ).bind(activeSub, activeId, Date.now()),
  ]);
  const fullPage = [
    ...pendingPage,
    {
      id: activeSub,
      primaryEmail: activeEmail,
      suspended: true,
      deleted: false,
      isAdmin: false,
      customerId: "C-original",
    },
  ];
  // Pass 2: the 25 pending owner-offboard rows fill LIMIT 25, yet keyset
  // pagination still reaches and suspends the 26th active user while keeping
  // the page pending until all OAuth cutoffs settle.
  await expect(
    bindPage(e, fullPage, { tenant: "example.test", allowEmail: false }),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
  expect(
    await e.DB.prepare("select status from users where id=?")
      .bind(activeId)
      .first("status"),
  ).toBe("suspended");
  expect(
    await e.DB.prepare("select status from users where id=?")
      .bind(survivor)
      .first("status"),
  ).toBe("active");
});

it("disconnect preserves unfinished tenant work and journals all owner notices before bounded delivery", async ({
  task,
}) => {
  const mail = mailer();
  const e: Env = { ...env, ...mail.env, HOSTED: "1" };
  const recipients = [
    `disconnect-a-${newId()}@example.test`,
    `disconnect-b-${newId()}@example.test`,
  ];
  for (const email of recipients) await seedUser(email, "owner");
  const binding = JSON.stringify({
    provider: "google",
    customerId: "C-new",
    domain: "example.test",
    connectedBy: newId(),
    connectedAt: Date.now(),
  });
  await e.DB.batch([
    e.DB.prepare("insert into directory_state(key,value) values(?,?)").bind(
      K.binding,
      binding,
    ),
    e.DB.prepare("insert into directory_state(key,value) values(?,?)").bind(
      K.retire,
      "C-old",
    ),
    startTenantRetirement(e, "C-old", binding),
  ]);
  const retained = await e.DB.prepare(
    "select value from directory_state where key='tenant.retire-journal'",
  ).first<string>("value");
  const budget = maintenanceBudget(e.DB, 47);
  const first = await withMaintenanceBudget(budget, () =>
    maintenanceUnit(e, 35, disconnectDirectoryMaintenance),
  );
  expect(first.admitted && first.value.complete).toBe(false);
  expect(budget.census.rejected).toBe(0);
  expect(budget.census.statements).toBeLessThanOrEqual(35);
  expect(
    await e.DB.prepare(
      "select value from directory_state where key='tenant.retire-journal'",
    ).first("value"),
  ).toBe(retained);
  expect(
    await e.DB.prepare("select value from directory_state where key=?")
      .bind(K.retire)
      .first("value"),
  ).toBe("C-old");
  const root = JSON.parse(
    (await e.DB.prepare(
      "select value from directory_state where key='disconnect.notice'",
    ).first<string>("value")) ?? "{}",
  );
  expect(root.count).toBeGreaterThanOrEqual(2);
  const frames: number[] = [];
  let done = false;
  for (let n = 0; n <= root.count + 1 && !done; n++) {
    const b = maintenanceBudget(e.DB, 47);
    done = (await withMaintenanceBudget(b, () => advanceDisconnectNotice(e)))
      .done;
    frames.push(b.census.statements);
    expect(b.census.rejected).toBe(0);
    expect(b.held).toBe(0);
    expect(b.census.statements).toBeLessThanOrEqual(20);
  }
  expect(done).toBe(true);
  expect(mail.sent).toHaveLength(root.count);
  for (const email of recipients)
    expect(mail.sent.map((m) => m.to)).toContain(email);
  expect(await disconnectDirectoryMaintenance(e)).toEqual({ complete: true });
  Object.assign(task.meta, {
    disconnectParent: budget.census,
    noticeFrames: frames,
  });
});
