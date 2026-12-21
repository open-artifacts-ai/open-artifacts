import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { beforeEach, expect, it } from "vitest";
import {
  allocationPage,
  assignCredits,
  assignmentStatus,
} from "../src/ai/credit-allocations.js";
import { createHostedAiMeter, creditPrepaidTopUp } from "../src/ai/credits.js";
import type { Env } from "../src/env.js";
import { getUserWithEpoch } from "../src/services/users.js";
import { send } from "./billing-helpers.js";
import { login } from "./helpers.js";

const E = {
  ...(env as object),
  HOSTED: "1",
  TIER: "team",
  FLAG_OVERRIDES: "agents.hosted_ai=true,ai.member_credits=true",
} as Env;
async function person(role: "owner" | "admin" | "member" | "guest") {
  const { userId, cookie } = await login(`${newId()}@example.com`, role);
  await E.DB.prepare("UPDATE users SET last_seen_at=? WHERE id=?")
    .bind(Date.now(), userId)
    .run();
  const live = await getUserWithEpoch(E, userId, { cookie: true });
  if (!live) throw Error("missing user");
  return { user: live.user, epoch: live.sessionEpoch, cookie };
}
type Actor = Awaited<ReturnType<typeof person>>;
let owner: Actor;
let member: Actor;
beforeEach(async () => {
  await E.DB.batch(
    ["allocations", "ledger", "reservations", "allowances", "accounts"].map(
      (t) => E.DB.prepare("DELETE FROM ai_credit_" + t),
    ),
  );
  owner = await person("owner");
  member = await person("member");
  await creditPrepaidTopUp(E, {
    idempotencyKey: `billing:session:${newId()}`,
    packUsd: 10,
    userId: owner.user.id,
  });
});

async function request(who = member, credits = 100) {
  const page = await allocationPage(E, owner);
  const target = page.members.find((r) => r.id === who.user.id);
  if (!target) throw Error("recipient not found");
  return {
    requestId: newId(),
    memberId: target.id,
    credits,
    revision: target.revision,
  };
}
const conflict = { code: "conflict" };
const hidden = { code: "not_found" };

it("assigns once, keeps workspace funds and recovers after a lost response", async () => {
  const send = await request();
  expect(await assignmentStatus(E, owner, send.requestId)).toBeNull();
  const results = await Promise.all([
    assignCredits(E, owner, send),
    assignCredits(E, owner, send),
  ]);
  expect(results[0]).toEqual(results[1]);
  expect(await assignmentStatus(E, owner, send.requestId)).toMatchObject({
    memberId: member.user.id,
    credits: 100,
  });
  await expect(
    assignCredits(E, owner, { ...send, credits: 99 }),
  ).rejects.toMatchObject(conflict);
  const after = await allocationPage(E, owner);
  expect(after.unassignedMicroUsd).toBe(7000000);
  expect(
    after.members.find((r) => r.id === member.user.id)?.remainingMicroUsd,
  ).toBe(500000);
  expect(
    await E.DB.prepare(
      "SELECT prepaid_balance_micro_usd FROM ai_credit_accounts",
    ).first("prepaid_balance_micro_usd"),
  ).toBe(7500000);
  expect(
    (
      await createHostedAiMeter(E).reserveTurn({
        userId: member.user.id,
        estimatedMicroUsd: 9999999,
      })
    ).reservedMicroUsd,
  ).toBe(2500000);
});
it("checks unassigned funds again across simultaneous assignments", async () => {
  const [a, b] = await Promise.all([
    request(owner, 1000),
    request(member, 1000),
  ]);
  const results = await Promise.allSettled([
    assignCredits(E, owner, a),
    assignCredits(E, owner, b),
  ]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect((await allocationPage(E, owner)).unassignedMicroUsd).toBe(2500000);
  await expect(
    assignCredits(E, owner, await request(member, 501)),
  ).rejects.toMatchObject(conflict);
});
it("rejects a stale share, renamed recipient, departed recipient or revoked owner", async () => {
  const initial = await request();
  await assignCredits(E, owner, await request());
  await expect(assignCredits(E, owner, initial)).rejects.toMatchObject(
    conflict,
  );
  const next = await request();
  await E.DB.prepare("UPDATE users SET name='Updated' WHERE id=?")
    .bind(member.user.id)
    .run();
  await expect(assignCredits(E, owner, next)).rejects.toMatchObject(conflict);
  const last = await request();
  await E.DB.prepare("UPDATE users SET restricted_sync=1 WHERE id=?")
    .bind(member.user.id)
    .run();
  await expect(assignCredits(E, owner, last)).rejects.toMatchObject(conflict);
  const self = await request(owner);
  await E.DB.prepare(
    "UPDATE users SET session_epoch=session_epoch+1 WHERE id=?",
  )
    .bind(owner.user.id)
    .run();
  await expect(assignCredits(E, owner, self)).rejects.toMatchObject(hidden);
});
it("excludes guests, unbilled invitees and non-owner billing managers", async () => {
  const admin = await person("admin");
  const guest = await person("guest");
  const invited = await login(`${newId()}@example.com`, "member");
  const ids = (await allocationPage(E, owner)).members.map((r) => r.id);
  expect(ids).not.toContain(invited.userId);
  expect(ids).not.toContain(guest.user.id);
  expect(ids).toContain(admin.user.id);
  const send = await request(owner);
  for (const other of [member, guest, admin]) {
    await expect(allocationPage(E, other)).rejects.toMatchObject(hidden);
    await expect(assignCredits(E, other, send)).rejects.toMatchObject(hidden);
    await expect(
      assignmentStatus(E, other, send.requestId),
    ).rejects.toMatchObject(hidden);
  }
  for (const over of [
    { TIER: "solo" },
    { HOSTED: undefined },
    { FLAG_OVERRIDES: "agents.hosted_ai=true" },
    { FLAG_OVERRIDES: "ai.member_credits=true" },
  ]) {
    await expect(
      assignCredits({ ...E, ...over } as Env, owner, send),
    ).rejects.toMatchObject(hidden);
  }
  for (const credits of [0, -1, 0.5, Number.MAX_SAFE_INTEGER]) {
    await expect(
      assignCredits(E, owner, { ...send, credits }),
    ).rejects.toMatchObject({ code: "bad_request" });
  }
});

it("requires an interactive owner and both flags on the assignment and recovery endpoints", async () => {
  const path = R.billingAiAllocations;
  const admin = await person("admin");
  const body = await request();
  const post = { method: "POST", body, e: E };
  for (const cookie of [admin.cookie, member.cookie]) {
    expect((await send({}, path, cookie, { e: E })).status).toBe(404);
    expect((await send({}, path, cookie, post)).status).toBe(404);
  }
  for (const over of [
    { HOSTED: undefined },
    { FLAG_OVERRIDES: "agents.hosted_ai=true" },
    { FLAG_OVERRIDES: "ai.member_credits=true" },
  ]) {
    expect(
      (
        await send({}, path, owner.cookie, {
          ...post,
          e: { ...E, ...over } as Env,
        })
      ).status,
    ).toBe(404);
  }
  expect(
    (
      await send({}, path, owner.cookie, {
        ...post,
        headers: { authorization: "Basic test" },
      })
    ).status,
  ).toBe(404);
  expect((await send({}, path, owner.cookie, { e: E })).status).toBe(200);
  const applied = await send({}, path, owner.cookie, post);
  expect(applied.status).toBe(200);
  const result = await send(
    {},
    path + "?requestId=" + body.requestId,
    owner.cookie,
    { e: E },
  );
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(await result.json()).toEqual(await applied.json());
});
