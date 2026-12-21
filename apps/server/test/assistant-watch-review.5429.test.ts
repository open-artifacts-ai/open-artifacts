import { env } from "cloudflare:workers";
import { newId, R, SystemAskSchema } from "@oa/shared";
import { expect, it } from "vitest";
import { queueWatchReview } from "../src/ai/watch-decision.js";
import { watchReview, watchSource } from "../src/ai/watch-review.js";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { appOrigin } from "../src/http/errors.js";
import { mintHostedAiJobCaller, watchTasks } from "../src/page-reads/index.js";
import { createSealedFolder, makeFolder } from "../src/services/folders.js";
import { putGithubRepo, setGithubRepoAccess } from "../src/services/github.js";
import { registerBegin, registerFinish } from "../src/services/passkeys.js";
import {
  standaloneSources,
  systemInboxItems,
} from "../src/services/system-ask-inbox.js";
import { api, login } from "./helpers.js";
import { FakeAuthenticator } from "./passkey-helper.js";

const app = createApp();
const flags =
  "agents.hosted_ai=true,ai.assistant_watches=true,ai.tool_search=true,ai.guarded_authoring=true,ai.workspace_reads=true,asks.system=true";
async function fixture() {
  const e: Env = {
    ...env,
    FLAG_OVERRIDES: flags,
    HOSTED: "1",
    TIER: "team",
    AI: {
      async run() {
        return {
          choices: [{ message: { content: "Ready." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 120, completion_tokens: 2 },
        };
      },
    } as unknown as Ai,
  };
  const alice = await login(`review-${newId()}@x.com`, "owner");
  const id = alice.userId;
  const actor = await mintHostedAiJobCaller(e, id);
  if (!actor) throw Error();
  const epoch = actor.sessionEpoch;
  const post = async (
    path: string,
    body: Record<string, unknown>,
    method = "POST",
  ) => {
    const res = await api(app, path, alice.cookie, { method, body }, e);
    if (!res.ok) throw Error(await res.text());
    return res;
  };
  const destination = (
    await (
      await post(R.artifacts, {
        title: "Project",
        format: "html",
        content: "<p>Ready</p>",
        visibility: "private",
        comments: "signed-in",
      })
    ).json<{ id: string }>()
  ).id;
  await post(R.artifactAiAsk(destination), { prompt: "Summarize blockers" });
  const [current] = await watchTasks(e, actor.caller);
  if (!current) throw Error("Missing typed task");
  const { thread, request } = current;
  const task = { destination, thread, request };
  const read = (name: "follow" | "unfollow", target = destination) =>
    watchReview(e, id, epoch, task, name, { target });
  const rows = async () =>
    (
      await e.DB.prepare("select * from assistant_watches where owner=?")
        .bind(id)
        .all()
    ).results;
  return { e, id, epoch, task, actor, post, read, rows, cookie: alice.cookie };
}

it("only accepts one exact page or repository root and no spending instructions", () => {
  const id = newId();
  for (const input of [
    { target: id },
    { artifact: id },
    { target: appOrigin(env) + "/a/" + id },
  ])
    expect(watchSource(env, input)).toEqual({ kind: "page", source: id });
  for (const target of ["Org/My-repo", "https://github.com/org/my-repo/"])
    expect(watchSource(env, { target })).toEqual({
      kind: "repo",
      source: "org/my-repo",
    });
  for (const target of [
    "https://github.com/org/demo/pull/42",
    "org/demo#",
    "org/repo /",
    "https://github.com/  org/repo",
    "org/demo#42",
    "https://github.com/org/demo/releases",
    "https://github.com:9090/org/demo",
    "https://github.com/org/demo?token=s",
    "https://elsewhere.test/a/" + id,
    appOrigin(env) + "/a/" + id + "/v/2",
    appOrigin(env) + "/a/%41" + id.slice(1),
    appOrigin(env).replace("://", "://name@") + "/a/" + id,
    "folder:" + id,
    "space:" + id,
    "org/../name",
    "org\\repo",
    "/org/demo",
  ])
    expect(watchSource(env, { target }), target).toBeUndefined();
  for (const raw of [
    null,
    {},
    { target: id, artifact: id },
    { target: id, events: ["ask_answered"] },
    { target: id, credits: 1 },
    { target: id, hours: 1 },
    { target: id, approve: true },
  ])
    expect(watchSource(env, raw)).toBeUndefined();
});
it("checks private thread, request, epoch, role and every flag without allocating a watch", async () => {
  const { e, id, epoch, task, read, rows, post } = await fixture();
  const target = task.destination;
  expect(await read("follow")).toEqual({
    name: "follow",
    kind: "page",
    title: "Project",
    source: target,
    events: ["version", "comment"],
    task,
  });
  expect(await read("unfollow")).toBeUndefined();
  for (const key of ["request", "thread"])
    expect(
      await watchReview(e, id, epoch, { ...task, [key]: newId() }, "follow", {
        target,
      }),
    ).toBeUndefined();
  expect(
    await watchReview(e, id, epoch + 1, task, "follow", { target }),
  ).toBeUndefined();
  for (const flag of flags.split(",")) {
    const off = {
      ...e,
      FLAG_OVERRIDES: flags.replace(flag, flag.replace("true", "false")),
    };
    expect(
      await watchReview(off, id, epoch, task, "follow", { target }),
      flag,
    ).toBeUndefined();
  }
  expect(
    await watchReview({ ...e, HOSTED: undefined }, id, epoch, task, "follow", {
      target,
    }),
  ).toBeUndefined();
  const email = newId().toLowerCase() + "@x.com";
  const bob = await login(email, "member");
  await post(R.shares(target), { email, role: "editor" }, "PUT");
  expect(await read("follow")).toBeUndefined();
  const other = await mintHostedAiJobCaller(e, bob.userId);
  if (!other) throw Error();
  expect(
    await watchReview(e, bob.userId, other.sessionEpoch, task, "follow", {
      target,
    }),
  ).toBeUndefined();
  expect(await rows()).toEqual([]);
});
it("offers only versions on a separate page with comments off and drops the source on revocation", async () => {
  const { e, actor, read, rows } = await fixture();
  const other = await login(newId().toLowerCase() + "@x.com", "member");
  const source = await api(
    app,
    R.artifacts,
    other.cookie,
    {
      method: "POST",
      body: {
        title: "Separate",
        format: "html",
        content: "<p>Text</p>",
        visibility: "private",
        comments: "off",
      },
    },
    e,
  );
  const { id } = await source.json<{ id: string }>();
  expect(await read("follow", id)).toBeUndefined();
  const email = actor.user.email;
  expect(
    (
      await api(
        app,
        R.shares(id),
        other.cookie,
        { method: "PUT", body: { email, role: "viewer" } },
        e,
      )
    ).ok,
  ).toBe(true);
  expect(await read("follow", id)).toMatchObject({
    source: id,
    events: ["version"],
  });
  expect(
    (await api(app, R.share(id, email), other.cookie, { method: "DELETE" }, e))
      .ok,
  ).toBe(true);
  expect(await read("follow", id)).toBeUndefined();
  expect(await rows()).toEqual([]);
});
it("never guesses among two active watches or mutates a watch while preparing Stop", async () => {
  const { read, post, task, rows, e } = await fixture();
  const save = (event: string) =>
    post(R.aiWatches, {
      ...task,
      source: task.destination,
      event,
      operation: newId(),
      hours: 1,
      credits: 7,
    });
  const first = await (await save("version")).json<{ id: string }>();
  await e.DB.prepare(
    "update assistant_watches set used=5000,reserved=10000,started=?,running='active' where id=?",
  )
    .bind(Date.now(), first.id)
    .run();
  const before = await rows();
  expect(await read("unfollow")).toMatchObject({
    name: "unfollow",
    watch: {
      event: "version",
      id: first.id,
      capMicroUsd: 35000,
      usedMicroUsd: 5000,
      reservedMicroUsd: 10000,
    },
  });
  expect(await rows()).toEqual(before);
  await save("comment");
  const both = await rows();
  expect(await read("unfollow")).toBeUndefined();
  expect(await rows()).toEqual(both);
  await post(R.aiWatchStop(first.id), {});
  expect(await read("unfollow")).toMatchObject({ watch: { event: "comment" } });
});
it.each(["filed", "sealed", "archived", "attachment", "trashed"])(
  "denies a %s task without a watch lookup error",
  async (kind) => {
    const { task, actor, e, read } = await fixture();
    const id = task.destination;
    if (kind === "filed" || kind === "sealed") {
      const folder =
        kind === "sealed"
          ? await createSealedFolder(e, actor.user.id, null, "Private")
          : await makeFolder(e, actor.user, { name: "Ideas" });
      await e.DB.prepare("update artifacts set folder_id=? where id=?")
        .bind(folder.id, id)
        .run();
    } else if (kind === "archived")
      await e.DB.prepare("update artifacts set archived=1 where id=?")
        .bind(id)
        .run();
    else if (kind === "attachment")
      await e.DB.prepare("update artifacts set attachment_only=1 where id=?")
        .bind(id)
        .run();
    else
      await e.DB.prepare("update artifacts set deleted_at=? where id=?")
        .bind(Date.now(), id)
        .run();
    expect(await read("follow")).toBeUndefined();
    expect(await read("unfollow")).toBeUndefined();
  },
);
it("denies missing and foreign destinations before sharing", async () => {
  const { task, id, epoch, e } = await fixture();
  const other = await login(newId() + "@x.com", "member");
  const bob = await mintHostedAiJobCaller(e, other.userId);
  if (!bob) throw Error();
  const input = { target: task.destination };
  expect(
    await watchReview(
      e,
      id,
      epoch,
      { ...task, destination: newId() },
      "follow",
      input,
    ),
  ).toBeUndefined();
  expect(
    await watchReview(e, bob.user.id, bob.sessionEpoch, task, "follow", input),
  ).toBeUndefined();
});
it("keeps the original request distinct from a later stop request and excludes expired or stopped rows", async () => {
  const { task, post, read, e, actor, id, epoch } = await fixture();
  const save = () =>
    post(R.aiWatches, {
      ...task,
      source: task.destination,
      event: "version",
      operation: newId(),
      hours: 1,
      credits: 4,
    });
  const first = await (await save()).json<{ id: string }>();
  await post(R.artifactAiAsk(task.destination), {
    threadId: task.thread,
    prompt: "Stop this watch.",
  });
  const [next] = await watchTasks(e, actor.caller);
  if (!next) throw Error();
  expect(next.request).not.toBe(task.request);
  const current = { ...task, request: next.request };
  expect(
    await watchReview(e, id, epoch, current, "unfollow", {
      target: task.destination,
    }),
  ).toMatchObject({
    task: current,
    watch: { id: first.id, request: task.request },
  });
  await post(R.aiWatchStop(first.id), {});
  expect(await read("unfollow")).toBeUndefined();
  const second = await (await save()).json<{ id: string }>();
  await e.DB.prepare(
    "update assistant_watches set created=1,expires=2 where id=?",
  )
    .bind(second.id)
    .run();
  expect(await read("unfollow")).toBeUndefined();
});
it("reads repository eligibility live without accepting a narrower PR subscription", async () => {
  const { actor, id, read, e, rows } = await fixture();
  const repo = "org/" + newId().toLowerCase();
  await putGithubRepo(e, actor.user, {
    repo,
    visibility: "private",
    installationId: 53,
    allowedUserIds: [],
  });
  expect(await read("follow", repo)).toBeUndefined();
  await setGithubRepoAccess(e, actor.user, repo, [id]);
  expect(await read("follow", repo)).toMatchObject({
    kind: "repo",
    source: repo,
    events: ["pr_opened", "pr_merged"],
  });
  expect(await read("follow", repo + "#1")).toBeUndefined();
  await setGithubRepoAccess(e, actor.user, repo, []);
  expect(await read("follow", repo)).toBeUndefined();
  expect(await rows()).toEqual([]);
});

const choice = { event: "version", hours: 24, credits: 12 };
async function decision() {
  const f = await fixture();
  const stage = async (
    name: "follow" | "unfollow",
    target = f.task.destination,
  ) => {
    const id = await queueWatchReview(f.e, f.id, f.epoch, f.task, name, {
      target,
    });
    if (!id) throw Error("No decision");
    const get = (cookie = f.cookie) =>
      api(app, R.systemAsk(id), cookie, {}, f.e);
    const card = async () =>
      SystemAskSchema.parse(await (await get()).json()).watchReview;
    const answer = (
      watch?: unknown,
      optionId = "approve_once",
      cookie = f.cookie,
    ) =>
      api(
        app,
        R.systemAskAnswer(id),
        cookie,
        { method: "POST", body: { optionId, watch } },
        f.e,
      );
    return { id, get, card, answer };
  };
  return { ...f, stage };
}
it("starts exactly once with the owner’s event, duration and total cap, and recovers by id", async () => {
  const f = await decision();
  const a = await f.stage("follow");
  expect(await a.card()).toMatchObject({
    name: "follow",
    prompt: "Summarize blockers",
    events: ["version", "comment"],
    watch: null,
    state: "proposal",
  });
  const other = await login(newId() + "@x.com", "member");
  expect((await a.get(other.cookie)).ok).toBe(false);
  expect((await a.answer(choice, "approve_once", other.cookie)).ok).toBe(false);
  for (const watch of [
    undefined,
    {},
    { ...choice, event: "pr_merged" },
    { ...choice, credits: 0 },
    { ...choice, hours: 2 },
    { ...choice, credits: 1.2 },
    { ...choice, source: newId() },
  ])
    expect((await a.answer(watch)).ok).toBe(false);
  expect((await a.answer(choice, "cancel")).ok).toBe(false);
  expect(await f.rows()).toEqual([]);
  const res = await a.answer(choice);
  if (!res.ok) throw Error(await res.text());
  const rows = await f.rows();
  expect(rows).toEqual([
    expect.objectContaining({
      state: "watching",
      event: "version",
      used: 0,
      reserved: 0,
      cap: 60000,
    }),
  ]);
  const w = rows[0]!;
  expect(Number(w.expires) - Number(w.created)).toBe(86400000);
  expect(await a.card()).toMatchObject({
    state: "completed",
    selection: choice,
    watch: {
      id: w.id,
      used: 0,
      reserved: 0,
      cap: 12,
      expires: new Date(Number(w.expires)).toISOString(),
    },
  });
  expect((await a.answer(choice)).ok).toBe(true);
  expect((await a.answer({ ...choice, credits: 13 })).ok).toBe(false);
  expect(await f.rows()).toEqual(rows);
});
it("stops only the bound watch and keeps pending charges reserved", async () => {
  const f = await decision();
  await (await f.stage("follow")).answer(choice);
  const [watch] = await f.rows();
  if (!watch) throw Error("Missing watch");
  const a = await f.stage("unfollow");
  expect(await a.card()).toMatchObject({
    name: "unfollow",
    watch: { id: watch.id, cap: 12 },
  });
  const started = Date.now();
  await f.e.DB.prepare(
    "update assistant_watches set used=15000,reserved=10000,running='pending',started=? where id=?",
  )
    .bind(started, watch.id)
    .run();
  expect((await a.card())?.watch).toMatchObject({ used: 3, reserved: 2 });
  expect((await a.answer(choice)).ok).toBe(false);
  expect((await a.answer()).ok).toBe(true);
  expect(await a.card()).toMatchObject({
    state: "completed",
    watch: { id: watch.id, used: 3, reserved: 2 },
  });
  expect(await f.rows()).toEqual([
    {
      ...watch,
      state: "stopped",
      used: 15000,
      reserved: 10000,
      started,
      running: "pending",
    },
  ]);
});
it("refuses a stale stop after the same event was re-created and never starts on cancellation", async () => {
  const f = await decision();
  const a = await f.stage("follow");
  expect((await a.answer(undefined, "cancel")).ok).toBe(true);
  expect((await a.answer(choice)).ok).toBe(false);
  expect(await f.rows()).toEqual([]);
  const save = () =>
    f.post(R.aiWatches, {
      ...choice,
      ...f.task,
      source: f.task.destination,
      operation: newId(),
    });
  const old = await (await save()).json<{ id: string }>();
  const b = await f.stage("unfollow");
  await f.post(R.aiWatchStop(old.id), {});
  await save();
  const before = await f.rows();
  await b.answer();
  expect((await b.card())?.state).toBe("changed");
  expect(await f.rows()).toEqual(before);
});
it("preserves the original receipt through a lost database response and never retries a start", async () => {
  const f = await decision();
  const a = await f.stage("follow");
  let committing = false,
    dispatches = 0;
  f.e.DB = new Proxy(f.e.DB, {
    get(db, k) {
      if (k === "prepare")
        return (sql: string) => {
          if (
            sql.includes("and changes()=1") &&
            sql.includes("update ask_effects")
          )
            committing = true;
          return db.prepare(sql);
        };
      if (k === "batch")
        return async (stmts: D1PreparedStatement[]) => {
          const out = await db.batch(stmts);
          if (committing) {
            committing = false;
            dispatches++;
            throw Error("Lost response");
          }
          return out;
        };
      const v = Reflect.get(db, k, db);
      return typeof v === "function" ? v.bind(db) : v;
    },
  });
  await a.answer(choice);
  await a.answer(choice);
  expect(dispatches).toBe(1);
  expect((await a.card())?.state).toBe("completed");
  expect(await f.rows()).toHaveLength(1);
});
it("binds a passkey to the owner's exact event, duration and total, even on the same watch proposal", async () => {
  const f = await decision();
  const auth = await FakeAuthenticator.create(),
    origin = appOrigin(f.e),
    rpId = f.e.APP_HOST.split(":")[0] as string;
  const begin = await registerBegin(f.e, f.actor.user, undefined);
  const key = await registerFinish(
    f.e,
    f.actor.user,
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
  const a = await f.stage("follow");
  expect((await a.answer(choice)).status).toBe(403);
  const challenge = async () => {
    const ch = await f.post(R.systemAskChallenge(a.id), {
      optionId: "approve_once",
      watch: choice,
    });
    const { options } = await ch.json<{
      options: { challenge: string; rpId: string };
    }>();
    return auth.assert({ ...options, origin });
  };
  const submit = async (watch: typeof choice) =>
    api(
      app,
      R.systemAskAnswer(a.id),
      f.cookie,
      {
        method: "POST",
        body: { optionId: "approve_once", watch, assertion: await challenge() },
      },
      f.e,
    );
  for (const change of [{ event: "comment" }, { hours: 168 }, { credits: 13 }])
    expect((await submit({ ...choice, ...change })).ok).toBe(false);
  expect(await f.rows()).toEqual([]);
  expect((await submit(choice)).ok).toBe(true);
  expect(await f.rows()).toHaveLength(1);
});
it("denies repository activation if the grant changes at commit", async () => {
  const f = await decision();
  const repo = "org/" + newId().toLowerCase();
  await putGithubRepo(f.e, f.actor.user, {
    repo,
    visibility: "private",
    installationId: 53,
    allowedUserIds: [f.id],
  });
  const a = await f.stage("follow", repo);
  const orig = f.e.DB;
  f.e.DB = new Proxy(orig, {
    get(db, k) {
      if (k === "batch")
        return async (stmts: D1PreparedStatement[]) => {
          await orig
            .prepare("delete from github_repo_access where repo=?")
            .bind(repo)
            .run();
          return db.batch(stmts);
        };
      const v = Reflect.get(db, k, db);
      return typeof v === "function" ? v.bind(db) : v;
    },
  });
  await a.answer({ ...choice, event: "pr_merged" });
  expect(await f.rows()).toEqual([]);
  expect((await a.get()).ok).toBe(false);
});
it("checks each gate at read and answer time and refuses an expired start", async () => {
  const f = await decision();
  const a = await f.stage("follow");
  for (const flag of flags.split(",")) {
    f.e.FLAG_OVERRIDES = flags.replace(flag, flag.replace("true", "false"));
    expect((await a.get()).ok, flag).toBe(false);
    expect((await a.answer(choice)).ok, flag).toBe(false);
  }
  f.e.FLAG_OVERRIDES = flags;
  await f.e.DB.prepare("update ask_effects set expires_at=? where id=?")
    .bind(Date.now() - 1000, a.id)
    .run();
  expect((await a.card())?.state).toBe("expired");
  expect((await a.answer(choice)).ok).toBe(false);
  expect(await f.rows()).toEqual([]);
});
it("never duplicates a matching Settings watch and allows a different event", async () => {
  const f = await decision();
  const a = await f.stage("follow");
  await f.post(R.aiWatches, {
    ...choice,
    ...f.task,
    source: f.task.destination,
    operation: newId(),
  });
  await a.answer(choice);
  expect((await a.card())?.state).toBe("changed");
  const b = await f.stage("follow");
  expect((await b.answer({ ...choice, event: "comment" })).ok).toBe(true);
  expect((await b.card())?.state).toBe("completed");
  expect(await f.rows()).toHaveLength(2);
});
it.each(["follow", "unfollow"] as const)(
  "routes %s to the owner's private Inbox only after the actual reply",
  async (name) => {
    const f = await fixture();
    if (name === "unfollow")
      await f.post(R.aiWatches, {
        ...choice,
        ...f.task,
        source: f.task.destination,
        operation: newId(),
      });
    const before = await f.rows(),
      target = f.task.destination;
    const calls = [
      { name: "search_tools", arguments: { query: name, source: "oa" } },
      {
        name: "call_tool",
        arguments: { name, args: { target }, source: "oa" },
      },
    ];
    const inbox = () =>
      systemInboxItems(f.e, f.actor.user, [], [], Date.now(), "details");
    const outputs: string[] = [];
    f.e.AI = {
      async run(
        _model: string,
        input: { messages: Array<{ role: string; content: string }> },
      ) {
        const tools = input.messages.filter((m) => m.role === "tool");
        if (tools.length) outputs.push(tools[tools.length - 1]?.content ?? "");
        const call = calls.shift();
        if (!call)
          return {
            response: "Check your private Inbox for an eligible watch.",
          };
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
    await f.post(R.artifactAiAsk(target), {
      threadId: f.task.thread,
      prompt: name === "follow" ? "Watch this page." : "Stop this watch.",
    });
    expect(outputs[0]).toContain(name);
    expect(outputs[1]).toContain("confirmation_required");
    expect(outputs[1]).not.toMatch(/Project|approve_once|Summarize blockers/);
    const items = await inbox();
    expect(items).toHaveLength(1);
    expect(items[0]?.systemAsk?.watchReview).toMatchObject({
      name,
      source: target,
      destination: target,
      thread: f.task.thread,
      prompt: name === "follow" ? "Watch this page." : "Summarize blockers",
      state: "proposal",
    });
    expect(await standaloneSources(f.e, f.actor.user, Date.now())).toEqual([]);
    expect(await f.rows()).toEqual(before);
    for (const gate of flags.split(",")) {
      f.e.FLAG_OVERRIDES = flags.replace(gate, gate.replace("true", "false"));
      expect((await inbox()).some((i) => i.systemAsk?.watchReview)).toBe(false);
    }
  },
);
