import { env } from "cloudflare:workers";
import {
  CommentAskSchema,
  InboxItemSchema,
  newId,
  R,
  SystemAskSchema,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { askRef, expireEffects } from "../src/db/ask-effects.js";
import {
  finishSystemAnswer,
  reserveSystemAnswer,
  sweepSystemAsks,
  systemRows,
} from "../src/db/system-asks.js";
import {
  AskEffectRegistry,
  prepareAskEffect,
} from "../src/services/ask-effects.js";
import {
  pendingBindings,
  systemCard,
} from "../src/services/system-ask-bindings.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import { pendingStreamAsk } from "./system-ask-fixture.js";

const app = createApp();
const on = {
  ...env,
  FLAG_OVERRIDES: "asks.system=true,artifacts.streams=true",
};

async function setup() {
  const actor = await login(`standalone-${newId()}@x.com`, "member");
  const user = await getUser(env, actor.userId);
  if (!user) throw new Error("Missing member");
  const now = Date.now();
  const { row, machineId } = await pendingStreamAsk(env, user.id, now);
  const read = async () =>
    (await systemRows(env, user.id, [row.id])).get(row.id);
  const answer = (body: unknown) =>
    api(
      app,
      R.systemAskAnswer(row.id),
      actor.cookie,
      { method: "POST", body },
      on,
    );
  return { actor, user, row, machineId, read, answer, now };
}

describe("standalone system Ask registry (#4730)", () => {
  it("checks hosted bus provisioning on reads, answers and receipt retries", async () => {
    const { actor, row, read } = await setup();
    const hosted = { ...on, HOSTED: "1", FEATURES: "" };
    const provisioned = { ...hosted, FEATURES: "bus" };
    const get = (ev: typeof hosted) =>
      api(app, R.systemAsk(row.id), actor.cookie, {}, ev);
    const answer = (ev: typeof hosted) =>
      api(
        app,
        R.systemAskAnswer(row.id),
        actor.cookie,
        {
          method: "POST",
          body: { optionId: "deny" },
        },
        ev,
      );
    expect((await get(hosted)).status).toBe(404);
    expect((await answer(hosted)).status).toBe(404);
    expect(await read()).toMatchObject({ status: "pending" });
    expect((await get(provisioned)).status).toBe(200);
    expect((await answer(provisioned)).status).toBe(200);
    expect(await read()).toMatchObject({ status: "cancelled" });
    expect((await answer(hosted)).status).toBe(404);
  });
  it("uses the page Ask schema with an irreversible decision and a null host, never a page answer", async () => {
    const { user, row } = await setup();
    const card = SystemAskSchema.parse(systemCard(row, user));
    expect(CommentAskSchema.parse(card.ask)).toMatchObject({
      role: "decide",
      irreversible: true,
      decider: { id: user.id },
    });
    const envelope = {
      id: row.askRef,
      level: "needs_you",
      kind: "ask",
      artifact: null,
      actor: null,
      href: "/inbox",
      text: card.ask.question,
      createdAt: card.createdAt,
      readAt: null,
    };
    expect(InboxItemSchema.safeParse(envelope).success).toBe(false);
    expect(
      InboxItemSchema.safeParse({ ...envelope, systemAsk: card }).success,
    ).toBe(true);
    expect(
      InboxItemSchema.safeParse({
        ...envelope,
        id: "ask:other",
        systemAsk: card,
      }).success,
    ).toBe(false);
    expect(() =>
      AskEffectRegistry.stream_key_mint.bind(
        { ...row, askRef: "system:other" },
        "approve",
      ),
    ).toThrow();
    expect(() =>
      AskEffectRegistry.held_agent_request.bind(row, "approve"),
    ).toThrow();
    const [page, thread, comment] = [newId(), newId(), newId()];
    await env.DB.prepare("update ask_effects set ask_ref=? where id=?")
      .bind(askRef(page, thread, comment), row.id)
      .run();
    await expect(
      prepareAskEffect(on, page, thread, comment, "approve", user, true),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("losing a lease cannot release another answer or write a stale receipt", async () => {
    const { row, read, now } = await setup();
    const first = await reserveSystemAnswer(env, row, now);
    expect(await reserveSystemAnswer(env, row, now + 1)).toBeNull();
    const second = await reserveSystemAnswer(env, row, now + 180_000);
    if (!first || !second) throw new Error("Missing lease");
    expect(first).not.toBe(second);
    const receipt = {
      optionId: "deny",
      intent: "hash",
      result: { outcome: "denied" },
    };
    expect(
      (await finishSystemAnswer(env, row, first, receipt)).meta.changes,
    ).toBe(0);
    expect((await finishSystemAnswer(env, row, first)).meta.changes).toBe(0);
    expect(
      (await finishSystemAnswer(env, row, second, receipt)).meta.changes,
    ).toBe(1);
    expect(await read()).toMatchObject({ status: "cancelled" });
    expect((await pendingBindings(env, row.actorId, [row])).size).toBe(0);
  });
  it("compares the stored binding and current machine before any mutation", async () => {
    const { row, user, answer, read, machineId } = await setup();
    await env.DB.prepare(
      "update ask_effects set payload_json=json_set(payload_json,'$.question','Edited') where id=?",
    )
      .bind(row.id)
      .run();
    expect((await answer({ optionId: "approve" })).status).toBe(409);
    expect((await pendingBindings(env, user.id, [row])).size).toBe(0);
    await env.DB.prepare("update ask_effects set payload_json=? where id=?")
      .bind(row.payloadJson, row.id)
      .run();
    await env.DB.prepare("update bus_machines set revoked_at=1 where id=?")
      .bind(machineId)
      .run();
    expect((await answer({ optionId: "approve" })).status).toBe(409);
    expect(await read()).toMatchObject({ status: "pending", resultJson: null });
    expect(
      await env.DB.prepare("select id from stream_keys where user_id=?")
        .bind(user.id)
        .first(),
    ).toBeNull();
  });
  it("recovers a lost mint receipt for the exact label and intent without minting twice", async () => {
    const { row, user, answer, read } = await setup();
    const body = { optionId: "approve", label: "Build output" };
    expect((await answer(body)).status).toBe(200);
    // Simulate process loss after the device transaction, before D1 finalization.
    await env.DB.prepare(
      "update ask_effects set status='pending',result_json=null,decided_at=null,claim_token='lost',claim_until=1 where id=?",
    )
      .bind(row.id)
      .run();
    expect((await answer({ optionId: "deny" })).status).toBe(409);
    expect((await answer({ ...body, label: "changed" })).status).toBe(409);
    expect((await answer({ optionId: "approve" })).status).toBe(409);
    expect(await (await answer(body)).json()).toMatchObject({
      result: { outcome: "approved" },
    });
    expect(await read()).toMatchObject({ status: "committed" });
    expect(
      await env.DB.prepare(
        "select count(*) as n from stream_keys where user_id=?",
      )
        .bind(user.id)
        .first(),
    ).toEqual({ n: 1 });
  });
  it("sweeps only expired system records outside active reservations and preserves Phase 1", async () => {
    const { row, read, user } = await setup();
    const ref = askRef(newId(), newId(), newId());
    await env.DB.prepare(`insert into ask_effects(id,ask_ref,kind,actor_id,confirm_option_id,payload_json,created_at,expires_at)
     values (?,?,'folder_move',?,'move','{}',1,2)`)
      .bind(newId(), ref, user.id)
      .run();
    await reserveSystemAnswer(env, row, row.expiresAt - 1);
    await expireEffects(env, row.expiresAt + 1, row.id).run();
    expect(await read()).toMatchObject({ status: "pending" });
    await expireEffects(env, row.expiresAt + 120_000, row.id).run();
    await sweepSystemAsks(env, row.expiresAt + 120_000);
    expect(await read()).toMatchObject({ status: "expired" });
    await sweepSystemAsks(env, row.expiresAt + 3_600_001);
    expect(await read()).toBeUndefined();
    expect(
      await env.DB.prepare("select status from ask_effects where ask_ref=?")
        .bind(ref)
        .first(),
    ).toEqual({ status: "pending" });
  });
});
