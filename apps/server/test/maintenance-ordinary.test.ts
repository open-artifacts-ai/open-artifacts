import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { beforeEach, expect, it } from "vitest";
import { runMaintenance } from "../src/services/maintenance.js";
import {
  remindedKey,
  sendSetupReminders,
} from "../src/services/setup-reminder.js";
import { mailer, seedUser } from "./auth-helpers.js";

const at = Date.UTC(2100, 0, 15);
const day = 86_400_000;
beforeEach(async () => {
  await env.DB.prepare(
    "delete from users where email like 'maintenance-%@example.test'",
  ).run();
  await env.DB.prepare("delete from counters where key like 'email:%'").run();
});

it("admits the entire current-main retention unit before its sweep batches", async () => {
  const report = await runMaintenance(env, { job: "retention", at });
  expect(report.complete).toBe(true);
  // Original idle18/9 plus revoked-session DELETE1 and empty inline-key SELECT1.
  expect(report.census.statements).toBe(20);
  expect(report.census.d1Calls).toBe(11);
  expect(report.census.rejected).toBe(0);
  expect(report.held).toBe(0);
});

it("admits ten canonical reminders and reports actual rather than held SQL", async () => {
  const people: string[] = [];
  for (let i = 0; i < 13; i++) {
    const id = await seedUser(
      "maintenance-" + newId() + "@example.test",
      "member",
    );
    people.push(id);
    await env.DB.prepare(
      "insert into audit_events(id,at,actor_kind,actor_id,action,target_type,target_id) values (?,?,'user',?,'auth.signin','user',?)",
    )
      .bind(newId(), at - (i < 5 ? 9.5 : 4) * day, id, id)
      .run();
  }
  const baseline = mailer();
  await sendSetupReminders({ ...env, ...baseline.env }, at, 10);
  for (const id of people)
    await env.DB.prepare("delete from settings where key=?")
      .bind(remindedKey(id))
      .run();
  await env.DB.prepare("delete from counters where key like 'email:%'").run();
  const actual = mailer();
  const report = await runMaintenance(
    { ...env, ...actual.env },
    { job: "delivery", at },
  );
  expect(report.complete).toBe(true);
  expect(report.delivery).toEqual({
    attempted: 10,
    sent: 10,
    released: 0,
    uncertain: 0,
  });
  expect(actual.sent).toEqual(baseline.sent);
  expect(report.census.statements).toBe(32);
  expect(report.census.d1Calls).toBe(32);
  expect(report.census.rejected).toBe(0);
  expect(report.held).toBe(0);
  console.log("MAINTENANCE_REMINDER_CENSUS", JSON.stringify(report.census));
});

it("charges the fair cursor wrap read and retains the expired-note rule", async () => {
  await env.DB.prepare(
    "delete from settings where key like 'held:reconcile:%' or key='cron_held_reconcile_cursor'",
  ).run();
  await env.DB.prepare("insert into settings(key,value) values (?,?)")
    .bind("cron_held_reconcile_cursor", "zzzz")
    .run();
  const note = "held:reconcile:" + newId();
  await env.DB.prepare("insert into settings(key,value) values (?,?)")
    .bind(
      note,
      JSON.stringify({ since: at - 8 * day, cursor: null, failed: false }),
    )
    .run();
  const report = await runMaintenance(env, { job: "held", at });
  expect(report.complete).toBe(true);
  expect(report.progress).toBe(0);
  expect(report.census.statements).toBe(5);
  expect(report.census.d1Calls).toBe(5);
  expect(report.census.rejected).toBe(0);
  expect(report.held).toBe(0);
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(note)
      .first(),
  ).toBeNull();
  expect(
    await env.DB.prepare(
      "select value from settings where key='cron_held_reconcile_cursor'",
    ).first("value"),
  ).toBe(note);
  console.log("MAINTENANCE_HELD_WRAP_CENSUS", JSON.stringify(report.census));
});

