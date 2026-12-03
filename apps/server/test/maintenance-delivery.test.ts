import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeEach, expect, it, vi } from "vitest";
import { DAILY_CRON, scheduled } from "../src/cron.js";
import { isUnsentEmailRejection } from "../src/email/send.js";
import { verifyRemindOffToken } from "../src/email/setup-reminder.js";
import { EMAIL_TIMEOUT_MS } from "../src/email/timeout.js";
import {
  remindedKey,
  remindOff,
  sendSetupReminders,
} from "../src/services/setup-reminder.js";
import { sha256Hex } from "../src/util/crypto.js";
import { mailer, seedUser } from "./auth-helpers.js";

const now = Date.UTC(2100, 0, 15),
  day = 86400000;
const stub = () =>
  env.DIRECTORY_SYNC!.get(env.DIRECTORY_SYNC!.idFromName("install"));
async function sink(m: ReturnType<typeof mailer>, over = {}) {
  await runInDurableObject(stub(), (instance) => {
    Object.assign(instance, { maintenanceEnv: { ...env, ...m.env, ...over } });
  });
}
async function due(age: number) {
  const email = `delivery-${newId()}@example.test`,
    id = await seedUser(email, "member");
  await env.DB.prepare(
    "insert into audit_events(id,at,actor_kind,actor_id,action,target_type,target_id) values (?,?,'user',?,'auth.signin','user',?)",
  )
    .bind(newId(), now - age * day, id, id)
    .run();
  return { id, email };
}
beforeEach(async () => {
  await env.DB.prepare(
    "delete from users where email like 'delivery-%@example.test'",
  ).run();
  await env.DB.prepare("delete from counters where key like 'email:%'").run();
});

it("delivers earliest deadlines first and preserves exact canonical mail bytes/signing/unsubscribe headers", async () => {
  const later = await Promise.all(Array.from({ length: 8 }, () => due(4)));
  const urgent = await Promise.all(Array.from({ length: 5 }, () => due(9.5)));
  const baseline = mailer();
  await sendSetupReminders({ ...env, ...baseline.env }, now, 10);
  for (const u of [...later, ...urgent])
    await env.DB.prepare("delete from settings where key=?")
      .bind(remindedKey(u.id))
      .run();
  await env.DB.prepare("delete from counters where key like 'email:%'").run();
  const m = mailer();
  await sink(m);
  const r = await stub().maintenance("delivery", { at: now });
  expect(r.complete).toBe(true);
  expect(r.delivery).toEqual({
    attempted: 10,
    sent: 10,
    released: 0,
    uncertain: 0,
  });
  expect(r.census.statements).toBeLessThanOrEqual(48);
  expect(m.sent).toEqual(baseline.sent);
  expect(
    m.sent
      .slice(0, 5)
      .map((x) => x.to)
      .sort(),
  ).toEqual(urgent.map((x) => x.email).sort());
  for (const mail of m.sent) {
    const header = mail.headers?.["List-Unsubscribe"];
    expect(typeof header).toBe("string");
    const off = String(header).slice(1, -1);
    const url = new URL(off);
    expect(url.origin).toBe(`http://${env.APP_HOST}`);
    expect(mail.headers?.["List-Unsubscribe-Post"]).toBe(
      "List-Unsubscribe=One-Click",
    );
    expect(await verifyRemindOffToken(env, url.searchParams.get("t")!)).toBe(
      [...later, ...urgent].find((u) => u.email === mail.to)!.id,
    );
  }
  console.warn("RPC_DELIVERY_SUCCESS", JSON.stringify(r));
});

it("unknown binding errors retain claims and quotas and are not automatically resent", async () => {
  const people = await Promise.all(Array.from({ length: 12 }, () => due(4)));
  const failed = mailer(true);
  await sink(failed);
  const r = await stub().maintenance("delivery", { at: now });
  expect(r.complete).toBe(false);
  expect(r.emailFailures).toBe(12);
  expect(r.delivery).toEqual({
    attempted: 12,
    sent: 0,
    released: 0,
    uncertain: 12,
  });
  expect(
    await env.DB.prepare(
      "select sum(n) n from counters where key like 'email:%'",
    ).first("n"),
  ).toBe(24);
  expect(
    await env.DB.prepare(
      "select count(*) n from settings where key in(select ?||value from json_each(?))",
    )
      .bind("onboarding:reminded:", JSON.stringify(people.map((u) => u.id)))
      .first("n"),
  ).toBe(12);
  const retry = mailer();
  await sink(retry);
  expect((await stub().maintenance("delivery", { at: now })).complete).toBe(
    true,
  );
  expect(retry.sent).toHaveLength(0);
  console.warn("R3_UNKNOWN_MAIL", JSON.stringify(r));
});

