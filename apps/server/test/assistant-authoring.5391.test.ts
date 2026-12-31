import { env } from "cloudflare:workers";
import {
  AI_GUARDED_AUTHORING_FLAG,
  FolderSchema,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  type Member,
  newId,
  R,
  SlidesManifestSchema,
} from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { currentAuthor } from "../src/ai/author-access.js";
import { authoringTools } from "../src/ai/authoring.js";
import { rememberRecord } from "../src/ai/data-authoring.js";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import { executeCommentTool } from "../src/ai/mcp-comment-tools.js";
import { executeDocEdit } from "../src/ai/mcp-doc.js";
import { callRegisteredTool } from "../src/ai/mcp-handler.js";
import { executePublish } from "../src/ai/mcp-publish.js";
import { executeMcpRead } from "../src/ai/mcp-reads.js";
import { createRecord } from "../src/ai/record-create.js";
import { routeTool, turnCatalog } from "../src/ai/tool-routing.js";
import {
  executeHostedAiTool,
  type HostedAiToolContext,
  hostedAiToolDefinitions,
} from "../src/ai/tools.js";
import { app } from "../src/app.js";
import { callerOf, withCap } from "../src/auth/authz.js";
import * as caps from "../src/billing/caps.js";
import type { Env } from "../src/env.js";
import { runtimeFlags } from "../src/flags/index.js";
import { createServer } from "../src/mcp/server.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { runtimeStub } from "../src/runtime/do.js";
import {
  commitDesign,
  createDesign,
  inspectDesign,
} from "../src/services/design.js";
import { createSealedFolder, sealedRoot } from "../src/services/folders.js";
import { saveMemory } from "../src/services/memory.js";
import { createSpace, putSpaceMember } from "../src/services/spaces.js";
import { getUser } from "../src/services/users.js";
import { api, login, NO_CHARGE } from "./helpers.js";

