import { env } from "cloudflare:workers";
import { HOSTED_AI_DEFAULT_MODEL, newId, R } from "@oa/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  allocationPage,
  assignCredits,
  assignmentStatus,
} from "../src/ai/credit-allocations.js";
import { createHostedAiMeter, creditPrepaidTopUp } from "../src/ai/credits.js";
import type { Env } from "../src/env.js";
import {
  RELEASE_CREDITS,
  SYSTEM_ACTOR,
  setUserStatus,
} from "../src/services/members.js";
import { setMemberRestricted } from "../src/services/spaces.js";
import { getUserWithEpoch } from "../src/services/users.js";
import { cachePlan, clearBilling, send } from "./billing-helpers.js";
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
afterEach(() => {
  vi.restoreAllMocks();
});
beforeEach(async () => {
  await clearBilling();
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
  const other = await person("owner");
  const [a, b] = await Promise.all([
    request(owner, 1000),
    request(member, 1000),
  ]);
  const results = await Promise.allSettled([
    assignCredits(E, owner, a),
    assignCredits(E, other, b),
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
  expect(applied.headers.get("cache-control")).toContain("no-store");
  const result = await send(
    {},
    path + "?requestId=" + body.requestId,
    owner.cookie,
    { e: E },
  );
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(await result.json()).toEqual(await applied.json());
});

it("isolates immutable receipts by owner even in the same workspace", async () => {
  const second = await person("owner");
  const input = await request();
  await assignCredits(E, owner, input);
  expect(await assignmentStatus(E, second, input.requestId)).toBeNull();
});
it("reclaims unused prepaid funds on removal without reviving them on rejoin", async () => {
  await assignCredits(E, owner, await request());
  await setUserStatus(
    E,
    member.user.id,
    "removed",
    "admin_remove",
    SYSTEM_ACTOR,
  );
  expect((await allocationPage(E, owner)).unassignedMicroUsd).toBe(7500000);
  await E.DB.prepare("UPDATE users SET status='active' WHERE id=?")
    .bind(member.user.id)
    .run();
  expect(
    (await allocationPage(E, owner)).members.find(
      (m) => m.id === member.user.id,
    )?.remainingMicroUsd,
  ).toBe(0);
  await assignCredits(E, owner, await request(member, 10));
  expect((await allocationPage(E, owner)).unassignedMicroUsd).toBe(7450000);
});
const settle = (id: string | null) =>
  createHostedAiMeter(E).settleTurn({
    reservationId: id,
    model: HOSTED_AI_DEFAULT_MODEL,
    usage: { inputTokens: 20_000_000, cachedInputTokens: 0, outputTokens: 0 },
  });
it.each(["release", "settle", "expire"])(
  "reserves only committed prepaid holds during suspension until %s",
  async (mode) => {
    await assignCredits(E, owner, await request());
    const meter = createHostedAiMeter(E);
    const hold = await meter.reserveTurn({
      userId: member.user.id,
      estimatedMicroUsd: 2200000,
    });
    await setUserStatus(
      E,
      member.user.id,
      "suspended",
      "admin_suspend",
      SYSTEM_ACTOR,
    );
    expect((await allocationPage(E, owner)).unassignedMicroUsd).toBe(7300000);
    if (mode === "release") await meter.releaseTurn(hold.reservationId);
    if (mode === "settle")
      expect((await settle(hold.reservationId)).prepaidDeductedMicroUsd).toBe(
        200000,
      );
    if (mode === "expire")
      await E.DB.prepare(
        "UPDATE ai_credit_reservations SET expires_at=? WHERE id=?",
      )
        .bind(Date.now() - 1, hold.reservationId)
        .run();
    expect((await allocationPage(E, owner)).unassignedMicroUsd).toBe(
      mode === "settle" ? 7300000 : 7500000,
    );
  },
);
it.each([true, false])(
  "funds a turn up to exactly what settlement can charge (member=%s, #5664)",
  async (own) => {
    await assignCredits(E, owner, await request());
    const meter = createHostedAiMeter(
      own ? E : ({ ...E, FLAG_OVERRIDES: "agents.hosted_ai=true" } as Env),
    );
    const hold = await meter.reserveTurn({ userId: member.user.id });
    const funded = await meter.fundedMicroUsd(hold.reservationId);
    expect(funded).toBeGreaterThan(hold.reservedMicroUsd);
    const settled = await meter.settleTurn({
      reservationId: hold.reservationId,
      model: HOSTED_AI_DEFAULT_MODEL,
      usage: { inputTokens: 200_000_000, outputTokens: 0 },
    });
    expect(settled.shortfallMicroUsd).toBeGreaterThan(0);
    expect(settled.chargedMicroUsd).toBe(funded);
  },
);
it("blocks pooled holds then rejects stale assignment reviews after settlement", async () => {
  const input = await request();
  const pooled = createHostedAiMeter({
    ...E,
    FLAG_OVERRIDES: "agents.hosted_ai=true",
  } as Env);
  const first = await pooled.reserveTurn({
    userId: member.user.id,
    estimatedMicroUsd: 50000,
  });
  expect((await allocationPage(E, owner)).unassignedMicroUsd).toBe(0);
  await expect(assignCredits(E, owner, input)).rejects.toMatchObject(conflict);
  await pooled.releaseTurn(first.reservationId);
  await assignCredits(E, owner, input);
  const later = await request();
  const hold = await createHostedAiMeter(E).reserveTurn({
    userId: member.user.id,
    estimatedMicroUsd: 2500000,
  });
  await settle(hold.reservationId);
  await expect(assignCredits(E, owner, later)).rejects.toMatchObject(conflict);
});
it("checks plan access before validating owner inputs", async () => {
  for (const status of ["lapsed", "suspended"] as const) {
    await clearBilling();
    await cachePlan(
      {
        tier: "business",
        status,
        trialEndsAt: null,
        graceUntil: null,
        version: 1,
      },
      Date.now(),
      E,
    );
    const path = R.billingAiAllocations;
    expect(
      (await send({}, path + "?after=bad", owner.cookie, { e: E })).status,
    ).toBe(404);
    expect(
      (await send({}, path, owner.cookie, { e: E, method: "POST", body: {} }))
        .status,
    ).toBe(404);
  }
});
it("paginates billed business members once each across a 50-row boundary", async () => {
  const business = { ...E, TIER: "business" } as Env;
  const ids = Array.from({ length: 51 }, () => newId());
  await E.DB.batch(
    ids.map((id) =>
      E.DB.prepare(
        "INSERT INTO users(id,name,email,role,created_at,last_seen_at) SELECT ?,name,?,'member',created_at,last_seen_at FROM users WHERE id=?",
      ).bind(id, id + "@example.com", member.user.id),
    ),
  );
  const first = await allocationPage(business, owner);
  expect(first.members.length).toBe(50);
  const rest = await allocationPage(business, owner, first.next ?? "");
  const all = [...first.members, ...rest.members].map((m) => m.id);
  expect(new Set(all).size).toBe(all.length);
  expect(all).toEqual(expect.arrayContaining(ids));
  expect(rest.next).toBeNull();
  // This suite shares a database. Keep subsequent fixtures on page one.
  await E.DB.prepare(
    "UPDATE users SET last_seen_at=NULL WHERE id IN (SELECT value FROM json_each(?))",
  )
    .bind(JSON.stringify(ids))
    .run();
});
it("refuses assignment when the current snapshot is unavailable", async () => {
  const input = await request();
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(null, { status: 503 }));
  const broken = {
    ...E,
    QUONFIG_SDK_KEY: "assignment-outage",
    FLAG_OVERRIDES: undefined,
  } as Env;
  await expect(assignCredits(broken, owner, input)).rejects.toMatchObject({
    code: expect.stringMatching(/not_found|ai_unavailable/),
  });
  expect(fetch).toHaveBeenCalled();
  expect(await assignmentStatus(E, owner, input.requestId)).toBeNull();
});

it.each(["restricted", "guest"])(
  "releases a %s member's unheld credits",
  async (mode) => {
    await assignCredits(E, owner, await request());
    if (mode === "restricted")
      await setMemberRestricted(E, owner.user, member.user.id, true);
    else
      await E.DB.batch([
        E.DB.prepare("UPDATE users SET role='guest' WHERE id=?").bind(
          member.user.id,
        ),
        E.DB.prepare(RELEASE_CREDITS).bind(JSON.stringify([member.user.id])),
      ]);
    const page = await allocationPage(E, owner);
    expect(page.unassignedMicroUsd).toBe(7500000);
    expect(page.members.some((m) => m.id === member.user.id)).toBe(false);
  },
);

it("excludes outside members from allocation pages and writes", async () => {
  const input = await request();
  const scoped = { ...E, AUTH_DOMAINS: "other.example.com" } as Env;
  const page = await allocationPage(scoped, owner);
  expect(page.members.some((m) => m.id === member.user.id)).toBe(false);
  expect(page.members.some((m) => m.id === owner.user.id)).toBe(true);
  await expect(assignCredits(scoped, owner, input)).rejects.toMatchObject(
    conflict,
  );
});
