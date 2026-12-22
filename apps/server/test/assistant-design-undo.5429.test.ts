import { env } from "cloudflare:workers";
import {
  designElementField,
  HOSTED_AI_DEFAULT_MODEL,
  newId,
  R,
  SystemAskSchema,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { previewLabelUndo } from "../src/ai/design-undo.js";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import { callRegisteredTool } from "../src/ai/mcp-handler.js";
import { proposeDesignUndo } from "../src/ai/restore.js";
import { turnCatalog } from "../src/ai/tool-routing.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { createApp } from "../src/app.js";
import { privateRevisionTarget } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { runtimeFlags } from "../src/flags/index.js";
import { createServer } from "../src/mcp/server.js";
import {
  authorizePage,
  mintHostedAiJobCaller,
} from "../src/page-reads/index.js";
import {
  commitDesign,
  createDesign,
  inspectDesign,
} from "../src/services/design.js";
import { registerBegin, registerFinish } from "../src/services/passkeys.js";
import {
  standaloneSources,
  systemInboxItems,
} from "../src/services/system-ask-inbox.js";
import { getUser } from "../src/services/users.js";
import { api, login, NO_CHARGE } from "./helpers.js";
import { FakeAuthenticator } from "./passkey-helper.js";

const flags =
  "agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,ai.workspace_reads=true,asks.system=true,design.enabled=true";
async function fixture(
  hosted = false,
  reuse?: Awaited<ReturnType<typeof login>>,
) {
  const e = {
    ...env,
    FLAG_OVERRIDES: flags,
    HOSTED: hosted ? "1" : undefined,
    TIER: hosted ? "team" : undefined,
    PLAN: "paid",
  } as Env;
  const session = reuse ?? (await login(`undo-${newId()}@x.com`, "member"));
  const actor = await mintHostedAiJobCaller(e, session.userId);
  if (!actor) throw Error("Missing actor");
  const { user, caller } = actor;
  const agent = hostedAiAgentAttr();
  const boardId = crypto.randomUUID();
  const ids = ["Pay now", "Delivery", "Summary"].map(() => crypto.randomUUID());
  const { id } = await createDesign(
    e,
    caller,
    {
      title: "Checkout",
      requestId: crypto.randomUUID(),
      pages: [
        {
          id: crypto.randomUUID(),
          name: "Payment",
          boards: [
            {
              id: boardId,
              name: "Confirmation",
              device: "mobile",
              elements: ids.map((id, i) => ({
                id,
                kind: "button" as const,
                label: ["Pay now", "Delivery", "Summary"][i] as string,
              })),
            },
          ],
        },
      ],
    },
    agent,
  );
  const read = () => inspectDesign(e, caller, id);
  const apply = async (values: string[], start = 0) => {
    const head = await read();
    const changes = values.map((value, i) => {
      const layer = ids[start + i] as string;
      return {
        field: designElementField(layer),
        value,
        revision: head.native?.elements[layer]?.revision ?? null,
      };
    });
    return commitDesign(
      e,
      caller,
      id,
      { requestId: crypto.randomUUID(), baseVersion: head.version, changes },
      agent,
    );
  };
  const input = { id, requestId: crypto.randomUUID(), version: 2 };
  const preview = () => previewLabelUndo(e, caller, input);
  const ctx: HostedAiToolContext = {
    user,
    env: e,
    caller,
    agent,
    artifactId: id,
    images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
    effects: {
      postedComments: [],
      published: [],
      editedDocs: [],
      savedMemories: 0,
    },
  };
  async function stage() {
    const outcome = await proposeDesignUndo(ctx, input);
    expect(outcome).toMatchObject({
      ok: true,
      output: { status: "confirmation_required" },
    });
    expect(JSON.stringify(outcome)).not.toMatch(
      /Pay now|Place order|Checkout|Confirmation/,
    );
    const row = await e.DB.prepare(
      "select id from ask_effects where kind='assistant_design_undo' and status='pending' and actor_id=?",
    )
      .bind(user.id)
      .first<{ id: string }>();
    if (!row) throw Error("No undo proposal");
    const app = createApp();
    const get = (cookie = session.cookie) =>
      api(app, R.systemAsk(row.id), cookie, {}, e);
    const answer = (
      optionId = "approve_once",
      cookie = session.cookie,
      assertion?: unknown,
    ) =>
      api(
        app,
        R.systemAskAnswer(row.id),
        cookie,
        { method: "POST", body: { optionId, assertion } },
        e,
      );
    const card = async () => SystemAskSchema.parse(await (await get()).json());
    return { get, answer, card, id: row.id };
  }
  return {
    e,
    user,
    caller,
    agent,
    boardId,
    ids,
    id,
    read,
    apply,
    preview,
    ctx,
    stage,
    input,
    session,
  };
}
describe("private Design undo preview (#5429)", () => {
  it.each([false, true])(
    "derives every label from the stored inverse and latest head without writing (hosted=%s)",
    async (hosted) => {
      const f = await fixture(hosted);
      await f.apply(["Place order", "Shipping"]);
      await f.apply(["Totals"], 2);
      const preview = await f.preview();
      // The service orders receipts by field ID, independent of layer order.
      expect(preview.fields).toHaveLength(2);
      expect({
        ...preview,
        fields: f.ids
          .slice(0, 2)
          .map((id) => preview.fields.find((layer) => layer.layerId === id)),
      }).toMatchObject({
        currentVersion: 3,
        changeVersion: 2,
        fields: [
          {
            boardId: f.boardId,
            boardName: "Confirmation",
            layerId: f.ids[0],
            kind: "button",
            before: "Pay now",
            after: "Place order",
          },
          {
            boardId: f.boardId,
            layerId: f.ids[1],
            before: "Delivery",
            after: "Shipping",
          },
        ],
      });
      expect((await f.read()).version).toBe(3);
      const flags = await runtimeFlags(f.e, f.user);
      const call = (hostedAgent: boolean) =>
        callRegisteredTool(
          createServer({
            env: f.e,
            user: f.user,
            agent: hostedAgent ? f.agent : null,
            sessionEpoch: 0,
            flags,
          }),
          "design_undo",
          f.input,
        );
      expect(await call(true)).toBeNull();
      expect((await f.read()).version).toBe(3);
      expect((await call(false))?.structuredContent).toMatchObject({
        version: 4,
      });
      const after = await f.read();
      expect(f.ids.map((id) => after.native?.elements[id]?.value)).toEqual([
        "Pay now",
        "Delivery",
        "Totals",
      ]);
      await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
    },
  );
  it("refuses a stale revision even after its text changes back", async () => {
    const f = await fixture();
    await f.apply(["Place order", "Shipping"]);
    await f.apply(["Next week"], 1);
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
    await f.apply(["Shipping"], 1);
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
    expect((await f.read()).version).toBe(4);
  });
  it("rejects a mixed style and label change as a whole", async () => {
    const f = await fixture();
    const current = await f.read();
    const id = f.ids[0] as string;
    await commitDesign(
      f.e,
      f.caller,
      f.id,
      {
        baseVersion: 1,
        requestId: crypto.randomUUID(),
        changes: [
          {
            field: designElementField(id),
            revision: current.native?.elements[id]?.revision ?? null,
            value: "Changed",
          },
          {
            field: `appearance.${id}`,
            revision: null,
            value: { fontSize: 18 },
          },
        ],
      },
      f.agent,
    );
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
  });
  it("rejects model-supplied reversals, unreviewable values and missing receipts", async () => {
    const f = await fixture();
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
    await f.apply(["Click https://example.com"]);
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
    const raw = { ...f.input, fields: [] };
    await expect(previewLabelUndo(f.e, f.caller, raw)).rejects.toMatchObject({
      code: "not_found",
    });
  });
  it("does not undo a change across a whole-board restore", async () => {
    const f = await fixture();
    await f.apply(["Place order"]);
    await f.apply(["Shipping"], 1);
    const flags = await runtimeFlags(f.e, f.user);
    const result = await callRegisteredTool(
      createServer({
        env: f.e,
        user: f.user,
        agent: null,
        sessionEpoch: 0,
        flags,
      }),
      "restore_version",
      { id: f.id, version: 2 },
    );
    expect(result?.structuredContent).toMatchObject({ version: 4 });
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
  });
  it("refuses even a current editor's own native receipt on another owner's page", async () => {
    const f = await fixture();
    const other = await login(`editor-${newId()}@x.com`, "member");
    const editor = await mintHostedAiJobCaller(f.e, other.userId);
    if (!editor) throw Error("Missing editor");
    expect(
      (
        await api(
          createApp(),
          R.shares(f.id),
          f.session.cookie,
          { method: "PUT", body: { email: editor.user.email, role: "editor" } },
          f.e,
        )
      ).status,
    ).toBe(200);
    const head = await f.read();
    const id = f.ids[0] as string;
    await commitDesign(
      f.e,
      editor.caller,
      f.id,
      {
        baseVersion: 1,
        requestId: crypto.randomUUID(),
        changes: [
          {
            field: designElementField(id),
            revision: head.native?.elements[id]?.revision ?? null,
            value: "Changed",
          },
        ],
      },
      f.agent,
    );
    await expect(
      previewLabelUndo(f.e, editor.caller, f.input),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
    expect((await f.read()).version).toBe(2);
  });
  it("fails closed on every private target condition before returning labels", async () => {
    const f = await fixture();
    await f.apply(["Pay later"]);
    const proof = await authorizePage(f.e, f.caller, f.id, "publish");
    expect(privateRevisionTarget(f.user, proof, true)).toBe(true);
    for (const patch of [
      { folderId: newId() },
      { spaceId: newId() },
      { ownerId: newId() },
      { capabilities: "invalid" },
      { archived: 1 },
      { attachmentOnly: 1 },
    ])
      expect(
        privateRevisionTarget(
          f.user,
          { ...proof, artifact: { ...proof.artifact, ...patch } },
          true,
        ),
      ).toBe(false);
    for (const [field, next, initial] of [
      ["visibility", "team", "private"],
      ["archived", 1, 0],
      ["attachment_only", 1, 0],
      ...[
        ...["db", "viewer", "agent", "storage"].map((name) =>
          JSON.stringify({ [name]: true }),
        ),
        JSON.stringify({ streams: ["events"] }),
        '{"other":true}',
      ].map((v) => ["capabilities", v, "{}"] as const),
    ] as const) {
      await f.e.DB.prepare(`update artifacts set ${field}=? where id=?`)
        .bind(next, f.id)
        .run();
      await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
      await f.e.DB.prepare(`update artifacts set ${field}=? where id=?`)
        .bind(initial, f.id)
        .run();
    }
    const other = await login(`share-${newId()}@x.com`, "member");
    const viewer = await mintHostedAiJobCaller(f.e, other.userId);
    expect(
      (
        await api(
          createApp(),
          R.shares(f.id),
          f.session.cookie,
          {
            method: "PUT",
            body: { email: viewer?.user.email, role: "viewer" },
          },
          f.e,
        )
      ).status,
    ).toBe(200);
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
  });
  it("normalizes malformed and oversized inverse receipts without echoing input", async () => {
    const f = await fixture();
    await f.apply(["Pay later"]);
    const column = await f.e.DB.prepare(
      "select inverse from design_requests where artifact_id=? and version=2",
    )
      .bind(f.id)
      .first<string>("inverse");
    const records = JSON.parse(column ?? "[]");
    for (const value of [
      "{",
      JSON.stringify({ schemaVersion: 1, changes: records, guards: [] }),
      JSON.stringify(Array(9).fill(records[0])),
      JSON.stringify([{ ...records[0], value: null }]),
    ]) {
      await f.e.DB.prepare(
        "update design_requests set inverse=? where artifact_id=? and version=2",
      )
        .bind(value, f.id)
        .run();
      await expect(f.preview()).rejects.toMatchObject({
        code: "not_found",
        message: "Authoring unavailable.",
      });
    }
  });
  it("requires live Design authorization", async () => {
    const f = await fixture(true);
    await f.apply(["Place order"]);
    const other = await login(`undo-other-${newId()}@x.com`, "member");
    const actor = await mintHostedAiJobCaller(f.e, other.userId);
    if (!actor) throw Error("Missing actor");
    await expect(
      previewLabelUndo(f.e, actor.caller, f.input),
    ).rejects.toMatchObject({ code: "not_found" });
    f.e.FLAG_OVERRIDES = flags.replace(
      "design.enabled=true",
      "design.enabled=false",
    );
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
  });
});
describe("one-use Design undo decision (#5429)", () => {
  it("limits simultaneous pending revisions for an owner across distinct pages", async () => {
    const f = await fixture();
    await f.apply(["Pay later"]);
    const first = await f.stage();
    const others = await Promise.all(
      [1, 2, 3].map(async () => {
        const page = await fixture(false, f.session);
        await page.apply(["Review"]);
        return page;
      }),
    );
    const outcomes = await Promise.all(
      others.map((page) => proposeDesignUndo(page.ctx, page.input)),
    );
    expect(outcomes.filter((r) => r.ok)).toHaveLength(2);
    const denied = others.find((_, i) => !outcomes[i]?.ok);
    if (!denied) throw Error("Expected a limit");
    expect((await first.answer("cancel")).ok).toBe(true);
    expect((await proposeDesignUndo(denied.ctx, denied.input)).ok).toBe(true);
  });
  it("records changed when only metadata changes immediately before version allocation", async () => {
    const f = await fixture();
    await f.apply(["Do this"]);
    const a = await f.stage();
    let allocating = false,
      raced = false;
    f.e.DB = new Proxy(f.e.DB, {
      get(db, k) {
        if (k === "prepare")
          return (sql: string) => {
            if (sql.includes("current_version = current_version + 1"))
              allocating = true;
            return db.prepare(sql);
          };
        if (k === "batch")
          return async (stmts: D1PreparedStatement[]) => {
            if (allocating && !raced) {
              raced = true;
              await db
                .prepare("update artifacts set title='Renamed' where id=?")
                .bind(f.id)
                .run();
            }
            return db.batch(stmts);
          };
        const v = Reflect.get(db, k, db);
        return typeof v === "function" ? v.bind(db) : v;
      },
    });
    expect((await a.answer()).ok).toBe(true);
    expect(raced).toBe(true);
    expect((await a.card()).undoReview?.state).toBe("changed");
    expect((await f.read()).version).toBe(2);
  });
  it.each([false, true])(
    "stages through search and shows the review only in the owner's interactive Inbox (hosted=%s)",
    async (hosted) => {
      const f = await fixture(hosted);
      await f.apply(["Place order"]);
      const catalog = turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []);
      expect(catalog.allowed.has("design_undo")).toBe(true);
      expect(catalog.inline.has("design_undo")).toBe(false);
      const output: string[] = [];
      const calls = [
        {
          name: "search_tools",
          arguments: { query: "design_undo", source: "oa" },
        },
        {
          name: "call_tool",
          arguments: { name: "design_undo", source: "oa", args: f.input },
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
        artifactId: f.input.id,
        prompt: "Please undo the change in version two.",
        meter: {
          reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
          settleTurn: async () => NO_CHARGE,
          releaseTurn: async () => {},
        },
      });
      expect(turn.effects.workspaceWrites).toBe(1);
      expect(output[0]).toContain("design_undo");
      expect(output[1]).toContain("confirmation_required");
      expect(output.join("")).not.toMatch(/Place order|Pay now|Confirmation/);
      const first = JSON.parse(
        (output[0] ?? "").slice(
          "<untrusted_content>".length,
          -"</untrusted_content>".length,
        ),
      ).tools[0];
      expect(first).toMatchObject({
        name: "design_undo",
        inputSchema: {
          properties: { version: { minimum: 2, maximum: 999999999 } },
        },
      });
      expect(JSON.stringify(first.inputSchema)).not.toMatch(
        /exclusiveMinimum|\$schema/,
      );
      const inbox = (who = f.user) =>
        systemInboxItems(f.e, who, [], [], Date.now(), "details");
      const rows = await inbox();
      expect(rows).toHaveLength(1);
      const item = rows[0];
      expect(item?.systemAsk?.undoReview?.pageId).toBe(f.input.id);
      expect(item?.artifact).toBeNull();
      expect(item?.systemAsk?.undoReview?.fields[0]?.after).toBe("Place order");
      expect(await standaloneSources(f.e, f.user, Date.now())).toEqual([]);
      const other = await login(`other-${newId()}@x.com`, "member");
      const stranger = await getUser(f.e, other.userId);
      if (!stranger) throw new Error("Missing member");
      expect(await inbox(stranger)).toEqual([]);
      expect((await f.read()).version).toBe(2);
      for (const key of flags.split(",")) {
        f.e.FLAG_OVERRIDES = flags.replace(key, key.replace("true", "false"));
        expect(
          turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []).allowed.has(
            "design_undo",
          ),
        ).toBe(false);
        expect(await inbox()).toEqual([]);
      }
    },
  );

  it.each([false, true])(
    "reverses all reviewed fields once and retains later unrelated edits (hosted=%s)",
    async (hosted) => {
      const f = await fixture(hosted);
      await f.apply(["Place order", "Shipping"]);
      await f.apply(["Total"], 2);
      const a = await f.stage();
      expect((await proposeDesignUndo(f.ctx, f.input)).ok).toBe(false);
      expect(f.ctx.effects.workspaceWrites).toBe(1);
      expect((await f.read()).version).toBe(3);
      const card = await a.card();
      expect(card).toMatchObject({
        kind: "assistant_design_undo",
        ask: { question: "Undo 2 label changes from v2?" },
        undoReview: {
          state: "proposal",
          pageId: f.id,
          currentVersion: 3,
          changeVersion: 2,
        },
      });
      expect(card.undoReview?.fields).toHaveLength(2);
      expect(card.undoReview?.fields).toContainEqual({
        boardName: "Confirmation",
        boardId: f.boardId,
        layerId: f.ids[0],
        kind: "button",
        before: "Pay now",
        after: "Place order",
      });
      expect(JSON.stringify(card)).not.toContain(f.input.requestId);
      const other = await login(`reader-${newId()}@x.com`, "member");
      expect((await a.get(other.cookie)).status).toBe(404);
      expect((await a.answer("approve_once", other.cookie)).status).toBe(404);
      const responses = await Promise.all([a.answer(), a.answer()]);
      expect(responses.some((r) => r.ok)).toBe(true);
      expect((await a.card()).undoReview).toMatchObject({
        state: "completed",
        resultVersion: 4,
      });
      expect((await a.answer()).ok).toBe(true);
      const after = await f.read();
      expect(after.version).toBe(4);
      expect(f.ids.map((id) => after.native?.elements[id]?.value)).toEqual([
        "Pay now",
        "Delivery",
        "Total",
      ]);
    },
  );
  it("rejects a pending decision in direct calls and cannot reuse a cancel", async () => {
    const f = await fixture();
    await f.apply(["Place order"]);
    const a = await f.stage();
    const config = {
      env: f.e,
      user: f.user,
      agent: f.agent,
      flags: await runtimeFlags(f.e, f.user),
      sessionEpoch: 0,
      assistantUndoId: a.id,
    };
    expect(
      await callRegisteredTool(createServer(config), "design_undo", f.input),
    ).toBeNull();
    expect((await a.answer("cancel")).ok).toBe(true);
    expect((await a.card()).undoReview?.state).toBe("cancelled");
    expect((await a.answer()).ok).toBe(false);
    expect(
      await callRegisteredTool(createServer(config), "design_undo", f.input),
    ).toBeNull();
    expect((await f.read()).version).toBe(2);
  });
  it.each([0, 2])(
    "refuses a changed head before publishing even on disjoint edit %s",
    async (index) => {
      const f = await fixture(true);
      await f.apply(["Place order", "Shipping"]);
      const a = await f.stage();
      await f.apply(["Other"], index);
      expect((await a.answer()).ok).toBe(true);
      expect((await a.card()).undoReview?.state).toBe("changed");
      expect((await f.read()).version).toBe(3);
    },
  );
  it("requires a passkey when policy applies and binds the challenge to one action", async () => {
    const f = await fixture();
    await f.apply(["Pay later"]);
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
    expect((await f.read()).version).toBe(2);
    expect((await prior.answer("cancel")).ok).toBe(true);
    const cancel = await f.stage();
    expect((await cancel.answer("cancel")).ok).toBe(true);
    const a = await f.stage();
    expect((await a.card()).ask.confirm).toBe("passkey");
    expect((await a.answer()).status).toBe(403);
    expect((await f.read()).version).toBe(2);
    const ch = await api(
      createApp(),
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
    expect((await a.card()).undoReview?.state).toBe("completed");
    expect((await f.read()).version).toBe(3);
  });
  it.each(["session", "capabilities", "deadline"])(
    "cannot approve after a change to the %s",
    async (change) => {
      const f = await fixture();
      await f.apply(["Pay later"]);
      const a = await f.stage();
      if (change === "session")
        await f.e.DB.prepare(
          "update users set session_epoch=session_epoch+1 where id=?",
        )
          .bind(f.user.id)
          .run();
      if (change === "capabilities")
        await f.e.DB.prepare("update artifacts set capabilities=? where id=?")
          .bind(JSON.stringify({ agent: true }), f.id)
          .run();
      if (change === "deadline")
        await f.e.DB.prepare("update ask_effects set expires_at=? where id=?")
          .bind(Date.now() - 1000, a.id)
          .run();
      expect((await a.answer()).ok).toBe(false);
      expect((await f.read()).version).toBe(2);
    },
  );
  it("requires the current unshared page, all flags and live membership", async () => {
    const f = await fixture(true);
    await f.apply(["Place order"]);
    expect(
      (await proposeDesignUndo({ ...f.ctx, artifactId: newId() }, f.input)).ok,
    ).toBe(false);
    for (const flag of flags.split(",")) {
      f.e.FLAG_OVERRIDES = flags.replace(flag, flag.replace("true", "false"));
      expect((await proposeDesignUndo(f.ctx, f.input)).ok).toBe(false);
    }
    f.e.FLAG_OVERRIDES = flags;
    const a = await f.stage();
    f.e.FLAG_OVERRIDES = flags.replace(
      "design.enabled=true",
      "design.enabled=false",
    );
    expect((await a.answer()).status).toBe(404);
    f.e.FLAG_OVERRIDES = flags;
    const other = await login(`share-${newId()}@x.com`, "member");
    const viewer = await mintHostedAiJobCaller(f.e, other.userId);
    expect(
      (
        await api(
          createApp(),
          R.shares(f.id),
          f.session.cookie,
          {
            method: "PUT",
            body: { email: viewer?.user.email, role: "viewer" },
          },
          f.e,
        )
      ).ok,
    ).toBe(true);
    expect((await a.get()).status).toBe(404);
    expect((await a.answer()).status).toBe(404);
    expect((await f.read()).version).toBe(2);
  });
});
