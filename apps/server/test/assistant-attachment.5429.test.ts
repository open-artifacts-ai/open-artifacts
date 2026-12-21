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
  applyReviewedAttachment,
  authorizePage,
  mintHostedAiJobCaller,
  reviewedAttachment,
} from "../src/page-reads/index.js";
import { api, login } from "./helpers.js";

const app = createApp();
async function pair(hosted = false) {
  const e = {
    ...env,
    FLAG_OVERRIDES:
      "ai.workspace_reads=true,artifacts.attachments=true,agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,asks.system=true",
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
