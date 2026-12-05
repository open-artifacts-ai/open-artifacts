import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { expect, it } from "vitest";
import { runMaintenance } from "../src/services/maintenance.js";
import {
  remindedKey,
  sendSetupReminders,
} from "../src/services/setup-reminder.js";
import { mailer, seedUser } from "./auth-helpers.js";

const at = Date.UTC(2100, 0, 15);
const day = 86_400_000;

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
