import { env } from "cloudflare:workers";
import { HOSTED_AI_DEFAULT_MODEL, newId, R, SystemAskSchema } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { proposeAttachment } from "../src/ai/attachment.js";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import { callRegisteredTool } from "../src/ai/mcp-handler.js";
import { turnCatalog } from "../src/ai/tool-routing.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { runtimeFlags } from "../src/flags/index.js";
import { createServer } from "../src/mcp/server.js";
import {
  applyReviewedAttachment,
  authorizePage,
  mintHostedAiJobCaller,
  reviewedAttachment,
} from "../src/page-reads/index.js";
import {
  standaloneSources,
  systemInboxItems,
} from "../src/services/system-ask-inbox.js";
import { getUser } from "../src/services/users.js";
import { api, login, NO_CHARGE } from "./helpers.js";

const app = createApp();
async function pair(hosted = false) {
  const e = {
    ...env,
    FLAG_OVERRIDES:
      "ai.workspace_reads=true,agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,asks.system=true",
    HOSTED: hosted ? "1" : undefined,
    TIER: hosted ? "team" : undefined,
  } as Env;
  const session = await login(newId() + "@x.com", "member");
  const actor = await mintHostedAiJobCaller(e, session.userId);
  if (!actor) throw Error();
  const { user, caller, sessionEpoch } = actor;
  const post = async (title: string) => {
    const r = await api(
      app,
      R.artifacts,
      session.cookie,
      {
        method: "POST",
        body: {
          title,
          format: "markdown",
          content: "# Notes",
          visibility: "private",
        },
      },
      e,
    );
    expect(r.status).toBe(201);
    return (await r.json<{ id: string }>()).id;
  };
  const pid = await post("Project");
  const cid = await post("Notes");
  const parent = await authorizePage(e, caller, pid, "publish");
  const child = await authorizePage(e, caller, cid, "view");
  const read = () => reviewedAttachment(e, parent, child);
  const authorize = async (after: { label: string | null } | null) => {
    const id = newId();
    const target = { ...(await read()), after };
    const json = JSON.stringify({
      source: "attachment",
      pageId: pid,
      target,
      epoch: sessionEpoch,
    });
    const now = Date.now();
    await e.DB.prepare(`insert into ask_effects(id,ask_ref,kind,actor_id,target_artifact_id,confirm_option_id,cancel_option_id,payload_json,status,result_json,expires_at,created_at,decided_at)
   values(?,?,'assistant_attachment',?,?,'approve_once','cancel',?,'committed',?,?,?,?)`)
      .bind(
        id,
        "system:" + id,
        user.id,
        pid,
        json,
        JSON.stringify({
          optionId: "approve_once",
          result: { state: "applying" },
        }),
        now + 900000,
        now - 2000,
        now - 1000,
      )
      .run();
    return {
      id,
      json,
      apply: () => applyReviewedAttachment(e, parent, child, id, json),
    };
  };
  return {
    e,
    user,
    parent,
    child,
    pid,
    cid,
    caller,
    read,
    authorize,
    session,
    sessionEpoch,
  };
}
it.each([false, true])(
  "links once, relabels, clears and detaches without changing either page (hosted=%s)",
  async (hosted) => {
    const f = await pair(hosted);
    expect((await f.read())?.before).toBeNull();
    const first = await f.authorize({ label: null });
    const linked = await Promise.all([first.apply(), first.apply()]);
    expect(linked.sort()).toEqual([false, true]);
    const before = (await f.read())?.before;
    expect(before?.label).toBeNull();
    expect(await (await f.authorize({ label: "No label" })).apply()).toBe(true);
    expect((await f.read())?.before).toEqual({ ...before, label: "No label" });
    expect(await (await f.authorize({ label: null })).apply()).toBe(true);
    expect((await f.read())?.before).toEqual(before);
    expect(await (await f.authorize(null)).apply()).toBe(true);
    expect((await f.read())?.before).toBeNull();
    for (const id of [f.pid, f.cid])
      expect(
        (await authorizePage(f.e, f.caller, id, "view")).artifact
          .currentVersion,
      ).toBe(1);
  },
);
it.each(["replace", "relabel", "insert"])(
  "preserves a concurrent %s",
  async (change) => {
    const f = await pair();
    if (change !== "insert")
      expect(await (await f.authorize({ label: "Before" })).apply()).toBe(true);
    const stale = await f.authorize(
      change === "insert" ? { label: "New" } : null,
    );
    if (change === "replace")
      expect(await (await f.authorize(null)).apply()).toBe(true);
    const label = change === "replace" ? "Before" : "Another";
    expect(await (await f.authorize({ label })).apply()).toBe(true);
    expect(await stale.apply()).toBe(false);
    expect((await f.read())?.before?.label).toBe(label);
  },
);
it.each([
  "parent",
  "child",
  "archive",
  "version",
  "session",
  "restricted",
  "expiry",
  "cancel",
  "settled",
  "other page",
  "attachment only",
])("refuses a stale %s at the write", async (change) => {
  const f = await pair();
  const a = await f.authorize({ label: "Link" });
  const update = (sql: string, id: string) =>
    f.e.DB.prepare(sql).bind(id).run();
  switch (change) {
    case "parent":
    case "child":
      await update(
        "update artifacts set visibility='public' where id=?",
        change === "parent" ? f.pid : f.cid,
      );
      break;
    case "archive":
      await update("update artifacts set archived=1 where id=?", f.pid);
      break;
    case "version":
      await update("update artifacts set current_version=2 where id=?", f.cid);
      break;
    case "session":
      await update(
        "update users set session_epoch=session_epoch+1 where id=?",
        f.user.id,
      );
      break;
    case "restricted":
      await update(
        "update users set restricted_manual=1 where id=?",
        f.user.id,
      );
      break;
    case "expiry":
      await update("update ask_effects set expires_at=1 where id=?", a.id);
      break;
    case "cancel":
      await update(
        "update ask_effects set status='cancelled' where id=?",
        a.id,
      );
      break;
    case "settled":
      await update("update ask_effects set result_json='{}' where id=?", a.id);
      break;
    case "other page":
      await f.e.DB.prepare(
        "update ask_effects set target_artifact_id=? where id=?",
      )
        .bind(f.cid, a.id)
        .run();
      break;
    case "attachment only":
      await update("update artifacts set attachment_only=1 where id=?", f.cid);
      break;
  }
  expect(await a.apply()).toBe(false);
  expect(
    await f.e.DB.prepare(
      "select id from artifact_attachments where parent_artifact_id=?",
    )
      .bind(f.pid)
      .first(),
  ).toBeNull();
});
it("refuses hosted tools without a bound approval", async () => {
  const f = await pair();
  const server = createServer({
    env: f.e,
    user: f.user,
    sessionEpoch: f.sessionEpoch,
    agent: hostedAiAgentAttr(),
    flags: await runtimeFlags(f.e, f.user),
  });
  for (const name of ["attach_artifact", "detach_artifact"]) {
    const codes: string[] = [];
    await callRegisteredTool(
      server,
      name,
      { parentId: f.pid, artifactId: f.cid },
      (code) => codes.push(code),
    );
    expect(codes).toEqual(["not_found"]);
  }
});

