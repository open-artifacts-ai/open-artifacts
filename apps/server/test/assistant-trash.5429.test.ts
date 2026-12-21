import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { callRegisteredTool } from "../src/ai/mcp-handler.js";
import type { TrashOperation } from "../src/ai/trash-target.js";
import { createApp } from "../src/app.js";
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
  return { e, user, sessionEpoch, pid, fid, read, post };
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