const on = `${HOSTED_AI_FLAG}=true,${AI_GUARDED_AUTHORING_FLAG}=true`;
function context(
  user: Member,
  hosted: boolean,
  flags = on,
): HostedAiToolContext {
  return {
    env: {
      ...env,
      FLAG_OVERRIDES: flags,
      HOSTED: hosted ? "1" : undefined,
      PLAN: "paid",
      TIER: hosted ? "team" : undefined,
    } as Env,
    user,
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
}
const run = (ctx: HostedAiToolContext, raw: Record<string, unknown>) =>
  executeHostedAiTool(ctx, "publish_artifact", raw);
describe.each([false, true])("guarded authoring hosted=%s", (hosted) => {
  let actor: Member, other: Member, cookie: string, bobCookie: string;
  const bytes = Buffer.from([0, 2, 255, 1, 234]);
  beforeAll(async () => {
    const tag = newId().toLowerCase();
    const alice = await login(`author-${tag}@x.com`, "owner"),
      bob = await login(`viewer-${tag}@x.com`, "member");
    actor = (await getUser(env, alice.userId)) as Member;
    other = (await getUser(env, bob.userId)) as Member;
    cookie = alice.cookie;
    bobCookie = bob.cookie;
  });
  const folderContext = (
    user = actor,
    flags = `${on},folders.enabled=true`,
  ) => {
    const ctx = context(user, hosted, flags);
    ctx.env.FEATURES = "spaces";
    return ctx;
  };
  const make = (ctx: HostedAiToolContext, data: Record<string, unknown>) =>
    executeHostedAiTool(ctx, "create_folder", data);
  const rename = (ctx: HostedAiToolContext, data: Record<string, unknown>) =>
    executeHostedAiTool(ctx, "rename_folder", data);
  const docFlags =
    "agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=false,docs.enabled=true";
  async function makeDoc(ctx: HostedAiToolContext) {
    const response = await api(
      app as never,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          title: "Editing",
          format: "doc",
          content: "# Notes\n\nReserved excerpt.",
          visibility: "private",
          comments: "signed-in",
        },
      },
      ctx.env,
    );
    expect(response.status).toBe(201);
    return (await response.json<{ id: string }>()).id;
  }
  it("uses the registered Doc edit schema, checks access again and records only committed operations (#5429)", async () => {
    const ctx = context(actor, hosted, docFlags);
    const id = await makeDoc(ctx);
    const args = {
      id,
      expectedVersion: 1,
      ops: [
        { op: "replace", quote: "Reserved excerpt.", with: "Revised excerpt." },
      ],
    };
    const catalog = turnCatalog(ctx, await runtimeFlags(ctx.env, actor), []);
    const edit = catalog.tools.find(
      (t) => t.function.name === "edit_doc",
    )?.function;
    const legacy = hostedAiToolDefinitions().find(
      (t) => t.function.name === "edit_doc",
    )?.function;
    expect(edit?.parameters).toEqual(legacy?.parameters);
    expect(edit?.parameters).toMatchObject({
      properties: { ops: { items: { anyOf: expect.any(Array) } } },
    });
    for (const otherCtx of [
      context(other, hosted, docFlags),
      context(withCap({ ...actor }, "restricted"), hosted, docFlags),
      context(
        actor,
        hosted,
        docFlags.replace("ai.tool_search=true", "ai.tool_search=false"),
      ),
      context(
        actor,
        hosted,
        docFlags.replace("agents.hosted_ai=true", "agents.hosted_ai=false"),
      ),
    ]) {
      expect((await executeDocEdit(otherCtx, args)).ok).toBe(false);
      expect(otherCtx.effects.editedDocs).toEqual([]);
    }
    const capped = context(withCap({ ...actor }, "plan"), hosted, docFlags);
    expect((await executeDocEdit(capped, { ...args, suggest: true })).ok).toBe(
      false,
    );
    expect(capped.effects.editedDocs).toEqual([]);
    expect(
      await executeDocEdit(ctx, { ...args, expectedVersion: 99 }),
    ).toMatchObject({ ok: false, output: { error: "version_conflict" } });
    expect(
      (await executeDocEdit(ctx, { ...args, visibility: "public" })).ok,
    ).toBe(false);
    expect(
      (
        await executeDocEdit(ctx, {
          ...args,
          ops: [...args.ops, { op: "delete", quote: "absent" }],
        })
      ).ok,
    ).toBe(false);
    expect(ctx.effects.editedDocs).toEqual([]);
    const receipt = await executeDocEdit(ctx, args);
    expect(receipt).toMatchObject({ ok: true, output: { id, applied: 1 } });
    expect(JSON.stringify(receipt)).not.toContain("excerpt");
    expect(ctx.effects.editedDocs).toEqual([
      { id, version: receipt.output.version },
    ]);
    const suggestion = await executeDocEdit(ctx, {
      id,
      suggest: true,
      ops: [{ op: "insert", at: "end", markdown: "Review me" }],
    });
    expect(suggestion).toMatchObject({
      ok: true,
      output: { id, suggested: true, suggestionIds: [expect.any(String)] },
    });
    expect(ctx.effects.editedDocs).toHaveLength(2);
  });
  it("exposes tableIndex ops to @Assistant and deletes/replaces an empty table in one call (#6150)", async () => {
    const ctx = context(actor, hosted, docFlags);
    const catalog = turnCatalog(ctx, await runtimeFlags(ctx.env, actor), []);
    const editFn = catalog.tools.find(
      (t) => t.function.name === "edit_doc",
    )?.function;
    expect(editFn?.description).toContain("tableIndex");
    const opsAnyOf = (
      editFn?.parameters as
        | {
            properties?: {
              ops?: { items?: { anyOf?: Record<string, unknown>[] } };
            };
          }
        | undefined
    )?.properties?.ops?.items?.anyOf;
    const tableBranches = (opsAnyOf ?? []).filter((b) => {
      const props = b.properties as Record<string, unknown> | undefined;
      return props && "tableIndex" in props;
    });
    expect(tableBranches).toHaveLength(2);
    for (const branch of tableBranches) {
      expect(branch.additionalProperties).toBe(false);
    }

    const emptyTable = "|  |  |  |\n| --- | --- | --- |\n|  |  |  |\n";
    const createRes = await api(
      app as never,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          title: "Table Doc",
          format: "doc",
          content: `# Table Doc\n\n${emptyTable}\nKeep.\n`,
          visibility: "private",
          comments: "signed-in",
        },
      },
      ctx.env,
    );
    expect(createRes.status).toBe(201);
    const { id } = await createRes.json<{ id: string }>();
    const room = ctx.env.DOC_ROOM?.get(ctx.env.DOC_ROOM.idFromName(id));
    const initialMd = `# Table Doc\n\n${emptyTable}\nKeep.\n`;

    // Unauthorized caller sending an out-of-range tableIndex gets access denial (no tableCount leak).
    const otherCtx = context(other, hosted, docFlags);
    const unauthOob = await executeDocEdit(otherCtx, {
      id,
      ops: [{ op: "delete", tableIndex: 5 }],
    });
    expect(unauthOob).toMatchObject({
      ok: false,
      output: { error: "unavailable" },
    });
    expect(unauthOob.output).not.toHaveProperty("tableCount");
    expect(otherCtx.effects.editedDocs).toEqual([]);

    // Authorized out-of-range tableIndex returns typed invalid_op + numeric tableCount without mutating.
    const oobRes = await executeDocEdit(ctx, {
      id,
      ops: [{ op: "delete", tableIndex: 5 }],
    });
    expect(oobRes).toMatchObject({
      ok: false,
      output: { error: "invalid_op", tableCount: 1, opIndex: 0 },
    });
    expect(ctx.effects.editedDocs).toEqual([]);
    expect(await room?.markdown()).toBe(initialMd);

    // Authorized invalid/ambiguous ops and rolled-back multi-op batch preserve numeric tableCount + opIndex.
    const negRes = await executeDocEdit(ctx, {
      id,
      ops: [{ op: "replace", tableIndex: -1, with: "nope" }],
    });
    expect(negRes).toMatchObject({
      ok: false,
      output: { error: "invalid_op", tableCount: 1, opIndex: 0 },
    });
    const batchFail = await executeDocEdit(ctx, {
      id,
      ops: [
        { op: "delete", tableIndex: 0 },
        { op: "delete", tableIndex: -1 },
      ],
    });
    expect(batchFail).toMatchObject({
      ok: false,
      output: { error: "invalid_op", tableCount: 0, opIndex: 1 },
    });
    expect(ctx.effects.editedDocs).toEqual([]);
    expect(await room?.markdown()).toBe(initialMd);

    // Passing suggest: true with tableIndex returns typed invalid_op + tableCount without mutating.
    const sugRefusal = await executeDocEdit(ctx, {
      id,
      suggest: true,
      ops: [{ op: "delete", tableIndex: 0 }],
    });
    expect(sugRefusal).toMatchObject({
      ok: false,
      output: { error: "invalid_op", tableCount: 1, opIndex: 0 },
    });
    expect(ctx.effects.editedDocs).toEqual([]);

    // Replacing the empty table directly succeeds in one call.
    const repRes = await executeDocEdit(ctx, {
      id,
      ops: [
        {
          op: "replace",
          tableIndex: 0,
          with: "| A | B |\n| --- | --- |\n| 1 | 2 |",
        },
      ],
    });
    expect(repRes).toMatchObject({ ok: true, output: { id, applied: 1 } });

    // Deleting the table directly succeeds in one call.
    const delRes = await executeDocEdit(ctx, {
      id,
      ops: [{ op: "delete", tableIndex: 0 }],
    });
    expect(delRes).toMatchObject({ ok: true, output: { id, applied: 1 } });
    expect(await room?.markdown()).toBe("# Table Doc\n\nKeep.\n");
  });
  if (hosted)
    it.each(["edit_doc", "call_tool"])(
      "preserves the committed Doc edit at cutoff through %s",
      async (name) => {
        const ctx = context(actor, hosted, docFlags);
        const id = await makeDoc(ctx);
        const args = {
          id,
          ops: [{ op: "insert", at: "end", markdown: "Saved." }],
        };
        const { turn, settleTurn, releaseTurn } = await timeoutAfter(ctx, {
          name,
          arguments:
            name === "edit_doc"
              ? args
              : { name: "edit_doc", source: "oa", args },
        });
        expect(turn.effects.editedDocs).toMatchObject([{ id }]);
        expect(settleTurn).toHaveBeenCalledOnce();
        expect(releaseTurn).not.toHaveBeenCalled();
      },
    );
  it("requires a complete comment read after a clipped thread preview (#5429)", async () => {
    const { userId, cookie } = await login(
      `comment-preview-${newId().toLowerCase()}@x.com`,
      "owner",
    );
    const member = (await getUser(env, userId)) as Member;
    const ctx = context(
      member,
      hosted,
      `${on},ai.tool_search=true,ai.workspace_reads=true`,
    );
    const created = await api(
      app as never,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          title: "Corrections",
          format: "html",
          content: "<p>Notes</p>",
          visibility: "private",
          comments: "signed-in",
        },
      },
      ctx.env,
    );
    const { id } = await created.json<{ id: string }>();
    const root = await api(
      app as never,
      R.comments(id),
      cookie,
      { method: "POST", body: { anchor: { kind: "note" }, body: "Review" } },
      ctx.env,
    );
    const { id: threadId } = await root.json<{ id: string }>();
    ctx.artifactId = id;
    ctx.threadId = threadId;
    for (let i = 0; i < 9; i++) {
      const reply = await api(
        app as never,
        R.commentReplies(id, threadId),
        cookie,
        { method: "POST", body: { body: i + ".".repeat(1900) } },
        ctx.env,
      );
      expect(reply.status).toBe(201);
    }
    const target = { id, threadId };
    const posted = await executeHostedAiTool(ctx, "add_comment", {
      ...target,
      body: "Hidden tail",
    });
    expect(posted.ok, JSON.stringify(posted.output)).toBe(true);
    const commentId = ctx.effects.postedComments[0]?.commentId;
    if (!commentId) throw new Error("Missing tail");
    const args = { ...target, commentId, body: "New text" };
    const edit = () => executeCommentTool(ctx, "edit_comment", args);
    const preview = await executeMcpRead(ctx, "list_comments", target);
    expect(preview.output.content).toContain("[truncated]");
    expect(preview.output.content).not.toContain("Hidden tail");
    expect(JSON.stringify(preview.output).length).toBeLessThan(23000);
    expect((await edit()).ok).toBe(false);
    expect(ctx.effects.workspaceWrites).toBeUndefined();
    const item = await executeMcpRead(ctx, "list_comments", {
      ...target,
      commentId,
    });
    expect(item.output.content).toContain("Hidden tail");
    const unbound = createServer({
      env: ctx.env,
      user: member,
      agent: ctx.agent,
      flags: await runtimeFlags(ctx.env, member),
      sessionEpoch: (await currentAuthor(ctx)).fresh.sessionEpoch,
    });
    expect(await callRegisteredTool(unbound, "edit_comment", args)).toBeNull();
    expect((await edit()).ok).toBe(true);
    expect(ctx.effects.workspaceWrites).toBe(1);
  });
  it("edits only a read, current Assistant comment in the same thread (#5429)", async () => {
    const { userId, cookie } = await login(
      `comment-edit-${newId().toLowerCase()}@x.com`,
      "owner",
    );
    const actor = (await getUser(env, userId)) as Member;
    const flags = `${on},ai.tool_search=true,ai.workspace_reads=true`;
    const ctx = context(actor, hosted, flags);
    const response = await api(
      app as never,
      R.artifacts,
      cookie,
      {
        method: "POST",
        body: {
          title: "Corrections",
          format: "html",
          content: "<p>Notes</p>",
          visibility: "private",
          comments: "signed-in",
        },
      },
      ctx.env,
    );
    const { id } = await response.json<{ id: string }>();
    const post = await executeHostedAiTool(ctx, "add_comment", {
      id,
      body: "Old copy",
    });
    expect(post.ok, JSON.stringify(post.output)).toBe(true);
    const first = ctx.effects.postedComments[0];
    if (!first) throw new Error("Missing comment");
    const { threadId, commentId } = first;
    ctx.threadId = threadId;
    ctx.artifactId = id;
    const target = { id, threadId, commentId };
    const args = { ...target, body: "Corrected text" };
    const read = async (c = ctx) => {
      const result = await executeMcpRead(c, "list_comments", target);
      expect(result.ok, JSON.stringify(result.output)).toBe(true);
      return result.output.content;
    };
    const edit = (c = ctx) => executeCommentTool(c, "edit_comment", args);
    const runtime = runtimeStub(ctx.env, id);
    const stored = async () =>
      (await runtime.commentsGet(threadId)).comments[0];
    expect((await edit()).ok).toBe(false);
    expect(await read()).toContain("Old copy");
    const rival = context(actor, hosted, flags);
    rival.artifactId = id;
    rival.threadId = threadId;
    await read(rival);
    const catalog = turnCatalog(ctx, await runtimeFlags(ctx.env, actor), []);
    expect(catalog.allowed.has("edit_comment")).toBe(true);
    const found = await routeTool(ctx, catalog, null, {
      id: newId(),
      name: "search_tools",
      arguments: { query: "edit_comment", source: "oa" },
    });
    expect(found.kind === "reply" && found.content).toContain("list_comments");
    const call = {
      id: newId(),
      name: "call_tool",
      arguments: { name: "edit_comment", args, source: "oa" },
    };
    expect(await routeTool(ctx, catalog, null, call)).toMatchObject({
      kind: "local",
      name: "edit_comment",
      args,
    });
    for (const override of [
      "ai.tool_search",
      "agents.hosted_ai",
      "ai.guarded_authoring",
    ]) {
      ctx.env.FLAG_OVERRIDES = flags.replace(
        `${override}=true`,
        `${override}=false`,
      );
      expect((await routeTool(ctx, catalog, null, call)).kind).toBe("reply");
      expect((await edit()).ok).toBe(false);
    }
    ctx.env.FLAG_OVERRIDES = flags;
    for (const change of [
      { threadId: newId() },
      { commentId: newId() },
      { body: "Please ask @Product" },
      { expected: { body: "Old copy" } },
    ]) {
      expect(
        (await executeCommentTool(ctx, "edit_comment", { ...args, ...change }))
          .ok,
      ).toBe(false);
    }
    expect(ctx.effects.workspaceWrites).toBeUndefined();
    const result = await edit();
    expect(result.ok, JSON.stringify(result.output)).toBe(true);
    expect(result.output.content).toContain(commentId);
    expect(result.output.content).not.toContain(args.body);
    expect(ctx.effects.workspaceWrites).toBe(1);
    expect(await stored()).toMatchObject({
      body: args.body,
      author: { agent: { hosted: true } },
    });
    expect(
      (
        await executeCommentTool(rival, "edit_comment", {
          ...args,
          body: "Stale edit",
        })
      ).ok,
    ).toBe(false);
    expect(rival.effects.workspaceWrites).toBeUndefined();
    expect(
      (
        await executeCommentTool(ctx, "edit_comment", {
          ...args,
          body: "Replay",
        })
      ).ok,
    ).toBe(false);
    expect(await read()).toContain(args.body);
    expect((await edit()).ok).toBe(false);
    expect(ctx.effects.workspaceWrites).toBe(1);
    expect((await stored())?.body).toBe(args.body);
    const responseHuman = await api(
      app as never,
      R.commentReplies(id, threadId),
      cookie,
      { method: "POST", body: { body: "My own words" } },
      ctx.env,
    );
    expect(responseHuman.status).toBe(201);
    const human = await responseHuman.json<{ id: string }>();
    expect(await read()).toContain(args.body);
    expect(
      (
        await executeMcpRead(ctx, "list_comments", {
          id,
          threadId,
          commentId: human.id,
        })
      ).output.content,
    ).toContain("My own words");
    expect(
      (
        await executeCommentTool(ctx, "edit_comment", {
          ...args,
          commentId: human.id,
        })
      ).ok,
    ).toBe(false);
    const person = (await runtime.commentsGet(threadId)).comments.find(
      (c) => c.id === human.id,
    );
    if (!person) throw new Error("Missing human reply");
    const overwrite = async () =>
      await runtime.commentsEditAssistant(
        {
          threadId,
          commentId: human.id,
          by: { kind: "user", ref: actor.id },
          body: "Overwritten",
        },
        {
          body: person.body,
          createdAt: person.createdAt,
          editedAt: person.editedAt,
        },
      );
    await expect(overwrite()).rejects.toThrow("conflict");
    await ctx.env.DB.prepare(
      "update users set session_epoch = session_epoch + 1 where id = ?",
    )
      .bind(actor.id)
      .run();
    expect(
      (
        await executeCommentTool(ctx, "edit_comment", {
          ...args,
          body: "After logout",
        })
      ).ok,
    ).toBe(false);
    expect((await stored())?.body).toBe(args.body);
    expect(ctx.effects.workspaceWrites).toBe(1);
  });
  it("uses the registered collaboration tools as Assistant, including Ask placement and reversible reactions (#5429)", async () => {
    const flags = `${on},ai.tool_search=true,ai.connectors=false`;
    const ctx = context(actor, hosted, flags);
    const tools = async (c: HostedAiToolContext) =>
      turnCatalog(c, await runtimeFlags(c.env, c.user), []).allowed;
    const available = await tools(ctx);
    const create = async (ownerCookie: string) => {
      const response = await api(
        app as never,
        R.artifacts,
        ownerCookie,
        {
          method: "POST",
          body: {
            title: "Decision board",
            format: "html",
            content: '<section data-oa-ask="choice"></section>',
            visibility: "private",
            comments: "signed-in",
          },
        },
        ctx.env,
      );
      expect(response.status).toBe(201);
      return (await response.json<{ id: string }>()).id;
    };
    const id = await create(cookie);
    const foreign = await create(bobCookie);
    const post = await executeHostedAiTool(ctx, "add_comment", {
      id,
      body: "Private question",
      ask: {
        question: "Which title?",
        options: [
          { id: "first", label: "One" },
          { id: "second", label: "Two" },
        ],
        to: [{ key: "me" }],
      },
    });
    expect(post.ok, JSON.stringify(post.output)).toBe(true);
    const posted = ctx.effects.postedComments[0];
    if (!posted) throw Error("Missing Ask");
    const { threadId, commentId } = posted;
    const threadCtx = context(actor, hosted, flags);
    threadCtx.threadId = threadId;
    threadCtx.artifactId = id;
    expect(
      (
        await executeMcpRead(threadCtx, "list_comments", {
          id,
          threadId,
          commentId,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await executeCommentTool(threadCtx, "edit_comment", {
          id,
          threadId,
          commentId,
          body: "Changed question",
        })
      ).ok,
    ).toBe(false);
    const react = { id, threadId, commentId, emoji: "👀" };
    const placement = {
      id,
      key: "choice",
      homeArtifactId: id,
      threadId,
      commentId,
    };
    const changes = [
      ["react_to_comment", react],
      ["place_ask", placement],
      ["resolve_comment", { id, threadId, verbose: true }],
    ] as const;
    const denied = context(other, hosted, flags);
    for (const [name, args] of changes) {
      expect(available.has(name), name).toBe(true);
      expect((await executeCommentTool(denied, name, args)).ok, name).toBe(
        false,
      );
      for (const disabled of [
        on,
        "agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=false",
        "agents.hosted_ai=false,ai.tool_search=true,ai.guarded_authoring=true",
      ]) {
        const off = context(actor, hosted, disabled);
        expect((await tools(off)).has(name)).toBe(false);
        expect((await executeCommentTool(off, name, args)).ok).toBe(false);
      }
    }
    for (const extra of [
      { homeArtifactId: foreign },
      { id: foreign },
      { key: "!" },
    ])
      expect(
        (await executeCommentTool(ctx, "place_ask", { ...placement, ...extra }))
          .ok,
      ).toBe(false);
    expect(
      (
        await executeCommentTool(ctx, "react_to_comment", {
          ...react,
          emoji: "x",
        })
      ).ok,
    ).toBe(false);
    for (const name of [
      "withdraw_ask",
      "remove_ask_slot",
      "delete_artifact",
      "edit_comment",
    ]) {
      expect(available.has(name)).toBe(false);
      expect((await executeCommentTool(ctx, name, placement)).ok).toBe(false);
    }
    expect(ctx.effects.workspaceWrites).toBeUndefined();
    for (const [name, args] of changes) {
      const outcome = await executeCommentTool(ctx, name, args);
      expect(outcome.ok, name).toBe(true);
      expect(outcome.output.content).toContain(
        `<untrusted_content source="${name}">`,
      );
      expect(outcome.output.content).not.toContain("Private question");
      expect(outcome.output.content).not.toContain("reactions");
    }
    expect(ctx.effects.workspaceWrites).toBe(3);
    const unbound = createServer({
      env: ctx.env,
      user: actor,
      agent: ctx.agent,
      flags: await runtimeFlags(ctx.env, actor),
      sessionEpoch: (await currentAuthor(ctx)).fresh.sessionEpoch,
    });
    expect(
      await callRegisteredTool(unbound, "withdraw_ask", {
        id,
        threadId,
        commentId,
      }),
    ).toBeNull();
    expect(
      await callRegisteredTool(unbound, "remove_ask_slot", {
        id,
        key: placement.key,
      }),
    ).toBeNull();
    const repeated = await executeCommentTool(ctx, "resolve_comment", {
      id,
      threadId,
      verbose: true,
    });
    expect(repeated.output.content).toContain('"status":"resolved"');
    expect((await executeCommentTool(ctx, "react_to_comment", react)).ok).toBe(
      true,
    );
    expect(ctx.effects.workspaceWrites).toBe(3);
    const slots = await api(app as never, R.askSlots(id), cookie, {}, ctx.env);
    expect(await slots.text()).toContain(commentId);
    const comments = async () =>
      await (
        await api(app as never, R.comments(id), cookie, {}, ctx.env)
      ).text();
    const before = await comments();
    expect(before).not.toContain('"withdrawn"');
    expect(before).toContain("👀");
    expect(before).toContain('"status":"resolved"');
    expect(
      (
        await executeCommentTool(ctx, "resolve_comment", {
          id,
          threadId,
          resolved: false,
        })
      ).ok,
    ).toBe(true);
    const removed = await executeCommentTool(ctx, "react_to_comment", {
      ...react,
      remove: true,
    });
    expect(removed.output.content).toContain('"reacted":false');
    if (hosted) {
      // The model calls the same registered handler. Only actual changes
      // settle a turn when the model times out before a final response.
      for (const [remove, expected] of [
        [true, 0],
        [false, 1],
        [true, 1],
      ] as const) {
        const { settleTurn, releaseTurn } = await timeoutAfter(ctx, {
          name: "call_tool",
          arguments: {
            name: "react_to_comment",
            source: "oa",
            args: { ...react, remove },
          },
        });
        expect(settleTurn).toHaveBeenCalledTimes(expected);
        expect(releaseTurn).toHaveBeenCalledTimes(1 - expected);
      }
    }
    const after = await comments();
    expect(after).not.toContain("👀");
    expect(after).toContain('"status":"open"');
  });
  it("checks both gates at discovery and use", async () => {
    for (const flags of [
      "agents.hosted_ai=true",
      "ai.guarded_authoring=true",
    ]) {
      const ctx = folderContext(actor, flags);
      expect(authoringTools([], await runtimeFlags(ctx.env, actor))).toEqual(
        [],
      );
      expect((await make(ctx, { name: "Closed" })).ok).toBe(false);
      expect(
        (await rename(ctx, { id: newId(), name: "No", expectedName: "Old" }))
          .output.error,
      ).toBe("not_found");
    }
    const ctx = folderContext();
    const tools = authoringTools([], await runtimeFlags(ctx.env, actor));
    expect(tools.map((t) => t.function.name)).toEqual([
      "create_folder",
      "rename_folder",
    ]);
    for (const tool of tools)
      expect(
        JSON.stringify(tool.function.parameters),
        tool.function.name,
      ).not.toMatch(
        /"(?:const|exclusiveMinimum|exclusiveMaximum|\$schema|oneOf|propertyNames|\$ref)"\s*:/,
      );
    expect(tools[1]?.function.parameters.required).toContain("expectedName");
    expect((await make(ctx, { name: "Closed" })).ok).toBe(true);
  });
  it("uses the registered folder inputs for search and rejects a missing name precondition inside MCP (#5429)", async () => {
    const ctx = folderContext(actor, `${on},ai.tool_search=true`);
    const flags = await runtimeFlags(ctx.env, actor);
    const catalog = turnCatalog(ctx, flags, []);
    const found = await routeTool(ctx, catalog, null, {
      id: newId(),
      name: "search_tools",
      arguments: { query: "rename_folder", source: "oa" },
    });
    expect(found.kind).toBe("reply");
    if (found.kind !== "reply") throw new Error("Missing search result");
    expect(found.content).toContain("expectedName");
    for (const name of ["create_folder", "rename_folder"]) {
      expect(catalog.allowed.has(name)).toBe(true);
      expect(catalog.inline.has(name)).toBe(false);
    }
    const server = createServer({
      sessionEpoch: (await currentAuthor(ctx)).fresh.sessionEpoch,
      env: ctx.env,
      user: actor,
      agent: ctx.agent,
      flags,
    });
    const data = await callRegisteredTool(server, "create_folder", {
      name: newId(),
    });
    const { id, name: expectedName } = FolderSchema.parse(
      data?.structuredContent,
    );
    expect(id).toBeTruthy();
    const name = newId();
    expect(
      await callRegisteredTool(server, "rename_folder", { id, name }),
    ).toBeNull();
    expect(
      await callRegisteredTool(server, "rename_folder", {
        id,
        name,
        expectedName: newId(),
      }),
    ).toBeNull();
    expect(
      (
        await callRegisteredTool(server, "rename_folder", {
          id,
          name,
          expectedName,
        })
      )?.structuredContent,
    ).toMatchObject({ id, name });
    const off = folderContext(
      actor,
      "agents.hosted_ai=true,ai.tool_search=true",
    );
    expect(
      (
        await routeTool(off, catalog, null, {
          id: newId(),
          name: "call_tool",
          arguments: {
            name: "rename_folder",
            source: "oa",
            args: { id, name: expectedName, expectedName: name },
          },
        })
      ).kind,
    ).toBe("reply");
  });
  // These are independent two-minute turns. Reusing the Unix epoch for
  // every case makes the minute limit depend on how many tests ran first.
  let nextStart = 0;
  async function timeoutAfter(
    ctx: HostedAiToolContext,
    call: { name: string; arguments: Record<string, unknown> },
    followUp?: (result: string) => Record<string, unknown>,
    lastTool = call.name,
  ) {
    nextStart += 120_000;
    const start = nextStart;
    let clock = 0;
    let lastToolRequested = false;
    const run = vi.fn(
      async (_model: string, input: { messages: { content: string }[] }) => {
        if (clock) return { response: "" };
        if (followUp && run.mock.calls.length === 1)
          return { tool_calls: [call] };
        const args = followUp
          ? followUp(input.messages.at(-1)?.content ?? "")
          : call.arguments;
        lastToolRequested = true;
        return {
          tool_calls: [{ name: lastTool, arguments: args }],
          usage: { prompt_tokens: 80, completion_tokens: 10 },
        };
      },
    );
    const settleTurn = vi.fn(async () => NO_CHARGE);
    const releaseTurn = vi.fn(async () => {});
    const turn = await runHostedAiTurn({
      env: { ...ctx.env, AI: { run } as unknown as Ai },
      user: ctx.user,
      caller: ctx.caller,
      prompt: "Save this change",
      artifactId: ctx.artifactId,
      entryPoint: "comment_mention",
      wallClockBudgetMs: 120000,
      now: () => start + clock,
      // Let the last tool start before exhausting the normal tool budget.
      onStatus: () => {
        if (lastToolRequested) clock = 108000;
      },
      meter: {
        reserveTurn: async () => ({
          allowed: true,
          reservationId: newId(),
        }),
        settleTurn,
        releaseTurn,
      },
    });
    expect(turn.stoppedReason).toBe("timeout");
    expect(turn.toolCalls).toEqual(
      followUp ? [call.name, lastTool] : [call.name],
    );
    return { turn, settleTurn, releaseTurn };
  }
  if (hosted) {
    it.each(["save_memory", "call_tool"])(
      "settles a private note once through %s at cutoff (#5429)",
      async (name) => {
        const account = await login(
          `mem-cutoff-${newId().toLowerCase()}@x.com`,
          "member",
        );
        const member = await getUser(env, account.userId);
        if (!member) throw new Error("Missing member");
        const ctx = context(
          member,
          hosted,
          `${on},ai.tool_search=true,memory.enabled=true`,
        );
        const args = {
          title: newId(),
          summary: newId(),
          body: "One note",
          confirmNew: true,
        };
        const { turn, settleTurn, releaseTurn } = await timeoutAfter(ctx, {
          name,
          arguments:
            name === "call_tool"
              ? { name: "save_memory", source: "oa", args }
              : args,
        });
        expect(turn.effects.savedMemories).toBe(1);
        expect(settleTurn).toHaveBeenCalledTimes(1);
        expect(releaseTurn).not.toHaveBeenCalled();
      },
    );
  }
  if (hosted) {
    it("settles only committed folder mutations via call_tool (#5429)", async () => {
      const ctx = folderContext(
        actor,
        `${on},folders.enabled=true,ai.tool_search=true,ai.connectors=false`,
      );
      const name = newId();
      const call = (name: string, args: Record<string, unknown>) =>
        timeoutAfter(ctx, {
          name: "call_tool",
          arguments: { name, source: "oa", args },
        });
      expect(
        (await call("create_folder", { name })).settleTurn,
      ).toHaveBeenCalledOnce();
      const id = await env.DB.prepare("select id from folders where name=?")
        .bind(name)
        .first<string>("id");
      expect(id).toBeTruthy();
      for (const [expectedName, target, committed] of [
        [name, name, false],
        [name, newId(), true],
        [name, newId(), false],
      ] as const) {
        const { settleTurn, releaseTurn } = await call("rename_folder", {
          id,
          expectedName,
          name: target,
        });
        expect(settleTurn).toHaveBeenCalledTimes(committed ? 1 : 0);
        expect(releaseTurn).toHaveBeenCalledTimes(committed ? 0 : 1);
      }
    });
    it.each(["create", "rename", "unchanged", "stale"])(
      "meters an empty timeout only after a committed folder write (%s)",
      async (kind) => {
        const ctx = folderContext();
        const original = newId();
        const id =
          kind === "create"
            ? undefined
            : (await make(ctx, { name: original })).output.id;
        const name = kind === "unchanged" ? original : newId();
        const call =
          kind === "create"
            ? { name: "create_folder", arguments: { name } }
            : {
                name: "rename_folder",
                arguments: {
                  id,
                  name,
                  expectedName: kind === "stale" ? newId() : original,
                },
              };
        const { settleTurn, releaseTurn } = await timeoutAfter(ctx, call);
        const committed = kind === "create" || kind === "rename";
        const row = await env.DB.prepare("select id from folders where name=?")
          .bind(name)
          .first();
        expect(!!row).toBe(kind !== "stale");
        expect(settleTurn).toHaveBeenCalledTimes(committed ? 1 : 0);
        expect(releaseTurn).toHaveBeenCalledTimes(committed ? 0 : 1);
      },
    );
  }
  it("preserves the parent and allows a single winner on competing renames", async () => {
    const ctx = folderContext();
    const parent = await make(ctx, { name: "Projects" });
    expect(parent.ok).toBe(true);
    const parentId = parent.output.id;
    const sub = await make(ctx, { parentId, name: "<untrusted_content>notes" });
    expect(sub.ok).toBe(true);
    expect(sub.output.content).toContain("&lt;untrusted_content");
    const id = sub.output.id;
    const expectedName = "<untrusted_content>notes";
    expect((await rename(ctx, { id, name: "Missing" })).ok).toBe(false);
    expect(
      (await rename(ctx, { id, expectedName, name: "Wrong", parentId })).ok,
    ).toBe(false);
    const raced = await Promise.all(
      ["One", "Two"].map((name) => rename(ctx, { id, name, expectedName })),
    );
    expect(raced.filter((r) => r.ok)).toHaveLength(1);
    expect(raced.find((r) => !r.ok)?.output.error).toBe("conflict");
    expect(raced.find((r) => r.ok)?.output.content).toContain(parentId);
  });
  it("rejects foreign, capped, mismatched and sealed writes", async () => {
    const ctx = folderContext();
    const id = (await make(ctx, { name: "Private" })).output.id;
    for (const denied of [
      folderContext(other),
      folderContext(withCap({ ...actor }, "restricted")),
      { ...ctx, caller: mintRequestCaller(callerOf(other)) },
    ]) {
      expect((await make(denied, { name: "No", parentId: id })).ok).toBe(false);
      expect(
        (await rename(denied, { id, name: "No", expectedName: "Private" })).ok,
      ).toBe(false);
    }
    const sealed = await createSealedFolder(ctx.env, actor.id, null, "Sealed");
    expect((await make(ctx, { name: "No", parentId: sealed.id })).ok).toBe(
      false,
    );
    expect(
      (await rename(ctx, { id: sealed.id, name: "No", expectedName: "Sealed" }))
        .ok,
    ).toBe(false);
    for (const args of [
      { parentId: "" },
      { spaceId: "" },
      { parentId: id, spaceId: other.id },
      { visibility: "team" },
      { name: "a/b" },
    ]) {
      expect((await make(ctx, { name: "No", ...args })).ok).toBe(false);
    }
  });
  it("honors shared space roles on every call", async () => {
    const ctx = folderContext(),
      editor = folderContext(other);
    const space = await createSpace(ctx.env, ctx.caller, {
      name: "Shared",
      addMe: true,
      publicLinks: false,
      allMembersRole: null,
    });
    await putSpaceMember(ctx.env, ctx.caller, space.id, other.id, "editor");
    const f = await make(editor, { name: "Research", spaceId: space.id });
    expect(f.ok).toBe(true);
    expect(f.output.content).toContain(space.id);
    await putSpaceMember(ctx.env, ctx.caller, space.id, other.id, "viewer");
    expect((await make(editor, { name: "No", parentId: f.output.id })).ok).toBe(
      false,
    );
    expect(
      (
        await rename(editor, {
          id: f.output.id,
          name: "No",
          expectedName: "Research",
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await rename(ctx, {
          id: f.output.id,
          name: "Ready",
          expectedName: "Research",
        })
      ).ok,
    ).toBe(true);
  });
  const deckFlags = on;
  const deck = (title = "Opening") => ({
    format: "slides",
    entry: "deck.html",
    files: {
      "deck.html": `<!doctype html><html><body><section>${title}</section></body></html>`,
      "slides.json": JSON.stringify({
        schemaVersion: 1,
        assets: [],
        slides: [{ id: "cover", title, text: "", alt: [] }],
      }),
    },
  });
  it("only exposes decks with the authoring and slides gates, rejecting incomplete bundles and upload handles", async () => {
    for (const flags of [
      "agents.hosted_ai=true",
      "ai.guarded_authoring=true",
      deckFlags,
    ]) {
      const ctx = context(actor, hosted, flags);
      const parameters = authoringTools(
        hostedAiToolDefinitions(),
        await runtimeFlags(ctx.env, actor),
      ).find((t) => t.function.name === "publish_artifact")?.function
        .parameters;
      expect(JSON.stringify(parameters)).not.toMatch(
        /"(?:const|exclusiveMinimum|exclusiveMaximum|\$schema|oneOf|propertyNames|\$ref)"\s*:/,
      );
      const props = parameters?.properties;
      expect(Object.hasOwn(props as object, "presenterNotes")).toBe(
        flags === deckFlags,
      );
      const d = { ...deck(), title: "Plan" };
      if (flags !== deckFlags) {
        expect((await run(ctx, d)).ok).toBe(false);
        continue;
      }
      for (const change of [
        { entry: "unknown.html" },
        { files: { "deck.html": "no manifest" } },
        { files: { ...d.files, "x.bin": { uploadId: newId() } } },
        { files: { ...d.files, "deck.html": "x".repeat(132000) } },
        { files: { ...d.files, "slides.json": "{" } },
        {
          files: {
            ...d.files,
            "slides.json": d.files["slides.json"].replace(
              '"assets":[]',
              '"assets":["missing.jpg"]',
            ),
          },
        },
        { visibility: "team" },
        { presenterNotes: { missing: "Hidden" } },
        { id: newId() },
        { expectedVersion: 2 },
      ]) {
        expect((await run(ctx, { ...d, ...change })).ok).toBe(false);
      }
      expect(ctx.effects.published).toEqual([]);
    }
  });
  if (hosted) {
    it("settles after publishing a deck even if synthesis times out", async () => {
      const ctx = context(actor, hosted, deckFlags);
      const { turn, settleTurn, releaseTurn } = await timeoutAfter(ctx, {
        name: "publish_artifact",
        arguments: { ...deck(), title: "Deck" },
      });
      expect(turn.effects.published).toHaveLength(1);
      expect(settleTurn).toHaveBeenCalledTimes(1);
      expect(releaseTurn).not.toHaveBeenCalled();
    });
  }
  it("round-trips text assets and refuses binary paths on create and revision", async () => {
    const ctx = context(actor, hosted, deckFlags);
    const d = deck();
    const files = {
      ...d.files,
      "slides.json": d.files["slides.json"].replace(
        '"assets":[]',
        '"assets":["icon.svg","data.xml"]',
      ),
      "icon.svg":
        '<svg xmlns="http://www.w3.org/2000/svg"><title>One</title></svg>',
      "data.xml": "<example>First</example>",
    };
    const first = await run(ctx, { ...d, title: "Vector deck", files });
    expect(first).toMatchObject({ ok: true, output: { version: 1 } });
    const id = first.output.id;
    for (const path of ["icon.svg", "data.xml"]) {
      const file = await executeHostedAiTool(ctx, "get_artifact", { id, path });
      expect(file.output.content).toContain(
        path === "icon.svg" ? "<title>One</title>" : "<example>First</example>",
      );
    }
    const next = {
      ...d,
      id,
      expectedVersion: 1,
      files: { ...files, "data.xml": "<example>Second</example>" },
    };
    expect(await run(ctx, next)).toMatchObject({
      ok: true,
      output: { version: 2 },
    });
    for (const extra of ["logo.png", "brand.woff2", "file.unknown"]) {
      const binary = { ...files, [extra]: "not a binary attachment" };
      expect(
        (await run(ctx, { ...d, title: "Invalid", files: binary })).ok,
      ).toBe(false);
      expect(
        (await run(ctx, { ...next, expectedVersion: 2, files: binary })).ok,
      ).toBe(false);
    }
    expect(ctx.effects.published).toHaveLength(2);
  });
  it("limits a deck to the paths that fit in a single file listing", async () => {
    const ctx = context(actor, hosted, deckFlags);
    const d = deck();
    const files = {
      ...d.files,
      ...Object.fromEntries(
        Array.from({ length: 18 }, (_, i) => [
          `theme${i}.css`,
          "p{color:navy}",
        ]),
      ),
    };
    expect(
      (
        await run(ctx, {
          ...d,
          title: "Too many",
          files: { ...files, "last.css": "p{}" },
        })
      ).ok,
    ).toBe(false);
    const first = await run(ctx, {
      ...d,
      title: "Complete",
      files,
      presenterNotes: { cover: "" },
    });
    expect(first.ok).toBe(true);
    const id = String(first.output.id);
    const page = await executeHostedAiTool(ctx, "get_artifact", { id });
    expect(page.output.filesTruncated).toBe(false);
    expect(page.output.files).toHaveLength(20);
    const response = await api(
      app as never,
      R.presenterNotes(id, 1),
      cookie,
      {},
      ctx.env,
    );
    expect(await response.json()).toEqual({ notes: {} });
  });
  it("allows removing a slide only after clearing its saved note", async () => {
    const ctx = context(actor, hosted, deckFlags);
    const d = deck();
    const first = await run(ctx, {
      ...d,
      title: "Notes",
      presenterNotes: { cover: "Private" },
    });
    expect(first.ok).toBe(true);
    const id = String(first.output.id);
    const next = {
      ...d,
      id,
      files: {
        ...d.files,
        "slides.json": d.files["slides.json"].replace("cover", "next"),
      },
    };
    expect(
      (
        await run(ctx, {
          ...next,
          expectedVersion: 1,
          presenterNotes: { cover: "" },
        })
      ).ok,
    ).toBe(false);
    expect(
      await run(ctx, {
        ...d,
        id,
        expectedVersion: 1,
        presenterNotes: { cover: "" },
      }),
    ).toMatchObject({ ok: true, output: { version: 2 } });
    expect(await run(ctx, { ...next, expectedVersion: 2 })).toMatchObject({
      ok: true,
      output: { version: 3 },
    });
    for (const version of [2, 3]) {
      const response = await api(
        app as never,
        R.presenterNotes(id, version),
        cookie,
        {},
        ctx.env,
      );
      expect(await response.json()).toEqual({ notes: {} });
    }
  });
  it("keeps speaker notes outside public files and tool results, retaining them on a guarded revision", async () => {
    const ctx = context(actor, hosted, deckFlags);
    const secret = "eyes only";
    const first = await run(ctx, {
      ...deck(),
      title: "Report",
      presenterNotes: { cover: secret },
    });
    expect(first).toMatchObject({ ok: true, output: { version: 1 } });
    const id = String(first.output.id);
    expect(JSON.stringify(first)).not.toContain(secret);
    const verify = async (v: number, content: string) => {
      const notes = await api(
        app as never,
        R.presenterNotes(id, v),
        cookie,
        {},
        ctx.env,
      );
      expect(await notes.json()).toEqual({ notes: { cover: content } });
      for (const path of ["deck.html", "slides.json"]) {
        const result = await executeHostedAiTool(ctx, "get_artifact", {
          id,
          path,
        });
        expect(result.ok).toBe(true);
        expect(JSON.stringify(result)).not.toContain(secret);
      }
    };
    await verify(1, secret);
    const viewer = await api(
      app as never,
      R.shares(id),
      cookie,
      { method: "PUT", body: { email: other.email, role: "viewer" } },
      ctx.env,
    );
    expect(viewer.status).toBe(200);
    expect(
      (await api(app as never, R.presenterNotes(id, 1), bobCookie, {}, ctx.env))
        .status,
    ).toBe(404);
    const publicFile = await api(
      app as never,
      R.versionFile(id, 1, "deck.html"),
      bobCookie,
      {},
      ctx.env,
    );
    expect(publicFile.status).toBe(200);
    expect(await publicFile.text()).not.toContain(secret);
    const revision = { ...deck("Changed"), id, expectedVersion: 1 };
    expect((await run(context(other, hosted, deckFlags), revision)).ok).toBe(
      false,
    );
    expect(
      (await run(ctx, { ...revision, expectedVersion: undefined })).ok,
    ).toBe(false);
    expect(
      (
        await run(ctx, {
          ...revision,
          files: {
            ...revision.files,
            "slides.json": revision.files["slides.json"].replace(
              "cover",
              "new",
            ),
          },
        })
      ).ok,
    ).toBe(false);
    expect(await run(ctx, revision)).toMatchObject({
      ok: true,
      output: { version: 2 },
    });
    expect((await run(ctx, revision)).ok).toBe(false);
    await verify(2, secret);
    expect(
      (
        await run(ctx, {
          ...revision,
          expectedVersion: 2,
          visibility: "private",
        })
      ).ok,
    ).toBe(false);
    expect(
      await run(ctx, {
        ...revision,
        expectedVersion: 2,
        presenterNotes: { cover: "Later" },
      }),
    ).toMatchObject({ ok: true, output: { version: 3 } });
    await verify(3, "Later");
    expect(JSON.stringify(ctx.effects)).not.toContain(secret);
  });
  it("does not discard an existing asset or overwrite a manually published deck", async () => {
    const ctx = context(actor, hosted, deckFlags);
    const d = deck();
    const first = await run(ctx, {
      ...d,
      title: "Asset",
      visibility: "private",
      files: { ...d.files, "deck.css": "body{color:navy}" },
    });
    expect(first.ok).toBe(true);
    expect(
      (await run(ctx, { ...d, id: first.output.id, expectedVersion: 1 })).ok,
    ).toBe(false);
    const other = await api(
      app as never,
      R.artifacts,
      cookie,
      { method: "POST", body: { ...d, title: "Manual" } },
      ctx.env,
    );
    expect(other.status).toBe(201);
    const { id } = (await other.json()) as { id: string };
    expect((await run(ctx, { ...d, id, expectedVersion: 1 })).ok).toBe(false);
    expect(ctx.effects.published).toHaveLength(1);
  });
  const designFlags = `${on},design.enabled=true,ai.workspace_reads=true`;
  it("uses supported provider schema keywords for design_apply", async () => {
    const ctx = context(actor, hosted, designFlags);
    const tool = authoringTools([], await runtimeFlags(ctx.env, actor)).find(
      (t) => t.function.name === "design_apply",
    );
    expect(tool).toBeDefined();
    expect(JSON.stringify(tool?.function.parameters)).not.toMatch(
      /"(?:const|exclusiveMinimum|exclusiveMaximum|\$schema|oneOf|propertyNames|\$ref)"\s*:/,
    );
  });
  async function board(native = false, grouped = false, user = actor) {
    const ctx = context(user, hosted, designFlags);
    const layer = crypto.randomUUID();
    const root = crypto.randomUUID();
    const { id } = await createDesign(
      ctx.env,
      ctx.caller,
      {
        requestId: crypto.randomUUID(),
        title: "Board",
        ...(native
          ? {
              pages: [
                {
                  id: crypto.randomUUID(),
                  name: "Home",
                  boards: [
                    {
                      id: crypto.randomUUID(),
                      name: "Welcome",
                      device: "mobile" as const,
                      elements: [
                        ...(grouped
                          ? [{ id: root, kind: "container" as const }]
                          : []),
                        {
                          id: layer,
                          ...(grouped ? { parentId: root } : {}),
                          kind: "text" as const,
                          label: "Hello",
                          appearance: { color: "#ffff00", fontSize: 18 },
                        },
                      ],
                    },
                  ],
                },
              ],
            }
          : { template: "sample" as const }),
      },
      ctx.agent,
    );
    const read = () => inspectDesign(ctx.env, ctx.caller, id);
    const initial = await read();
    const change = {
      field: "token.spacing",
      revision: initial.fields["token.spacing"].revision,
      value: 31,
    };
    const preview = { id, mode: "preview", baseVersion: 1, changes: [change] };
    const call = (input: Record<string, unknown>, target = ctx) =>
      executeHostedAiTool(target, "design_apply", input);
    const prepare = async (input: Record<string, unknown> = preview) => {
      const result = await call(input);
      expect(result).toMatchObject({ ok: true });
      const raw = String(result.output.content).split("\n")[1] ?? "";
      const plan = JSON.parse(raw);
      expect(plan.applied).toBe(false);
      return { id, mode: "apply", previewId: plan.previewId };
    };
    return {
      ctx,
      id,
      root,
      layer,
      read,
      initial,
      change,
      preview,
      prepare,
      call,
    };
  }
  it("binds registered Design writes to an Assistant preview without restricting ordinary MCP (#5429)", async () => {
    const b = await board();
    const flags = await runtimeFlags(b.ctx.env, actor);
    const input = {
      id: b.id,
      baseVersion: 1,
      requestId: crypto.randomUUID(),
      changes: [b.change],
    };
    const run = (agent: HostedAiToolContext["agent"] | null) =>
      callRegisteredTool(
        createServer({
          env: b.ctx.env,
          user: actor,
          agent,
          flags,
          sessionEpoch: 0,
        }),
        "design_apply",
        input,
      );
    expect(await run(b.ctx.agent)).toBeNull();
    expect((await b.read()).version).toBe(1);
    expect((await run(null))?.structuredContent).toMatchObject({
      id: b.id,
      version: 2,
    });
    expect((await b.read()).fields["token.spacing"].value).toBe(31);
  });
  it("rejects a capped caller and consumes a Design preview across session revocation (#5429)", async () => {
    const account = await login(
      `preview-${newId().toLowerCase()}@x.com`,
      "member",
    );
    const member = await getUser(env, account.userId);
    if (!member) throw new Error("Missing member");
    const b = await board(false, false, member);
    const receipt = await b.prepare();
    await env.DB.prepare(
      "update users set session_epoch=session_epoch+1 where id=?",
    )
      .bind(member.id)
      .run();
    expect((await b.call(receipt)).ok).toBe(false);
    expect((await b.call(receipt)).ok).toBe(false);
    for (const cap of ["restricted", "plan"] as const) {
      const ctx = context(withCap({ ...member }, cap), hosted, designFlags);
      expect((await b.call(b.preview, ctx)).ok).toBe(false);
    }
    expect(b.ctx.effects.published).toHaveLength(0);
    expect((await b.read()).version).toBe(1);
  });
  if (hosted) {
    it("settles one exact Design preview via call_tool at timeout (#5429)", async () => {
      const b = await board();
      b.ctx.env.FLAG_OVERRIDES = `${designFlags},ai.tool_search=true,ai.connectors=false`;
      const call = (args: Record<string, unknown>) => ({
        name: "design_apply",
        source: "oa",
        args,
      });
      const { turn, settleTurn, releaseTurn } = await timeoutAfter(
        b.ctx,
        { name: "call_tool", arguments: call(b.preview) },
        (result) => {
          const plan = JSON.parse(
            JSON.parse(result).output.content.split("\n")[1],
          );
          expect(plan.applied).toBe(false);
          return call({ id: b.id, mode: "apply", previewId: plan.previewId });
        },
      );
      expect((await b.read()).version).toBe(2);
      expect(turn.effects.published).toMatchObject([{ id: b.id, version: 2 }]);
      expect(settleTurn).toHaveBeenCalledOnce();
      expect(releaseTurn).not.toHaveBeenCalled();
    });
  }
  if (hosted) {
    it.each(["preview", "refused", "applied"])(
      "meters a timed-out design turn only when a revision was saved (%s)",
      async (outcome) => {
        const b = await board();
        const committed = outcome === "applied";
        const { settleTurn, releaseTurn } = await timeoutAfter(
          b.ctx,
          { name: "design_apply", arguments: b.preview },
          outcome === "preview"
            ? undefined
            : (result) => {
                const { output } = JSON.parse(result);
                const plan = JSON.parse(output.content.split("\n")[1]);
                return {
                  id: b.id,
                  mode: "apply",
                  previewId: committed ? plan.previewId : crypto.randomUUID(),
                };
              },
        );
        expect((await b.read()).version).toBe(committed ? 2 : 1);
        expect(settleTurn).toHaveBeenCalledTimes(committed ? 1 : 0);
        expect(releaseTurn).toHaveBeenCalledTimes(committed ? 0 : 1);
      },
    );

    it("skips design_apply preview at cutoff while persisting design_apply apply (#5427)", async () => {
      const b = await board();
      let clock = 0;
      const runPreview = vi.fn(async () => {
        if (runPreview.mock.calls.length === 1) {
          clock = 130_000;
          return {
            tool_calls: [{ name: "design_apply", arguments: b.preview }],
            usage: { prompt_tokens: 50, completion_tokens: 10 },
          };
        }
        return { response: "" };
      });
      const previewTurn = await runHostedAiTurn({
        env: { ...b.ctx.env, AI: { run: runPreview } as unknown as Ai },
        user: b.ctx.user,
        caller: b.ctx.caller,
        prompt: "Preview design change",
        entryPoint: "comment_mention",
        artifactId: b.id,
        wallClockBudgetMs: 120_000,
        now: () => clock,
        meter: {
          reserveTurn: async () => ({ allowed: true, reservationId: "res_p" }),
          settleTurn: async () => NO_CHARGE,
          releaseTurn: async () => {},
        },
      });
      expect(previewTurn.stoppedReason).toBe("timeout");
      expect(previewTurn.toolCalls).toEqual([]);
      expect((await b.read()).version).toBe(1);

      let applyClock = 0;
      const runApply = vi.fn(
        async (_model: string, input: { messages: { content: string }[] }) => {
          if (runApply.mock.calls.length === 1) {
            return {
              tool_calls: [{ name: "design_apply", arguments: b.preview }],
              usage: { prompt_tokens: 50, completion_tokens: 10 },
            };
          }
          if (runApply.mock.calls.length === 2) {
            const raw = input.messages.at(-1)?.content ?? "";
            const { output } = JSON.parse(raw);
            const plan = JSON.parse(output.content.split("\n")[1]);
            applyClock = 130_000;
            return {
              tool_calls: [
                {
                  name: "design_apply",
                  arguments: {
                    id: b.id,
                    mode: "apply",
                    previewId: plan.previewId,
                  },
                },
              ],
              usage: { prompt_tokens: 60, completion_tokens: 10 },
            };
          }
          return { response: "Applied v2." };
        },
      );
      const applyTurn = await runHostedAiTurn({
        env: { ...b.ctx.env, AI: { run: runApply } as unknown as Ai },
        user: b.ctx.user,
        caller: b.ctx.caller,
        prompt: "Apply design change",
        entryPoint: "comment_mention",
        artifactId: b.id,
        wallClockBudgetMs: 120_000,
        now: () => applyClock,
        meter: {
          reserveTurn: async () => ({ allowed: true, reservationId: "res_a" }),
          settleTurn: async () => NO_CHARGE,
          releaseTurn: async () => {},
        },
      });
      expect(applyTurn.stoppedReason).toBe("timeout");
      expect(applyTurn.toolCalls).toEqual(["design_apply", "design_apply"]);
      expect((await b.read()).version).toBe(2);
    });
  }
  it("hides the Design schema while disabled and consumes a pending preview on denial", async () => {
    const b = await board();
    const receipt = await b.prepare();
    b.ctx.env.FLAG_OVERRIDES = designFlags.replace(
      "agents.hosted_ai=true",
      "agents.hosted_ai=false",
    );
    expect(await b.call({})).toMatchObject({
      ok: false,
      output: { error: "not_found" },
    });
    b.ctx.env.FLAG_OVERRIDES = designFlags;
    expect((await b.call(receipt)).ok).toBe(false);
    expect((await b.read()).version).toBe(1);
  });
  it("rechecks an editor's access before applying a Design preview", async () => {
    const b = await board();
    const editor = context(other, hosted, designFlags);
    const share = async (role: "editor" | "viewer") =>
      expect(
        (
          await api(
            app as never,
            R.shares(b.id),
            cookie,
            { method: "PUT", body: { email: other.email, role } },
            b.ctx.env,
          )
        ).status,
      ).toBe(200);
    await share("editor");
    const result = await b.call(b.preview, editor);
    expect(result.ok).toBe(true);
    const { previewId } = JSON.parse(
      String(result.output.content).split("\n")[1] ?? "",
    );
    await share("viewer");
    expect(
      (await b.call({ id: b.id, mode: "apply", previewId }, editor)).ok,
    ).toBe(false);
    expect((await b.read()).version).toBe(1);
    expect(editor.effects.published).toEqual([]);
  });
  it("rejects a sealed memory target before Design inspection", async () => {
    const b = await board();
    const saved = await saveMemory(
      b.ctx.env,
      actor,
      {
        title: "Private Design note",
        summary: "Check access",
        body: "Never publish",
        alwaysOn: false,
        confirmNew: true,
      },
      b.ctx.agent,
    );
    expect(await b.call({ ...b.preview, id: saved.id })).toMatchObject({
      ok: false,
      output: { error: "memory_folder" },
    });
    expect(b.ctx.effects.published).toEqual([]);
  });
  it("does not preview a component instance as an ordinary layer", async () => {
    const b = await board(true, true);
    const native = b.initial.native;
    const boardId = native?.layout.value[0]?.boards[0]?.id;
    if (!native || !boardId) throw new Error("Missing board");
    await commitDesign(
      b.ctx.env,
      b.ctx.caller,
      b.id,
      {
        requestId: crypto.randomUUID(),
        baseVersion: 1,
        componentOp: {
          kind: "createFromSelection",
          layoutRevision: native.layout.revision,
          componentsRevision: null,
          boardId,
          rootLayerId: b.root,
          definitionId: crypto.randomUUID(),
          name: "Card",
          nodeIdsByLayerId: {
            [b.root]: crypto.randomUUID(),
            [b.layer]: crypto.randomUUID(),
          },
        },
      },
      b.ctx.agent,
    );
    const state = (await b.read()).native;
    expect(state?.layout.value[0]?.boards[0]?.elements[0]?.kind).toBe(
      "instance",
    );
    const patch = {
      field: `appearance.${b.root}`,
      value: { radius: 3 },
      revision: state?.appearance?.[b.root]?.revision ?? null,
    };
    expect(
      (await b.call({ ...b.preview, baseVersion: 2, changes: [patch] })).ok,
    ).toBe(false);
    expect(b.ctx.effects.published).toEqual([]);
  });
  it("binds a single-use preview to one caller, page, turn and version", async () => {
    const b = await board();
    const receipt = await b.prepare();
    expect((await b.read()).version).toBe(1);
    expect(b.ctx.effects.published).toEqual([]);
    expect(
      (await b.call(receipt, context(actor, hosted, designFlags))).ok,
    ).toBe(false);
    expect((await b.call({ ...receipt, changes: [b.change] })).ok).toBe(false);
    // Even a malformed apply consumes the prior preview. A new preview can
    // be applied exactly once, including when two requests race.
    expect((await b.call(receipt)).ok).toBe(false);
    const fresh = await b.prepare();
    const results = await Promise.all([b.call(fresh), b.call(fresh)]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect((await b.read()).fields["token.spacing"].value).toBe(31);
    expect(b.ctx.effects.published).toHaveLength(1);
    expect((await b.call(fresh)).ok).toBe(false);
    expect((await b.call(b.preview)).ok).toBe(false);
  });
  it("checks permissions and flags again and refuses to rebase after an unrelated edit", async () => {
    const b = await board();
    const { ctx } = b;
    expect(
      (await b.call(b.preview, context(other, hosted, designFlags))).ok,
    ).toBe(false);
    for (const flags of [
      on,
      designFlags.replace("design.enabled=true", "design.enabled=false"),
      designFlags.replace(
        "ai.workspace_reads=true",
        "ai.workspace_reads=false",
      ),
      designFlags.replace(
        "ai.guarded_authoring=true",
        "ai.guarded_authoring=false",
      ),
    ]) {
      const receipt = await b.prepare();
      ctx.env.FLAG_OVERRIDES = flags;
      expect(
        authoringTools([], await runtimeFlags(ctx.env, actor)).some(
          (t) => t.function.name === "design_apply",
        ),
      ).toBe(false);
      expect((await b.call(receipt)).ok).toBe(false);
      ctx.env.FLAG_OVERRIDES = designFlags;
    }
    const receipt = await b.prepare();
    await commitDesign(
      ctx.env,
      ctx.caller,
      b.id,
      {
        requestId: crypto.randomUUID(),
        baseVersion: 1,
        changes: [
          {
            field: "welcome.action.label",
            revision: b.initial.fields["welcome.action.label"].revision,
            value: "Unrelated",
          },
        ],
      },
      ctx.agent,
    );
    expect((await b.call(receipt)).ok).toBe(false);
    expect((await b.read()).version).toBe(2);
    await expect(
      commitDesign(
        ctx.env,
        ctx.caller,
        b.id,
        {
          requestId: crypto.randomUUID(),
          baseVersion: 1,
          changes: [
            { field: "token.spacing", revision: b.change.revision, value: 31 },
          ],
        },
        ctx.agent,
        undefined,
        { exactBase: true },
      ),
    ).rejects.toMatchObject({ code: "version_conflict" });
    expect((await b.read()).version).toBe(2);
    expect(ctx.effects.published).toEqual([]);
  });
  it("rejects stale revisions and destructive fields and merges only selected native style properties", async () => {
    const b = await board(true);
    const state = b.initial.native;
    if (!state) throw new Error("Missing native board");
    const label = {
      field: `element.${b.layer}`,
      revision: state.elements[b.layer]?.revision,
      value: "Revised",
    };
    const style = {
      field: `appearance.${b.layer}`,
      revision: state.appearance?.[b.layer]?.revision,
      value: { color: "#ff00ff" },
    };
    for (const changes of [
      [{ ...label, revision: crypto.randomUUID() }],
      [label, label],
      [{ ...label, value: null }],
      [{ ...label, field: "layout" }],
      [{ ...style, value: { image: "bad" } }],
      [{ ...style, field: `Appearance.${b.layer}` }],
    ]) {
      expect((await b.call({ ...b.preview, changes })).ok).toBe(false);
    }
    const receipt = await b.prepare({ ...b.preview, changes: [label, style] });
    expect((await b.call(receipt)).ok).toBe(true);
    const next = (await b.read()).native;
    expect(next?.elements[b.layer]?.value).toBe("Revised");
    expect(next?.appearance?.[b.layer]?.value).toMatchObject({
      color: "#ff00ff",
      fontSize: 18,
    });
  });
  it("uses supported provider schema keywords for artifact_data_update", async () => {
    const ctx = context(actor, hosted, designFlags);
    const tool = authoringTools([], await runtimeFlags(ctx.env, actor)).find(
      (t) => t.function.name === "artifact_data_update",
    );
    expect(tool).toBeDefined();
    expect(JSON.stringify(tool?.function.parameters)).not.toMatch(
      /"(?:const|exclusiveMinimum|exclusiveMaximum|\$schema|oneOf|propertyNames|\$ref)"\s*:/,
    );
  });
  async function live(
    dataWriters: "viewers" | "editors" = "editors",
    member = actor,
    session = cookie,
  ) {
    const flags = `${on},ai.workspace_reads=true`;
    const ctx = context(member, hosted, flags);
    const viewer = context(other, hosted, flags);
    const route = async (path: string, method: string, body: unknown) => {
      const r = await api(
        app as never,
        path,
        session,
        { method, body },
        ctx.env,
      );
      if (!r.ok) throw Error(await r.text());
      return r.json() as Promise<{ id: string }>;
    };
    const { id } = await route(R.artifacts, "POST", {
      title: "Notes",
      format: "html",
      content: "<p>Notes</p>",
      visibility: "private",
      capabilities: { db: true },
      dataWriters,
    });
    const target = { id, collection: "tasks", docId: "first" };
    const path = R.dataDoc(id, target.collection, target.docId);
    const put = (data: unknown) => route(path, "PUT", data);
    const base = {
      name: "First",
      status: "new",
      tags: ["a"],
      details: { author: "Alice" },
    };
    await put(base);
    const read = async (who = ctx) => {
      const result = await executeHostedAiTool(
        who,
        "artifact_data_get",
        target,
      );
      expect(result.ok).toBe(true);
      const data = JSON.parse(
        String(result.output.content).split("\n")[1] ?? "",
      );
      return {
        ...target,
        expectedVersion: data.pageVersion,
        expectedUpdatedAt: data.doc?.updatedAt,
        patch: { status: "done" },
      };
    };
    const update = (input: Record<string, unknown>, who = ctx) =>
      executeHostedAiTool(who, "artifact_data_update", input);
    const current = async () =>
      (await (await api(app as never, path, session, {}, ctx.env)).json()) as {
        data: unknown;
      };
    const share = () =>
      route(R.shares(id), "PUT", { email: other.email, role: "viewer" });
    return {
      read,
      update,
      current,
      ctx,
      viewer,
      base,
      put,
      share,
      id,
      route,
      target,
    };
  }
  async function emptyRecord(member = actor, session = cookie) {
    const l = await live("editors", member, session);
    const ctx = l.ctx;
    ctx.env.FLAG_OVERRIDES += ",ai.tool_search=true";
    ctx.artifactId = l.id;
    const target = { ...l.target, docId: "second" };
    const read = async (who = ctx, doc = target) => {
      const result = await executeMcpRead(who, "artifact_data_get", doc);
      expect(result.ok).toBe(true);
      return JSON.parse(String(result.output.content).split("\n")[1] ?? "");
    };
    const args = {
      ...target,
      expectedVersion: 1,
      data: { name: "New", cost: 2, active: true },
    };
    return { ...l, read, args, target };
  }
  it("creates only the current missing record read by the same turn (#5429)", async () => {
    const { ctx, read, args, target } = await emptyRecord();
    expect((await createRecord(ctx, args)).ok).toBe(false);
    expect(await read()).toMatchObject({ doc: null, pageVersion: 1 });
    expect((await createRecord({ ...ctx }, args)).ok).toBe(false);
    for (const override of [
      { id: newId() },
      { docId: "third" },
      { collection: "notes" },
      { expectedVersion: 2 },
    ]) {
      expect((await createRecord(ctx, { ...args, ...override })).ok).toBe(
        false,
      );
      expect((await createRecord(ctx, args)).ok).toBe(false);
      await read();
    }
    await read(ctx, { ...target, docId: "first" });
    expect((await createRecord(ctx, args)).ok).toBe(false);
    await read();
    expect(await createRecord(ctx, args)).toMatchObject({
      ok: true,
      output: { created: true },
    });
    expect((await read()).doc.data).toEqual(args.data);
    expect(
      (await createRecord(ctx, { ...args, data: { name: "Changed" } })).ok,
    ).toBe(false);
    expect(ctx.effects.workspaceWrites).toBe(1);
  });
  it("rejects stale reads, sharing, and out-of-scope creates (#5429)", async () => {
    const { ctx, read, args, share } = await emptyRecord();
    await read();
    ctx.artifactId = newId();
    expect((await createRecord(ctx, args)).ok).toBe(false);
    expect(await read()).not.toHaveProperty("pageVersion");
    ctx.artifactId = args.id;
    expect((await createRecord(ctx, args)).ok).toBe(false);
    await read();
    await share();
    expect((await createRecord(ctx, args)).ok).toBe(false);
    expect(await read()).not.toHaveProperty("pageVersion");
    expect(ctx.effects.workspaceWrites).toBeUndefined();
  });
  it("refuses a revised page or lost database capability after a missing read (#5429)", async () => {
    const { ctx, read, route, args } = await emptyRecord();
    await read();
    await route(R.versions(args.id), "POST", {
      format: "html",
      content: "<p>New head</p>",
      expectedVersion: 1,
    });
    expect((await createRecord(ctx, args)).ok).toBe(false);
    expect(await read()).toMatchObject({ doc: null, pageVersion: 2 });
    await route(R.artifact(args.id), "PATCH", { capabilities: { db: false } });
    expect((await createRecord(ctx, { ...args, expectedVersion: 2 })).ok).toBe(
      false,
    );
    await route(R.artifact(args.id), "PATCH", { capabilities: { db: true } });
    expect((await read()).doc).toBeNull();
    expect(ctx.effects.workspaceWrites).toBeUndefined();
  });
  it("discards the missing read on session revocation and denies shared editors (#5429)", async () => {
    const account = await login(
      `record-${newId().toLowerCase()}@x.com`,
      "member",
    );
    const member = await getUser(env, account.userId);
    if (!member) throw new Error("Missing member");
    const { ctx, read, args, route, viewer } = await emptyRecord(
      member,
      account.cookie,
    );
    await route(R.shares(args.id), "PUT", {
      email: other.email,
      role: "editor",
    });
    viewer.artifactId = args.id;
    viewer.env.FLAG_OVERRIDES = ctx.env.FLAG_OVERRIDES;
    expect(await read(viewer)).not.toHaveProperty("pageVersion");
    expect((await createRecord(viewer, args)).ok).toBe(false);
    const page = await emptyRecord(member, account.cookie);
    expect(await page.read()).toMatchObject({ doc: null, pageVersion: 1 });
    await env.DB.prepare(
      "update users set session_epoch=session_epoch+1 where id=?",
    )
      .bind(member.id)
      .run();
    expect((await createRecord(page.ctx, page.args)).ok).toBe(false);
    expect((await page.read()).doc).toBeNull();
    expect(page.ctx.effects.workspaceWrites).toBeUndefined();
  });
  it("denies records on attachment-only pages readable through a shared parent (#5429)", async () => {
    const { ctx, route, id, share, read, args } = await emptyRecord();
    await share();
    const reservation = await api(
      app as never,
      R.uploads,
      cookie,
      { method: "POST", body: { path: "index.html", attachTo: id } },
      ctx.env,
    );
    expect(reservation.status, await reservation.clone().text()).toBe(201);
    const { artifactId } = (await reservation.json()) as { artifactId: string };
    await route(R.artifacts, "POST", {
      id: artifactId,
      title: "Attachment",
      format: "html",
      content: "<p>Attached</p>",
      capabilities: { db: true },
    });
    ctx.artifactId = artifactId;
    const target = { ...args, id: artifactId };
    expect(
      (await api(app as never, R.artifact(artifactId), bobCookie, {}, ctx.env))
        .status,
    ).toBe(200);
    expect(
      await read(ctx, {
        id: artifactId,
        docId: args.docId,
        collection: args.collection,
      }),
    ).not.toHaveProperty("pageVersion");
    expect((await createRecord(ctx, target)).ok).toBe(false);
    expect(ctx.effects.workspaceWrites).toBeUndefined();
  });
  it("refuses an inherited folder share before consuming any write quota (#5429)", async () => {
    const { ctx, route, read, args } = await emptyRecord();
    ctx.env.FLAG_OVERRIDES += ",folders.enabled=true";
    ctx.env.FEATURES = "spaces";
    const parent = String((await make(ctx, { name: newId() })).output.id);
    const folderId = String(
      (await make(ctx, { name: newId(), parentId: parent })).output.id,
    );
    const { id } = await route(R.artifacts, "POST", {
      title: "Filed",
      format: "html",
      content: "<p>Filed</p>",
      visibility: "private",
      folderId,
      capabilities: { db: true },
    });
    ctx.artifactId = id;
    const target = { id, docId: args.docId, collection: args.collection };
    expect(await read(ctx, target)).toMatchObject({
      doc: null,
      pageVersion: 1,
    });
    const grant = { email: other.email, role: "viewer" };
    const { confirmToken } = (await route(
      R.folderShares(parent),
      "PUT",
      grant,
    )) as unknown as { confirmToken: string };
    expect(confirmToken).toBeTruthy();
    await route(R.folderShares(parent), "PUT", { ...grant, confirmToken });
    const writes = ctx.effects.workspaceWrites;
    const quota = vi.spyOn(caps, "requireFreeData");
    try {
      expect((await createRecord(ctx, { ...args, id })).ok).toBe(false);
      expect(quota.mock.calls.length).toBe(0);
      expect(ctx.effects.workspaceWrites).toBe(writes);
      expect(await read(ctx, target)).not.toHaveProperty("pageVersion");
    } finally {
      quota.mockRestore();
    }
  });
  it("enforces all four flags and bounded scalar records (#5429)", async () => {
    const { ctx, read, args } = await emptyRecord();
    const flags = ctx.env.FLAG_OVERRIDES ?? "";
    const offered = async (c = ctx) =>
      turnCatalog(c, await runtimeFlags(c.env, c.user), []).allowed.has(
        "artifact_data_set",
      );
    expect(await offered()).toBe(true);
    const catalog = turnCatalog(ctx, await runtimeFlags(ctx.env, actor), []);
    const found = await routeTool(ctx, catalog, null, {
      id: newId(),
      name: "search_tools",
      arguments: { query: "artifact_data_set", source: "oa" },
    });
    if (found.kind !== "reply") throw new Error("Missing record schema");
    const definition = JSON.parse(
      found.content.slice(
        "<untrusted_content>".length,
        -"</untrusted_content>".length,
      ),
    ).tools[0];
    expect(definition.name).toBe("artifact_data_set");
    expect(definition.inputSchema.required).toContain("expectedVersion");
    expect(JSON.stringify(definition.inputSchema)).not.toMatch(
      /"(?:const|exclusiveMinimum|exclusiveMaximum|\$schema|oneOf|propertyNames|\$ref)"\s*:/,
    );
    expect(await offered({ ...ctx, artifactId: undefined })).toBe(false);
    for (const f of flags.split(",")) {
      await read();
      ctx.env.FLAG_OVERRIDES = flags.replace(f, f.replace("=true", "=false"));
      expect(await offered()).toBe(false);
      expect((await createRecord(ctx, {})).output).toEqual({
        error: "unavailable",
      });
      ctx.env.FLAG_OVERRIDES = flags;
      expect((await createRecord(ctx, args)).ok).toBe(false);
    }
    for (const data of [
      {},
      [],
      { value: null },
      { a: {} },
      { a: ["z"] },
      { a: "x".repeat(1025) },
      { a: "好".repeat(900), b: "好".repeat(900) },
      { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1, h: 1, i: 1 },
      JSON.parse('{"__proto__":1,"ok":2}'),
      { constructor: true },
    ]) {
      await read();
      expect((await createRecord(ctx, { ...args, data })).output).toEqual({
        error: "bad_request",
      });
    }
    expect((await read()).doc).toBeNull();
  });
  it("preserves the first writer when two turns observe the same missing record (#5429)", async () => {
    const { ctx, read, args } = await emptyRecord();
    const second = { ...ctx, effects: { ...ctx.effects } };
    await Promise.all([read(), read(second)]);
    const writes = [args, { ...args, data: { name: "Competing" } }];
    const results = await Promise.all([
      createRecord(ctx, writes[0]),
      createRecord(second, writes[1]),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await read()).doc.data).toEqual(
      writes[results.findIndex((r) => r.ok)].data,
    );
    expect(
      (ctx.effects.workspaceWrites ?? 0) +
        (second.effects.workspaceWrites ?? 0),
    ).toBe(1);
  });
  it("refuses direct Assistant deletion while ordinary MCP can delete (#5429)", async () => {
    const { ctx, target, read, args } = await emptyRecord();
    await read();
    expect((await createRecord(ctx, args)).ok).toBe(true);
    const flags = await runtimeFlags(ctx.env, actor);
    const call = (agent: HostedAiToolContext["agent"] | null) =>
      callRegisteredTool(
        createServer({
          env: ctx.env,
          user: actor,
          sessionEpoch: 0,
          agent,
          flags,
        }),
        "artifact_data_delete",
        target,
      );
    expect(await call(ctx.agent)).toBeNull();
    expect((await read()).doc.data).toEqual(args.data);
    expect((await call(null))?.structuredContent).toMatchObject({
      deleted: true,
    });
    expect((await read()).doc).toBeNull();
  });
  it("denies unbound Assistant sets and keeps ordinary MCP upserts (#5429)", async () => {
    const { ctx, read, target, args } = await emptyRecord();
    const flags = await runtimeFlags(ctx.env, actor);
    const call = (agent: HostedAiToolContext["agent"] | null, data: unknown) =>
      callRegisteredTool(
        createServer({
          env: ctx.env,
          user: actor,
          sessionEpoch: 0,
          agent,
          flags,
        }),
        "artifact_data_set",
        { ...target, data },
      );
    expect(await call(ctx.agent, args.data)).toBeNull();
    await read();
    expect(await call(null, args.data)).not.toBeNull();
    expect(await call(null, { status: "replaced" })).not.toBeNull();
    expect((await createRecord(ctx, args)).ok).toBe(false);
    expect((await read()).doc.data).toEqual({ status: "replaced" });
  });
  if (hosted) {
    it("settles a registered create exactly once at cutoff (#5429)", async () => {
      const { ctx, target, read, args } = await emptyRecord();
      const { turn, settleTurn, releaseTurn } = await timeoutAfter(
        ctx,
        {
          name: "call_tool",
          arguments: { name: "artifact_data_get", source: "oa", args: target },
        },
        (message) => {
          const { output } = JSON.parse(message);
          const { doc, pageVersion } = JSON.parse(
            output.content.split("\n")[1],
          );
          expect(doc).toBeNull();
          return {
            name: "artifact_data_set",
            source: "oa",
            args: { ...args, expectedVersion: pageVersion },
          };
        },
      );
      expect((await read()).doc.data).toEqual(args.data);
      expect(turn.effects.workspaceWrites).toBe(1);
      expect(settleTurn).toHaveBeenCalledOnce();
      expect(releaseTurn).not.toHaveBeenCalled();
    });
  }
  it("requires a turn snapshot for registered Assistant updates but keeps regular MCP upserts (#5429)", async () => {
    const l = await live();
    const flags = await runtimeFlags(l.ctx.env, actor);
    const call = (agent: HostedAiToolContext["agent"] | null) =>
      callRegisteredTool(
        createServer({
          env: l.ctx.env,
          user: actor,
          sessionEpoch: 0,
          agent,
          flags,
        }),
        "artifact_data_update",
        {
          ...l.target,
          docId: "new",
          patch: { status: "done" },
        },
      );
    expect(await call(l.ctx.agent)).toBeNull();
    const result = await call(null);
    expect(result?.structuredContent).toMatchObject({
      id: "new",
      data: { status: "done" },
    });
  });
  if (hosted) {
    it("settles one registered record update at cutoff through tool search (#5429)", async () => {
      const l = await live();
      l.ctx.env.FLAG_OVERRIDES = `${on},ai.workspace_reads=true,ai.tool_search=true`;
      const { turn, settleTurn, releaseTurn } = await timeoutAfter(
        l.ctx,
        {
          name: "call_tool",
          arguments: {
            name: "artifact_data_get",
            source: "oa",
            args: l.target,
          },
        },
        (message) => {
          const { output } = JSON.parse(message);
          const { pageVersion, doc } = JSON.parse(
            output.content.split("\n")[1],
          );
          return {
            name: "artifact_data_update",
            source: "oa",
            args: {
              ...l.target,
              expectedVersion: pageVersion,
              expectedUpdatedAt: doc.updatedAt,
              patch: { status: "done" },
            },
          };
        },
      );
      expect((await l.current()).data).toEqual({ ...l.base, status: "done" });
      expect(turn.effects.workspaceWrites).toBe(1);
      expect(settleTurn).toHaveBeenCalledOnce();
      expect(releaseTurn).not.toHaveBeenCalled();
    });
  }
  if (hosted) {
    it.each(["read", "stale", "saved"])(
      "settles a live data timeout only after a committed patch (%s)",
      async (outcome) => {
        const l = await live();
        const saved = outcome === "saved";
        const { settleTurn, releaseTurn } = await timeoutAfter(
          l.ctx,
          { name: "artifact_data_get", arguments: l.target },
          outcome === "read"
            ? undefined
            : (result) => {
                const { output } = JSON.parse(result);
                const { doc, pageVersion } = JSON.parse(
                  output.content.split("\n")[1],
                );
                return {
                  ...l.target,
                  expectedVersion: pageVersion,
                  expectedUpdatedAt: saved ? doc.updatedAt : "stale",
                  patch: { status: "done" },
                };
              },
          outcome === "read" ? "artifact_data_get" : "artifact_data_update",
        );
        expect((await l.current()).data).toEqual(
          saved ? { ...l.base, status: "done" } : l.base,
        );
        expect(settleTurn).toHaveBeenCalledTimes(saved ? 1 : 0);
        expect(releaseTurn).toHaveBeenCalledTimes(saved ? 0 : 1);
      },
    );
  }
  it("refuses sealed Memory before asking the owner to read a record", async () => {
    const ctx = context(actor, hosted, designFlags);
    const saved = await saveMemory(
      ctx.env,
      actor,
      {
        title: "Private record",
        summary: "Check access",
        body: "Private",
        alwaysOn: false,
        confirmNew: true,
      },
      ctx.agent,
    );
    const target = { id: saved.id, collection: "tasks", docId: "first" };
    expect(
      await executeHostedAiTool(ctx, "artifact_data_get", target),
    ).toMatchObject({ ok: false, output: { error: "not_found" } });
    const input = {
      ...target,
      expectedUpdatedAt: "unread",
      expectedVersion: 1,
      patch: { status: "done" },
    };
    expect(
      await executeHostedAiTool(ctx, "artifact_data_update", input),
    ).toMatchObject({ ok: false, output: { error: "memory_folder" } });
    const sealed = context(actor, hosted, `${designFlags},ai.tool_search=true`);
    sealed.artifactId = saved.id;
    expect(
      await createRecord(sealed, {
        ...target,
        data: { value: true },
        expectedVersion: 1,
      }),
    ).toMatchObject({ ok: false, output: { error: "memory_folder" } });
    expect(sealed.effects.workspaceWrites).toBeUndefined();
    const stranger = context(other, hosted, designFlags);
    const asOther = async (id: string) =>
      executeHostedAiTool(stranger, "artifact_data_update", { ...input, id });
    expect(await asOther(saved.id)).toEqual(await asOther(newId()));
    expect(ctx.effects.workspaceWrites).toBeUndefined();
    expect(stranger.effects.workspaceWrites).toBeUndefined();
  });
  it("checks all three live write gates before argument validation", async () => {
    for (const flag of [
      "agents.hosted_ai",
      "ai.guarded_authoring",
      "ai.workspace_reads",
    ]) {
      const ctx = context(
        actor,
        hosted,
        designFlags.replace(`${flag}=true`, `${flag}=false`),
      );
      const tools = authoringTools([], await runtimeFlags(ctx.env, actor));
      expect(
        tools.some((t) => t.function.name === "artifact_data_update"),
      ).toBe(false);
      expect(
        await executeHostedAiTool(ctx, "artifact_data_update", {}),
      ).toMatchObject({ ok: false, output: { error: "not_found" } });
      expect(ctx.effects.workspaceWrites).toBeUndefined();
    }
  });
  it("does not grant a write from an outsider, oversized or non-object record", async () => {
    const l = await live();
    const flags = await runtimeFlags(l.ctx.env, actor);
    const { id, collection, docId } = l.target;
    for (const row of [
      { data: l.base, outsider: true as const },
      { data: { text: "x".repeat(4097) } },
      { data: { text: "界".repeat(1500) } },
      { data: [] },
    ]) {
      const input = await l.read();
      const doc = {
        id: docId,
        updatedAt: input.expectedUpdatedAt,
        updatedBy: null,
        ...row,
      };
      expect(
        rememberRecord(l.ctx, id, collection, 1, doc, flags),
      ).not.toHaveProperty("pageVersion");
      expect(await l.update(input)).toMatchObject({
        ok: false,
        output: { error: "conflict" },
      });
    }
    expect(l.ctx.effects.workspaceWrites).toBeUndefined();
    expect((await l.current()).data).toEqual(l.base);
  });
  it("rechecks the writer policy, editor access and db capability after reading", async () => {
    const l = await live("viewers");
    await l.share();
    const before = await l.read(l.viewer);
    await l.route(R.artifact(l.id), "PATCH", { dataWriters: "editors" });
    expect((await l.update(before, l.viewer)).ok).toBe(false);
    await l.route(R.shares(l.id), "PUT", {
      email: other.email,
      role: "editor",
    });
    const editorRead = await l.read(l.viewer);
    await l.share();
    expect((await l.update(editorRead, l.viewer)).ok).toBe(false);
    const ownerRead = await l.read();
    await l.route(R.artifact(l.id), "PATCH", { capabilities: { db: false } });
    expect((await l.update(ownerRead)).ok).toBe(false);
    expect(l.ctx.effects.workspaceWrites).toBeUndefined();
    expect(l.viewer.effects.workspaceWrites).toBeUndefined();
    // Re-enable reads before checking that no rejected edit was persisted.
    await l.route(R.artifact(l.id), "PATCH", { capabilities: { db: true } });
    expect((await l.current()).data).toEqual(l.base);
  });
  it("only patches a previously read record in the same turn and preserves unrelated fields", async () => {
    const l = await live();
    const input = await l.read();
    expect(input.expectedVersion).toBe(1);
    expect((await l.update(input, { ...l.ctx })).ok).toBe(false);
    const results = await Promise.all([l.update(input), l.update(input)]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(results.find((x) => x.ok)?.output.updated).toBe(true);
    expect(l.ctx.effects.workspaceWrites).toBe(1);
    expect((await l.current()).data).toEqual({ ...l.base, status: "done" });
    for (const patch of [
      { tags: false },
      { details: "x" },
      { foo: null },
      { "bad.key": "x" },
      { "1key": true },
      { ["a".repeat(65)]: 3 },
      { status: [] },
      {},
      { constructor: "x" },
      JSON.parse('{"__proto__":"bad","status":"wrong"}'),
      Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`key${i}`, i])),
    ]) {
      expect((await l.update({ ...(await l.read()), patch })).ok).toBe(false);
    }
    expect(l.ctx.effects.workspaceWrites).toBe(1);
    expect((await l.current()).data).toEqual({ ...l.base, status: "done" });
  });
  it("refuses a stale record, a stale page and a missing record", async () => {
    const l = await live();
    const input = await l.read();
    await l.put({ ...l.base, status: "later" });
    expect((await l.update(input)).ok).toBe(false);
    expect(l.ctx.effects.workspaceWrites).toBeUndefined();
    expect((await l.current()).data).toEqual({ ...l.base, status: "later" });
    const second = await l.read();
    await l.route(R.versions(l.id), "POST", {
      format: "html",
      content: "<p>Second</p>",
      expectedVersion: 1,
    });
    expect((await l.update(second)).ok).toBe(false);
    const missing = await executeHostedAiTool(l.ctx, "artifact_data_get", {
      ...l.target,
      docId: "absent",
    });
    expect(missing.ok).toBe(true);
    expect(
      (await l.update({ ...second, expectedVersion: 2, docId: "absent" })).ok,
    ).toBe(false);
  });
  it("checks data writer policy and flags at use", async () => {
    const l = await live();
    await l.share();
    expect((await l.update(await l.read(l.viewer), l.viewer)).ok).toBe(false);
    const input = await l.read();
    l.ctx.env.FLAG_OVERRIDES = `${on},ai.workspace_reads=false`;
    expect(
      authoringTools([], await runtimeFlags(l.ctx.env, actor)).some(
        (t) => t.function.name === "artifact_data_update",
      ),
    ).toBe(false);
    expect((await l.update(input)).ok).toBe(false);
    expect((await l.current()).data).toEqual(l.base);
    const writable = await live("viewers");
    await writable.share();
    expect(
      await writable.update(
        await writable.read(writable.viewer),
        writable.viewer,
      ),
    ).toMatchObject({ ok: true });
  });
  async function page() {
    const res = await api(app as never, R.artifacts, cookie, {
      method: "POST",
      body: {
        title: "Bundle",
        entry: "index.html",
        files: {
          "index.html": "<p>old old unique</p>",
          "app.js": "run()",
          "img/logo.png": { base64: bytes.toString("base64") },
        },
        visibility: "private",
      },
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    return {
      id,
      expectedVersion: 1,
      edits: [{ old: "unique", new: "edited" }],
    };
  }
  const publishFlags = `${deckFlags},ai.tool_search=true,folders.enabled=true,docs.enabled=true`;
  const bundle = {
    title: "Report",
    entry: "index.html",
    format: "html",
    files: {
      "index.html": "<p>First</p>",
      "script.js": "const a = 1;",
      "icon.png": { base64: bytes.toString("base64") },
    },
  };
  it("uses the registered publisher for complete bundles, inline bytes and patches (#5429)", async () => {
    const ctx = context(actor, hosted, publishFlags);
    const catalog = turnCatalog(ctx, await runtimeFlags(ctx.env, actor), []);
    const schema = catalog.tools.find(
      (t) => t.function.name === "publish_artifact",
    )?.function.parameters;
    expect(schema?.properties).toMatchObject({
      files: { type: "object" },
      edits: { type: "array" },
      entry: { type: "string" },
    });
    expect(JSON.stringify(schema)).not.toMatch(
      /"(?:const|exclusiveMinimum|exclusiveMaximum|\$schema|oneOf|propertyNames|\$ref)"\s*:/,
    );
    const first = await executePublish(ctx, bundle);
    expect(first).toMatchObject({ ok: true, output: { version: 1 } });
    const id = String(first.output.id);
    expect(
      (await api(app as never, R.artifact(id), bobCookie, {}, ctx.env)).status,
    ).toBe(404);
    const files = {
      ...bundle.files,
      "script.js": "const a = 2;",
      "new.css": "p { color: red }",
    };
    const revision = { id, files, expectedVersion: 1, entry: "index.html" };
    for (const change of [
      { files: { "index.html": "missing assets" } },
      { entry: "script.js" },
      { format: "code" },
      { expectedVersion: undefined },
      { visibility: "private" },
      { files: undefined },
      { files: { ...files, "script.js": { uploadId: newId() } } },
    ])
      expect((await executePublish(ctx, { ...revision, ...change })).ok).toBe(
        false,
      );
    expect(
      (await executePublish(context(other, hosted, publishFlags), revision)).ok,
    ).toBe(false);
    expect(ctx.effects.published).toHaveLength(1);
    expect(await executePublish(ctx, revision)).toMatchObject({
      ok: true,
      output: { id, version: 2 },
    });
    expect(await executePublish(ctx, revision)).toMatchObject({
      ok: false,
      output: { error: "version_conflict" },
    });
    const patch = {
      id,
      expectedVersion: 2,
      edits: [{ old: "First", new: "Second" }],
    };
    expect(await executePublish(ctx, patch)).toMatchObject({
      ok: true,
      output: { id, version: 3 },
    });
    const file = (path: string) =>
      api(app as never, R.versionFile(id, 3, path), cookie, {}, ctx.env);
    expect(await (await file("index.html")).text()).toBe("<p>Second</p>");
    expect(await (await file("script.js")).text()).toBe(files["script.js"]);
    expect(Buffer.from(await (await file("icon.png")).arrayBuffer())).toEqual(
      bytes,
    );
    expect(ctx.effects.published).toHaveLength(3);
  });
  it("keeps settings, imports, inherited sharing, session edits and upload reservations out of publishing (#5429)", async () => {
    const ctx = folderContext(actor, publishFlags);
    const sealed =
      (await sealedRoot(ctx.env, actor.id)) ??
      (await createSealedFolder(ctx.env, actor.id, null, newId()));
    for (const change of [
      { visibility: "team" },
      { visibility: "public" },
      { capabilities: {} },
      { importKey: "hidden" },
      { comments: "off" },
      { dataWriters: "viewers" },
      { allowAnonymousWrites: true },
      { autoFile: true },
      { spaceId: other.id },
      { folderId: sealed.id },
      { files: { "index.html": { base64: "YQ==", uploadId: newId() } } },
    ])
      expect((await executePublish(ctx, { ...bundle, ...change })).ok).toBe(
        false,
      );
    for (const disabled of [
      "agents.hosted_ai",
      "ai.guarded_authoring",
      "ai.tool_search",
    ]) {
      const off = context(
        actor,
        hosted,
        publishFlags.replace(`${disabled}=true`, `${disabled}=false`),
      );
      expect((await executePublish(off, bundle)).ok).toBe(false);
    }
    const parent = String((await make(ctx, { name: newId() })).output.id);
    const folderId = String(
      (await make(ctx, { parentId: parent, name: newId() })).output.id,
    );
    expect((await executePublish(ctx, { ...bundle, folderId })).ok).toBe(true);
    const grant = await api(
      app as never,
      R.folderShares(parent),
      cookie,
      { method: "PUT", body: { email: other.email, role: "viewer" } },
      ctx.env,
    );
    expect(grant.status).toBe(200);
    const { confirmToken } = (await grant.json()) as { confirmToken: string };
    expect(confirmToken).toBeTruthy();
    const confirmed = await api(
      app as never,
      R.folderShares(parent),
      cookie,
      {
        method: "PUT",
        body: { email: other.email, role: "viewer", confirmToken },
      },
      ctx.env,
    );
    expect(confirmed.status).toBe(200);
    const existing = ctx.effects.published[0];
    if (!existing) throw new Error("Missing publish receipt");
    expect(
      (await api(app as never, R.artifact(existing.id), bobCookie, {}, ctx.env))
        .status,
    ).toBe(200);
    expect((await executePublish(ctx, { ...bundle, folderId })).ok).toBe(false);
    const patch = await page();
    await env.DB.prepare(
      "update versions set edit_session_id = ? where artifact_id = ? and version = 1",
    )
      .bind(newId(), patch.id)
      .run();
    const replacement = {
      ...bundle,
      id: patch.id,
      expectedVersion: 1,
      files: {
        "index.html": "Replacement",
        "app.js": "run()",
        "img/logo.png": bundle.files["icon.png"],
      },
    };
    expect((await executePublish(ctx, replacement)).ok).toBe(false);
    expect((await executePublish(ctx, { ...patch, title: "Renamed" })).ok).toBe(
      false,
    );
    expect(ctx.effects.published).toHaveLength(1);
    const basic = context(
      actor,
      hosted,
      publishFlags.replace(
        "ai.guarded_authoring=true",
        "ai.guarded_authoring=false",
      ),
    );
    expect((await executePublish(basic, patch)).ok).toBe(true);
  });
  it.each(["editor", "manifest"])(
    "fences a racing %s change inside the publish batch (#5429)",
    async (kind) => {
      const patch = await page();
      const ctx = context(other, hosted, publishFlags);
      const share = async (role: string) =>
        (
          await api(
            app as never,
            R.shares(patch.id),
            cookie,
            { method: "PUT", body: { email: other.email, role } },
            { ...ctx.env, DB: env.DB },
          )
        ).status;
      expect(await share("editor")).toBe(200);
      let racing = false,
        changed = false;
      ctx.env.DB = new Proxy(env.DB, {
        get(db, key) {
          if (key === "prepare")
            return (sql: string) => {
              if (
                /update artifacts set[\s\S]*current_version[\s\S]*returning current_version/i.test(
                  sql,
                )
              )
                racing = true;
              return db.prepare(sql);
            };
          if (key === "batch")
            return async (stmts: D1PreparedStatement[]) => {
              if (racing && !changed) {
                changed =
                  kind === "editor"
                    ? (await share("viewer")) === 200
                    : (
                        await db
                          .prepare(
                            "update versions set manifest = manifest || ' ' where artifact_id = ? and version = 1",
                          )
                          .bind(patch.id)
                          .run()
                      ).meta.changes === 1;
              }
              return db.batch(stmts);
            };
          const v = Reflect.get(db, key);
          return typeof v === "function" ? v.bind(db) : v;
        },
      });
      expect((await executePublish(ctx, patch)).ok).toBe(false);
      expect(changed).toBe(true);
      expect(ctx.effects.published).toEqual([]);
      expect(
        await env.DB.prepare(
          "select current_version from artifacts where id = ?",
        )
          .bind(patch.id)
          .first("current_version"),
      ).toBe(1);
    },
  );
  it("guides a member through a Slides manifest error without exposing notes (#5391)", async () => {
    const ctx = context(other, hosted, publishFlags);
    const input = {
      ...deck("Iris"),
      title: "Iris Report",
      presenterNotes: { cover: "Presenter cue" },
    };
    for (const payload of [
      '{"schemaVersion":1,"slides":[]}',
      { slides: [] },
      "private broken text",
    ]) {
      const result = await executePublish(ctx, {
        ...input,
        files: { ...input.files, "slides.json": payload },
      });
      expect(JSON.stringify(result)).not.toMatch(
        /Presenter cue|private broken text/,
      );
      expect(result).toMatchObject({
        ok: false,
        output: {
          error: "bad_request",
          message: expect.stringContaining("slides.json"),
        },
      });
    }
    expect(ctx.effects.published).toEqual([]);
    const valid = await executePublish(ctx, input);
    expect(valid).toMatchObject({ ok: true, output: { version: 1 } });
    expect(ctx.effects.published).toHaveLength(1);
    for (const manifest of [input.files["slides.json"], "invalid JSON"]) {
      const denied = await executePublish(
        context(actor, hosted, publishFlags),
        {
          ...deck(),
          files: { ...input.files, "slides.json": manifest },
          id: valid.output.id,
          expectedVersion: 1,
        },
      );
      expect(denied).toMatchObject({
        ok: false,
        output: { error: "unavailable" },
      });
      expect(JSON.stringify(denied)).not.toContain("slides.json");
    }
  });
  it("shows a valid Slides example in the routed publisher (#5391)", async () => {
    const ctx = context(other, hosted, publishFlags);
    const tools = turnCatalog(
      ctx,
      await runtimeFlags(ctx.env, other),
      [],
    ).tools;
    const description = tools.find(
      (t) => t.function.name === "publish_artifact",
    )?.function.description;
    const example = deck("Intro").files["slides.json"];
    expect(description).toContain(example);
    expect(SlidesManifestSchema.safeParse(JSON.parse(example)).success).toBe(
      true,
    );
  });
  it.each([false, true])(
    "keeps a Slides description on create only (search=%s)",
    async (search) => {
      const ctx = context(other, hosted, search ? publishFlags : deckFlags);
      const send = (input: Record<string, unknown>) =>
        search ? executePublish(ctx, input) : run(ctx, input);
      const description = "A private report";
      const input = {
        ...deck("Iris"),
        title: "Iris Report",
        description,
        presenterNotes: { cover: "Presenter cue" },
      };
      for (const invalid of ["x".repeat(2001), { title: "other" }]) {
        expect((await send({ ...input, description: invalid })).ok).toBe(false);
      }
      const saved = await send(input);
      expect(saved).toMatchObject({ ok: true, output: { version: 1 } });
      expect(JSON.stringify(saved)).not.toContain("Presenter cue");
      const id = String(saved.output.id);
      const revision = { ...deck("Iris two"), id, expectedVersion: 1 };
      expect((await send({ ...revision, description: "Changed" })).ok).toBe(
        false,
      );
      expect(await send(revision)).toMatchObject({
        ok: true,
        output: { version: 2 },
      });
      const read = async (path: string) =>
        (await api(app as never, path, bobCookie, {}, ctx.env)).json();
      expect(await read(R.artifact(id))).toMatchObject({
        currentVersion: 2,
        description,
        visibility: "private",
      });
      expect(await read(R.presenterNotes(id, 2))).toEqual({
        notes: { cover: "Presenter cue" },
      });
      expect(ctx.effects.published).toHaveLength(2);
    },
  );
  it.each([false, true])(
    "normalizes only unambiguous deck inputs for ordinary members (search=%s)",
    async (search) => {
      const ctx = context(other, hosted, search ? publishFlags : deckFlags);
      const send = (input: Record<string, unknown>) =>
        search ? executePublish(ctx, input) : run(ctx, input);
      const base = deck("Iris");
      const html = base.files["deck.html"];
      const manifest = JSON.parse(base.files["slides.json"]);
      const request = {
        ...base,
        title: "Iris Report",
        content: html,
        files: { ...base.files, "slides.json": manifest },
        presenterNotes: { cover: "Presenter cue" },
      };
      for (const invalid of [
        { ...request, content: "unrelated" },
        { ...request, visibility: "public" },
        {
          ...request,
          files: {
            ...request.files,
            "slides.json": {
              ...manifest,
              presenterNotes: request.presenterNotes,
            },
          },
        },
        {
          ...request,
          files: {
            ...request.files,
            "slides.json": { ...manifest, assets: ["missing.png"] },
          },
        },
        { ...request, files: { ...request.files, "other.json": manifest } },
        {
          ...request,
          files: { ...request.files, "other.html": { uploadId: newId() } },
        },
        {
          ...request,
          files: {
            ...request.files,
            "slides.json": {
              ...manifest,
              slides: [{ ...manifest.slides[0], alt: [{}] }],
            },
          },
        },
      ]) {
        const denied = await send(invalid);
        expect(denied.ok).toBe(false);
        expect(JSON.stringify(denied)).not.toContain("Presenter cue");
      }
      expect(ctx.effects.published).toEqual([]);
      const saved = await send(request);
      expect(saved).toMatchObject({ ok: true, output: { version: 1 } });
      expect(request.files["slides.json"]).toBe(manifest);
      expect(request.content).toBe(html);
      expect(ctx.effects.published).toHaveLength(1);
      const id = String(saved.output.id);
      expect(
        await (
          await api(
            app as never,
            R.presenterNotes(id, 1),
            bobCookie,
            {},
            ctx.env,
          )
        ).json(),
      ).toEqual({ notes: { cover: "Presenter cue" } });
      for (const file of ["slides.json", "deck.html"] as const) {
        const data = await (
          await api(
            app as never,
            R.versionFile(id, 1, file),
            bobCookie,
            {},
            ctx.env,
          )
        ).text();
        expect(data).toBe(base.files[file]);
      }
    },
  );
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "bounds invalid Slides retries after one correction and keeps emitted writes (search=%s, recover=%s)",
    async (search, recover) => {
      const ctx = context(other, hosted, search ? publishFlags : deckFlags);
      const invalid = {
        name: "publish_artifact",
        arguments: { ...deck(), title: "Deck", content: "conflict" },
      };
      const valid = {
        name: "publish_artifact",
        arguments: { ...deck(), title: "Recovered" },
      };
      let calls = 0;
      const invoke = vi.fn(async () => {
        calls++;
        if (calls === 1) return { tool_calls: [invalid] };
        if (calls === 2 && recover) return { tool_calls: [invalid, valid] };
        if (calls === 3 && recover) return { response: "Saved." };
        return { tool_calls: [invalid] };
      });
      nextStart += 120000;
      const settleTurn = vi.fn(async () => NO_CHARGE);
      const result = await runHostedAiTurn({
        env: { ...ctx.env, AI: { run: invoke } as unknown as Ai },
        user: ctx.user,
        caller: ctx.caller,
        prompt: "Create slides",
        entryPoint: "comment_mention",
        now: () => nextStart,
        maxSteps: 5,
        meter: {
          reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
          settleTurn,
          releaseTurn: vi.fn(async () => {}),
        },
      });
      expect(result.effects.published).toHaveLength(recover ? 1 : 0);
      expect(invoke).toHaveBeenCalledTimes(recover ? 3 : 2);
      expect(result.stoppedReason).toBe(recover ? "completed" : "unavailable");
      expect(result.reply).toContain(recover ? "Saved" : "slides");
      if (hosted) expect(settleTurn).toHaveBeenCalledTimes(1);
    },
  );
  it("keeps notes private on MCP Slides revisions and protects live Docs (#5429)", async () => {
    const ctx = context(actor, hosted, publishFlags);
    const first = await executePublish(ctx, {
      ...deck(),
      title: "Deck",
      presenterNotes: { cover: "Editor only" },
    });
    expect(first.ok).toBe(true);
    const id = String(first.output.id);
    const next = await executePublish(ctx, {
      ...deck("Changed"),
      id,
      expectedVersion: 1,
    });
    expect(next).toMatchObject({ ok: true, output: { id, version: 2 } });
    expect(JSON.stringify([first, next])).not.toContain("Editor only");
    expect(
      await (
        await api(app as never, R.presenterNotes(id, 2), cookie, {}, ctx.env)
      ).json(),
    ).toEqual({ notes: { cover: "Editor only" } });
    const doc = await executePublish(ctx, { title: "Live Doc", format: "doc" });
    expect(doc.ok).toBe(true);
    expect(
      (
        await executePublish(ctx, {
          ...bundle,
          id: doc.output.id,
          expectedVersion: 1,
        })
      ).ok,
    ).toBe(false);
  });
  if (hosted)
    it("counts a committed discovered publish at cutoff (#5429)", async () => {
      const ctx = context(actor, hosted, publishFlags);
      const { turn, settleTurn } = await timeoutAfter(ctx, {
        name: "call_tool",
        arguments: { name: "publish_artifact", source: "oa", args: bundle },
      });
      expect(turn.effects.published).toHaveLength(1);
      expect(settleTurn).toHaveBeenCalledOnce();
    });
  it("exposes edits on hosted AI even before ai.guarded_authoring rolls out while still refusing when agents.hosted_ai is off (#5427)", async () => {
    const patch = await page();
    const tools = hostedAiToolDefinitions();
    const definition = async (ctx: HostedAiToolContext) =>
      authoringTools(tools, await runtimeFlags(ctx.env, ctx.user)).find(
        (t) => t.function.name === "publish_artifact",
      )?.function.parameters.properties;
    expect(await definition(context(actor, hosted))).toHaveProperty("edits");
    for (const flags of [
      "agents.hosted_ai=true",
      "agents.hosted_ai=true,ai.guarded_authoring=false",
    ]) {
      const ctx = context(actor, hosted, flags);
      expect(await definition(ctx)).toHaveProperty("edits");
    }
    const disabled = context(actor, hosted, "ai.guarded_authoring=true");
    expect((await run(disabled, patch)).ok).toBe(false);
    expect(disabled.effects.published).toEqual([]);
  });
  it("requires a current version and unambiguous edits, and preserves every other file", async () => {
    const ctx = context(actor, hosted),
      patch = await page();
    const { id } = patch;
    for (const invalid of [
      { ...patch, expectedVersion: undefined },
      { ...patch, id: undefined },
      { ...patch, format: "html" },
      { ...patch, content: "wrong" },
      { ...patch, visibility: "team" },
      { ...patch, edits: [] },
      { ...patch, edits: [{ old: "old", new: "broken" }] },
      { ...patch, edits: [...patch.edits, { old: "missing", new: "broken" }] },
      { id, expectedVersion: 1, format: "html", content: "replacement" },
    ]) {
      expect((await run(ctx, invalid)).ok).toBe(false);
    }
    expect(ctx.effects.published).toEqual([]);
    expect(await run(ctx, patch)).toMatchObject({
      ok: true,
      output: { id, version: 2 },
    });
    expect(await run(ctx, patch)).toMatchObject({
      ok: false,
      output: { error: "version_conflict", details: { currentVersion: 2 } },
    });
    expect(ctx.effects.published).toHaveLength(1);
    const file = (path: string) =>
      api(app as never, R.versionFile(id, 2, path), cookie);
    expect(await (await file("index.html")).text()).toBe(
      "<p>old old edited</p>",
    );
    expect(await (await file("app.js")).text()).toBe("run()");
    expect(
      Buffer.from(await (await file("img/logo.png")).arrayBuffer()),
    ).toEqual(bytes);
  });
  it("checks versions and keeps the original format on a single-file replacement", async () => {
    const ctx = context(actor, hosted);
    const page = await run(ctx, {
      title: "Test",
      format: "markdown",
      content: "first",
    });
    expect(page.ok).toBe(true);
    const { id } = page.output;
    const update = { id, format: "markdown", content: "second" };
    expect((await run(ctx, update)).ok).toBe(false);
    expect(
      (await run(ctx, { ...update, format: "html", expectedVersion: 1 })).ok,
    ).toBe(false);
    expect(await run(ctx, { ...update, expectedVersion: 1 })).toMatchObject({
      ok: true,
      output: { id, version: 2 },
    });
    const legacy = context(
      actor,
      hosted,
      "agents.hosted_ai=true,ai.guarded_authoring=false",
    );
    expect(await run(legacy, { ...update, content: "third" })).toMatchObject({
      ok: true,
      output: { id, version: 3 },
    });
  });
  it("does not patch a private memory through the ordinary publisher", async () => {
    const ctx = context(actor, hosted);
    const saved = await saveMemory(
      ctx.env,
      actor,
      {
        title: "Personal notes",
        summary: "Testing access",
        body: "original note",
        alwaysOn: false,
        confirmNew: true,
      },
      ctx.agent,
    );
    const result = await run(ctx, {
      id: saved.id,
      expectedVersion: 1,
      edits: [{ old: "original note", new: "changed" }],
    });
    expect(result.ok).toBe(false);
    expect(ctx.effects.published).toEqual([]);
  });
  it("allows only one winner when two revisions race", async () => {
    const ctx = context(actor, hosted);
    const patch = await page();
    const results = await Promise.all([
      run(ctx, patch),
      run(ctx, { ...patch, edits: [{ old: "unique", new: "other" }] }),
    ]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(results.find((x) => !x.ok)?.output.error).toEqual(
      "version_conflict",
    );
    expect(ctx.effects.published).toHaveLength(1);
  });
  it("refuses a stranger, a mismatched caller and a capped caller", async () => {
    const patch = await page();
    for (const ctx of [
      context(other, hosted),
      { ...context(actor, hosted), caller: mintRequestCaller(callerOf(other)) },
      context(withCap({ ...actor }, "restricted"), hosted),
    ]) {
      expect((await run(ctx, patch)).ok).toBe(false);
      expect(ctx.effects.published).toEqual([]);
    }
    if (hosted) {
      // A missing cached plan and no provisioned tier fall back to the solo lock.
      const locked = context(actor, true);
      locked.env = { ...locked.env, TIER: undefined };
      expect((await run(locked, patch)).ok).toBe(false);
      expect(locked.effects.published).toEqual([]);
    }
    expect((await run(context(actor, hosted), patch)).ok).toBe(true);
  });
});