async function fixture(hosted = false) {
  const f = await pair(hosted);
  const { e, user, caller, pid, cid, session } = f;
  const ctx: HostedAiToolContext = {
    user,
    env: e,
    caller,
    agent: hostedAiAgentAttr(),
    artifactId: pid,
    images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
    effects: {
      postedComments: [],
      published: [],
      editedDocs: [],
      savedMemories: 0,
    },
  };
  const propose = (
    op: "attach_artifact" | "detach_artifact",
    extra: object = {},
  ) => proposeAttachment(ctx, op, { parentId: pid, artifactId: cid, ...extra });
  const stage = async (label?: string | null, detach = false) => {
    const result = await propose(
      detach ? "detach_artifact" : "attach_artifact",
      label === undefined ? {} : { label },
    );
    expect(result).toMatchObject({
      ok: true,
      output: { status: "confirmation_required" },
    });
    expect(JSON.stringify(result)).not.toMatch(/Notes|Project|original label/);
    const id = await e.DB.prepare(
      "select id from ask_effects where kind='assistant_attachment' and actor_id=? and status='pending'",
    )
      .bind(user.id)
      .first<string>("id");
    if (!id) throw Error();
    const get = (cookie = session.cookie) =>
      api(app, R.systemAsk(id), cookie, {}, e);
    const card = async () => SystemAskSchema.parse(await (await get()).json());
    const answer = (optionId = "approve_once", cookie = session.cookie) =>
      api(
        app,
        R.systemAskAnswer(id),
        cookie,
        { method: "POST", body: { optionId } },
        e,
      );
    return { answer, get, card };
  };
  return { ...f, ctx, propose, stage };
}
it.each([false, true])(
  "applies one exact attachment per owner decision (hosted=%s)",
  async (hosted) => {
    const f = await fixture(hosted);
    const a = await f.stage();
    expect(f.ctx.effects.workspaceWrites).toBe(1);
    expect((await f.read())?.before).toBeNull();
    expect(await a.card()).toMatchObject({
      kind: "assistant_attachment",
      attachmentReview: {
        parent: { title: "Project", id: f.pid, version: 1 },
        child: { title: "Notes", id: f.cid, version: 1 },
        state: "proposal",
        before: null,
        after: { label: null },
      },
    });
    expect(await standaloneSources(f.e, f.user, Date.now())).toEqual([]);
    const other = await login(newId() + "@x.com", "member");
    expect((await a.get(other.cookie)).status).toBe(404);
    expect((await a.answer("approve_once", other.cookie)).status).toBe(404);
    expect((await f.propose("attach_artifact", { label: "again" })).ok).toBe(
      false,
    );
    const outcomes = await Promise.all([a.answer(), a.answer()]);
    expect(outcomes.some((r) => r.ok)).toBe(true);
    expect((await a.card()).attachmentReview?.state).toBe("completed");
    const before = (await f.read())?.before;
    expect(before?.label).toBeNull();
    const b = await f.stage("No label");
    expect((await b.card()).attachmentReview).toMatchObject({
      before: { label: null },
      after: { label: "No label" },
    });
    expect((await b.answer()).ok).toBe(true);
    expect((await f.read())?.before).toEqual({ ...before, label: "No label" });
    expect((await f.propose("attach_artifact")).ok).toBe(false);
    expect((await f.propose("attach_artifact", { label: "No label" })).ok).toBe(
      false,
    );
    const c = await f.stage(null);
    expect((await c.card()).ask.question).toBe("Clear this link’s label?");
    expect((await c.card()).attachmentReview).toMatchObject({
      before: { label: "No label" },
      after: { label: null },
    });
    expect((await c.answer()).ok).toBe(true);
    expect((await f.read())?.before).toEqual(before);
    const d = await f.stage(undefined, true);
    expect((await d.card()).attachmentReview).toMatchObject({
      before: { label: null },
      after: null,
    });
    expect((await d.answer()).ok).toBe(true);
    expect((await a.answer()).ok).toBe(true);
    expect((await f.read())?.before).toBeNull();
  },
);
it("denies missing flags, invalid targets, action injection and ambiguous labels", async () => {
  const f = await fixture();
  const flags = f.e.FLAG_OVERRIDES ?? "";
  for (const flag of flags.split(",")) {
    f.e.FLAG_OVERRIDES = flags.replace(flag, flag.replace("true", "false"));
    expect((await f.propose("attach_artifact")).ok).toBe(false);
  }
  f.e.FLAG_OVERRIDES = flags;
  for (const args of [
    { parentId: f.cid },
    { artifactId: f.pid },
    { approval: true },
    { label: "a".repeat(201) },
    { label: "https://example.test" },
    { label: "bad\u202e" },
  ]) {
    expect((await f.propose("attach_artifact", args)).ok).toBe(false);
  }
  expect((await f.propose("detach_artifact")).ok).toBe(false);
  expect(f.ctx.effects.workspaceWrites).toBeUndefined();
  const a = await f.stage("original label");
  f.e.FLAG_OVERRIDES = flags.replace(
    "ai.guarded_authoring=true",
    "ai.guarded_authoring=false",
  );
  expect((await a.get()).status).toBe(404);
  expect((await a.answer()).status).toBe(404);
  expect(await f.read()).toBeUndefined();
  f.e.FLAG_OVERRIDES = flags;
  expect((await f.read())?.before).toBeNull();
});
it("preserves a concurrent link, supports cancellation and hides a revoked page", async () => {
  const f = await fixture();
  const a = await f.stage("original label");
  expect(await (await f.authorize({ label: "Different" })).apply()).toBe(true);
  expect((await a.answer()).ok).toBe(true);
  expect((await a.card()).attachmentReview?.state).toBe("changed");
  const b = await f.stage(undefined, true);
  expect((await b.answer("cancel")).ok).toBe(true);
  expect((await b.answer()).ok).toBe(false);
  expect((await f.read())?.before?.label).toBe("Different");
  const c = await f.stage(undefined, true);
  await f.e.DB.prepare("update artifacts set visibility='public' where id=?")
    .bind(f.cid)
    .run();
  expect((await c.get()).status).toBe(404);
  expect((await c.answer()).status).toBe(404);
});
it("checks each live flag and domain at preview and commit", async () => {
  const f = await pair();
  const a = await f.authorize({ label: "Link" });
  const flags = f.e.FLAG_OVERRIDES ?? "";
  for (const flag of flags.split(",")) {
    f.e.FLAG_OVERRIDES = flags.replace(flag, flag.replace("true", "false"));
    expect(await f.read()).toBeUndefined();
    expect(await a.apply()).toBe(false);
  }
  f.e.FLAG_OVERRIDES = flags;
  // Auth configuration is cached per environment.
  const outside = { ...f.e, AUTH_DOMAINS: "unrelated.example" };
  expect(await reviewedAttachment(outside, f.parent, f.child)).toBeUndefined();
  expect(
    await applyReviewedAttachment(outside, f.parent, f.child, a.id, a.json),
  ).toBe(false);
});
it("treats a malformed or mismatched payload as a clean refusal", async () => {
  const f = await pair();
  const a = await f.authorize({ label: "Link" });
  for (const raw of [
    "{",
    "null",
    "{}",
    JSON.stringify({ ...JSON.parse(a.json), pageId: f.cid }),
  ]) {
    expect(
      await applyReviewedAttachment(f.e, f.parent, f.child, a.id, raw),
    ).toBe(false);
  }
  expect(await a.apply()).toBe(true);
  await f.e.DB.prepare(
    "update artifact_attachments set label='' where parent_artifact_id=?",
  )
    .bind(f.pid)
    .run();
  expect(await f.read()).toBeUndefined();
});

