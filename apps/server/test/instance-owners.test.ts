import { env } from "cloudflare:workers";
import { R } from "@oa/shared";
import { expect, it } from "vitest";
import { withCap } from "../src/auth/authz.js";
import { patchMember } from "../src/services/members.js";
import { getUser, upsertOnLogin } from "../src/services/users.js";
import {
  completeRemovedCutoffFixture as removeMember,
  settlePostCutoffDemand,
} from "./auth-helpers.js";
import { fakeBilling, H, send } from "./billing-helpers.js";
import { login } from "./helpers.js";

it("concurrent departures protect the last owner and a departed founder cannot sign back in", async () => {
  const people = await Promise.all(
    ["first", "second"].map((label) => login(`${label}@example.com`, "owner")),
  );
  const owners = await Promise.all(
    people.map((person) => getUser(env, person.userId)),
  );
  const results = await Promise.allSettled(
    owners.map((owner) => {
      if (!owner) throw new Error("Missing test owner");
      return removeMember(env, owner.id, withCap(owner, null), undefined, true);
    }),
  );
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  const remaining = await env.DB.prepare(
    "select id from users where role = 'owner' and status = 'active'",
  ).all();
  expect(remaining.results).toHaveLength(1);
  const departed = await env.DB.prepare(
    "select email from users where role = 'member' and status = 'removed'",
  ).first<{ email: string }>();
  if (!departed) throw new Error("Missing departed owner");
  expect(
    await env.DB.prepare(
      "select json_extract(detail, '$.reason') as reason from audit_events where action = 'user.status' and actor_id = target_id",
    ).first("reason"),
  ).toBe("owner_leave");
  const address = departed.email;
  expect(
    await upsertOnLogin({ ...env, OWNER_EMAIL: address }, address, null),
  ).toBeNull();
});

it("keeps the hosted contact and both roles when a co-owner attempts billing handover", async () => {
  const payer = await login("payer@example.com", "owner");
  const second = await login("co-owner@example.com", "owner");
  const billing = fakeBilling();
  const e = { ...H, TIER: "business", OWNER_EMAIL: "payer@example.com" };
  const props = { BILLING: billing.gate };
  for (const actor of [second, payer]) {
    const response = await send(
      props,
      "/api/v1/billing/contact",
      actor.cookie,
      {
        method: "POST",
        body: { fromId: payer.userId, toId: second.userId },
        e,
      },
    );
    expect(response.status).toBe(404);
  }
  expect(billing.s.calls.filter((c) => c.path === "/contact")).toHaveLength(0);
  expect(
    await e.DB.prepare(
      "select value from settings where key = 'billing.contact_transfer'",
    ).first(),
  ).toBeNull();
  const leave = await send(props, R.member(payer.userId), payer.cookie, {
    method: "DELETE",
    e,
  });
  expect(leave.status).toBe(409);
  expect(
    (await leave.json<{ error: { message: string } }>()).error.message,
  ).toBe("You hold billing, so you can't leave yet.");
  expect(
    (
      await send(props, R.member(payer.userId), second.cookie, {
        method: "PATCH",
        body: { role: "admin" },
        e,
      })
    ).status,
  ).toBe(409);
  const removed = await send(props, R.member(second.userId), second.cookie, {
    method: "DELETE",
    e,
  });
  // Self-removal ends its own credential in the cutoff batch. It cannot
  // re-authorize a synthetic204 retry; the owned work stays explicitly pending.
  expect(removed.status).toBe(503);
  expect((await removed.json<{ error: { code: string } }>()).error.code).toBe(
    "storage_unavailable",
  );
  await settlePostCutoffDemand(e, second.userId, "status");
  expect(
    await env.DB.prepare("select status from users where id=?")
      .bind(second.userId)
      .first("status"),
  ).toBe("removed");
});

it("refuses self-removal at the service without a browser session", async () => {
  await login("service-payer@example.com", "owner");
  const second = await login("service-second@example.com", "owner");
  const actor = await getUser(env, second.userId);
  if (!actor) throw new Error("Missing test owner");
  await expect(
    removeMember(env, actor.id, withCap(actor, null)),
  ).rejects.toThrow("Not found");
  expect((await getUser(env, actor.id))?.role).toBe("owner");
});

it("a stale owner session cannot demote another owner and gets a relevant conflict", async () => {
  const first = await login("stale-first@example.com", "owner");
  const second = await login("stale-second@example.com", "owner");
  const actor = await getUser(env, first.userId);
  if (!actor) throw new Error("Missing test owner");
  await env.DB.prepare("update users set role = 'member' where id = ?")
    .bind(first.userId)
    .run();
  await expect(
    patchMember(
      env,
      second.userId,
      { role: "member" },
      withCap(actor, null),
      undefined,
      true,
    ),
  ).rejects.toThrow(
    "Ownership changed. Refresh the members list and try again.",
  );
  expect((await getUser(env, second.userId))?.role).toBe("owner");
});
