import { env } from "cloudflare:workers";
import { HOSTED_AI_DEFAULT_MODEL, newId, R, SystemAskSchema } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import { callRegisteredTool } from "../src/ai/mcp-handler.js";
import { proposeRestore } from "../src/ai/restore.js";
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
import { createServer } from "../src/mcp/server.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { registerBegin, registerFinish } from "../src/services/passkeys.js";
import {
  standaloneSources,
  systemInboxItems,
} from "../src/services/system-ask-inbox.js";
import { getUser } from "../src/services/users.js";
import { api, login, NO_CHARGE } from "./helpers.js";
import { FakeAuthenticator } from "./passkey-helper.js";

const app = createApp();
const flags =
  "agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,ai.workspace_reads=true,asks.system=true";
async function fixture(hosted = false) {
  const e = {
    ...env,
    FLAG_OVERRIDES: flags,
    HOSTED: hosted ? "1" : undefined,
    TIER: hosted ? "team" : undefined,
    PLAN: "paid",
  } as Env;
  const session = await login(`restore-${newId()}@x.com`, "member");
  const user = await getUser(e, session.userId);
  if (!user) throw Error("Missing member");
  const post = async (path: string, body: unknown, method = "POST") => {
    const res = await api(app, path, session.cookie, { method, body }, e);
    if (!res.ok) throw Error(await res.text());
    return res.json() as Promise<{ id: string }>;
  };
  const title = "Private project";
  const { id } = await post(R.artifacts, {
    title,
    visibility: "private",
    format: "markdown",
    content: "Initial private text",
  });
  const publish = () =>
    post(R.versions(id), { format: "markdown", content: `Changed ${newId()}` });
  await publish();
  const current = async () =>
    (
      (await (
        await api(app, R.artifact(id), session.cookie, {}, e)
      ).json()) as { currentVersion: number }
    ).currentVersion;
  const args = { id, version: 1 };
  const ctx: HostedAiToolContext = {
    user,
    env: e,
    caller: mintRequestCaller(callerOf(user)),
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
  const stage = async () => {
    const result = await proposeRestore(ctx, args);
    expect(result).toMatchObject({
      ok: true,
      output: { status: "confirmation_required" },
    });
    expect(JSON.stringify(result)).not.toContain(title);
    const row = await e.DB.prepare(
      "select id,payload_json from ask_effects where kind='assistant_version_restore' and actor_id=? and status='pending'",
    )
      .bind(user.id)
      .first<{ id: string; payload_json: string }>();
    if (!row) throw Error("Missing private restore");
    expect(row.payload_json).not.toContain("Initial private text");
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
  };

  return { ctx, user, e, current, session, args, stage, title, post, publish };
}

describe("private restore decision (#5429)", () => {
  it.each([false, true])(
    "stages through search and shows the review only in the owner's interactive Inbox (hosted=%s)",
    async (hosted) => {
      const f = await fixture(hosted);
      const catalog = turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []);
      expect(catalog.allowed.has("restore_version")).toBe(true);
      expect(catalog.inline.has("restore_version")).toBe(false);
      const output: string[] = [];
      const calls = [
        {
          name: "search_tools",
          arguments: { query: "restore_version", source: "oa" },
        },
        {
          name: "call_tool",
          arguments: { name: "restore_version", source: "oa", args: f.args },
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
        artifactId: f.args.id,
        prompt: "Please restore version 1.",
        meter: {
          reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
          settleTurn: async () => NO_CHARGE,
          releaseTurn: async () => {},
        },
      });
      expect(turn.effects.workspaceWrites).toBe(1);
      expect(output[0]).toContain("restore_version");
      expect(output[1]).toContain("confirmation_required");
      expect(output.join("")).not.toContain(f.title);
      const inbox = (who = f.user) =>
        systemInboxItems(f.e, who, [], [], Date.now(), "details");
      const rows = await inbox();
      expect(rows).toHaveLength(1);
      const item = rows[0];
      expect(item?.systemAsk?.restoreReview?.pageId).toBe(f.args.id);
      expect(item?.artifact).toBeNull();
      expect(JSON.stringify(rows)).not.toContain("Initial private text");
      expect(await standaloneSources(f.e, f.user, Date.now())).toEqual([]);
      const other = await login(`other-${newId()}@x.com`, "member");
      const stranger = await getUser(f.e, other.userId);
      if (!stranger) throw new Error("Missing member");
      expect(await inbox(stranger)).toEqual([]);
      expect(await f.current()).toBe(2);
      for (const key of flags.split(",")) {
        f.e.FLAG_OVERRIDES = flags.replace(key, key.replace("true", "false"));
        expect(
          turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []).allowed.has(
            "restore_version",
          ),
        ).toBe(false);
        expect(await inbox()).toEqual([]);
      }
    },
  );
  it.each([false, true])(
    "requires one owner decision for the exact page and both versions (hosted=%s)",
    async (hosted) => {
      const f = await fixture(hosted);
      const other = await login(`reader-${newId()}@x.com`, "member");
      const a = await f.stage();
      expect((await proposeRestore(f.ctx, f.args)).ok).toBe(false);
      expect(f.ctx.effects.workspaceWrites).toBe(1);
      expect(await f.current()).toBe(2);
      expect((await a.get(other.cookie)).status).toBe(404);
      expect((await a.answer("approve_once", other.cookie)).status).toBe(404);
      const card = await a.read();
      expect(card.restoreReview).toMatchObject({
        pageId: f.args.id,
        title: f.title,
        currentVersion: 2,
        sourceVersion: 1,
        state: "proposal",
      });
      expect(card.restoreReview?.resultVersion).toBeUndefined();
      const [one, two] = await Promise.all([a.answer(), a.answer()]);
      expect([one.status, two.status]).toContain(200);
      expect(await a.read()).toMatchObject({
        ask: { answer: { yes: true } },
        restoreReview: { state: "completed", resultVersion: 3 },
      });
      expect((await a.answer()).ok).toBe(true);
      expect((await a.answer("cancel")).ok).toBe(false);
      expect(await f.current()).toBe(3);
      const content = await api(
        app,
        R.versionFile(f.args.id, 3, "README.md"),
        f.session.cookie,
        {},
        f.e,
      );
      expect(await content.text()).toBe("Initial private text");
    },
  );
  it("does not restore a new head or repeat a cancelled request", async () => {
    const f = await fixture();
    const a = await f.stage();
    expect((await a.answer("cancel")).ok).toBe(true);
    expect((await a.answer()).ok).toBe(false);
    expect((await a.read()).restoreReview?.state).toBe("cancelled");
    const b = await f.stage();
    await f.publish();
    expect((await b.answer()).ok).toBe(true);
    expect((await b.read()).restoreReview?.state).toBe("changed");
    expect(await f.current()).toBe(3);
  });
  it("invalidates metadata edits without storing the description and hides archived targets", async () => {
    const f = await fixture(true);
    await f.post(
      R.artifact(f.args.id),
      { description: "Private description" },
      "PATCH",
    );
    const a = await f.stage();
    const row = (await systemRows(f.e, f.user.id, [a.id])).get(a.id);
    expect(row?.payloadJson).not.toContain("Private description");
    await f.post(
      R.artifact(f.args.id),
      { description: "Updated description" },
      "PATCH",
    );
    expect((await a.answer()).ok).toBe(true);
    expect((await a.read()).restoreReview?.state).toBe("changed");
    const b = await f.stage();
    await f.post(R.artifact(f.args.id), { archived: true }, "PATCH");
    expect((await b.get()).status).toBe(404);
    expect((await b.answer()).status).toBe(404);
    expect(await f.current()).toBe(2);
  });
  it("requires a consumed server receipt even for registered calls", async () => {
    const f = await fixture();
    const a = await f.stage();
    const enabled = await runtimeFlags(f.e, f.user);
    const call = (
      agent: HostedAiToolContext["agent"] | null,
      assistantRestoreId?: string,
    ) =>
      callRegisteredTool(
        createServer({
          env: f.e,
          user: f.user,
          agent,
          flags: enabled,
          sessionEpoch: 0,
          assistantRestoreId,
        }),
        "restore_version",
        f.args,
      );
    expect(await call(f.ctx.agent)).toBeNull();
    expect(await call(f.ctx.agent, a.id)).toBeNull();
    expect(await f.current()).toBe(2);
    expect((await call(null))?.structuredContent).toMatchObject({ version: 3 });
  });
  it("hides stale requests on access loss, including shared pages and revoked sessions", async () => {
    const f = await fixture();
    const a = await f.stage();
    const other = await login(`reader-${newId()}@x.com`, "member");
    const viewer = await getUser(f.e, other.userId);
    await f.post(
      R.shares(f.args.id),
      { role: "viewer", email: viewer?.email },
      "PUT",
    );
    expect((await a.get()).status).toBe(404);
    expect((await a.answer()).status).toBe(404);
    expect(
      await systemInboxItems(f.e, f.user, [], [], Date.now(), "details"),
    ).toEqual([]);
    expect(await f.current()).toBe(2);
    const g = await fixture();
    const b = await g.stage();
    await g.e.DB.prepare(
      "update users set session_epoch=session_epoch+1 where id=?",
    )
      .bind(g.user.id)
      .run();
    expect((await b.answer()).ok).toBe(false);
  });
  it("refuses a privileged page even if the capability was added after the proposal", async () => {
    const f = await fixture(true);
    const a = await f.stage();
    for (const caps of [
      { db: true },
      { storage: true },
      { viewer: true },
      { agent: true },
      { streams: ["events"] },
      { unexpected: true },
    ]) {
      await f.e.DB.prepare("update artifacts set capabilities=? where id=?")
        .bind(JSON.stringify(caps), f.args.id)
        .run();
      expect((await a.get()).status).toBe(404);
      expect((await a.answer()).status).toBe(404);
    }
    expect(await f.current()).toBe(2);
  });
  it("bounds outstanding page checks per owner across separate turns", async () => {
    const f = await fixture();
    const ids = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const { id } = await f.post(R.artifacts, {
          title: "Private",
          visibility: "private",
          format: "markdown",
          content: "First",
        });
        await f.post(R.versions(id), { format: "markdown", content: "Next" });
        return id;
      }),
    );
    const outcomes = await Promise.all(
      ids.map((id) =>
        proposeRestore({ ...f.ctx, artifactId: id }, { id, version: 1 }),
      ),
    );
    expect(outcomes.filter((r) => r.ok)).toHaveLength(3);
    expect(
      await systemInboxItems(f.e, f.user, [], [], Date.now(), "details"),
    ).toHaveLength(3);
  });
  it("requires every flag, the current page and an earlier source", async () => {
    const f = await fixture();
    for (const flag of flags.split(",")) {
      f.e.FLAG_OVERRIDES = flags.replace(flag, flag.replace("true", "false"));
      expect((await proposeRestore(f.ctx, f.args)).ok).toBe(false);
    }
    f.e.FLAG_OVERRIDES = flags;
    for (const args of [
      { ...f.args, version: 2 },
      { ...f.args, id: newId() },
      { ...f.args, approval: true },
    ]) {
      expect((await proposeRestore(f.ctx, args)).ok).toBe(false);
    }
    expect(f.ctx.effects.workspaceWrites).toBeUndefined();
  });
  it("cannot execute an expired or disabled proposal", async () => {
    const f = await fixture();
    const a = await f.stage();
    f.e.FLAG_OVERRIDES = flags.replace(
      "ai.tool_search=true",
      "ai.tool_search=false",
    );
    expect((await a.get()).status).toBe(404);
    expect((await a.answer()).status).toBe(404);
    f.e.FLAG_OVERRIDES = flags;
    await f.e.DB.prepare("update ask_effects set expires_at=? where id=?")
      .bind(Date.now() - 1000, a.id)
      .run();
    expect((await a.read()).restoreReview?.state).toBe("expired");
    expect((await a.answer()).ok).toBe(false);
    expect(await f.current()).toBe(2);
  });
  it("never dispatches the same decision to another source or guesses the receipt after a lost response", async () => {
    const f = await fixture(true);
    await f.publish();
    const a = await f.stage();
    const row = (await systemRows(f.e, f.user.id, [a.id])).get(a.id);
    if (!row) throw Error("Missing proposal");
    const token = await reserveSystemAnswer(f.e, row, Date.now());
    if (!token) throw Error("Missing reservation");
    const finish = await beginPrivateEffect(f.e, row, token, "test");
    if (!finish) throw Error("Missing decision");
    const enabled = await runtimeFlags(f.e, f.user);
    const call = (version: number) =>
      callRegisteredTool(
        createServer({
          env: f.e,
          user: f.user,
          agent: f.ctx.agent,
          sessionEpoch: 0,
          flags: enabled,
          assistantRestoreId: row.id,
        }),
        "restore_version",
        { ...f.args, version },
      );
    expect(await call(2)).toBeNull();
    expect(await f.current()).toBe(3);
    expect((await call(1))?.structuredContent).toMatchObject({ version: 4 });
    expect(await call(1)).toBeNull();
    expect((await a.read()).restoreReview?.state).toBe("applying");
    await f.e.DB.prepare("update ask_effects set decided_at=? where id=?")
      .bind(Date.now() - 121000, a.id)
      .run();
    const review = (await a.read()).restoreReview;
    expect(review?.state).toBe("unknown");
    expect(review?.resultVersion).toBeUndefined();
    expect((await a.answer()).ok).toBe(false);
    expect(await finish("unknown")).toBe(true);
    expect(await finish("completed", 4)).toBe(false);
    expect(await f.current()).toBe(4);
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
    expect(await f.current()).toBe(2);
    expect((await prior.answer("cancel")).ok).toBe(true);
    const cancel = await f.stage();
    expect((await cancel.answer("cancel")).ok).toBe(true);
    const a = await f.stage();
    expect((await a.read()).ask.confirm).toBe("passkey");
    expect((await a.answer()).status).toBe(403);
    expect(await f.current()).toBe(2);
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
    expect((await a.read()).restoreReview?.state).toBe("completed");
    expect(await f.current()).toBe(3);
  });
});
