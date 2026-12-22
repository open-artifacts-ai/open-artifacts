import { env } from "cloudflare:workers";
import { HOSTED_AI_DEFAULT_MODEL, newId, R, SystemAskSchema } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import { executeMemorySave } from "../src/ai/mcp-memory.js";
import { proposeForget } from "../src/ai/memory-forget.js";
import { turnCatalog } from "../src/ai/tool-routing.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import {
  beginPrivateEffect,
  reserveSystemAnswer,
  systemRows,
} from "../src/db/system-asks.js";
import type { Env } from "../src/env.js";
import { runtimeFlags } from "../src/flags/index.js";
import {
  memoryCredentialGuardSql,
  verifyMemoryWriteCredential,
} from "../src/mcp/memory-auth.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { memoryForgetTarget } from "../src/page-reads/index.js";
import { registerBegin, registerFinish } from "../src/services/passkeys.js";
import { payloadOf } from "../src/services/system-ask-bindings.js";
import {
  standaloneSources,
  systemInboxItems,
} from "../src/services/system-ask-inbox.js";
import { getUser } from "../src/services/users.js";
import { api, login, NO_CHARGE } from "./helpers.js";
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
    "stages through search and shows the review only in the owner's interactive Inbox (hosted=%s)",
    async (hosted) => {
      const f = await fixture(hosted);
      const catalog = turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []);
      expect(catalog.allowed.has("forget_memory")).toBe(true);
      expect(catalog.inline.has("forget_memory")).toBe(false);
      const output: string[] = [];
      const calls = [
        {
          name: "search_tools",
          arguments: { query: "forget_memory", source: "oa" },
        },
        {
          name: "call_tool",
          arguments: { name: "forget_memory", source: "oa", args: f.args },
        },
      ];
      const AI = {
        async run(
          _model: string,
          input: { messages: Array<{ role: string; content: string }> },
        ) {
          const results = input.messages.filter((m) => m.role === "tool");
          if (results.length)
            output.push(results[results.length - 1]?.content ?? "");
          const call = calls.shift();
          if (!call)
            return { response: "Review the request in your private Inbox." };
          return {
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      id: newId(),
                      type: "function",
                      function: {
                        name: call.name,
                        arguments: JSON.stringify(call.arguments),
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      } as unknown as Ai;
      const turn = await runHostedAiTurn({
        user: f.user,
        caller: f.ctx.caller,
        env: { ...f.e, AI, ASSISTANT_AGENT: undefined },
        entryPoint: "doc_ask",
        prompt: "Please forget that note.",
        meter: {
          reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
          settleTurn: async () => NO_CHARGE,
          releaseTurn: async () => {},
        },
      });
      expect(turn.effects.workspaceWrites).toBe(1);
      expect(output[0]).toContain("forget_memory");
      expect(output[1]).toContain("confirmation_required");
      expect(output.join("")).not.toContain(f.note.title);
      const inbox = (who = f.user) =>
        systemInboxItems(f.e, who, [], [], Date.now(), "details");
      const rows = await inbox();
      expect(rows).toHaveLength(1);
      const item = rows[0];
      expect(item?.systemAsk?.memoryReview?.noteId).toBe(f.args.id);
      expect(item?.artifact).toBeNull();
      expect(JSON.stringify(rows)).not.toContain(f.note.body);
      expect(await standaloneSources(f.e, f.user, Date.now())).toEqual([]);
      const other = await login(`other-${newId()}@x.com`, "member");
      const stranger = await getUser(f.e, other.userId);
      if (!stranger) throw new Error("Missing member");
      expect(await inbox(stranger)).toEqual([]);
      expect(await f.current()).toBeTruthy();
      for (const key of flags.split(",")) {
        f.e.FLAG_OVERRIDES = flags.replace(key, key.replace("true", "false"));
        expect(
          turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []).allowed.has(
            "forget_memory",
          ),
        ).toBe(false);
        expect(await inbox()).toEqual([]);
      }
    },
  );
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
  it("binds dispatch to a consumed decision and never retries a lost receipt", async () => {
    const f = await fixture(true);
    const a = await f.stage();
    const row = (await systemRows(f.e, f.user.id, [a.id])).get(a.id);
    if (!row) throw new Error("Missing proposal");
    const payload = payloadOf(row);
    if (payload.source !== "forget") throw new Error("Wrong kind");
    const { epoch: sessionEpoch, version, title, folderId, noteId } = payload;
    const cred = {
      kind: "assistant_forget",
      userId: f.user.id,
      reviewId: a.id,
      noteId,
      sessionEpoch,
      version,
      title,
      folderId,
      payload: row.payloadJson,
    } as const;
    const intent = {
      operation: "forget_memory",
      target: noteId,
      version,
    } as const;
    const check = () =>
      verifyMemoryWriteCredential(f.e, f.user.id, cred, intent);
    await expect(check()).rejects.toMatchObject({ code: "unauthorized" });
    const token = await reserveSystemAnswer(f.e, row, Date.now());
    if (!token) throw new Error("Missing claim");
    const finish = await beginPrivateEffect(f.e, row, token, "test");
    if (!finish) throw new Error("No decision");
    expect((await check()).id).toBe(f.user.id);
    for (const wrong of [
      undefined,
      { operation: "save_memory", target: noteId },
      { ...intent, version: 2 },
      { ...intent, target: newId() },
    ] as const) {
      expect(memoryCredentialGuardSql(f.e, f.user.id, cred, wrong).sql).toBe(
        "0",
      );
    }
    for (const wrong of [
      { version: 2 },
      { title: "Another" },
      { reviewId: newId() },
      { folderId: newId() },
    ]) {
      await expect(
        verifyMemoryWriteCredential(
          f.e,
          f.user.id,
          { ...cred, ...wrong },
          intent,
        ),
      ).rejects.toMatchObject({ code: "unauthorized" });
    }
    expect((await a.read()).memoryReview?.state).toBe("applying");
    await f.e.DB.prepare("update ask_effects set decided_at=? where id=?")
      .bind(Date.now() - 121000, a.id)
      .run();
    await expect(check()).rejects.toMatchObject({ code: "unauthorized" });
    expect((await a.read()).memoryReview?.state).toBe("unknown");
    expect((await a.answer()).ok).toBe(false);
    expect(await f.current()).toBeTruthy();
    expect(await finish("unknown")).toBe(true);
    expect(await finish("completed")).toBe(false);
    expect((await a.read()).memoryReview?.state).toBe("unknown");
  });
  it("keeps a personal project scoped to its exact name and title", async () => {
    const f = await fixture();
    const saved = await executeMemorySave(f.ctx, {
      ...f.note,
      title: "Other title",
      project: "notes",
    });
    expect(saved.ok).toBe(true);
    f.args.id = String(saved.output.id);
    expect(
      (await proposeForget(f.ctx, { ...f.args, reason: "private reason" })).ok,
    ).toBe(false);
    const a = await f.stage();
    expect((await a.read()).memoryReview?.scope).toBe("notes");
    await f.e.DB.prepare("update artifacts set title=? where id=?")
      .bind("Renamed", f.args.id)
      .run();
    expect((await a.answer()).ok).toBe(true);
    expect((await a.read()).memoryReview?.state).toBe("changed");
    expect((await f.current())?.title).toBe("Renamed");
  });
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
