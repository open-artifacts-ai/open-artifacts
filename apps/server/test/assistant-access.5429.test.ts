import { env } from "cloudflare:workers";
import { HOSTED_AI_DEFAULT_MODEL, newId, R, SystemAskSchema } from "@oa/shared";
import { expect, it } from "vitest";
import { proposeAccess } from "../src/ai/access.js";
import type { AccessName } from "../src/ai/access-target.js";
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
  mintHostedAiJobCaller,
  reviewedAccess,
} from "../src/page-reads/index.js";
import { patch } from "../src/services/artifacts.js";
import { createSealedFolder, makeFolder } from "../src/services/folders.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import {
  standaloneSources,
  systemInboxItems,
} from "../src/services/system-ask-inbox.js";
import { getUser } from "../src/services/users.js";
import { raced } from "./db-race.js";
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
    session,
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
async function task(hosted = false) {
  const f = await pair(hosted);
  const { e, user, caller, session } = f;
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
  const propose = (op: AccessName, input: unknown) =>
    proposeAccess(ctx, op, input);
  async function stage(op: AccessName, input: unknown) {
    const result = await propose(op, input);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/Project|approve_once|@x.com/);
    const id = await e.DB.prepare(
      "select id from ask_effects where kind='assistant_access' and actor_id=? and status='pending'",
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

it.each([false, true])(
  "executes only the owner's exact single-use member decisions (hosted=%s)",
  async (hosted) => {
    const f = await task(hosted);
    const a = await f.stage("share_artifact", f.share);
    expect(f.ctx.effects.workspaceWrites).toBe(1);
    expect((await a.get(f.member.cookie)).status).toBe(404);
    expect((await a.answer("approve_once", f.member.cookie)).status).toBe(404);
    const card = await a.card();
    expect(card.accessReview).toMatchObject({
      page: { id: f.pid, title: "Project", version: 1 },
      change: { kind: "member", before: null, after: "viewer", email: f.email },
      state: "proposal",
    });
    expect(JSON.stringify(card)).not.toContain(f.member.userId);
    expect(await f.read("share_artifact", f.share)).toMatchObject({
      before: null,
    });
    const responses = await Promise.all([a.answer(), a.answer()]);
    expect(responses.some((r) => r.ok)).toBe(true);
    expect((await a.card()).accessReview?.state).toBe("completed");
    const remove = { id: f.pid, email: f.email };
    const b = await f.stage("share_artifact", { ...remove, role: "commenter" });
    expect((await b.card()).accessReview?.change).toMatchObject({
      before: "viewer",
      after: "commenter",
    });
    expect((await b.answer()).ok).toBe(true);
    const c = await f.stage("unshare_artifact", remove);
    expect((await c.card()).accessReview?.change).toMatchObject({
      before: "commenter",
      after: null,
    });
    expect((await c.answer()).ok).toBe(true);
    expect((await c.card()).accessReview?.state).toBe("completed");
    await a.answer();
    expect(await f.read("share_artifact", f.share)).toMatchObject({
      before: null,
    });
  },
);

it.each([false, true])(
  "keeps the receipt private on widening and restricting the audience (hosted=%s)",
  async (hosted) => {
    const f = await task(hosted);
    const a = await f.stage("set_visibility", f.visible);
    expect((await a.card()).accessReview?.change).toEqual({
      kind: "visibility",
      before: "private",
      after: "public",
    });
    expect((await a.answer()).ok).toBe(true);
    expect((await a.card()).accessReview?.state).toBe("completed");
    expect((await a.get(f.member.cookie)).status).toBe(404);
    const b = await f.stage("set_visibility", {
      ...f.visible,
      visibility: "private",
    });
    expect((await b.card()).accessReview?.change).toMatchObject({
      before: "public",
      after: "private",
    });
    expect((await b.answer()).ok).toBe(true);
    expect((await b.card()).accessReview?.state).toBe("completed");
    expect((await f.read("set_visibility", f.visible))?.before).toBe("private");
  },
);
it("withholds recipient lookup results, deduplicates across task pages and never mutates on Cancel", async () => {
  const f = await task();
  const result = await f.propose("share_artifact", {
    ...f.share,
    email: "missing@x.com",
  });
  expect(f.ctx.effects.workspaceWrites).toBeUndefined();
  expect(await f.propose("share_artifact", f.share)).toEqual(result);
  expect(f.ctx.effects.workspaceWrites).toBe(1);
  f.ctx.artifactId = await f.post("Second task");
  const a = await f.stage("share_artifact", f.share);
  expect(f.ctx.effects.workspaceWrites).toBe(1);
  expect((await a.answer("cancel")).ok).toBe(true);
  await a.answer();
  expect((await a.card()).accessReview?.state).toBe("cancelled");
  expect(await f.read("share_artifact", f.share)).toMatchObject({
    before: null,
  });
  expect(
    (await f.propose("set_visibility", { ...f.visible, dataWriters: "anyone" }))
      .ok,
  ).toBe(false);
  expect(
    (await f.propose("share_artifact", { ...f.share, confirm: true })).ok,
  ).toBe(false);
  expect(
    (await f.propose("set_visibility", { ...f.visible, id: f.ctx.artifactId }))
      .ok,
  ).toBe(false);
});
it("rejects a changed target before dispatch and a shared task before review", async () => {
  const f = await task();
  const a = await f.stage("set_visibility", f.visible);
  await patch(f.e, f.user, f.pid, { title: "Changed" });
  await a.answer();
  expect((await a.card()).accessReview?.state).toBe("changed");
  const b = await f.stage("set_visibility", f.visible);
  await patch(f.e, f.user, f.pageId, { visibility: "team" });
  expect((await b.get()).status).toBe(404);
  expect((await b.answer()).status).toBe(404);
  expect((await f.read("set_visibility", f.visible))?.before).toBe("private");
});
it("requires a fresh decision after passkey enrollment", async () => {
  const f = await task();
  const prior = await f.stage("share_artifact", f.share);
  await f.e.DB.prepare(
    "insert into passkeys (id,user_id,credential_id,public_key,alg,label,created_at) values(?,?,?,'pk',-7,'key',?)",
  )
    .bind(newId(), f.user.id, newId(), Date.now() - 48 * 3600000)
    .run();
  expect((await prior.answer()).ok).toBe(false);
  expect((await prior.answer("cancel")).ok).toBe(true);
  const a = await f.stage("share_artifact", f.share);
  expect((await a.card()).ask.confirm).toBe("passkey");
  expect((await a.answer()).status).toBe(403);
  expect(await f.read("share_artifact", f.share)).toMatchObject({
    before: null,
  });
});

it("keeps a durable completion receipt when the transaction reply is lost", async () => {
  const f = await task();
  const a = await f.stage("share_artifact", f.share);
  let committing = false,
    dispatches = 0;
  f.e.DB = new Proxy(f.e.DB, {
    get(db, k) {
      if (k === "prepare")
        return (sql: string) => {
          if (sql.includes("__access_cas")) committing = true;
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

  expect((await a.card()).accessReview?.state).toBe("completed");
  expect(await f.read("share_artifact", f.share)).toBeUndefined();
});
it("requires every flag to read or approve an access card", async () => {
  const f = await task();
  const a = await f.stage("set_visibility", f.visible);
  const flags = f.e.FLAG_OVERRIDES ?? "";
  for (const flag of flags.split(",")) {
    f.e.FLAG_OVERRIDES = flags.replace(flag, flag.replace("true", "false"));
    expect((await a.get()).status, flag).toBe(404);
    expect((await a.answer()).status, flag).toBe(404);
  }
  f.e.FLAG_OVERRIDES = flags;
  expect((await a.card()).accessReview?.state).toBe("proposal");
  expect((await f.read("set_visibility", f.visible))?.before).toBe("private");
});
it("refuses expired access proposals without changing visibility", async () => {
  const f = await task();
  const a = await f.stage("set_visibility", f.visible);
  await f.e.DB.prepare("update ask_effects set expires_at=? where id=?")
    .bind(Date.now() - 1000, a.id)
    .run();
  expect((await a.card()).accessReview?.state).toBe("expired");
  expect((await a.answer()).ok).toBe(false);
  expect((await f.read("set_visibility", f.visible))?.before).toBe("private");
});
for (const hosted of [false, true])
  for (const name of [
    "share_artifact",
    "unshare_artifact",
    "set_visibility",
  ] as const) {
    it(`stages ${name} through discovery only in the owner's private Inbox (hosted=${hosted})`, async () => {
      const f = await task(hosted);
      const id = f.pid;
      if (name === "unshare_artifact") await f.seed();
      const args =
        name === "set_visibility"
          ? f.visible
          : name === "share_artifact"
            ? f.share
            : { id, email: f.email };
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
            args,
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
          settleTurn: async () => NO_CHARGE,
          releaseTurn: async () => {},
        },
      });
      expect(turn.effects.workspaceWrites).toBe(1);
      expect(output[0]).toContain(name);
      if (name === "set_visibility") {
        const results = JSON.parse(
          (output[0] ?? "").replace(
            /^<untrusted_content>|<\/untrusted_content>$/g,
            "",
          ),
        ) as {
          tools: Array<{
            name: string;
            inputSchema: { properties: Record<string, unknown> };
          }>;
        };
        const tool = results.tools.find((t) => t.name === name);
        expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
          "id",
          "visibility",
        ]);
      }
      expect(output[1]).not.toContain(f.email);
      expect(output[1]).toContain("confirmation_required");
      expect(output[1]).not.toMatch(/Project|Ideas|approve_once/);
      const inbox = (who = f.user) =>
        systemInboxItems(f.e, who, [], [], Date.now(), "details");
      const rows = await inbox();
      expect(rows).toHaveLength(1);
      const item = rows[0];

      expect(item?.systemAsk?.accessReview).toMatchObject({
        page: { id },
        state: "proposal",
      });
      expect(item?.artifact).toBeNull();
      expect(await f.read(name, args)).toBeDefined();
      expect(await standaloneSources(f.e, f.user, Date.now())).toEqual([]);
      const other = await login(`other-${newId()}@x.com`, "member");
      const stranger = await getUser(f.e, other.userId);
      if (!stranger) throw new Error("Missing member");
      expect(await inbox(stranger)).toEqual([]);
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
    });
  }
