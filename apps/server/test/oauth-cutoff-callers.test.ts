import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeEach, expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { oauthApi } from "../src/mcp/oauth-api.js";
import {
  advanceCutoffUserGrantEffects,
  advanceCutoffUserGrantRetirement,
  advanceOwnedUserGrantDemand,
  advanceUserGrantTerminal,
  beginCutoffUserGrantRetirement,
  collectTerminalUserGrantRetirement,
  reopenCompletedUserGrantRetirement,
} from "../src/mcp/oauth-receipts.js";
import {
  copyKvToD1,
  oauthCleanupCopySuccessor,
  oauthStoreAuthority,
  resetOAuthStoreMarkers,
} from "../src/mcp/oauth-store.js";
import { resetIdentity } from "../src/services/identity.js";
import {
  maintenanceBudget,
  withMaintenanceBudget,
} from "../src/services/maintenance-budget.js";
import { eraseMember, setUserStatus } from "../src/services/members.js";
import { removeGuestIfUnshared } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { seedUser, settlePostCutoffDemand } from "./auth-helpers.js";
import { APP, pkce, REDIRECT } from "./mcp-helpers.js";

const e: Env = { ...env, OAUTH_STORE: "d1", OAUTH_KV: undefined };
beforeEach(async () => {
  resetOAuthStoreMarkers();
  // Each scenario drives install-wide fair selectors. Isolate this worker's
  // previous protocol fixtures, like oauth-receipts.test.ts; do not count
  // unrelated prior roots as steps of this scenario's exact GC proof.
  await e.DB.prepare(
    "delete from settings where key like 'oauth:user-retirement:%' or key like 'oauth:user-retire-manifest:%' or key like 'oauth:user-retire-ref:%' or key like 'oauth:user-retire-proof:%' or key like 'oauth:effect:%' or key like 'oauth:receipt-maintenance:%' or key like 'oauth:control:%' or key like 'oauth:cutoff-demand:%' or key like 'oauth:cutoff-complete:%' or key like 'oauth:user-cleanup-lineage:%'",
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
async function terminalize(key: string, work: Env = e) {
  const adopt = await withMaintenanceBudget(
    maintenanceBudget(work.DB, 35),
    () => advanceOwnedUserGrantDemand(work, { demandKey: key }),
  );
  expect(adopt).toMatchObject({
    admitted: true,
    value: { operationFailed: false },
  });
  for (let n = 0; n < 8; n++) {
    const out = await withMaintenanceBudget(
      maintenanceBudget(work.DB, 40),
      () => advanceCutoffUserGrantRetirement(work),
    );
    expect(out).toMatchObject({
      admitted: true,
      value: { operationFailed: false },
    });
    if (out.admitted && out.value.outcome === "writers-drained") break;
  }
  for (let n = 0; n < 12; n++) {
    const out = await withMaintenanceBudget(
      maintenanceBudget(work.DB, 43),
      () => advanceCutoffUserGrantEffects(work),
    );
    expect(out).toMatchObject({
      admitted: true,
      value: { operationFailed: false },
    });
    if (out.admitted && out.value.outcome === "cleanup-complete") break;
  }
  for (let n = 0; n < 16; n++) {
    const out = await withMaintenanceBudget(
      maintenanceBudget(work.DB, 33),
      () => advanceUserGrantTerminal(work),
    );
    expect(out).toMatchObject({
      admitted: true,
      value: { operationFailed: false },
    });
    if (out.admitted && out.value.outcome === "handoff-released") break;
  }
}
async function finish(key: string, work: Env = e) {
  await terminalize(key, work);
  expect(
    await withMaintenanceBudget(maintenanceBudget(work.DB, 35), () =>
      advanceOwnedUserGrantDemand(work, { demandKey: key }),
    ),
  ).toMatchObject({ admitted: true, value: { demandComplete: true } });
}

it("commits the real status/audit/PAT cutoff, reports pending, then accepts a freshly authorized no-op retry only after its positive receipt", async () => {
  const actor = await admin(),
    id = await seedUser(`cutoff-status-${newId()}@example.test`, "member");
  const pat = await createPat(e, id, "original");
  const gateway = newId();
  await e.DB.prepare(
    "insert into gateway_grants(grant_id,user_id,first_seen_at,last_seen_at) values (?,?,1,1)",
  )
    .bind(gateway, id)
    .run();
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
  expect(
    await e.DB.prepare("select value from settings where key=?")
      .bind("gateway_revoked:" + id)
      .first<string>("value"),
  ).not.toBeNull();
  await finish(demand.key);
  expect(
    await e.DB.prepare("select revoked_at from gateway_grants where grant_id=?")
      .bind(gateway)
      .first<number>("revoked_at"),
  ).not.toBeNull();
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
    const old = await withMaintenanceBudget(maintenanceBudget(e.DB, 31), () =>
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

it("requires a completed canonical copy and a new authority cleanup while retaining the old exact proof", async () => {
  const old: Env = { ...env, OAUTH_STORE: "kv", OAUTH_STORE_ROLLBACK: "1" };
  const actor = await admin(),
    id = await seedUser(`copy-cutoff-${newId()}@example.test`, "member");
  const client = await oauthApi(old).createClient({
    clientName: "Copy cleanup",
    redirectUris: [REDIRECT],
    grantTypes: ["authorization_code"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
  });
  const proof = await pkce(),
    url = new URL(`${APP}/oauth/authorize`);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: proof.challenge,
    code_challenge_method: "S256",
  }).toString();
  const request = await oauthApi(old).parseAuthRequest(new Request(url));
  await oauthApi(old).completeAuthorization({
    request,
    userId: id,
    scope: request.scope,
    props: { userId: id },
    metadata: {},
    revokeExistingGrants: false,
  });
  const ctx = createExecutionContext();
  await expect(
    setUserStatus(old, id, "suspended", "admin_suspend", actor, ctx),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
  await waitOnExecutionContext(ctx);
  const d = await demandFor(id, "status");
  if (!d) throw new Error("missing copied demand");
  await finish(d.key, old);
  const receipts = () =>
    e.DB.prepare(
      "select key,value from settings where key like 'oauth:cutoff-complete:%' and json_extract(value,'$.checkpoint.userId')=? order by key",
    )
      .bind(id)
      .all<{ key: string; value: string }>();
  const original = (await receipts()).results;
  expect(original).toHaveLength(1);
  const oldAuthority = (await oauthStoreAuthority(old)).authority;
  const dual: Env = { ...old, OAUTH_STORE: "dual" };
  const pending = createExecutionContext();
  await expect(
    setUserStatus(dual, id, "suspended", "admin_suspend", actor, pending),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
  await waitOnExecutionContext(pending);
  const advance = async (work: Env) => {
    const budget = maintenanceBudget(work.DB, 35);
    const out = await withMaintenanceBudget(budget, () =>
      advanceOwnedUserGrantDemand(work, { demandKey: d.key }),
    );
    expect(out).toMatchObject({
      admitted: true,
      value: { operationFailed: false },
    });
    if (!out.admitted) throw new Error("copy stage deferred");
    expect(budget.census.rejected).toBe(0);
    return out.value;
  };
  expect(
    oauthCleanupCopySuccessor(
      oldAuthority,
      (await oauthStoreAuthority(dual)).authority,
    ),
  ).toBe(false);
  const returnedAuthority = (await oauthStoreAuthority(old)).authority;
  expect(JSON.parse(returnedAuthority).slice(0, 3)).toEqual(
    JSON.parse(oldAuthority).slice(0, 3),
  );
  expect(returnedAuthority).not.toBe(oldAuthority);
  const returned = createExecutionContext();
  await expect(
    setUserStatus(old, id, "suspended", "admin_suspend", actor, returned),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
  await waitOnExecutionContext(returned);
  expect((await advance(old)).outcome).toBe("pending");
  expect((await advance(dual)).outcome).toBe("pending");
  expect((await receipts()).results).toEqual(original);
  // Actual canonical API, one tiny ordinary page; no delayed write/fault,
  // production rollout, timing proxy, capacity fixture or copy guard bypass.
  expect((await copyKvToD1(dual)).nextCursor).toBeNull();
  const current: Env = {
    ...dual,
    OAUTH_STORE: "d1",
    OAUTH_STORE_ROLLBACK: undefined,
  };
  const currentAuthority = (await oauthStoreAuthority(current)).authority;
  expect(oauthCleanupCopySuccessor(oldAuthority, currentAuthority)).toBe(true);
  expect((await advance(current)).outcome).toBe("pending");
  const lineage = (
    await e.DB.prepare(
      "select key,value from settings where key like 'oauth:user-cleanup-lineage:%' and json_extract(value,'$.checkpoint.userId')=?",
    )
      .bind(id)
      .all<{ key: string; value: string }>()
  ).results;
  expect(lineage).toHaveLength(1);
  const oldOwner = JSON.parse(original[0].value).checkpoint.owner,
    oldRoot = `oauth:user-retirement:${oldOwner}`;
  for (let n = 0; n < 16; n++) {
    const budget = maintenanceBudget(current.DB, 30);
    const out = await withMaintenanceBudget(budget, () =>
      collectTerminalUserGrantRetirement(current),
    );
    expect(out).toMatchObject({
      admitted: true,
      value: { operationFailed: false },
    });
    if (
      (await e.DB.prepare("select key from settings where key=?")
        .bind(oldRoot)
        .first()) === null
    )
      break;
  }
  expect(
    await e.DB.prepare("select key from settings where key=?")
      .bind(oldRoot)
      .first(),
  ).toBeNull();
  expect(await advance(current)).toMatchObject({ outcome: "closed" });
  expect((await receipts()).results).toEqual(original);
  await finish(d.key, current);
  const all = (await receipts()).results;
  expect(all).toHaveLength(2);
  expect(all.find((x) => x.key === original[0].key)).toEqual(original[0]);
  const next = all.find((x) => x.key !== original[0].key);
  expect(JSON.parse(next?.value ?? "{}").checkpoint.authority).toBe(
    currentAuthority,
  );
  expect(
    (
      await e.DB.prepare(
        "select key,value from settings where key like 'oauth:user-cleanup-lineage:%' and json_extract(value,'$.checkpoint.userId')=?",
      )
        .bind(id)
        .all()
    ).results,
  ).toEqual(lineage);
  expect(await demandFor(id, "status")).toBeNull();
});

it("keeps the exact provider link retryable until its distinct reset cleanup completes", async () => {
  const actor = await admin(),
    subject = `reset-${newId()}`,
    id = await seedUser(`reset-cutoff-${newId()}@example.test`, "member", {
      googleSub: subject,
    });
  const token = await createPat(e, id, "reset cleanup");
  expect(token).toBeTruthy();
  const linked = () =>
    e.DB.prepare(
      "select subject from identities where user_id=? and provider='google'",
    )
      .bind(id)
      .first<string>("subject");
  await expect(resetIdentity(e, actor, id)).rejects.toMatchObject({
    code: "storage_unavailable",
  });
  expect(await linked()).toBe(subject);
  const demand = await demandFor(id, "identity-reset");
  if (!demand) throw new Error("missing reset demand");
  expect(JSON.parse(demand.value).cutoff.reset).toMatchObject({
    actorId: actor.id,
    provider: "google",
    subject,
  });
  await finish(demand.key);
  expect(await linked()).toBe(subject);
  await resetIdentity(e, actor, id);
  expect(await linked()).toBeNull();
  expect(
    await e.DB.prepare("select session_epoch from users where id=?")
      .bind(id)
      .first("session_epoch"),
  ).toBe(1);
  expect(
    await e.DB.prepare(
      "select count(*) n from tokens where user_id=? and revoked_at is null",
    )
      .bind(id)
      .first("n"),
  ).toBe(0);
  expect(
    await e.DB.prepare(
      "select count(*) n from audit_events where action='identity.reset' and target_id=?",
    )
      .bind(id)
      .first("n"),
  ).toBe(1);
});

it("ignores stale root snapshot when a concurrent terminal worker releases handoff between select and metadata read, while still failing closed on genuine control corruption", async () => {
  const actor = await admin();
  const id = await seedUser(`term-race-${newId()}@example.test`, "member");
  await e.DB.prepare("update users set status='removed' where id=?")
    .bind(id)
    .run();
  await expect(eraseMember(e, id, actor)).rejects.toMatchObject({
    code: "storage_unavailable",
  });
  const demand = await demandFor(id, "erase");
  if (!demand) throw new Error("missing erase demand");
  await withMaintenanceBudget(maintenanceBudget(e.DB, 35), () =>
    advanceOwnedUserGrantDemand(e, { demandKey: demand.key }),
  );
  for (let n = 0; n < 8; n++) {
    const out = await withMaintenanceBudget(maintenanceBudget(e.DB, 40), () =>
      advanceCutoffUserGrantRetirement(e),
    );
    if (out.admitted && out.value.outcome === "writers-drained") break;
  }
  for (let n = 0; n < 12; n++) {
    const out = await withMaintenanceBudget(maintenanceBudget(e.DB, 43), () =>
      advanceCutoffUserGrantEffects(e),
    );
    if (out.admitted && out.value.outcome === "cleanup-complete") break;
  }
  for (let n = 0; n < 16; n++) {
    const out = await withMaintenanceBudget(maintenanceBudget(e.DB, 33), () =>
      advanceUserGrantTerminal(e),
    );
    if (out.admitted && out.value.outcome === "terminal-checkpointed") break;
  }
  // Intercept right before Query 2 (readUserTerminalMetadata) so another worker
  // releases handoff and flips oauth:control:user:<id> to retired mid-frame.
  let raced = false;
  const racedDB = new Proxy(e.DB, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          const ps = target.prepare(sql);
          if (!raced && sql.includes("with input as(select json(?) f)")) {
            const origBind = ps.bind.bind(ps);
            ps.bind = (...args: unknown[]) => {
              const bound = origBind(...args);
              const origFirst = bound.first.bind(bound);
              bound.first = async <T>(...fargs: unknown[]) => {
                if (!raced) {
                  raced = true;
                  const winner = await withMaintenanceBudget(
                    maintenanceBudget(e.DB, 33),
                    () => advanceUserGrantTerminal(e),
                  );
                  expect(winner).toMatchObject({
                    admitted: true,
                    value: {
                      outcome: "handoff-released",
                      operationFailed: false,
                    },
                  });
                }
                return (origFirst as (...a: unknown[]) => Promise<T>)(...fargs);
              };
              return bound;
            };
          }
          return ps;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const loser = await withMaintenanceBudget(
    maintenanceBudget(racedDB, 33),
    () => advanceUserGrantTerminal({ ...e, DB: racedDB }),
  );
  expect(raced).toBe(true);
  expect(loser).toMatchObject({
    admitted: true,
    value: { outcome: "retained", operationFailed: false },
  });
  if (loser.admitted) expect(loser.value.error).toBeUndefined();
  expect(
    await withMaintenanceBudget(maintenanceBudget(e.DB, 35), () =>
      advanceOwnedUserGrantDemand(e, { demandKey: demand.key }),
    ),
  ).toMatchObject({ admitted: true, value: { demandComplete: true } });

  // Genuine corruption (control flipped while retirement root stays unchanged)
  // must still fail closed with storage_unavailable.
  const id2 = await seedUser(`term-corrupt-${newId()}@example.test`, "member");
  await e.DB.prepare("update users set status='removed' where id=?")
    .bind(id2)
    .run();
  await expect(eraseMember(e, id2, actor)).rejects.toMatchObject({
    code: "storage_unavailable",
  });
  const demand2 = await demandFor(id2, "erase");
  if (!demand2) throw new Error("missing second erase demand");
  await withMaintenanceBudget(maintenanceBudget(e.DB, 35), () =>
    advanceOwnedUserGrantDemand(e, { demandKey: demand2.key }),
  );
  for (let n = 0; n < 8; n++) {
    const out = await withMaintenanceBudget(maintenanceBudget(e.DB, 40), () =>
      advanceCutoffUserGrantRetirement(e),
    );
    if (out.admitted && out.value.outcome === "writers-drained") break;
  }
  for (let n = 0; n < 12; n++) {
    const out = await withMaintenanceBudget(maintenanceBudget(e.DB, 43), () =>
      advanceCutoffUserGrantEffects(e),
    );
    if (out.admitted && out.value.outcome === "cleanup-complete") break;
  }
  for (let n = 0; n < 16; n++) {
    const out = await withMaintenanceBudget(maintenanceBudget(e.DB, 33), () =>
      advanceUserGrantTerminal(e),
    );
    if (out.admitted && out.value.outcome === "terminal-checkpointed") break;
  }
  const controlKey = `oauth:control:user:${encodeURIComponent(id2)}`;
  const rawControl = await e.DB.prepare(
    "select value from settings where key=?",
  )
    .bind(controlKey)
    .first<string>("value");
  if (!rawControl) throw new Error("missing control row");
  const badControl = JSON.parse(rawControl);
  badControl.phase = "retired";
  delete badControl.closer;
  delete badControl.closingPurpose;
  await e.DB.prepare("update settings set value=? where key=?")
    .bind(JSON.stringify(badControl), controlKey)
    .run();
  const corrupt = await withMaintenanceBudget(maintenanceBudget(e.DB, 33), () =>
    advanceUserGrantTerminal(e),
  );
  expect(corrupt).toMatchObject({
    admitted: true,
    value: {
      outcome: "pending-error",
      operationFailed: true,
      error: { code: "storage_unavailable" },
    },
  });
});

it("ignores stale root snapshot when a concurrent retirement worker advances the root between select and control read", async () => {
  const actor = await admin();
  const id = await seedUser(`retire-race-${newId()}@example.test`, "member");
  await e.DB.prepare("update users set status='removed' where id=?")
    .bind(id)
    .run();
  await expect(eraseMember(e, id, actor)).rejects.toMatchObject({
    code: "storage_unavailable",
  });
  const demand = await demandFor(id, "erase");
  if (!demand) throw new Error("missing erase demand");
  await withMaintenanceBudget(maintenanceBudget(e.DB, 35), () =>
    advanceOwnedUserGrantDemand(e, { demandKey: demand.key }),
  );
  let raced = false;
  const racedDB = new Proxy(e.DB, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          const ps = target.prepare(sql);
          if (
            !raced &&
            sql.includes("userValue") &&
            sql.includes("rootValue")
          ) {
            const origBind = ps.bind.bind(ps);
            ps.bind = (...args: unknown[]) => {
              const bound = origBind(...args);
              const origFirst = bound.first.bind(bound);
              bound.first = async <T>(...fargs: unknown[]) => {
                if (!raced) {
                  raced = true;
                  await terminalize(demand.key);
                }
                return (origFirst as (...a: unknown[]) => Promise<T>)(...fargs);
              };
              return bound;
            };
          }
          return ps;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const loser = await withMaintenanceBudget(
    maintenanceBudget(racedDB, 40),
    () => advanceCutoffUserGrantRetirement({ ...e, DB: racedDB }),
  );
  expect(raced).toBe(true);
  expect(loser).toMatchObject({
    admitted: true,
    value: { outcome: "pending", operationFailed: false },
  });
  if (loser.admitted) expect(loser.value.error).toBeUndefined();
});

it("settles concurrent member erase cutoffs in parallel without spurious storage_unavailable errors", async () => {
  const actor = await admin();
  const id1 = await seedUser(`par-erase-1-${newId()}@example.test`, "member");
  const id2 = await seedUser(`par-erase-2-${newId()}@example.test`, "member");
  await e.DB.prepare("update users set status='removed' where id in (?,?)")
    .bind(id1, id2)
    .run();
  await expect(eraseMember(e, id1, actor)).rejects.toMatchObject({
    code: "storage_unavailable",
  });
  await expect(eraseMember(e, id2, actor)).rejects.toMatchObject({
    code: "storage_unavailable",
  });
  await Promise.all([
    settlePostCutoffDemand(e, id1, "erase"),
    settlePostCutoffDemand(e, id2, "erase"),
  ]);
  await eraseMember(e, id1, actor);
  await eraseMember(e, id2, actor);
});
