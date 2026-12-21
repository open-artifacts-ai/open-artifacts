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
