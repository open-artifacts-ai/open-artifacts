import { env } from "cloudflare:workers";
import {
  HOSTED_AI_DEFAULT_MODEL,
  LIMITS,
  newId,
  R,
  SystemAskSchema,
} from "@oa/shared";
import { expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import { callRegisteredTool } from "../src/ai/mcp-handler.js";
import { turnCatalog } from "../src/ai/tool-routing.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { proposeTrash } from "../src/ai/trash.js";
import type { TrashOperation } from "../src/ai/trash-target.js";
import { createApp } from "../src/app.js";
import { MAX_PENDING_REVISIONS, systemRows } from "../src/db/system-asks.js";
import type { Env } from "../src/env.js";
import { runtimeFlags } from "../src/flags/index.js";
import { createServer } from "../src/mcp/server.js";
import {
  makeFolder,
  mintHostedAiJobCaller,
  restoreFolder,
  reviewedTrashTarget,
  trashFolder,
} from "../src/page-reads/index.js";
import { softDelete, undelete } from "../src/services/artifacts.js";
import { createSealedFolder } from "../src/services/folders.js";
import { payloadOf, systemCard } from "../src/services/system-ask-bindings.js";
import {
  standaloneSources,
  systemInboxItems,
} from "../src/services/system-ask-inbox.js";
import { getUser } from "../src/services/users.js";
import { raced } from "./db-race.js";
import { api, login } from "./helpers.js";

const app = createApp();
async function pair(hosted = false) {
  const e = {
    ...env,
    FLAG_OVERRIDES:
      "ai.workspace_reads=true,folders.enabled=true,agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,asks.system=true",
    HOSTED: hosted ? "1" : undefined,
    TIER: hosted ? "team" : undefined,
  } as Env;
  const session = await login(`${newId()}@x.com`, "member");
  const actor = await mintHostedAiJobCaller(e, session.userId);
  if (!actor) throw Error();
  const { user, sessionEpoch } = actor;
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
  const folder = await makeFolder(e, user, { name: "Ideas" });
  const fid = folder.id;
  const read = (operation: TrashOperation, id: string) =>
    reviewedTrashTarget(e, user.id, sessionEpoch, operation, id);
  return {
    e,
    user,
    sessionEpoch,
    pid,
    fid,
    read,
    post,
    session,
    caller: actor.caller,
  };
}
for (const hosted of [false, true]) {
  it(`pins one private page or empty root folder in each direction (hosted=${hosted})`, async () => {
    const { e, user, pid, fid, read } = await pair(hosted);
    expect(await read("delete_artifact", pid)).toMatchObject({
      kind: "page",
      id: pid,
      title: "Project",
      version: 1,
      deletedAt: null,
    });
    expect(await read("undelete_artifact", pid)).toBeUndefined();
    expect(await read("trash_folder", fid)).toMatchObject({
      kind: "folder",
      id: fid,
      title: "Ideas",
      deletedAt: null,
    });
    expect(await read("restore_folder", fid)).toBeUndefined();
    await softDelete(e, user, pid);
    await trashFolder(e, user, fid);
    expect(await read("undelete_artifact", pid)).toMatchObject({
      id: pid,
      deletedAt: expect.any(Number),
    });
    expect(await read("restore_folder", fid)).toMatchObject({
      id: fid,
      deletedAt: expect.any(Number),
    });
    await e.DB.prepare("update artifacts set deleted_at=1 where id=?")
      .bind(pid)
      .run();
    await e.DB.prepare("update folders set deleted_at=1 where id=?")
      .bind(fid)
      .run();
    expect(await read("undelete_artifact", pid)).toBeUndefined();
    expect(await read("restore_folder", fid)).toBeUndefined();
  });
}
it("rejects recursive trash, including a previously trashed child, and sealed or nested folders", async () => {
  const { e, user, fid, read } = await pair();
  const sealed = await createSealedFolder(e, user.id, null, "Private notes");
  expect(await read("trash_folder", sealed.id)).toBeUndefined();
  const child = await makeFolder(e, user, { parentId: fid, name: "Child" });
  expect(await read("trash_folder", child.id)).toBeUndefined();
  expect(await read("trash_folder", fid)).toBeUndefined();
  await trashFolder(e, user, child.id);
  expect(await read("trash_folder", fid)).toBeUndefined();
  expect(await read("restore_folder", child.id)).toBeUndefined();
});
it("excludes filed pages, nonempty folders and newly shared targets", async () => {
  const { e, user, pid, fid, read } = await pair();
  await e.DB.prepare("update artifacts set folder_id=? where id=?")
    .bind(fid, pid)
    .run();
  expect(await read("trash_folder", fid)).toBeUndefined();
  expect(await read("delete_artifact", pid)).toBeUndefined();
  await e.DB.prepare("update artifacts set folder_id=null where id=?")
    .bind(pid)
    .run();
  await e.DB.prepare(
    "insert into shares(artifact_id,email,role,created_by,created_at) values(?,'reader@example.com','viewer',?,?)",
  )
    .bind(pid, user.id, Date.now())
    .run();
  expect(await read("delete_artifact", pid)).toBeUndefined();
  await softDelete(e, user, pid);
  expect(await read("undelete_artifact", pid)).toBeUndefined();
});
it("never restores over a new folder with the same name", async () => {
  const { e, user, fid, read } = await pair();
  await trashFolder(e, user, fid);
  await makeFolder(e, user, { name: "IDEAS" });
  expect(await read("restore_folder", fid)).toBeUndefined();
});
it("rechecks live membership, flags, epoch and ownership", async () => {
  const { e, user, sessionEpoch, pid, fid, read } = await pair();
  const flags = e.FLAG_OVERRIDES ?? "";
  for (const flag of flags.split(",")) {
    e.FLAG_OVERRIDES = flags.replace(flag, flag.replace("true", "false"));
    expect(await read("trash_folder", fid)).toBeUndefined();
    if (!flag.startsWith("folders."))
      expect(await read("delete_artifact", pid)).toBeUndefined();
  }
  e.FLAG_OVERRIDES = flags;
  const other = await pair();
  expect(await read("trash_folder", other.fid)).toBeUndefined();
  await expect(read("delete_artifact", other.pid)).rejects.toMatchObject({
    code: "not_found",
  });
  expect(
    await reviewedTrashTarget(
      e,
      user.id,
      sessionEpoch + 1,
      "delete_artifact",
      pid,
    ),
  ).toBeUndefined();
  await e.DB.prepare("update users set restricted_manual=1 where id=?")
    .bind(user.id)
    .run();
  expect(await read("trash_folder", fid)).toBeUndefined();
  expect(await read("delete_artifact", pid)).toBeUndefined();
});
it("denies all four unbound hosted MCP calls while preserving ordinary tools", async () => {
  const { e, user, sessionEpoch, pid, fid } = await pair();
  const opts = {
    env: e,
    user,
    sessionEpoch,
    flags: await runtimeFlags(e, user),
  };
  const hosted = createServer({ ...opts, agent: hostedAiAgentAttr() });
  const normal = createServer({ ...opts, agent: null });
  for (const [name, id] of [
    ["delete_artifact", pid],
    ["undelete_artifact", pid],
    ["trash_folder", fid],
    ["restore_folder", fid],
  ] as const) {
    const codes: string[] = [];
    await callRegisteredTool(hosted, name, { id }, (code) => codes.push(code));
    expect(codes, name).toEqual(["not_found"]);
    expect(await callRegisteredTool(normal, name, { id }), name).not.toBeNull();
  }
});
it("excludes project folders and retained grants in both directions", async () => {
  const { e, user, fid, read } = await pair();
  await e.DB.prepare(
    "insert into folder_project_links(user_id,namespace,folder_id,created_at) values(?,?,?,?)",
  )
    .bind(user.id, "example.test/repo", fid, Date.now())
    .run();
  expect(await read("trash_folder", fid)).toBeUndefined();
  const shared = await makeFolder(e, user, { name: "Shared" });
  await e.DB.prepare(
    "insert into share_rows(id,resource_kind,resource_id,grantee_kind,grantee_id,role,created_by,created_at) values(?,'folder',?,'email','reader@example.com','viewer',?,?)",
  )
    .bind(newId(), shared.id, user.id, Date.now())
    .run();
  expect(await read("trash_folder", shared.id)).toBeUndefined();
  await trashFolder(e, user, shared.id);
  expect(await read("restore_folder", shared.id)).toBeUndefined();
});
it("refuses a page serving as a watch source or destination", async () => {
  const { e, user, pid, read } = await pair(true);
  const now = Date.now();
  await e.DB.prepare(
    "insert into assistant_watches(id,owner,operation,destination,thread,request,source,event,created,expires,cap) values(?,?,?,?,?,?,?,'comment',?,?,100)",
  )
    .bind(
      newId(),
      user.id,
      newId(),
      pid,
      newId(),
      newId(),
      newId(),
      now,
      now + 60000,
    )
    .run();
  expect(await read("delete_artifact", pid)).toBeUndefined();
  await e.DB.prepare(
    "update assistant_watches set source=?,destination=? where owner=?",
  )
    .bind(pid, newId(), user.id)
    .run();
  expect(await read("delete_artifact", pid)).toBeUndefined();
  await e.DB.prepare(
    "update assistant_watches set state='stopped' where owner=?",
  )
    .bind(user.id)
    .run();
  expect(await read("delete_artifact", pid)).toMatchObject({ id: pid });
});
async function decision(
  f: Awaited<ReturnType<typeof pair>>,
  operation: TrashOperation,
) {
  const { e, user, sessionEpoch, post, read, pid, fid } = f;
  const pageId = await post("Task");
  const target = await read(
    operation,
    operation.endsWith("folder") ? fid : pid,
  );
  expect(target).toBeDefined();
  const payloadJson = JSON.stringify({
    source: "trash",
    epoch: sessionEpoch,
    pageId,
    target,
  });
  const id = newId(),
    now = Date.now();
  await e.DB.prepare(`insert into ask_effects(id,ask_ref,kind,actor_id,target_artifact_id,confirm_option_id,cancel_option_id,payload_json,status,result_json,expires_at,created_at,decided_at)
 values(?,?,'assistant_trash',?,?,'approve_once','cancel',?,'committed',?,?,?,?)`)
    .bind(
      id,
      `system:${id}`,
      user.id,
      pageId,
      payloadJson,
      JSON.stringify({
        optionId: "approve_once",
        result: { state: "applying" },
      }),
      now + 900000,
      now - 2000,
      now - 1000,
    )
    .run();
  return { id, payloadJson, pageId };
}
for (const hosted of [false, true]) {
  it(`keeps original trash and restore behavior for exact decisions hosted=${hosted}`, async () => {
    const f = await pair(hosted);
    const { e, user, pid, fid, read } = f;
    const del = await decision(f, "delete_artifact");
    await softDelete(e, user, pid, undefined, { decision: del });
    await expect(
      softDelete(e, user, pid, undefined, { decision: del }),
    ).rejects.toBeDefined();
    const restore = await decision(f, "undelete_artifact");
    await expect(undelete(e, user, pid, undefined, del)).rejects.toMatchObject({
      code: "preview_stale",
    });
    await undelete(e, user, pid, undefined, restore);
    expect(await read("delete_artifact", pid)).toBeDefined();
    await expect(
      undelete(e, user, pid, undefined, restore),
    ).rejects.toBeDefined();
    const trash = await decision(f, "trash_folder");
    await expect(trashFolder(e, user, fid, undefined, trash)).resolves.toEqual({
      pages: 0,
    });
    const back = await decision(f, "restore_folder");
    await restoreFolder(e, user, fid, undefined, back);
    expect(await read("trash_folder", fid)).toBeDefined();
    await expect(
      restoreFolder(e, user, fid, undefined, back),
    ).rejects.toBeDefined();
  });
}
it("refuses a confirmed restore with approval lasting beyond the restore deadline", async () => {
  const f = await pair();
  await softDelete(f.e, f.user, f.pid);
  const a = await decision(f, "undelete_artifact");
  await f.e.DB.prepare("update ask_effects set expires_at=? where id=?")
    .bind(Date.now() + 31 * 86400000, a.id)
    .run();
  await expect(
    undelete(f.e, f.user, f.pid, undefined, a),
  ).rejects.toMatchObject({ code: "preview_stale" });
  expect(await f.read("undelete_artifact", f.pid)).toBeDefined();
});
it("rejects a new child in the trash transaction without stamping the child or writing an audit event", async () => {
  const f = await pair();
  const { e, user, fid } = f;
  const review = await decision(f, "trash_folder");
  let child = "";
  const race = raced(
    e,
    /select 1 where exists\(select 1 from folders f where f.id=/,
    "after",
    async () => {
      child = (await makeFolder(e, user, { name: "Keep", parentId: fid })).id;
    },
  );
  await expect(
    trashFolder(race, user, fid, undefined, review),
  ).rejects.toMatchObject({ code: "preview_stale" });
  expect(child).toBeTruthy();
  expect(
    await e.DB.prepare(
      "select count(*) as n from folders where id in (?,?) and deleted_at is null",
    )
      .bind(fid, child)
      .first("n"),
  ).toBe(2);
  expect(
    await e.DB.prepare(
      "select 1 from audit_events where target_id=? and action='folder.trash'",
    )
      .bind(fid)
      .first(),
  ).toBeNull();
});
for (const event of [
  "share",
  "version",
  "session",
  "source",
  "expiry",
  "cancel",
  "status",
] as const) {
  it(`rejects a concurrent ${event} change inside the delete transaction`, async () => {
    const f = await pair();
    const { e, user, pid } = f;
    const review = await decision(f, "delete_artifact");
    const statements = {
      share: e.DB.prepare(
        "insert into shares(artifact_id,email,role,created_by,created_at) values(?,'reader@example.com','viewer',?,?)",
      ).bind(pid, user.id, Date.now()),
      version: e.DB.prepare(
        "update artifacts set current_version=current_version+1 where id=?",
      ).bind(pid),
      session: e.DB.prepare(
        "update users set session_epoch=session_epoch+1 where id=?",
      ).bind(user.id),
      source: e.DB.prepare("update artifacts set archived=1 where id=?").bind(
        review.pageId,
      ),
      expiry: e.DB.prepare(
        "update ask_effects set expires_at=1 where id=?",
      ).bind(review.id),
      cancel: e.DB.prepare(
        "update ask_effects set result_json=? where id=?",
      ).bind(
        JSON.stringify({ optionId: "cancel", result: { state: "applying" } }),
        review.id,
      ),
      status: e.DB.prepare(
        "update ask_effects set status='pending' where id=?",
      ).bind(review.id),
    };
    let fired = false;
    const race = raced(
      e,
      /select 1 where exists\(select 1 from artifacts a where a.id=/,
      "after",
      async () => {
        await statements[event].run();
        fired = true;
      },
    );
    await expect(
      softDelete(race, user, pid, undefined, { decision: review }),
    ).rejects.toMatchObject({ code: "preview_stale" });
    expect(fired).toBe(true);
    expect(
      await e.DB.prepare("select deleted_at from artifacts where id=?")
        .bind(pid)
        .first(),
    ).toEqual({ deleted_at: null });
    expect(
      await e.DB.prepare(
        "select 1 from audit_events where target_id=? and action='artifact.delete'",
      )
        .bind(pid)
        .first(),
    ).toBeNull();
  });
}
async function task(hosted = false) {
  const f = await pair(hosted);
  const { e, user, caller, pid, fid, session } = f;
  const pageId = await f.post("Private task");
  const ctx: HostedAiToolContext = {
    user,
    env: e,
    caller,
    agent: hostedAiAgentAttr(),
    artifactId: pageId,
    images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
    effects: {
      postedComments: [],
      published: [],
      editedDocs: [],
      savedMemories: 0,
    },
  };
  const propose = (op: TrashOperation) =>
    proposeTrash(ctx, op, { id: op.endsWith("folder") ? fid : pid });
  async function stage(op: TrashOperation) {
    const result = await propose(op);
    expect(result).toMatchObject({
      ok: true,
      output: { status: "confirmation_required" },
    });
    expect(JSON.stringify(result)).not.toMatch(/Ideas|Project|approve_once/);
    const id = await e.DB.prepare(
      "select id from ask_effects where kind='assistant_trash' and actor_id=? and status='pending'",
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
    return { id, get, card, answer };
  }
  return { ...f, ctx, pageId, propose, stage };
}
const windowMs = LIMITS.softDeleteDays * 86400000;
for (const hosted of [false, true])
  for (const folder of [false, true]) {
    it(`requires separate one-use moves and restores with confirmed deadlines (folder=${folder}, hosted=${hosted})`, async () => {
      const f = await task(hosted);
      const del = folder ? "trash_folder" : "delete_artifact";
      const restore = folder ? "restore_folder" : "undelete_artifact";
      const id = folder ? f.fid : f.pid;
      const a = await f.stage(del);
      expect((await f.propose(del)).ok).toBe(false);
      expect(f.ctx.effects.workspaceWrites).toBe(1);
      expect((await a.card()).trashReview).toMatchObject({
        id,
        version: folder ? null : 1,
        state: "proposal",
        operation: del,
        purgeAt: null,
        retentionDays: 30,
      });
      const other = await login(`${newId()}@x.com`, "member");
      expect((await a.get(other.cookie)).status).toBe(404);
      expect((await a.answer("approve_once", other.cookie)).status).toBe(404);
      expect(await standaloneSources(f.e, f.user, Date.now())).toEqual([]);
      const answers = await Promise.all([a.answer(), a.answer()]);
      expect(answers.some((r) => r.ok)).toBe(true);
      const target = await f.read(restore, id);
      expect(target?.deletedAt).toBeTruthy();
      const purgeAt = new Date(
        (target?.deletedAt ?? 0) + windowMs,
      ).toISOString();
      expect((await a.card()).trashReview).toMatchObject({
        state: "completed",
        purgeAt,
      });
      const b = await f.stage(restore);
      expect((await b.card()).trashReview).toMatchObject({
        operation: restore,
        state: "proposal",
        purgeAt,
      });
      expect((await b.answer()).ok).toBe(true);
      expect((await b.card()).trashReview).toMatchObject({
        state: "completed",
        purgeAt,
      });
      await a.answer();
      expect(await f.read(del, id)).toBeDefined();
    });
  }
it("bounds a restore decision by the actual purge deadline", async () => {
  const f = await task();
  await softDelete(f.e, f.user, f.pid);
  const deadline = Date.now() + 120000;
  await f.e.DB.prepare("update artifacts set deleted_at=? where id=?")
    .bind(deadline - windowMs, f.pid)
    .run();
  const a = await f.stage("undelete_artifact");
  const c = await a.card();
  expect(c.ask.expiresAt).toBe(new Date(deadline).toISOString());
  expect(c.trashReview?.purgeAt).toBe(c.ask.expiresAt);
  expect((await a.answer("cancel")).ok).toBe(true);
  await a.answer();
  expect((await a.card()).trashReview?.state).toBe("cancelled");
  expect(await f.read("undelete_artifact", f.pid)).toBeDefined();
});
it("refuses a stale target and hides a receipt on loss of the task page", async () => {
  const f = await task();
  expect(
    (await proposeTrash(f.ctx, "delete_artifact", { id: f.pageId })).ok,
  ).toBe(false);
  expect(
    (await proposeTrash(f.ctx, "delete_artifact", { id: f.pid, confirm: true }))
      .ok,
  ).toBe(false);
  const a = await f.stage("trash_folder");
  await makeFolder(f.e, f.user, { name: "Keep", parentId: f.fid });
  await a.answer();
  expect((await a.card()).trashReview?.state).toBe("changed");
  await softDelete(f.e, f.user, f.pageId);
  expect((await a.get()).status).toBe(404);
});
it("never redispatches a move after losing its committed response", async () => {
  const f = await task();
  const a = await f.stage("delete_artifact");
  let committing = false,
    dispatches = 0;
  f.e.DB = new Proxy(f.e.DB, {
    get(db, k) {
      if (k === "prepare")
        return (sql: string) => {
          if (sql.includes("__trash_cas")) committing = true;
          return db.prepare(sql);
        };
      if (k === "batch")
        return async (stmts: D1PreparedStatement[]) => {
          const out = await db.batch(stmts);
          if (committing) {
            committing = false;
            dispatches++;
            throw new Error("Lost response");
          }
          return out;
        };
      const v = Reflect.get(db, k, db);
      return typeof v === "function" ? v.bind(db) : v;
    },
  });
  await a.answer();
  await a.answer();
  expect(dispatches).toBe(1);
  expect((await a.card()).trashReview).toMatchObject({
    state: "unknown",
    purgeAt: null,
  });
  expect(await f.read("undelete_artifact", f.pid)).toBeDefined();
});
it("never exposes or dispatches the proposal with a revoked gate", async () => {
  const f = await task();
  const a = await f.stage("trash_folder");
  const flags = f.e.FLAG_OVERRIDES ?? "";
  for (const flag of flags.split(",")) {
    f.e.FLAG_OVERRIDES = flags.replace(flag, flag.replace("true", "false"));
    expect((await a.get()).status, flag).toBe(404);
    expect((await a.answer()).status, flag).toBe(404);
  }
  f.e.FLAG_OVERRIDES = flags;
  expect((await a.card()).trashReview?.state).toBe("proposal");
  expect(await f.read("trash_folder", f.fid)).toBeDefined();
});

for (const hosted of [false, true])
  for (const name of [
    "delete_artifact",
    "undelete_artifact",
    "trash_folder",
    "restore_folder",
  ] as const) {
    it(`stages ${name} through discovery only in the owner's private Inbox (hosted=${hosted})`, async () => {
      const f = await task(hosted);
      const folder = name.endsWith("folder"),
        id = folder ? f.fid : f.pid;
      if (name === "undelete_artifact") await softDelete(f.e, f.user, id);
      if (name === "restore_folder") await trashFolder(f.e, f.user, id);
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
            args: { id },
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
        artifactId: f.pageId,
        prompt: "Please request review of this change.",
        meter: {
          reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
          settleTurn: async () => {},
          releaseTurn: async () => {},
        },
      });
      expect(turn.effects.workspaceWrites).toBe(1);
      expect(output[0]).toContain(name);
      expect(output[1]).toContain("confirmation_required");
      expect(output[1]).not.toMatch(/Project|Ideas|approve_once/);
      const inbox = (who = f.user) =>
        systemInboxItems(f.e, who, [], [], Date.now(), "details");
      const rows = await inbox();
      expect(rows).toHaveLength(1);
      const item = rows[0];

      expect(item?.systemAsk?.trashReview).toMatchObject({
        operation: name,
        id,
        state: "proposal",
      });
      expect(item?.artifact).toBeNull();
      expect(await f.read(name, id)).toBeDefined();
      expect(await standaloneSources(f.e, f.user, Date.now())).toEqual([]);
      const other = await login(`other-${newId()}@x.com`, "member");
      const stranger = await getUser(f.e, other.userId);
      if (!stranger) throw new Error("Missing member");
      expect(await inbox(stranger)).toEqual([]);
      const flags = f.e.FLAG_OVERRIDES ?? "";
      for (const key of flags.split(",")) {
        if (!folder && key.startsWith("folders.")) continue;
        f.e.FLAG_OVERRIDES = flags.replace(key, key.replace("true", "false"));
        expect(
          turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []).allowed.has(
            name,
          ),
        ).toBe(false);
        expect(await inbox()).toEqual([]);
      }
    });
  }
it("reports a confirmed zero-write refusal as changed and never retries", async () => {
  const f = await task();
  const a = await f.stage("delete_artifact");
  let next = false,
    dispatches = 0;
  f.e.DB = new Proxy(f.e.DB, {
    get(db, k) {
      if (k === "prepare")
        return (sql: string) => {
          if (sql.includes("__trash_cas")) next = true;
          return db.prepare(sql);
        };
      if (k === "batch")
        return async (stmts: D1PreparedStatement[]) => {
          if (!next) return db.batch(stmts);
          next = false;
          dispatches++;
          return stmts.map(() => ({
            success: true,
            results: [],
            meta: { changes: 0 },
          }));
        };
      const value = Reflect.get(db, k, db);
      return typeof value === "function" ? value.bind(db) : value;
    },
  });
  await a.answer();
  await a.answer();
  expect(dispatches).toBe(1);
  expect((await a.card()).trashReview).toMatchObject({
    state: "changed",
    purgeAt: null,
  });
  expect(await f.read("delete_artifact", f.pid)).toBeDefined();
});

it("deduplicates across task pages and enforces the shared pending limit", async () => {
  const f = await task();
  const propose = async (id: string) =>
    proposeTrash(
      { ...f.ctx, artifactId: await f.post("Task") },
      "delete_artifact",
      { id },
    );
  const results = await Promise.all([
    f.propose("delete_artifact"),
    propose(f.pid),
  ]);
  expect(results.filter((x) => x.ok)).toHaveLength(1);
  for (let i = 1; i < MAX_PENDING_REVISIONS; i++)
    expect((await propose(await f.post("Another page"))).ok).toBe(true);
  expect((await propose(await f.post("Overflow"))).ok).toBe(false);
  expect(f.ctx.effects.workspaceWrites).toBe(MAX_PENDING_REVISIONS);
});

it("never charges a non-hosted proposal or treats it as an approval", async () => {
  const f = await task();
  const result = await proposeTrash(
    { ...f.ctx, agent: { ...f.ctx.agent, hosted: undefined } },
    "delete_artifact",
    { id: f.pid },
  );
  expect(result.ok).toBe(false);
  expect(f.ctx.effects.workspaceWrites ?? 0).toBe(0);
});

it("refuses a new hosted plan lock both before proposal and before approval", async () => {
  const f = await task(true);
  const a = await f.stage("delete_artifact");
  f.e.TIER = undefined;
  expect((await f.propose("trash_folder")).ok).toBe(false);
  expect((await a.answer()).ok).toBe(false);
  f.e.TIER = "team";
  expect(await f.read("delete_artifact", f.pid)).toBeDefined();
});

it("honors new passkey enrollment and never accepts a plain approval then", async () => {
  const f = await task();
  const prior = await f.stage("trash_folder");
  await f.e.DB.prepare(
    "insert into passkeys (id,user_id,credential_id,public_key,alg,label,created_at) values(?,?,?,'pk',-7,'key',?)",
  )
    .bind(newId(), f.user.id, newId(), Date.now() - 48 * 3600000)
    .run();
  expect((await prior.answer()).ok).toBe(false);
  expect((await prior.answer("cancel")).ok).toBe(true);
  const a = await f.stage("trash_folder");
  expect((await a.card()).ask.confirm).toBe("passkey");
  const refused = await a.answer();
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain("passkey_required");
  expect(await f.read("trash_folder", f.fid)).toBeDefined();
});

it("bounds persisted expiry and rejects corrupt restore timestamps and receipts", async () => {
  const f = await task();
  await softDelete(f.e, f.user, f.pid);
  const a = await f.stage("undelete_artifact");
  const row = (await systemRows(f.e, f.user.id, [a.id])).get(a.id);
  if (!row) throw Error();
  expect(() =>
    payloadOf({ ...row, expiresAt: Date.now() + windowMs + 1 }),
  ).toThrow();
  expect(
    systemCard(
      { ...row, status: "committed", decidedAt: Date.now(), resultJson: "{" },
      f.user,
    ).trashReview?.state,
  ).toBe("unknown");
  await f.e.DB.prepare("update artifacts set deleted_at=? where id=?")
    .bind(8640000000000000, f.pid)
    .run();
  expect(await f.read("undelete_artifact", f.pid)).toBeUndefined();
});