it("executes the fixed refusal on the actual existing DirectorySync binding", async () => {
  const id = await seedUser(
    "maintenance-github-" + newId() + "@example.test",
    "member",
  );
  const repo = "maintenance/" + newId();
  const installationId = 7751;
  await env.DB.prepare(
    "insert into github_repos(repo,visibility,installation_id,created_at,updated_at) values (?,'public',?,1,1)",
  )
    .bind(repo, installationId)
    .run();
  await env.DB.prepare(
    "insert into github_follows(user_id,repo,target_kind,pr_number,target_id,namespace,agent_name,created_at) values (?,?,'releases',0,'target','test','agent',1)",
  )
    .bind(id, repo)
    .run();
  if (!env.DIRECTORY_SYNC) throw new Error("missing test binding");
  const report = await env.DIRECTORY_SYNC.get(
    env.DIRECTORY_SYNC.idFromName("install"),
  ).maintenance({ job: "github-installation-refusal", installationId, at });
  expect(report.boundary).toBe("github-installation-refusal");
  expect(report.complete).toBe(true);
  expect(report.census.statements).toBe(2);
  expect(report.census.d1Calls).toBe(1);
  expect(report.held).toBe(0);
  expect(
    await env.DB.prepare("select suspended_at from github_repos where repo=?")
      .bind(repo)
      .first("suspended_at"),
  ).toBe(at);
  expect(
    await env.DB.prepare("select count(*) n from github_follows where repo=?")
      .bind(repo)
      .first("n"),
  ).toBe(0);
  console.log(
    "MAINTENANCE_GITHUB_REFUSAL_CENSUS",
    JSON.stringify(report.census),
  );
});

async function reminderDue(age: number) {
  const email = "maintenance-" + newId() + "@example.test";
  const id = await seedUser(email, "member");
  await env.DB.prepare(
    "insert into audit_events(id,at,actor_kind,actor_id,action,target_type,target_id) values (?,?,'user',?,'auth.signin','user',?)",
  )
    .bind(newId(), at - age * day, id, id)
    .run();
  return { id, email };
}

it("keeps the sixty-recipient deadline with one permanently rejected earliest recipient", async () => {
  const bad = await reminderDue(4.5);
  const healthy = await Promise.all(
    Array.from({ length: 60 }, () => reminderDue(4)),
  );
  const m = mailer();
  let badAttempts = 0;
  const send = m.env.EMAIL.send.bind(m.env.EMAIL);
  m.env.EMAIL.send = (async (message: Parameters<typeof send>[0]) => {
    if (message.to === bad.email) {
      badAttempts++;
      throw Object.assign(new Error("recipient not allowed"), {
        code: "E_RECIPIENT_NOT_ALLOWED",
      });
    }
    return send(message);
  }) as typeof m.env.EMAIL.send;
  const counts: number[] = [];
  for (let d = 0; d < 6; d++) {
    const report = await runMaintenance(
      { ...env, ...m.env },
      { job: "delivery", at: at + d * day },
    );
    counts.push(report.census.statements);
    expect(report.delivery?.sent).toBe(10);
    expect(report.delivery?.uncertain).toBe(0);
    expect(report.census.statements).toBeLessThanOrEqual(48);
    expect(report.census.rejected).toBe(0);
    expect(report.held).toBe(0);
  }
  expect(m.sent.map((v) => v.to).sort()).toEqual(
    healthy.map((v) => v.email).sort(),
  );
  expect(badAttempts).toBe(3);
  const again = await runMaintenance(
    { ...env, ...m.env },
    { job: "delivery", at: at + 5 * day },
  );
  expect(again.progress).toBe(0);
  expect(m.sent).toHaveLength(60);
  expect(counts).toEqual([38, 32, 38, 32, 38, 32]);
});

it("retains every uncertain reminder claim and quota instead of automatically resending", async () => {
  const people = await Promise.all(
    Array.from({ length: 12 }, () => reminderDue(4)),
  );
  const failed = mailer(true);
  const report = await runMaintenance(
    { ...env, ...failed.env },
    { job: "delivery", at },
  );
  expect(report.complete).toBe(false);
  expect(report.delivery).toEqual({
    attempted: 12,
    sent: 0,
    released: 0,
    uncertain: 12,
  });
  expect(report.emailFailures).toBe(12);
  expect(report.error).toBeInstanceOf(AggregateError);
  expect(report.errors).toHaveLength(12);
  expect((report.error as AggregateError).errors).toHaveLength(12);
  for (const error of (report.error as AggregateError).errors)
    expect(error).toMatchObject({ message: "E_SEND_FAILED" });
  expect(report.census.statements).toBe(38);
  expect(report.census.rejected).toBe(0);
  expect(report.held).toBe(0);
  for (const person of people) {
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind(remindedKey(person.id))
        .first("value"),
    ).toBe(String(at));
  }
  expect(
    await env.DB.prepare("select n from counters where key='email:*'").first(
      "n",
    ),
  ).toBe(12);
  const successful = mailer();
  const again = await runMaintenance(
    { ...env, ...successful.env },
    { job: "delivery", at: at + day },
  );
  expect(again.progress).toBe(0);
  expect(successful.sent).toHaveLength(0);
});