it("a recipient quota refusal refunds the earlier instance slot and releases the reminder claim", async () => {
  const u = await due(4),
    date = new Date(now).toISOString().slice(0, 10);
  const key = `email:to:${await sha256Hex(u.email.toLowerCase())}`;
  await env.DB.prepare("insert into counters(key,day,n) values (?,?,5)")
    .bind(key, date)
    .run();
  const m = mailer();
  await sink(m);
  const r = await stub().maintenance("delivery", { at: now });
  expect(m.sent).toHaveLength(0);
  expect(r.delivery).toEqual({
    attempted: 1,
    sent: 0,
    released: 1,
    uncertain: 0,
  });
  expect(
    await env.DB.prepare("select n from counters where key='email:*'").first(
      "n",
    ),
  ).toBe(0);
  expect(
    await env.DB.prepare("select n from counters where key=?")
      .bind(key)
      .first("n"),
  ).toBe(5);
  expect(
    JSON.parse(
      (await env.DB.prepare("select value from settings where key=?")
        .bind(remindedKey(u.id))
        .first<string>("value"))!,
    ),
  ).toMatchObject({ kind: "retry", after: now + 2 * day });
  console.warn("RPC_DELIVERY_QUOTA", JSON.stringify(r));
});

it("bounds nine successful attempts plus a definitive tenth failure including refunds and claim cleanup", async () => {
  await Promise.all(Array.from({ length: 12 }, () => due(4)));
  const m = mailer();
  let attempted = 0;
  const base = m.env.EMAIL.send.bind(m.env.EMAIL);
  m.env.EMAIL.send = (async (...args: Parameters<typeof base>) => {
    if (++attempted === 10)
      throw Object.assign(Error("recipient blocked"), {
        code: "E_RECIPIENT_NOT_ALLOWED",
      });
    return base(...args);
  }) as typeof m.env.EMAIL.send;
  await sink(m);
  const r = await stub().maintenance("delivery", { at: now });
  expect(r.complete).toBe(false);
  expect(r.delivery).toEqual({
    attempted: 11,
    sent: 10,
    released: 1,
    uncertain: 0,
  });
  expect(r.census.statements).toBe(38);
  expect(m.sent).toHaveLength(10);
  expect(
    await env.DB.prepare(
      "select sum(n) n from counters where key like 'email:%'",
    ).first("n"),
  ).toBe(20);
  const next = mailer();
  await sink(next);
  const retry = await stub().maintenance("delivery", { at: now });
  expect(retry.complete).toBe(true);
  expect(next.sent).toHaveLength(1);
  console.warn("RPC_DELIVERY_WORST_FAILURE", JSON.stringify(r));
});

it("bounds the largest successful prefix followed by two known recipient refusals", async () => {
  await Promise.all(Array.from({ length: 12 }, () => due(4)));
  const m = mailer();
  let attempted = 0;
  const base = m.env.EMAIL.send.bind(m.env.EMAIL);
  m.env.EMAIL.send = (async (...args: Parameters<typeof base>) => {
    if (++attempted >= 10)
      throw Object.assign(Error("recipient blocked"), {
        code: "E_RECIPIENT_NOT_ALLOWED",
      });
    return base(...args);
  }) as typeof m.env.EMAIL.send;
  await sink(m);
  const r = await stub().maintenance("delivery", { at: now });
  expect(r.complete).toBe(false);
  expect(r.delivery).toEqual({
    attempted: 11,
    sent: 9,
    released: 2,
    uncertain: 0,
  });
  expect(r.census.statements).toBeLessThanOrEqual(48);
  expect(m.sent).toHaveLength(9);
  expect(
    await env.DB.prepare(
      "select sum(n) n from counters where key like 'email:%'",
    ).first("n"),
  ).toBe(18);
  console.warn("R3_TWO_REJECTION_BOUND", JSON.stringify(r));
});

