import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { callRegisteredTool } from "../src/ai/mcp-handler.js";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { runtimeFlags } from "../src/flags/index.js";
import { createServer } from "../src/mcp/server.js";
import {
  mintHostedAiJobCaller,
  reviewedAccess,
} from "../src/page-reads/index.js";
import { patch } from "../src/services/artifacts.js";
import { createSealedFolder, makeFolder } from "../src/services/folders.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { raced } from "./db-race.js";
import { api, login } from "./helpers.js";

const app = createApp();
async function pair(hosted = false) {
  const e = {
    ...env,
    FLAG_OVERRIDES:
      "ai.workspace_reads=true,agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,asks.system=true",
    HOSTED: hosted ? "1" : undefined,
    TIER: hosted ? "team" : undefined,
  } as Env;
  const session = await login(`${newId()}@x.com`, "member");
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
  const email = `${newId().toLowerCase()}@x.com`;
  const member = await login(email);
  const read = (
    name: Parameters<typeof reviewedAccess>[3],
    raw: unknown,
    epoch = sessionEpoch,
  ) => reviewedAccess(e, caller, epoch, name, raw);
  const share = { id: pid, email, role: "viewer" };
  const visible = { id: pid, visibility: "public" };
  const seed = async () => {
    const id = newId();
    await e.DB.prepare(
      "insert into shares(artifact_id,email,role,can_comment,created_by,created_at,share_id) values(?,?,'viewer',1,?,?,?)",
    )
      .bind(pid, email, user.id, Date.now(), id)
      .run();
    return id;
  };
  return {
    e,
    post,
    caller,
    user,
    sessionEpoch,
    read,
    share,
    visible,
    seed,
    pid,
    email,
    member,
  };
}

it.each([false, true])(
  "previews exactly one access path without writing (hosted=%s)",
  async (hosted) => {
    const { read, share, visible, pid, email, member, seed } =
      await pair(hosted);
    expect(
      await read("share_artifact", { ...share, email: email.toUpperCase() }),
    ).toMatchObject({
      page: { id: pid, title: "Project", version: 1 },
      recipient: { id: member.userId, email },
      before: null,
      after: "viewer",
    });
    expect(await read("share_artifact", { id: pid, email })).toMatchObject({
      after: "editor",
    });
    expect(await read("unshare_artifact", { id: pid, email })).toBeUndefined();
    for (const visibility of ["team", "public"])
      expect(
        await read("set_visibility", { ...visible, visibility }),
      ).toMatchObject({ before: "private", after: visibility });
    expect(
      await read("set_visibility", { id: pid, visibility: "private" }),
    ).toBeUndefined();
    const id = await seed();
    expect(await read("share_artifact", share)).toMatchObject({
      before: { grantRole: "commenter", id },
      after: "viewer",
    });
    expect(
      await read("share_artifact", { ...share, role: "commenter" }),
    ).toBeUndefined();
    expect(await read("unshare_artifact", { id: pid, email })).toMatchObject({
      before: { grantRole: "commenter", id },
      after: null,
    });
    expect(await read("set_visibility", visible)).toBeUndefined();
  },
);
it("refuses ambiguous, missing and restricted recipients, other grants and mixed settings", async () => {
  const { read, share, visible, user, member, e, pid, seed } = await pair();
  for (const email of [user.email, `${newId()}@x.com`, "malformed"])
    expect(await read("share_artifact", { ...share, email })).toBeUndefined();
  for (const extra of [
    { dataWriters: "viewers" },
    { allowAnonymousWrites: false },
    { email: share.email },
  ])
    expect(
      await read("set_visibility", { ...visible, ...extra }),
    ).toBeUndefined();
  expect(await read("unshare_artifact", share)).toBeUndefined();
  await e.DB.prepare("update users set restricted_sync=1 where id=?")
    .bind(member.userId)
    .run();
  expect(await read("share_artifact", share)).toBeUndefined();
  await seed();
  const email = `${newId()}@x.com`;
  await login(email);
  expect(await read("share_artifact", { id: pid, email })).toBeUndefined();
});
it("rechecks the actor, epoch, flags and page shape", async () => {
  const { read, e, share, sessionEpoch, pid, user } = await pair();
  expect(await read("share_artifact", share, sessionEpoch + 1)).toBeUndefined();
  const flags = e.FLAG_OVERRIDES ?? "";
  for (const flag of flags.split(",")) {
    e.FLAG_OVERRIDES = flags.replace(flag, flag.replace("true", "false"));
    expect(await read("share_artifact", share)).toBeUndefined();
  }
  e.FLAG_OVERRIDES = flags;
  await e.DB.prepare("update artifacts set capabilities=? where id=?")
    .bind('{"db":true}', pid)
    .run();
  expect(await read("share_artifact", share)).toBeUndefined();
  await e.DB.prepare("update artifacts set capabilities='{}' where id=?")
    .bind(pid)
    .run();
  expect(await read("share_artifact", share)).toBeDefined();
  await e.DB.prepare(
    "update users set session_epoch=session_epoch+1 where id=?",
  )
    .bind(user.id)
    .run();
  expect(await read("share_artifact", share)).toBeUndefined();
});
it("blocks all three registered handlers without an owner decision", async () => {
  const f = await pair();
  const server = createServer({
    env: f.e,
    user: f.user,
    sessionEpoch: f.sessionEpoch,
    agent: hostedAiAgentAttr(),
    flags: await runtimeFlags(f.e, f.user),
  });
  for (const [name, args] of Object.entries({
    share_artifact: f.share,
    unshare_artifact: { id: f.pid, email: f.email },
    set_visibility: f.visible,
  })) {
    const codes: string[] = [];
    await callRegisteredTool(server, name, args, (code) => codes.push(code));
    expect(codes).toEqual(["not_found"]);
  }
  expect(await f.read("share_artifact", f.share)).toMatchObject({
    before: null,
  });
});