describe("attachment routing (#5429)", () => {
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const)(
    "stages through search and shows the review only in the owner's interactive Inbox (hosted=%s, detach=%s)",
    async (hosted, detach) => {
      const f = await fixture(hosted);
      const name = detach ? "detach_artifact" : "attach_artifact";
      if (detach)
        expect(
          await (await f.authorize({ label: "secret label" })).apply(),
        ).toBe(true);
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
            args: {
              parentId: f.pid,
              artifactId: f.cid,
              ...(detach ? {} : { label: "secret label" }),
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
        artifactId: f.pid,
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
      expect(output[1]).not.toMatch(/secret label|Notes|Project/);
      const inbox = (who = f.user) =>
        systemInboxItems(f.e, who, [], [], Date.now(), "details");
      const rows = await inbox();
      expect(rows).toHaveLength(1);
      const item = rows[0];
      expect(item?.systemAsk?.attachmentReview?.parent.id).toBe(f.pid);
      expect(item?.artifact).toBeNull();
      expect(item?.systemAsk?.attachmentReview?.child.id).toBe(f.cid);
      expect(await standaloneSources(f.e, f.user, Date.now())).toEqual([]);
      const other = await login(`other-${newId()}@x.com`, "member");
      const stranger = await getUser(f.e, other.userId);
      if (!stranger) throw new Error("Missing member");
      expect(await inbox(stranger)).toEqual([]);
      expect(!!(await f.read())?.before).toBe(detach);
      const flags = f.e.FLAG_OVERRIDES ?? "";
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
