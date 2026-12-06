import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeEach, expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import {
  advanceCutoffUserGrantEffects,
  advanceCutoffUserGrantRetirement,
  advanceOwnedUserGrantDemand,
  advanceUserGrantTerminal,
  beginCutoffUserGrantRetirement,
  collectTerminalUserGrantRetirement,
  reopenCompletedUserGrantRetirement,
} from "../src/mcp/oauth-receipts.js";
import { resetOAuthStoreMarkers } from "../src/mcp/oauth-store.js";
import {
  maintenanceBudget,
  withMaintenanceBudget,
} from "../src/services/maintenance-budget.js";
import { eraseMember, setUserStatus } from "../src/services/members.js";
import { removeGuestIfUnshared } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { seedUser } from "./auth-helpers.js";

const e: Env = { ...env, OAUTH_STORE: "d1", OAUTH_KV: undefined };
beforeEach(async () => {
  resetOAuthStoreMarkers();
  // Each scenario drives install-wide fair selectors. Isolate this worker's
  // previous protocol fixtures, like oauth-receipts.test.ts; do not count
  // unrelated prior roots as steps of this scenario's exact GC proof.
  await e.DB.prepare(
    "delete from settings where key like 'oauth:user-retirement:%' or key like 'oauth:user-retire-manifest:%' or key like 'oauth:user-retire-ref:%' or key like 'oauth:user-retire-proof:%' or key like 'oauth:effect:%' or key like 'oauth:receipt-maintenance:%' or key like 'oauth:control:%' or key like 'oauth:cutoff-demand:%' or key like 'oauth:cutoff-complete:%'",
  ).run();
});
async function admin() {
  const id = await seedUser(`cutoff-actor-${newId()}@example.test`, "admin");
  const user = await getUser(e, id);
  if (!user) throw new Error("missing ordinary admin");
  return user;
}
const demandFor = (userId: string, purpose: string) =>
  e.DB.prepare(
    "select key,value from settings where key like 'oauth:cutoff-demand:%' and json_extract(value,'$.cutoff.id')=? and json_extract(value,'$.purpose')=?",
  )
    .bind(userId, purpose)
    .first<{ key: string; value: string }>();

/** Test driver of separate normal stage invocations, never production self-dispatch. */
async function terminalize(key: string) {
  const adopt = await withMaintenanceBudget(maintenanceBudget(e.DB, 35), () =>
    advanceOwnedUserGrantDemand(e, { demandKey: key }),
  );
  expect(adopt).toMatchObject({
    admitted: true,
    value: { operationFailed: false },
  });
  for (let n = 0; n < 8; n++) {
    const out = await withMaintenanceBudget(maintenanceBudget(e.DB, 40), () =>
      advanceCutoffUserGrantRetirement(e),
    );
    expect(out).toMatchObject({
      admitted: true,
      value: { operationFailed: false },
    });
    if (out.admitted && out.value.outcome === "writers-drained") break;
  }
  for (let n = 0; n < 12; n++) {
    const out = await withMaintenanceBudget(maintenanceBudget(e.DB, 43), () =>
      advanceCutoffUserGrantEffects(e),
    );
    expect(out).toMatchObject({
      admitted: true,
      value: { operationFailed: false },
    });
    if (out.admitted && out.value.outcome === "cleanup-complete") break;
  }
  for (let n = 0; n < 16; n++) {
    const out = await withMaintenanceBudget(maintenanceBudget(e.DB, 33), () =>
      advanceUserGrantTerminal(e),
    );
    expect(out).toMatchObject({
      admitted: true,
      value: { operationFailed: false },
    });
    if (out.admitted && out.value.outcome === "handoff-released") break;
  }
}
async function finish(key: string) {
  await terminalize(key);
  expect(
    await withMaintenanceBudget(maintenanceBudget(e.DB, 35), () =>
      advanceOwnedUserGrantDemand(e, { demandKey: key }),
    ),
  ).toMatchObject({ admitted: true, value: { demandComplete: true } });
}