it("a permanently rejected earliest recipient cannot starve 60 later reminders before their original deadlines", async () => {
  const bad = await due(4.5);
  const good = await Promise.all(Array.from({ length: 60 }, () => due(4)));
  const m = mailer();
  let badAttempts = 0;
  const base = m.env.EMAIL.send.bind(m.env.EMAIL);
  m.env.EMAIL.send = (async (message: Parameters<typeof base>[0]) => {
    if (message.to === bad.email) {
      badAttempts++;
      throw Object.assign(Error("recipient not allowed"), {
        code: "E_RECIPIENT_NOT_ALLOWED",
      });
    }
    return base(message);
  }) as typeof m.env.EMAIL.send;
  await sink(m);
  await env.DB.prepare("delete from settings where key='cron_daily_ran'").run();
  const f = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response("", { status: 429 }));
  try {
    for (let d = 0; d < 6; d++) {
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + d * day);
      const waits: Promise<unknown>[] = [];
      try {
        await scheduled(
          { cron: DAILY_CRON, scheduledTime: now + d * day },
          { ...env, HOSTED: "1", OAUTH_STORE: "d1" },
          {
            waitUntil: (p: Promise<unknown>) => waits.push(p),
            passThroughOnException() {},
          } as unknown as ExecutionContext,
        );
        const result = (await Promise.all(waits)).find(
          (v) => Array.isArray(v) && "boundaries" in v,
        ) as any;
        expect(result.boundaries.map((r: any) => r.boundary).sort()).toEqual([
          "delivery",
          "purge",
          "retention",
          "uploads",
        ]);
        expect(result.parent.census.statements).toBeLessThanOrEqual(48);
        for (const child of result.boundaries)
          expect(child.census.statements).toBeLessThanOrEqual(48);
        console.warn(
          "R3_MAIL_DAY",
          JSON.stringify({
            d,
            accepted: m.sent.length,
            badAttempts,
            parent: result.parent,
            delivery: result.boundaries.find(
              (r: any) => r.boundary === "delivery",
            ),
          }),
        );
      } finally {
        clock.mockRestore();
      }
    }
  } finally {
    f.mockRestore();
  }
  expect(m.sent.map((x) => x.to).sort()).toEqual(
    good.map((x) => x.email).sort(),
  );
  expect(badAttempts).toBe(3);
  // Duplicate direct delivery cannot resend any successful recipient or undo retry delay.
  const again = await Promise.all([
    stub().maintenance("delivery", { at: now + 5 * day }),
    stub().maintenance("delivery", { at: now + 5 * day }),
  ]);
  expect(m.sent).toHaveLength(60);
  expect(again.every((r) => r.progress === 0)).toBe(true);
});

it("uses only the documented recipient admission code allowlist, excluding suppression and unknown delivery errors", () => {
  for (const code of ["E_RECIPIENT_NOT_ALLOWED", "E_RECIPIENT_PLAN_RESTRICTED"])
    expect(isUnsentEmailRejection(Object.assign(Error("no"), { code }))).toBe(
      true,
    );
  for (const code of [
    "E_RECIPIENT_SUPPRESSED",
    "E_DELIVERY_FAILED",
    "E_INTERNAL_SERVER_ERROR",
    "E_SEND_FAILED",
  ])
    expect(isUnsentEmailRejection(Object.assign(Error("no"), { code }))).toBe(
      false,
    );
  expect(isUnsentEmailRejection(Error("E_RECIPIENT_NOT_ALLOWED"))).toBe(false);
});

it("a late provider acknowledgement after an unknown transport error is never resent", async () => {
  await due(4);
  const m = mailer();
  const base = m.env.EMAIL.send.bind(m.env.EMAIL);
  m.env.EMAIL.send = (async (message: Parameters<typeof base>[0]) => {
    await base(message);
    throw Error("Network connection lost after acceptance");
  }) as typeof m.env.EMAIL.send;
  await sink(m);
  const result = await stub().maintenance("delivery", { at: now });
  expect(result.delivery).toEqual({
    attempted: 1,
    sent: 0,
    released: 0,
    uncertain: 1,
  });
  expect(m.sent).toHaveLength(1);
  const healthy = mailer();
  await sink(healthy);
  await stub().maintenance("delivery", { at: now + day });
  expect(healthy.sent).toHaveLength(0);
  expect(
    await env.DB.prepare(
      "select sum(n) n from counters where key like 'email:%'",
    ).first("n"),
  ).toBe(2);
});

it("a retry marker remains subordinate to consent and the original eligibility window", async () => {
  const u = await due(4);
  const m = mailer();
  m.env.EMAIL.send = (async () => {
    throw Object.assign(Error("no"), { code: "E_RECIPIENT_NOT_ALLOWED" });
  }) as typeof m.env.EMAIL.send;
  await sink(m);
  expect(
    (await stub().maintenance("delivery", { at: now })).delivery?.released,
  ).toBe(1);
  await remindOff(env, u.id);
  const healthy = mailer();
  await sink(healthy);
  await stub().maintenance("delivery", { at: now + 2 * day });
  await stub().maintenance("delivery", { at: now + 7 * day });
  expect(healthy.sent).toHaveLength(0);
});

