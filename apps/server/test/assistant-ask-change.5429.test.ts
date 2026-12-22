import { env } from "cloudflare:workers";
import { HOSTED_AI_DEFAULT_MODEL, newId, R, SystemAskSchema } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { proposeAskChange } from "../src/ai/ask-change.js";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import { executeCommentTool } from "../src/ai/mcp-comment-tools.js";
import { turnCatalog } from "../src/ai/tool-routing.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { executeHostedAiTool } from "../src/ai/tools.js";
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
import { api, login, NO_CHARGE } from "./helpers.js";

const flags =
  "agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,ai.workspace_reads=true,asks.system=true";
const app = createApp();

async function fixture(hosted = false) {
  const e = {
    ...env,
    FLAG_OVERRIDES: flags,
    HOSTED: hosted ? "1" : undefined,
    PLAN: "paid",
    TIER: hosted ? "team" : undefined,
  } as Env;
  const session = await login("ask-op-" + newId() + "@x.com", "member");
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
    content: '<div data-oa-ask="choice"></div><div data-oa-ask="other"></div>',
    format: "html",
    visibility: "private",
    comments: "signed-in",
  });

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
  const add = async (question: string) => {
    const result = await executeHostedAiTool(ctx, "add_comment", {
      id,
      body: "Private review",
      ask: {
        question,
        options: [
          { id: "a", label: "One" },
          { id: "b", label: "Two" },
        ],
        to: [{ key: "me" }],
      },
    });
    expect(result.ok, JSON.stringify(result.output)).toBe(true);
    const c = ctx.effects.postedComments.at(-1);
    if (!c) throw Error();
    return { id, threadId: c.threadId, commentId: c.commentId };
  };
  const target = await add("Which release?");
  const place = async (item = target, key = "choice") => {
    const result = await executeCommentTool(ctx, "place_ask", {
      ...item,
      key,
      homeArtifactId: id,
    });
    expect(result.ok, JSON.stringify(result.output)).toBe(true);
  };
  const current = async () =>
    (await store.commentsGet(target.threadId)).comments[0]?.ask;
  const slots = async () =>
    await (await api(app, R.askSlots(id), session.cookie, {}, e)).text();
  const stage = async (slot = false) => {
    const result = slot
      ? await proposeAskChange(ctx, "remove_ask_slot", { id, key: "choice" })
      : await proposeAskChange(ctx, "withdraw_ask", target);
    expect(result).toMatchObject({
      ok: true,
      output: { status: "confirmation_required" },
    });
    expect(JSON.stringify(result)).not.toMatch(/Which release|Launch|choice/);
    const row = await e.DB.prepare(
      "select id from ask_effects where kind='assistant_ask_change' and status='pending' and actor_id=?",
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
    session,
    ctx,
    id,
    post,
    target,
    place,
    add,
    current,
    slots,
    stage,
  };
}
describe("private Ask controls (#5429)", () => {
  it.each([false, true])(
    "withdraws only the owner-approved original and refuses a different actor (hosted=%s)",
    async (hosted) => {
      const f = await fixture(hosted);
      const a = await f.stage();
      expect(await f.current()).not.toHaveProperty("withdrawn");
      expect(await a.card()).toMatchObject({
        kind: "assistant_ask_change",
        askReview: {
          pageId: f.id,
          threadId: f.target.threadId,
          commentId: f.target.commentId,
          question: "Which release?",
          operation: { name: "withdraw_ask" },
          state: "proposal",
        },
      });
      const other = await login("other-" + newId() + "@x.com", "member");
      expect((await a.get(other.cookie)).status).toBe(404);
      expect((await a.answer("approve_once", other.cookie)).status).toBe(404);
      expect((await proposeAskChange(f.ctx, "withdraw_ask", f.target)).ok).toBe(
        false,
      );
      const responses = await Promise.all([a.answer(), a.answer()]);
      expect(responses.some((r) => r.ok)).toBe(true);
      expect((await a.card()).askReview?.state).toBe("completed");
      const saved = await f.current();
      expect(saved?.withdrawn?.at).toBeTruthy();
      expect(saved?.answer).toBeUndefined();
      expect((await a.answer()).ok).toBe(true);
      expect(await f.current()).toEqual(saved);
    },
  );
  it.each([false, true])(
    "removes one placement without touching another or withdrawing the question (hosted=%s)",
    async (hosted) => {
      const f = await fixture(hosted);
      await f.place();
      await f.place(f.target, "other");
      const a = await f.stage(true);
      expect(await a.card()).toMatchObject({
        askReview: {
          operation: { name: "remove_ask_slot", key: "choice" },
          question: "Which release?",
        },
      });
      expect(await f.slots()).toContain("choice");
      const before = await f.current();
      expect((await a.answer()).ok).toBe(true);
      expect((await a.card()).askReview?.state).toBe("completed");
      expect(await f.slots()).not.toContain("choice");
      expect(await f.slots()).toContain("other");
      expect(await f.current()).toEqual(before);
      await f.place();
      expect((await a.answer()).ok).toBe(true);
      expect(await f.slots()).toContain("choice");
    },
  );
  it("never follows a slot that was reassigned", async () => {
    const f = await fixture();
    await f.place();
    const a = await f.stage(true);
    const second = await f.add("Where next?");
    expect(
      (
        await executeCommentTool(f.ctx, "place_ask", {
          ...second,
          homeArtifactId: f.id,
          key: "choice",
        })
      ).ok,
    ).toBe(false);
    expect(await f.slots()).toContain(f.target.commentId);
    await f.post(
      R.askSlots(f.id) + "/choice",
      {
        homeArtifactId: f.id,
        threadId: second.threadId,
        commentId: second.commentId,
      },
      "PUT",
    );
    expect((await a.answer()).ok).toBe(true);
    expect((await a.card()).askReview?.state).toBe("changed");
    expect(await f.slots()).toContain(second.commentId);
    expect((await f.current())?.withdrawn).toBeUndefined();
  });
  it("refuses replacement, wrong target, cancellation, stale versions and disabled features", async () => {
    const f = await fixture();
    const propose = (extra: object = {}) =>
      proposeAskChange(f.ctx, "withdraw_ask", { ...f.target, ...extra });
    expect(
      (
        await propose({
          replacedBy: {
            artifactId: f.id,
            threadId: newId(),
            commentId: newId(),
          },
        })
      ).ok,
    ).toBe(false);
    expect((await propose({ id: newId() })).ok).toBe(false);
    expect((await propose({ verbose: true })).ok).toBe(false);
    expect(
      (
        await proposeAskChange(
          { ...f.ctx, agent: { ...f.ctx.agent, hosted: undefined } },
          "withdraw_ask",
          f.target,
        )
      ).ok,
    ).toBe(false);
    for (const key of flags.split(",")) {
      f.e.FLAG_OVERRIDES = flags.replace(key, key.replace("true", "false"));
      expect((await propose()).ok, key).toBe(false);
    }
    f.e.FLAG_OVERRIDES = flags;
    const a = await f.stage();
    expect((await a.answer("cancel")).ok).toBe(true);
    expect((await f.current())?.withdrawn).toBeUndefined();
    const b = await f.stage();
    await f.e.DB.prepare("update artifacts set current_version=2 where id=?")
      .bind(f.id)
      .run();
    expect((await b.answer()).ok).toBe(true);
    expect((await b.card()).askReview?.state).toBe("changed");
    expect((await f.current())?.withdrawn).toBeUndefined();
  });
  it("hides the entire proposal when the page is shared", async () => {
    const f = await fixture(true);
    const a = await f.stage();
    const other = await login("viewer-" + newId() + "@x.com", "member");
    const viewer = await mintHostedAiJobCaller(f.e, other.userId);
    await f.post(
      R.shares(f.id),
      { role: "viewer", email: viewer?.user.email },
      "PUT",
    );
    expect((await a.get()).status).toBe(404);
    expect((await a.answer()).status).toBe(404);
    expect((await f.current())?.withdrawn).toBeUndefined();
  });
});