it("requires a fresh owner proof even for a recipient already allowed to read", async () => {
  const f = await pair();
  await f.seed();
  const actor = await mintHostedAiJobCaller(f.e, f.member.userId);
  if (!actor) throw Error();
  await expect(
    reviewedAccess(
      f.e,
      actor.caller,
      actor.sessionEpoch,
      "set_visibility",
      f.visible,
    ),
  ).rejects.toThrow();
});
it("binds the current audience when narrowing access and refuses overlapping proposals", async () => {
  const { e, read, pid, visible, share } = await pair();
  await e.DB.prepare("update artifacts set visibility='public' where id=?")
    .bind(pid)
    .run();
  expect(await read("set_visibility", visible)).toBeUndefined();
  expect(await read("share_artifact", share)).toBeUndefined();
  expect(
    await read("set_visibility", { id: pid, visibility: "private" }),
  ).toMatchObject({ before: "public", after: "private" });
  await e.DB.prepare("update artifacts set archived=1 where id=?")
    .bind(pid)
    .run();
  expect(
    await read("set_visibility", { id: pid, visibility: "private" }),
  ).toBeUndefined();
});
it("refuses a guest and a legacy grant without a stable id", async () => {
  const { e, read, pid, member, share, seed } = await pair();
  await e.DB.prepare("update users set role='guest' where id=?")
    .bind(member.userId)
    .run();
  expect(await read("share_artifact", share)).toBeUndefined();
  await e.DB.prepare("update users set role='member' where id=?")
    .bind(member.userId)
    .run();
  await seed();
  await e.DB.prepare("update shares set share_id=null where artifact_id=?")
    .bind(pid)
    .run();
  expect(await read("share_artifact", share)).toBeUndefined();
});

