import { env } from "cloudflare:workers";
import { HOSTED_AI_DEFAULT_MODEL, newId, R, SystemAskSchema } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import { executeMcpRead } from "../src/ai/mcp-reads.js";
import { proposeRecordRemoval } from "../src/ai/record-delete.js";
import { turnCatalog } from "../src/ai/tool-routing.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { runtimeFlags } from "../src/flags/index.js";
import { mintHostedAiJobCaller } from "../src/page-reads/index.js";
import { runtimeStub } from "../src/runtime/do.js";
import {
  standaloneSources,
  systemInboxItems,
} from "../src/services/system-ask-inbox.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const flags =
  "agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,ai.workspace_reads=true,asks.system=true";
const app = createApp();
const sample = { title: "Check mobile", priority: 2, done: false };
async function fixture(hosted = false) {
  const e = {
    ...env,
    FLAG_OVERRIDES: flags,
    HOSTED: hosted ? "1" : undefined,
    PLAN: "paid",
    TIER: hosted ? "team" : undefined,
  } as Env;
  const session = await login("record-" + newId() + "@x.com", "member");
  const actor = await mintHostedAiJobCaller(e, session.userId);
  if (!actor) throw Error();
  const { user, caller } = actor;
  const post = async (path: string, body: unknown, method = "POST") => {
    const r = await api(app, path, session.cookie, { method, body }, e);
    if (!r.ok) throw Error(await r.text());
    return r.json() as Promise<{ id: string }>;
  };
  const { id } = await post(R.artifacts, {
    title: "Launch",
    content: "<p>Notes</p>",
    format: "html",
    visibility: "private",
    capabilities: { db: true },
    dataWriters: "editors",
  });
  const target = { id, collection: "tasks", docId: "first" };
  const store = runtimeStub(e, id);
  const ctx: HostedAiToolContext = {
    user,
    env: e,
    caller,
    agent: hostedAiAgentAttr(),
    artifactId: id,
    images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
    effects: {
      postedComments: [],
      published: [],
      editedDocs: [],
      savedMemories: 0,
    },
  };
  const write = (
    data: unknown = sample,
    by = "u:" + user.id,
    outsider = false,
  ) => store.set("tasks", "first", data, by, outsider);
  const current = () => store.get("tasks", "first");
  await write();
  const read = async () => {
    const r = await executeMcpRead(ctx, "artifact_data_get", target);
    expect(r.ok).toBe(true);
    const d = await current();
    return { ...target, expectedUpdatedAt: d?.updatedAt, expectedVersion: 1 };
  };
  const stage = async () => {
    const result = await proposeRecordRemoval(ctx, await read());
    expect(result).toMatchObject({
      ok: true,
      output: { status: "confirmation_required" },
    });
    expect(JSON.stringify(result)).not.toMatch(
      /Check mobile|Launch|priority|first/,
    );
    const row = await e.DB.prepare(
      "select id from ask_effects where kind='assistant_record_delete' and status='pending' and actor_id=?",
    )
      .bind(user.id)
      .first<{ id: string }>();
    if (!row) throw Error();
    const get = (cookie = session.cookie) =>
      api(app, R.systemAsk(row.id), cookie, {}, e);
    const answer = (optionId = "approve_once", cookie = session.cookie) =>
      api(
        app,
        R.systemAskAnswer(row.id),
        cookie,
        { method: "POST", body: { optionId } },
        e,
      );
    const card = async () => SystemAskSchema.parse(await (await get()).json());
    return { id: row.id, get, answer, card };
  };
  return {
    e,
    user,
    ctx,
    id,
    post,
    read,
    write,
    current,
    stage,
    store,
    target,
    session,
  };
}
describe("private record removal (#5429)", () => {
  it.each([false, true])(
    "stages through search and shows the review only in the owner's interactive Inbox (hosted=%s)",
    async (hosted) => {
      const f = await fixture(hosted);
      const catalog = turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []);
      expect(catalog.allowed.has("artifact_data_delete")).toBe(true);
      expect(catalog.inline.has("artifact_data_delete")).toBe(false);
      const output: string[] = [];
      const calls = [
        {
          name: "call_tool",
          arguments: {
            name: "artifact_data_get",
            source: "oa",
            args: f.target,
          },
        },
        {
          name: "search_tools",
          arguments: { query: "artifact_data_delete", source: "oa" },
        },
        {
          name: "call_tool",
          arguments: {
            name: "artifact_data_delete",
            source: "oa",
            args: {
              ...f.target,
              expectedVersion: 1,
              expectedUpdatedAt: (await f.current())?.updatedAt,
            },
          },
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
        artifactId: f.id,
        prompt: "Please delete the first task.",
        meter: {
          reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
          settleTurn: async () => {},
          releaseTurn: async () => {},
        },
      });
      expect(turn.effects.workspaceWrites).toBe(1);
      expect(output[1]).toContain("artifact_data_delete");
      expect(output[2]).toContain("confirmation_required");
      expect(output[2]).not.toMatch(/Check mobile|priority|Launch/);
      const inbox = (who = f.user) =>
        systemInboxItems(f.e, who, [], [], Date.now(), "details");
      const rows = await inbox();
      expect(rows).toHaveLength(1);
      const item = rows[0];
      expect(item?.systemAsk?.recordReview?.pageId).toBe(f.id);
      expect(item?.artifact).toBeNull();
      expect(item?.systemAsk?.recordReview?.data).toEqual(sample);
      expect(await standaloneSources(f.e, f.user, Date.now())).toEqual([]);
      const other = await login(`other-${newId()}@x.com`, "member");
      const stranger = await getUser(f.e, other.userId);
      if (!stranger) throw new Error("Missing member");
      expect(await inbox(stranger)).toEqual([]);
      expect((await f.current())?.data).toEqual(sample);
      for (const key of flags.split(",")) {
        f.e.FLAG_OVERRIDES = flags.replace(key, key.replace("true", "false"));
        expect(
          turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []).allowed.has(
            "artifact_data_delete",
          ),
        ).toBe(false);
        expect(await inbox()).toEqual([]);
      }
    },
  );
  it.each([false, true])(
    "removes one exact record after an owner decision (hosted=%s)",
    async (hosted) => {
      const f = await fixture(hosted);
      await f.store.set("tasks", "second", sample, "u:" + f.user.id);
      const a = await f.stage();
      expect(f.ctx.effects.workspaceWrites).toBe(1);
      const doc = await f.current();
      expect(doc?.data).toEqual(sample);
      expect(await a.card()).toMatchObject({
        kind: "assistant_record_delete",
        recordReview: {
          pageId: f.id,
          currentVersion: 1,
          collection: "tasks",
          docId: "first",
          updatedAt: doc?.updatedAt,
          data: sample,
          state: "proposal",
        },
      });
      const other = await login("else-" + newId() + "@x.com", "member");
      expect((await a.get(other.cookie)).status).toBe(404);
      expect((await a.answer("approve_once", other.cookie)).status).toBe(404);
      const replies = await Promise.all([a.answer(), a.answer()]);
      expect(replies.some((r) => r.ok)).toBe(true);
      expect((await a.card()).recordReview?.state).toBe("completed");
      expect(await f.current()).toBeNull();
      expect((await f.store.get("tasks", "second"))?.data).toEqual(sample);
      await f.write();
      expect((await a.answer()).ok).toBe(true);
      expect((await f.current())?.data).toEqual(sample);
    },
  );
  it.each(["share", "session", "access"])(
    "hides private record details after losing access (%s)",
    async (change) => {
      const f = await fixture(true);
      const a = await f.stage();
      if (change === "share") {
        const other = await login("viewer-" + newId() + "@x.com", "member");
        const viewer = await mintHostedAiJobCaller(f.e, other.userId);
        await f.post(
          R.shares(f.id),
          { role: "viewer", email: viewer?.user.email },
          "PUT",
        );
      }
      if (change === "access")
        await f.e.DB.prepare(
          "update artifacts set capabilities='{}' where id=?",
        )
          .bind(f.id)
          .run();
      if (change === "session")
        await f.e.DB.prepare(
          "update users set session_epoch=session_epoch+1 where id=?",
        )
          .bind(f.user.id)
          .run();
      for (const result of [await a.get(), await a.answer()]) {
        expect(result.ok).toBe(false);
        expect(await result.text()).not.toContain("Check mobile");
      }
      expect((await f.current())?.data).toEqual(sample);
    },
  );
  it("refuses a changed page even when the record is identical", async () => {
    const f = await fixture();
    const a = await f.stage();
    await f.post(R.versions(f.id), { format: "html", content: "<p>New</p>" });
    expect((await a.answer()).ok).toBe(true);
    expect((await a.card()).recordReview?.state).toBe("changed");
    expect((await f.current())?.data).toEqual(sample);
  });
  it("consumes a snapshot on a failed read, or after a session change", async () => {
    const f = await fixture();
    const args = await f.read();
    await executeMcpRead(f.ctx, "artifact_data_get", {
      ...f.target,
      id: newId(),
    });
    expect((await proposeRecordRemoval(f.ctx, args)).ok).toBe(false);
    await f.read();
    await f.e.DB.prepare(
      "update users set session_epoch=session_epoch+1 where id=?",
    )
      .bind(f.user.id)
      .run();
    expect((await proposeRecordRemoval(f.ctx, args)).ok).toBe(false);
  });
  it("refuses a stale, cancelled or expired decision", async () => {
    const f = await fixture();
    const a = await f.stage();
    await f.write({ done: true });
    expect((await a.answer()).ok).toBe(true);
    expect((await a.card()).recordReview?.state).toBe("changed");
    const b = await f.stage();
    expect((await b.answer("cancel")).ok).toBe(true);
    expect((await b.answer()).ok).toBe(false);
    const c = await f.stage();
    await f.e.DB.prepare("update ask_effects set expires_at=? where id=?")
      .bind(Date.now() - 1000, c.id)
      .run();
    expect((await c.answer()).ok).toBe(false);
    expect((await f.current())?.data).toEqual({ done: true });
  });
  it("rejects unreviewable values and records written by others", async () => {
    const f = await fixture();
    const deny = async () =>
      expect((await proposeRecordRemoval(f.ctx, await f.read())).ok).toBe(
        false,
      );
    for (const data of [
      {},
      null,
      [1],
      { nested: { b: 1 } },
      { a: null },
      { password: "no" },
      { data: "https://example.test/" },
      { a: "bad\u202e" },
      { a: "x".repeat(1025) },
      Object.fromEntries(Array.from({ length: 9 }, (_, i) => ["key" + i, i])),
    ]) {
      await f.write(data);
      await deny();
    }
    await f.write(sample, "u:other");
    await deny();
    await f.write(sample, "u:" + f.user.id, true);
    await deny();
    await f.store.setRaw("tasks", "first", '{"n":1,"n":2}', "u:" + f.user.id);
    await deny();
    expect(f.ctx.effects.workspaceWrites).toBeUndefined();
  });
  it("requires a complete same-turn read, exact target and every flag", async () => {
    const f = await fixture();
    const args = await f.read();
    expect((await proposeRecordRemoval({ ...f.ctx }, args)).ok).toBe(false);
    for (const override of [
      { id: newId() },
      { docId: "other" },
      { expectedVersion: 2 },
      { expectedUpdatedAt: "" },
      { approval: true },
      { data: sample },
    ]) {
      await f.read();
      expect(
        (await proposeRecordRemoval(f.ctx, { ...args, ...override })).ok,
      ).toBe(false);
      expect((await proposeRecordRemoval(f.ctx, args)).ok).toBe(false);
    }
    for (const flag of flags.split(",")) {
      f.e.FLAG_OVERRIDES = flags;
      await f.read();
      f.e.FLAG_OVERRIDES = flags.replace(flag, flag.replace("true", "false"));
      expect((await proposeRecordRemoval(f.ctx, args)).ok).toBe(false);
    }
    f.e.FLAG_OVERRIDES = flags;
    const a = await f.stage();
    f.e.FLAG_OVERRIDES = flags.replace("asks.system=true", "asks.system=false");
    expect((await a.get()).status).toBe(404);
    expect((await a.answer()).status).toBe(404);
    expect((await f.current())?.data).toEqual(sample);
  });
});