describe("ask control routing (#5429)", () => {
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const)(
    "stages through search and shows the review only in the owner's interactive Inbox (hosted=%s, slot=%s)",
    async (hosted, slot) => {
      const f = await fixture(hosted);
      const name = slot ? "remove_ask_slot" : "withdraw_ask";
      if (slot) await f.place();
      const catalog = turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []);
      expect(catalog.allowed.has(name)).toBe(true);
      expect(catalog.inline.has(name)).toBe(false);
      const output: string[] = [];
      const calls = [
        { name: "search_tools", arguments: { query: name, source: "oa" } },
        {
          name: "call_tool",
          arguments: {
            name,
            source: "oa",
            args: slot ? { id: f.id, key: "choice" } : f.target,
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
        prompt: "Please request review of this change.",
        meter: {
          reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
          settleTurn: async () => NO_CHARGE,
          releaseTurn: async () => {},
        },
      });
      expect(turn.effects.workspaceWrites).toBe(1);
      expect(output[0]).toContain(name);
      expect(output[1]).toContain("confirmation_required");
      expect(output[1]).not.toMatch(/Which release|choice|Launch/);
      const inbox = (who = f.user) =>
        systemInboxItems(f.e, who, [], [], Date.now(), "details");
      const rows = await inbox();
      expect(rows).toHaveLength(1);
      const item = rows[0];
      expect(item?.systemAsk?.askReview?.pageId).toBe(f.id);
      expect(item?.artifact).toBeNull();
      expect(item?.systemAsk?.askReview?.question).toBe("Which release?");
      expect(await standaloneSources(f.e, f.user, Date.now())).toEqual([]);
      const other = await login(`other-${newId()}@x.com`, "member");
      const stranger = await getUser(f.e, other.userId);
      if (!stranger) throw new Error("Missing member");
      expect(await inbox(stranger)).toEqual([]);
      expect((await f.current())?.question).toBe("Which release?");
      for (const key of flags.split(",")) {
        f.e.FLAG_OVERRIDES = flags.replace(key, key.replace("true", "false"));
        expect(
          turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []).allowed.has(
            name,
          ),
        ).toBe(false);
        expect(await inbox()).toEqual([]);
      }
    },
  );
});