it("never initializes outside sharing when previewing local teammates", async () => {
  const f = await pair(true);
  const e = {
    ...f.e,
    AUTH_DOMAINS: "",
    APP_HOST: "bob.example.net",
    BROKER_SIGNING_KEY: "test-only",
    FLAG_OVERRIDES: f.e.FLAG_OVERRIDES + ",sharing.cross_instance=true",
  };
  const sideEffects = () =>
    e.DB.prepare(
      "select (select count(*) from settings where key='outside_sharing') as settings,(select count(*) from audit_events where action='settings.change') as audits",
    ).first();
  const before = await sideEffects();
  expect(before).toMatchObject({ settings: 0 });
  expect(
    await reviewedAccess(
      e,
      f.caller,
      f.sessionEpoch,
      "share_artifact",
      f.share,
    ),
  ).toBeDefined();
  await f.seed();
  expect(
    await reviewedAccess(e, f.caller, f.sessionEpoch, "unshare_artifact", {
      id: f.pid,
      email: f.email,
    }),
  ).toBeDefined();
  expect(await sideEffects()).toEqual(before);
});
it("refuses an unclaimed invite, pending erasure or mismatched directory", async () => {
  const { e, read, share, member } = await pair();
  const set = (change: string) =>
    e.DB.prepare("update users set " + change + " where id=?")
      .bind(member.userId)
      .run();
  await set("invited_at=1,last_seen_at=null");
  expect(await read("share_artifact", share)).toBeUndefined();
  await set("last_seen_at=2,erase_claimed_at=3");
  expect(await read("share_artifact", share)).toBeUndefined();
  await set("erase_claimed_at=null");
  expect(await read("share_artifact", share)).toBeDefined();
  await e.DB.prepare(
    "insert into identities(provider, subject, tenant,user_id,created_at,directory_bound) values ('google',?,'x.com',?,?,1)",
  )
    .bind(newId(), member.userId, Date.now())
    .run();
  await e.DB.prepare(
    "insert or replace into directory_state(key,value) values ('sync.state','customer_mismatch')",
  ).run();
  expect(await read("share_artifact", share)).toBeUndefined();
});
it("refuses out-of-domain addresses and hosted plan locks", async () => {
  const f = await pair();
  const email = newId() + "@outside.example";
  await login(email);
  expect(
    await reviewedAccess(
      { ...f.e, AUTH_DOMAINS: "x.com" },
      f.caller,
      f.sessionEpoch,
      "share_artifact",
      { ...f.share, email },
    ),
  ).toBeUndefined();
  const h = await pair(true);
  h.e.TIER = undefined;
  expect(await h.read("share_artifact", h.share)).toBeUndefined();
});
it.each(["filed", "sealed", "shared", "trashed"])(
  "blocks access proposals for %s pages",
  async (kind) => {
    const { e, read, pid, user, visible } = await pair();
    if (kind === "trashed")
      await e.DB.prepare("update artifacts set deleted_at=? where id=?")
        .bind(Date.now(), pid)
        .run();
    else if (kind === "shared") {
      const sp = newId();
      await e.DB.prepare(
        "insert into spaces (id,kind,name,created_at) values (?,'shared','Studio',1)",
      )
        .bind(sp)
        .run();
      await e.DB.prepare("update artifacts set space_id=? where id=?")
        .bind(sp, pid)
        .run();
    } else {
      const folder =
        kind === "sealed"
          ? await createSealedFolder(e, user.id, null, "Private")
          : await makeFolder(e, user, { name: "Ideas" });
      await e.DB.prepare("update artifacts set folder_id=? where id=?")
        .bind(folder.id, pid)
        .run();
    }
    const result = await read("set_visibility", visible).catch((err) => {
      expect(["not_found", "forbidden", "sealed_folder"]).toContain(err.code);
      return undefined;
    });
    expect(result).toBeUndefined();
  },
);

type Fixture = Awaited<ReturnType<typeof pair>>;
async function approve(
  f: Fixture,
  name: Parameters<Fixture["read"]>[0],
  raw: unknown,
) {
  const target = await f.read(name, raw);
  if (!target) throw Error("Missing preview");
  const pageId = await f.post("Private task");
  const id = newId();
  const payloadJson = JSON.stringify({
    source: "access",
    pageId,
    epoch: f.sessionEpoch,
    target,
  });
  const result = JSON.stringify({
    optionId: "approve_once",
    result: { state: "applying" },
  });
  const now = Date.now();
  await f.e.DB.prepare(`insert into ask_effects(id,ask_ref,kind,actor_id,target_artifact_id,confirm_option_id,cancel_option_id,payload_json,status,result_json,expires_at,created_at,decided_at)
 values(?,?,'assistant_access',?,?,'approve_once','cancel',?,'committed',?,?,?,?)`)
    .bind(
      id,
      "system:" + id,
      f.user.id,
      pageId,
      payloadJson,
      result,
      now + 900000,
      now - 2000,
      now - 1000,
    )
    .run();
  const read = () =>
    f.e.DB.prepare(
      "select json_extract(result_json,'$.result.state') as state from ask_effects where id=?",
    )
      .bind(id)
      .first("state");
  return { decision: { id, payloadJson }, pageId, read };
}
const put = (
  f: Fixture,
  decision: Awaited<ReturnType<typeof approve>>["decision"],
  env = f.e,
) =>
  putShare(
    env,
    f.user,
    f.pid,
    { email: f.email, role: "viewer" },
    undefined,
    decision,
  );

