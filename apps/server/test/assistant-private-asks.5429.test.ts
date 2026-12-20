import { env } from "cloudflare:workers";
import { HOSTED_AI_DEFAULT_MODEL, newId, R, SystemAskSchema } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { executeMemorySave } from "../src/ai/mcp-memory.js";
import { proposeForget } from "../src/ai/memory-forget.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { memoryForgetTarget } from "../src/page-reads/index.js";
import { registerBegin, registerFinish } from "../src/services/passkeys.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import { FakeAuthenticator } from "./passkey-helper.js";

const app = createApp();
const flags =
  "agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,memory.enabled=true,asks.system=true";
async function fixture(hosted = false) {
  const e = {
    ...env,
    FLAG_OVERRIDES: flags,
    HOSTED: hosted ? "1" : undefined,
    TIER: hosted ? "team" : undefined,
    PLAN: "paid",
  } as Env;
  const session = await login(`forget-${newId()}@x.com`, "member");
  const user = await getUser(e, session.userId);
  if (!user) throw new Error("Missing member");
  const ctx: HostedAiToolContext = {
    user,
    env: e,
    caller: mintRequestCaller(callerOf(user)),
    agent: hostedAiAgentAttr(),
    images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
    effects: {
      postedComments: [],
      published: [],
      editedDocs: [],
      savedMemories: 0,
    },
  };
  const note = {
    title: "Writing preferences",
    summary: "Private summary",
    body: "Private body never leaves this note",
  };
  const saved = await executeMemorySave(ctx, note);
  expect(saved.ok).toBe(true);
  const args = { id: String(saved.output.id), expectedVersion: 1 };
  const current = () => memoryForgetTarget(e, user, args.id);
  async function stage() {
    const pending = await proposeForget(ctx, args);
    expect(pending).toMatchObject({
      ok: true,
      output: { status: "confirmation_required" },
    });
    expect(JSON.stringify(pending)).not.toContain(note.title);
    const row = await e.DB.prepare(
      "select id,payload_json from ask_effects where actor_id=? and kind='assistant_memory_forget' and status='pending' and expires_at>1",
    )
      .bind(session.userId)
      .first<{ id: string; payload_json: string }>();
    if (!row) throw new Error("Missing private Ask");
    expect(row.payload_json).not.toContain(note.body);
    expect(row.payload_json).not.toContain(note.summary);
    const id = row.id;
    const get = (cookie = session.cookie) =>
      api(app, R.systemAsk(id), cookie, {}, e);
    const answer = (
      optionId = "approve_once",
      cookie = session.cookie,
      assertion?: unknown,
    ) =>
      api(
        app,
        R.systemAskAnswer(id),
        cookie,
        { method: "POST", body: { optionId, assertion } },
        e,
      );
    const read = async () => SystemAskSchema.parse(await (await get()).json());
    return { id, get, read, answer };
  }
  return { ctx, user, e, current, session, note, args, stage };
}
describe("private memory confirmation (#5429)", () => {
  it.each([false, true])(
    "requires a typed owner answer and records a single result (hosted=%s)",
    async (hosted) => {
      const f = await fixture(hosted);
      const a = await f.stage();
      expect(await f.current()).toBeTruthy();
      const ask = await a.read();
      expect(ask).toMatchObject({
        kind: "assistant_memory_forget",
        memoryReview: {
          title: f.note.title,
          version: 1,
          noteId: f.args.id,
          state: "proposal",
        },
      });
      expect(ask.ask.answer).toBeUndefined();
      expect((await proposeForget(f.ctx, f.args)).ok).toBe(false);
      const stranger = await login(`foreign-${newId()}@x.com`, "member");
      expect((await a.get(stranger.cookie)).status).toBe(404);
      expect((await a.answer("approve_once", stranger.cookie)).status).toBe(
        404,
      );
      expect((await a.answer("approve")).ok).toBe(false);
      expect(await f.current()).toBeTruthy();
      const results = await Promise.all([a.answer(), a.answer()]);
      expect(results.some((r) => r.ok)).toBe(true);
      expect(await f.current()).toBeNull();
      const result = await a.read();
      expect(result).toMatchObject({
        ask: { answer: { yes: true, typed: true } },
        memoryReview: { state: "completed" },
      });
      expect((await a.answer("cancel")).ok).toBe(false);
      expect((await a.answer()).ok).toBe(true);
      expect(await a.read()).toEqual(result);
    },
  );
  it("refuses a stale revision without reporting a completed action", async () => {
    const f = await fixture();
    const a = await f.stage();
    expect(
      (
        await executeMemorySave(f.ctx, {
          ...f.note,
          ...f.args,
          body: "Changed",
        })
      ).ok,
    ).toBe(true);
    expect((await a.answer()).ok).toBe(true);
    expect(await a.read()).toMatchObject({
      memoryReview: { state: "changed" },
    });
    expect((await f.current())?.version).toBe(2);
  });
  it("never executes after cancellation, expiry, a feature shutdown or session revocation", async () => {
    const f = await fixture();
    const a = await f.stage();
    expect((await a.answer("cancel")).ok).toBe(true);
    expect(await a.read()).toMatchObject({
      ask: { answer: { yes: false } },
      memoryReview: { state: "cancelled" },
    });
    expect((await a.answer()).ok).toBe(false);
    const b = await f.stage();
    f.e.FLAG_OVERRIDES = flags.replace(
      "ai.tool_search=true",
      "ai.tool_search=false",
    );
    expect((await b.answer()).ok).toBe(false);
    expect((await proposeForget(f.ctx, f.args)).ok).toBe(false);
    f.e.FLAG_OVERRIDES = flags;
    await f.e.DB.prepare("update ask_effects set expires_at=1 where id=?")
      .bind(b.id)
      .run();
    expect(await b.read()).toMatchObject({
      ask: { closed: true },
      memoryReview: { state: "expired" },
    });
    expect((await b.answer()).ok).toBe(false);
    const c = await f.stage();
    await f.e.DB.prepare(
      "update users set session_epoch=session_epoch+1 where id=?",
    )
      .bind(f.user.id)
      .run();
    expect((await c.answer()).ok).toBe(false);
    expect(await f.current()).toBeTruthy();
  });
  it("requires a passkey when policy applies and binds the challenge to one action", async () => {
    const f = await fixture();
    const prior = await f.stage();
    const auth = await FakeAuthenticator.create();
    const origin = `http://${f.e.APP_HOST}`;
    const rpId = f.e.APP_HOST.split(":")[0] as string;
    const begin = await registerBegin(f.e, f.user, undefined);
    const key = await registerFinish(
      f.e,
      f.user,
      await auth.attest({
        challenge: begin.options.challenge as string,
        origin,
        rpId,
      }),
      "Test Key",
      undefined,
    );
    await f.e.DB.prepare("update passkeys set created_at=? where id=?")
      .bind(Date.now() - 48 * 3600000, key.id)
      .run();
    expect((await prior.answer()).ok).toBe(false);
    expect(await f.current()).toBeTruthy();
    expect((await prior.answer("cancel")).ok).toBe(true);
    const cancel = await f.stage();
    expect((await cancel.answer("cancel")).ok).toBe(true);
    const a = await f.stage();
    expect((await a.read()).ask.confirm).toBe("passkey");
    expect((await a.answer()).status).toBe(403);
    expect(await f.current()).toBeTruthy();
    const ch = await api(
      app,
      R.systemAskChallenge(a.id),
      f.session.cookie,
      { method: "POST", body: { optionId: "approve_once" } },
      f.e,
    );
    expect(ch.status).toBe(200);
    const { options } = (await ch.json()) as {
      options: { challenge: string; rpId: string };
    };
    const assertion = await auth.assert({ ...options, origin });
    expect(
      (await a.answer("approve_once", f.session.cookie, assertion)).status,
    ).toBe(200);
    expect((await a.read()).memoryReview?.state).toBe("completed");
    expect(await f.current()).toBeNull();
  });
});
