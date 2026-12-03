import { env } from "cloudflare:workers";
import { R } from "@oa/shared";
import { expect, it } from "vitest";
import { withCap } from "../src/auth/authz.js";
import { removeMember } from "../src/services/members.js";
import { getUser, upsertOnLogin } from "../src/services/users.js";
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
      return removeMember(env, owner.id, withCap(owner, null));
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
  const address = departed.email;
  expect(
    await upsertOnLogin({ ...env, OWNER_EMAIL: address }, address, null),
  ).toBeNull();
});

it("only owners can hand billing over, and the billing contact cannot leave or be demoted", async () => {
  const payer = await login("payer@example.com", "owner");
  const next = await login("next@example.com", "owner");
  const admin = await login("staff@example.com", "admin");
  const member = await login("ordinary@example.com", "member");
  const billing = fakeBilling();
  const e = { ...H, OWNER_EMAIL: "payer@example.com" };
  const props = { BILLING: billing.gate };
  const handOver = (cookie: string) =>
    send(props, R.billingContact, cookie, {
      method: "POST",
      body: { fromId: payer.userId, toId: next.userId },
      e,
    });
  for (const person of [admin, member])
    expect((await handOver(person.cookie)).status).toBe(404);
  expect(billing.s.calls.filter((c) => c.path === "/contact")).toHaveLength(0);
  const leave = (person: typeof payer) =>
    send(props, R.member(person.userId), person.cookie, {
      method: "DELETE",
      e,
    });
  expect((await leave(payer)).status).toBe(409);
  expect(
    (
      await send(props, R.member(payer.userId), next.cookie, {
        method: "PATCH",
        body: { role: "admin" },
        e,
      })
    ).status,
  ).toBe(409);
  // An ambiguous platform response pins both owners. Retrying the same
  // handover uses the original request ID and then releases the former payer.
  const calls: unknown[] = [];
  let dropReply = true;
  const gate = billing.gate;
  props.BILLING = {
    async fetch(request: Request) {
      if (new URL(request.url).pathname !== "/contact")
        return gate.fetch(request);
      calls.push(
        (await request.clone().json<{ requestId: string }>()).requestId,
      );
      const response = await gate.fetch(request);
      if (dropReply) {
        dropReply = false;
        throw new Error("Response lost");
      }
      return response;
    },
  };
  expect((await handOver(payer.cookie)).status).toBe(503);
  expect((await leave(next)).status).toBe(409);
  expect((await handOver(payer.cookie)).status).toBe(204);
  expect(calls).toHaveLength(2);
  expect(calls[0]).toBe(calls[1]);
  expect(billing.s.calls.find((c) => c.path === "/contact")).toMatchObject({
    status: 200,
    body: { fromEmail: "payer@example.com", toEmail: "next@example.com" },
  });
  expect((await leave(payer)).status).toBe(204);
  expect((await leave(next)).status).toBe(409);
});
