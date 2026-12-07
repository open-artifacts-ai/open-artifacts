import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { withPlan } from "../src/auth/authz.js";
import { effectivePlan } from "../src/billing/plan.js";
import type { Env } from "../src/env.js";
import {
  checkInviteEligibility,
  dispatchInvites,
  FREE_SIGNING_MIN_AGE_MS,
} from "../src/esigning/delivery.js";
import { createSignatureRequest } from "../src/esigning/service.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

describe("signing email abuse guards", () => {
  const sent: EmailMessageBuilder[] = [];
  const on: Env = {
    ...(env as Env),
    PLAN: "paid",
    ENVIRONMENT: "dev",
    FLAG_OVERRIDES: "artifacts.esigning=true",
    EMAIL_FROM: "sender@example.com",
    EMAIL: {
      send: async (m) => {
        sent.push(m as EmailMessageBuilder);
        return { messageId: newId() };
      },
    },
  };
  let user: Member;
  beforeAll(async () => {
    const row = await login(`signing-${newId()}@example.com`);
    const u = await getUser(on, row.userId);
    if (!u) throw Error("missing member");
    user = u;
  });
  it("holds signing invites on free accounts for their first day", async () => {
    const member = withPlan(
      { ...user },
      { ...effectivePlan(null, null, "team", Date.now()), tier: "free" },
    );
    await expect(checkInviteEligibility(on, member)).rejects.toThrow(
      "24 hours",
    );
    await expect(
      checkInviteEligibility({ ...on, PLAN: "free" }, user),
    ).rejects.toThrow("24 hours");
    await expect(checkInviteEligibility(on, user)).resolves.toBeUndefined();
    await on.DB.prepare("UPDATE users SET created_at=? WHERE id=?")
      .bind(Date.now() - FREE_SIGNING_MIN_AGE_MS, user.id)
      .run();
    await expect(checkInviteEligibility(on, member)).resolves.toBeUndefined();
  });
  it("blocks flag-off delivery, deduplicates concurrent approvals and limits repeated invites to the same address", async () => {
    const pub = await publish(
      on,
      user,
      { title: "Terms", format: "html", content: "<h1>Terms</h1>" },
      null,
    );
    const parties = [
      {
        name: "External",
        email: `signer-${newId()}@example.org`.toLowerCase(),
        role: "signer",
      },
    ];
    const request = await createSignatureRequest(on, user, pub.id, { parties });
    const off = { ...on, FLAG_OVERRIDES: "artifacts.esigning=false" };
    await expect(dispatchInvites(off, request, user)).rejects.toThrow(
      "Not found",
    );
    expect(
      await on.DB.prepare(
        "SELECT count(*) AS n FROM signature_events WHERE request_id=? AND event_type LIKE 'mail.%'",
      )
        .bind(request.id)
        .first("n"),
    ).toBe(0);
    const event = (type: string) =>
      on.DB.prepare(
        "INSERT INTO signature_events (id, request_id, event_type, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)",
      )
        .bind(newId(), request.id, type, Date.now())
        .run();
    await event("request.confirmation_requested");
    expect((await dispatchInvites(on, request, user)).sent).toBe(0);
    expect(sent).toHaveLength(0);
    await event("request.confirmed");
    const results = await Promise.all([
      dispatchInvites(on, request, user),
      dispatchInvites(on, request, user),
    ]);
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(1);
    expect(sent[0]?.text).toContain(`/a/${pub.id}/v/1`);
    const second = await createSignatureRequest(on, user, pub.id, { parties });
    expect((await dispatchInvites(on, second, user)).limited).toBe(1);
    expect(sent).toHaveLength(1);
  });
});