it("commits the real status/audit/PAT cutoff, reports pending, then accepts a freshly authorized no-op retry only after its positive receipt", async () => {
  const actor = await admin(),
    id = await seedUser(`cutoff-status-${newId()}@example.test`, "member");
  const pat = await createPat(e, id, "original");
  const ctx = createExecutionContext();
  await expect(
    setUserStatus(e, id, "suspended", "admin_suspend", actor, ctx),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
  await waitOnExecutionContext(ctx);
  const row = await e.DB.prepare(
    "select status,session_epoch epoch,status_changed_at changed from users where id=?",
  )
    .bind(id)
    .first();
  if (!row) throw new Error("missing committed status row");
  expect(row).toMatchObject({ status: "suspended", epoch: 1 });
  expect(
    await e.DB.prepare("select revoked_at from tokens where id=?")
      .bind(pat.id)
      .first<number>("revoked_at"),
  ).not.toBeNull();
  const demand = await demandFor(id, "status");
  if (!demand) throw new Error("missing actual status demand");
  expect(JSON.parse(demand.value).cutoff).toMatchObject(row);
  expect(
    await e.DB.prepare(
      "select actor_id from audit_events where action='user.status' and target_id=?",
    )
      .bind(id)
      .first<string>("actor_id"),
  ).toBe(actor.id);
  const retry = createExecutionContext();
  await expect(
    setUserStatus(e, id, "suspended", "admin_suspend", actor, retry),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
  await waitOnExecutionContext(retry);
  expect(await demandFor(id, "status")).toEqual(demand);
  await finish(demand.key);
  const done = createExecutionContext();
  await setUserStatus(e, id, "suspended", "admin_suspend", actor, done);
  await waitOnExecutionContext(done);
  expect(
    await e.DB.prepare(
      "select status,session_epoch epoch,status_changed_at changed from users where id=?",
    )
      .bind(id)
      .first(),
  ).toEqual(row);
  expect(
    await e.DB.prepare(
      "select count(*) n from audit_events where action='user.status' and target_id=?",
    )
      .bind(id)
      .first<number>("n"),
  ).toBe(1);
  expect(await demandFor(id, "status")).toBeNull();
});

it("keeps the original owner refusal and does not turn a failed actor operation into historical cleanup success", async () => {
  const actor = await admin(),
    id = await seedUser(`cutoff-owner-${newId()}@example.test`, "owner");
  await expect(
    setUserStatus(e, id, "suspended", "admin_suspend", actor),
  ).rejects.toMatchObject({ code: "owner_only" });
  expect(
    await e.DB.prepare("select status from users where id=?")
      .bind(id)
      .first<string>("status"),
  ).toBe("active");
  expect(await demandFor(id, "status")).toBeNull();
  expect(
    await e.DB.prepare(
      "select count(*) n from audit_events where action='user.status' and target_id=?",
    )
      .bind(id)
      .first<number>("n"),
  ).toBe(0);
});

it("retains a guest-lapse demand across the real no-change retry and completes only after receipt", async () => {
  const email = `cutoff-guest-${newId()}@example.test`,
    id = await seedUser(email, "guest");
  const ctx = createExecutionContext();
  await expect(
    removeGuestIfUnshared(e, email, { actorId: null }, ctx),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
  await waitOnExecutionContext(ctx);
  const d = await demandFor(id, "guest-lapse");
  if (!d) throw new Error("missing actual lapse demand");
  const before = await e.DB.prepare(
    "select status,session_epoch,guest_lapsed from users where id=?",
  )
    .bind(id)
    .first();
  expect(before).toMatchObject({ status: "removed", guest_lapsed: 1 });
  const retry = createExecutionContext();
  await expect(
    removeGuestIfUnshared(e, email, { actorId: null }, retry),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
  await waitOnExecutionContext(retry);
  expect(await demandFor(id, "guest-lapse")).toEqual(d);
  await finish(d.key);
  const done = createExecutionContext();
  await removeGuestIfUnshared(e, email, { actorId: null }, done);
  await waitOnExecutionContext(done);
  expect(
    await e.DB.prepare(
      "select status,session_epoch,guest_lapsed from users where id=?",
    )
      .bind(id)
      .first(),
  ).toEqual(before);
});

it("keeps already-erased retries pending while still completing their original live/bus finally obligations", async () => {
  const actor = await admin(),
    id = await seedUser(`cutoff-erased-${newId()}@example.test`, "member", {
      status: "removed",
    });
  // Ordinary already-erased canonical row: no purge/claim/fault/race is exercised.
  await e.DB.prepare(
    "update users set erased_at=1,status_changed_at=1,session_epoch=1 where id=?",
  )
    .bind(id)
    .run();
  const ctx = createExecutionContext();
  await expect(eraseMember(e, id, actor, ctx)).rejects.toMatchObject({
    code: "storage_unavailable",
  });
  await waitOnExecutionContext(ctx);
  const d = await demandFor(id, "erase");
  if (!d) throw new Error("missing erased retry demand");
  expect(JSON.parse(d.value).cutoff).toMatchObject({ id, erased: 1, epoch: 1 });
  await finish(d.key);
  const done = createExecutionContext();
  await eraseMember(e, id, actor, done);
  await waitOnExecutionContext(done);
  expect(await demandFor(id, "erase")).toBeNull();
});

for (const collected of [false, true])
  it(`consumes an exact legacy positive checkpoint with root ${collected ? "already collected" : "still retained"} without inferring success from missing refs`, async () => {
    const actor = await admin(),
      id = await seedUser(`cutoff-legacy-${newId()}@example.test`, "member", {
        status: "suspended",
      });
    await e.DB.prepare(
      "update users set status_changed_at=1,session_epoch=1 where id=?",
    )
      .bind(id)
      .run();
    const old = await withMaintenanceBudget(maintenanceBudget(e.DB, 29), () =>
      beginCutoffUserGrantRetirement(e, { userId: id, purpose: "status" }),
    );
    expect(old).toMatchObject({ admitted: true, value: { outcome: "closed" } });
    if (!old.admitted || !old.value.owner)
      throw new Error("missing legacy root");
    for (let n = 0; n < 8; n++) {
      const out = await withMaintenanceBudget(maintenanceBudget(e.DB, 40), () =>
        advanceCutoffUserGrantRetirement(e),
      );
      expect(out).toMatchObject({
        admitted: true,
        value: { operationFailed: false },
      });
      if (out.admitted && out.value.outcome === "writers-drained") break;
    }
    for (let n = 0; n < 12; n++) {
      const out = await withMaintenanceBudget(maintenanceBudget(e.DB, 43), () =>
        advanceCutoffUserGrantEffects(e),
      );
      expect(out).toMatchObject({
        admitted: true,
        value: { operationFailed: false },
      });
      if (out.admitted && out.value.outcome === "cleanup-complete") break;
    }
    for (let n = 0; n < 16; n++) {
      const out = await withMaintenanceBudget(maintenanceBudget(e.DB, 33), () =>
        advanceUserGrantTerminal(e),
      );
      expect(out).toMatchObject({
        admitted: true,
        value: { operationFailed: false },
      });
      if (out.admitted && out.value.outcome === "handoff-released") break;
    }
    const rootKey = `oauth:user-retirement:${old.value.owner}`;
    if (collected) {
      for (let n = 0; n < 12; n++) {
        const out = await withMaintenanceBudget(
          maintenanceBudget(e.DB, 30),
          () => collectTerminalUserGrantRetirement(e),
        );
        expect(out).toMatchObject({
          admitted: true,
          value: { operationFailed: false },
        });
        if (
          (await e.DB.prepare("select key from settings where key=?")
            .bind(rootKey)
            .first()) === null
        )
          break;
      }
      expect(
        await e.DB.prepare("select key from settings where key=?")
          .bind(rootKey)
          .first(),
      ).toBeNull();
    }
    const ctx = createExecutionContext();
    await expect(
      setUserStatus(e, id, "suspended", "admin_suspend", actor, ctx),
    ).rejects.toMatchObject({ code: "storage_unavailable" });
    await waitOnExecutionContext(ctx);
    const demand = await demandFor(id, "status");
    if (!demand) throw new Error("missing legacy pending demand");
    const done = await withMaintenanceBudget(maintenanceBudget(e.DB, 35), () =>
      advanceOwnedUserGrantDemand(e, { demandKey: demand.key }),
    );
    expect(done).toMatchObject({
      admitted: true,
      value: { demandComplete: true },
    });
    const retry = createExecutionContext();
    await setUserStatus(e, id, "suspended", "admin_suspend", actor, retry);
    await waitOnExecutionContext(retry);
    expect(await demandFor(id, "status")).toBeNull();
  });

it("keeps a restored user's legitimate reopen pending until the exact captured demand has a positive receipt", async () => {
  const actor = await admin(),
    id = await seedUser(`cutoff-reopen-${newId()}@example.test`, "member");
  const ctx = createExecutionContext();
  await expect(
    setUserStatus(e, id, "suspended", "admin_suspend", actor, ctx),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
  await waitOnExecutionContext(ctx);
  const demand = await demandFor(id, "status");
  if (!demand) throw new Error("missing reopen demand");
  await terminalize(demand.key);
  const before = await e.DB.prepare("select value from settings where key=?")
    .bind(`oauth:control:user:${id}`)
    .first<string>("value");
  if (!before) throw new Error("missing retired control");
  const restore = createExecutionContext();
  await setUserStatus(e, id, "active", "admin_restore", actor, restore);
  await waitOnExecutionContext(restore);
  const pending = await withMaintenanceBudget(maintenanceBudget(e.DB, 30), () =>
    reopenCompletedUserGrantRetirement(e, { userId: id }),
  );
  expect(pending).toMatchObject({
    admitted: true,
    value: { outcome: "pending", operationFailed: false },
  });
  expect(
    await e.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:user:${id}`)
      .first<string>("value"),
  ).toBe(before);
  expect(
    await withMaintenanceBudget(maintenanceBudget(e.DB, 35), () =>
      advanceOwnedUserGrantDemand(e, { demandKey: demand.key }),
    ),
  ).toMatchObject({ admitted: true, value: { demandComplete: true } });
  const reopened = await withMaintenanceBudget(
    maintenanceBudget(e.DB, 30),
    () => reopenCompletedUserGrantRetirement(e, { userId: id }),
  );
  expect(reopened).toMatchObject({
    admitted: true,
    value: { outcome: "reopened", operationFailed: false },
  });
  const next = JSON.parse(
    (await e.DB.prepare("select value from settings where key=?")
      .bind(`oauth:control:user:${id}`)
      .first<string>("value")) as string,
  );
  expect(next.legacyAllowed).toBe(false);
  expect(next.generation).not.toBe(JSON.parse(before).generation);
});