it("an unknown-commit retry-state write is retried only as an idempotent owner-CAS assignment", async () => {
  const u = await due(4);
  const m = mailer();
  m.env.EMAIL.send = (async () => {
    throw Object.assign(Error("no"), { code: "E_RECIPIENT_NOT_ALLOWED" });
  }) as typeof m.env.EMAIL.send;
  let failures = 0;
  const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(s, {
      get(t, k) {
        if (k === "bind") return (...args: unknown[]) => wrap(t.bind(...args));
        if (k === "run")
          return async () => {
            const result = await t.run();
            if (!failures++) {
              throw Error(
                "D1_ERROR: Network connection lost after retry-state commit",
              );
            }
            return result;
          };
        const v = Reflect.get(t, k, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  const DB = new Proxy(env.DB, {
    get(t, k) {
      if (k === "prepare")
        return (sql: string) =>
          sql.startsWith("update settings set value=?2")
            ? wrap(t.prepare(sql))
            : t.prepare(sql);
      const v = Reflect.get(t, k, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  await sink(m, { DB });
  const result = await stub().maintenance("delivery", { at: now });
  expect(result.complete).toBe(false);
  expect(result.census.failedCalls).toBe(1);
  expect(result.census.statements).toBeLessThanOrEqual(48);
  expect(
    JSON.parse(
      (await env.DB.prepare("select value from settings where key=?")
        .bind(remindedKey(u.id))
        .first<string>("value"))!,
    ),
  ).toMatchObject({ kind: "retry", after: now + 2 * day });
  const healthy = mailer();
  await sink(healthy);
  await stub().maintenance("delivery", { at: now });
  expect(healthy.sent).toHaveLength(0);
  console.warn("R3_RETRY_STATE_LOST_REPLY", JSON.stringify(result));
});

it("a lost refund reply never repeats a non-idempotent decrement", async () => {
  await due(4);
  const m = mailer();
  m.env.EMAIL.send = (async () => {
    throw Object.assign(Error("no"), { code: "E_RECIPIENT_NOT_ALLOWED" });
  }) as typeof m.env.EMAIL.send;
  let refunds = 0;
  const DB = new Proxy(env.DB, {
    get(t, k) {
      if (k === "batch")
        return async (items: D1PreparedStatement[]) => {
          refunds++;
          await t.batch(items);
          throw Error("D1_ERROR: Network connection lost after refund");
        };
      const v = Reflect.get(t, k, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  await sink(m, { DB });
  const result = await stub().maintenance("delivery", { at: now });
  expect(result.complete).toBe(false);
  expect(refunds).toBe(1);
  expect(
    await env.DB.prepare(
      "select sum(n) n from counters where key like 'email:%'",
    ).first("n"),
  ).toBe(0);
  expect(result.census.failedCalls).toBe(1);
  expect(result.census.statements).toBeLessThanOrEqual(48);
  console.warn("R3_REFUND_LOST_REPLY", JSON.stringify(result));
});

it("a timed-out send keeps its claim through a late successful response", async () => {
  await due(4);
  const m = mailer();
  let entered!: () => void;
  let accepted!: () => void;
  const ready = new Promise<void>((r) => {
    entered = r;
  });
  const late = new Promise<void>((r) => {
    accepted = r;
  });
  let calls = 0;
  m.env.EMAIL.send = (async () => {
    calls++;
    entered();
    await late;
    return { messageId: "late-local" };
  }) as typeof m.env.EMAIL.send;
  await sink(m);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = stub().maintenance("delivery", { at: now });
    await ready;
    await vi.advanceTimersByTimeAsync(EMAIL_TIMEOUT_MS + 1);
    const result = await pending;
    expect(result.complete).toBe(false);
    expect(result.delivery).toEqual({
      attempted: 1,
      sent: 0,
      released: 0,
      uncertain: 1,
    });
    accepted();
    await stub().maintenance("delivery", { at: now + day });
    expect(calls).toBe(1);
    expect(
      await env.DB.prepare(
        "select sum(n) n from counters where key like 'email:%'",
      ).first("n"),
    ).toBe(2);
    console.warn("R3_TIMEOUT_LATE_ACK", JSON.stringify(result));
  } finally {
    accepted();
    vi.useRealTimers();
  }
});
