import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeEach, expect, it } from "vitest";
import { withRetries } from "../src/db/retry.js";
import type { Env } from "../src/env.js";
import { oauthStoreAuthority } from "../src/mcp/oauth-store.js";
import { runDailyMaintenance } from "../src/page-reads/index.js";
import { finalizeMaintenanceDay } from "../src/services/maintenance.js";
import {
  maintenanceBudget,
  withMaintenanceBudget,
} from "../src/services/maintenance-budget.js";
import { setUserStatus } from "../src/services/members.js";
import { getUser } from "../src/services/users.js";
import { seedUser } from "./auth-helpers.js";

const at = Date.UTC(2100, 1, 2, 3, 18);
beforeEach(async () => {
  await env.DB.prepare(
    "delete from settings where key in ('cron_daily_ran','cron_maintenance_cursor')",
  ).run();
});

it("finishes the owned day in one ordinary trigger after all inline obligations and exact child results", async ({
  task,
}) => {
  const raw: Env = { ...env, HOSTED: "1" };
  const frames: unknown[] = [];
  let done = false;
  for (let n = 0; n < 1; n++) {
    const budget = maintenanceBudget(raw.DB, 47);
    const e = withRetries({ ...raw, DB: budget.DB });
    const result = await withMaintenanceBudget(budget, () =>
      runDailyMaintenance(e, at),
    );
    expect(result.errors).toEqual([]);
    expect(result.claim).not.toBeNull();
    for (const child of result.children) {
      expect(child.census.statements).toBeLessThanOrEqual(47);
      expect(child.census.rejected).toBe(0);
      expect(child.held).toBe(0);
    }
    if (!result.claim) throw new Error("missing real day owner");
    const final = await finalizeMaintenanceDay(
      budget,
      result.claim,
      result.successful,
    );
    done = final.done;
    expect(budget.census.statements).toBeLessThanOrEqual(50);
    expect(budget.census.rejected).toBe(0);
    expect(budget.held).toBe(0);
    frames.push({
      parent: { ...budget.census },
      children: result.children.map((r) => ({
        job: r.boundary,
        invocation: r.invocation,
        census: r.census,
        complete: r.complete,
      })),
    });
  }
  expect(done).toBe(true);
  expect(
    JSON.parse(
      (await raw.DB.prepare(
        "select value from settings where key='cron_maintenance_cursor'",
      ).first<string>("value")) ?? "{}",
    ).mask,
  ).toBe(15);
  expect(
    JSON.parse(
      (await env.DB.prepare(
        "select value from settings where key='cron_daily_ran'",
      ).first<string>("value")) ?? "{}",
    ).state,
  ).toBe("done");
  Object.assign(task.meta, { invocationCensus: frames });
});

it("keeps a real cutoff pending without day-done while its owned stage is only admitted", async ({
  task,
}) => {
  const raw: Env = {
    ...env,
    HOSTED: "1",
  };
  const actorId = await seedUser(
      `parent-actor-${newId()}@example.test`,
      "admin",
    ),
    userId = await seedUser(`parent-target-${newId()}@example.test`, "member");
  const actor = await getUser(raw, actorId);
  if (!actor) throw new Error("missing real actor");
  await expect(
    setUserStatus(raw, userId, "suspended", "admin_suspend", actor),
  ).rejects.toMatchObject({ code: "storage_unavailable" });
  const budget = maintenanceBudget(raw.DB, 47),
    e = withRetries({ ...raw, DB: budget.DB });
  const result = await withMaintenanceBudget(budget, () =>
    runDailyMaintenance(e, at),
  );
  expect(result.claim).not.toBeNull();
  const demandChild = result.children.find(
    (r) => r.boundary === "oauth-demand",
  );
  expect(demandChild).toBeDefined();
  expect(demandChild?.errors ?? []).toEqual([]);
  expect(demandChild?.census.failedCalls).toBe(0);
  expect(demandChild?.census.rejected).toBe(0);
  expect(demandChild?.census.deferred).toBe(0);
  expect(demandChild?.census.operationFailures).toBe(0);
  expect(demandChild?.complete).toBe(false);
  expect(demandChild?.census.statements).toBeGreaterThan(1);
  const admitted = await env.DB.prepare(
    "select value from settings where key>='oauth:user-retirement:' and key<'oauth:user-retirement;' and json_extract(value,'$.userId')=?",
  )
    .bind(userId)
    .first<string>("value");
  expect(admitted).not.toBeNull();
  const root = JSON.parse(admitted ?? "{}");
  expect(root).toMatchObject({
    userId,
    purpose: "status",
    phase: "closing",
    authority: (await oauthStoreAuthority(raw)).authority,
  });
  const demand = await env.DB.prepare("select value from settings where key=?")
    .bind(root.demand.key)
    .first<string>("value");
  expect(demand).toBe(root.demand.value);
  expect(JSON.parse(demand ?? "{}").cutoff).toEqual(root.cutoff);
  const control = await env.DB.prepare("select value from settings where key=?")
    .bind(`oauth:control:user:${userId}`)
    .first<string>("value");
  expect(JSON.parse(control ?? "{}")).toMatchObject({
    phase: "closing",
    generation: root.generation,
    closer: root.owner,
    closingPurpose: "user-retirement",
  });
  expect(result.successful).toBe(false);
  if (!result.claim) throw new Error("missing owned parent");
  const final = await finalizeMaintenanceDay(
    budget,
    result.claim,
    result.successful,
  );
  expect(final.done).toBe(false);
  expect(
    await env.DB.prepare(
      "select count(*) n from settings where key like 'oauth:cutoff-demand:%' and json_extract(value,'$.cutoff.id')=?",
    )
      .bind(userId)
      .first("n"),
  ).toBe(1);
  expect(budget.census.rejected).toBe(0);
  expect(budget.census.statements).toBeLessThanOrEqual(50);
  Object.assign(task.meta, {
    pendingParent: {
      parent: budget.census,
      children: result.children.map((r) => ({
        job: r.boundary,
        invocation: r.invocation,
        census: r.census,
        complete: r.complete,
      })),
    },
  });
});