it.each([false, true])(
  "guards adding, changing and removing one direct grant (hosted=%s)",
  async (hosted) => {
    const f = await pair(hosted);
    const first = await approve(f, "share_artifact", f.share);
    expect(await put(f, first.decision)).toMatchObject({
      role: "viewer",
      emailed: false,
    });
    expect(await first.read()).toBe("completed");
    const next = await approve(f, "share_artifact", {
      ...f.share,
      role: "commenter",
    });
    await expect(put(f, next.decision)).rejects.toMatchObject({
      code: "preview_stale",
    });
    await putShare(
      f.e,
      f.user,
      f.pid,
      { email: f.email, role: "commenter" },
      undefined,
      next.decision,
    );
    expect(await next.read()).toBe("completed");
    const last = await approve(f, "unshare_artifact", {
      id: f.pid,
      email: f.email,
    });
    await deleteShare(f.e, f.user, f.pid, f.email, undefined, last.decision);
    expect(await last.read()).toBe("completed");
    // The original before-state now matches again. Its receipt still prevents replay.
    await expect(put(f, first.decision)).rejects.toMatchObject({
      code: "preview_stale",
    });
    expect(await f.read("share_artifact", f.share)).toMatchObject({
      before: null,
    });
  },
);
it("only applies the reviewed visibility without settings or role changes", async () => {
  const f = await pair();
  const { decision, read } = await approve(f, "set_visibility", f.visible);
  const change = (visibility: "public" | "team", other = {}) =>
    patch(f.e, f.user, f.pid, { visibility, ...other }, undefined, decision);
  await expect(change("public", { title: "Changed" })).rejects.toMatchObject({
    code: "not_found",
  });
  await expect(change("team")).rejects.toMatchObject({ code: "preview_stale" });
  await expect(put(f, decision)).rejects.toMatchObject({
    code: "preview_stale",
  });
  expect(await change("public")).toMatchObject({ visibility: "public" });
  expect(await read()).toBe("completed");
});
it.each([
  "title",
  "recipient",
  "epoch",
  "task",
  "grant",
  "approval",
  "recipient-epoch",
])("rolls back before granting when %s changes after review", async (race) => {
  const f = await pair();
  const { decision, pageId } = await approve(f, "share_artifact", f.share);
  const env = raced(
    f.e,
    /select share_id as id, created_at as createdAt/,
    "after",
    async () => {
      const queries = {
        title: f.e.DB.prepare(
          "update artifacts set title='Changed' where id=?",
        ).bind(f.pid),
        recipient: f.e.DB.prepare(
          "update users set erase_claimed_at=1 where id=?",
        ).bind(f.member.userId),
        epoch: f.e.DB.prepare(
          "update users set session_epoch=session_epoch+1 where id=?",
        ).bind(f.user.id),
        "recipient-epoch": f.e.DB.prepare(
          "update users set session_epoch=session_epoch+1 where id=?",
        ).bind(f.member.userId),
        task: f.e.DB.prepare(
          "update artifacts set visibility='team' where id=?",
        ).bind(pageId),
        approval: f.e.DB.prepare(
          "update ask_effects set expires_at=1 where id=?",
        ).bind(decision.id),
      };
      if (race === "grant") await f.seed();
      else await queries[race as keyof typeof queries].run();
    },
  );
  await expect(put(f, decision, env)).rejects.toMatchObject({
    code: "preview_stale",
  });
  const grants = await f.e.DB.prepare(
    "select role,can_comment from shares where artifact_id=?",
  )
    .bind(f.pid)
    .all();
  expect(grants.results).toEqual(
    race === "grant" ? [{ role: "viewer", can_comment: 1 }] : [],
  );
  expect(
    await f.e.DB.prepare(
      "select 1 from audit_events where target_id=? and action='artifact.share'",
    )
      .bind(f.pid)
      .first(),
  ).toBeNull();
});
