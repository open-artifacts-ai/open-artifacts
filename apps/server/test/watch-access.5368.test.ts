import { env } from "cloudflare:workers";
import {
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  newId,
  R,
} from "@oa/shared";
import { expect, it, vi } from "vitest";
import { executeBusRead } from "../src/ai/bus-reads.js";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { turnCatalog } from "../src/ai/tool-routing.js";
import { threadWatches } from "../src/ai/watch-access.js";
import { app } from "../src/app.js";
import type { Env } from "../src/env.js";
import { runtimeFlags } from "../src/flags/index.js";
import {
  mintHostedAiJobCaller,
  watchTask,
  watchTasks,
} from "../src/page-reads/index.js";
import {
  deleteGithubRepo,
  putGithubRepo,
  setGithubRepoAccess,
} from "../src/services/github.js";
import { api, login } from "./helpers.js";

const on: Env = {
  ...env,
  FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true`,
  AI: {
    async run() {
      return {
        choices: [{ message: { content: "Ready." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 120, completion_tokens: 2 },
      };
    },
  } as unknown as Ai,
};

it("binds a watch to the typed request, owner and live thread and refuses cross-source use after sharing", async () => {
  const tag = newId().toLowerCase();
  const alice = await login(`task-${tag}@x.com`, "owner");
  const email = `other-${tag}@x.com`;
  const bob = await login(email, "member");
  const owner = (await mintHostedAiJobCaller(on, alice.userId))?.caller;
  const other = (await mintHostedAiJobCaller(on, bob.userId))?.caller;
  if (!owner || !other) throw new Error("Missing session");
  const post = async (
    path: string,
    body: Record<string, unknown>,
    method = "POST",
  ) => {
    const res = await api(
      app as never,
      path,
      alice.cookie,
      { method, body },
      on,
    );
    if (!res.ok) throw new Error(await res.text());
    return res;
  };
  const { id } = (await (
    await post(R.artifacts, {
      title: "Release",
      format: "html",
      content: "<p>Ready</p>",
      visibility: "private",
      comments: "signed-in",
    })
  ).json()) as { id: string };
  const prompt = "Summarize blockers";
  const { threadId } = (await (
    await post(R.artifactAiAsk(id), { prompt })
  ).json()) as { threadId: string };
  const [task] = await watchTasks(on, owner);
  expect(task).toMatchObject({
    destination: id,
    thread: threadId,
    prompt,
    personal: true,
    title: "Release",
  });
  if (!task) throw new Error("No task");
  expect(await watchTask(on, owner, { ...task, request: newId() })).toBeNull();
  expect(await watchTasks(on, other)).toEqual([]);
  const hosted = {
    ...on,
    HOSTED: "1",
    FLAG_OVERRIDES: "agents.hosted_ai=true,ai.assistant_watches=true",
  };
  const settings = async (cookie = alice.cookie, target: Env = hosted) =>
    api(app as never, R.aiWatches, cookie, {}, target);
  expect((await settings(alice.cookie, on)).status).toBe(404);
  expect(
    (await settings(alice.cookie, { ...hosted, HOSTED: undefined })).status,
  ).toBe(404);
  expect(
    (
      await settings(alice.cookie, {
        ...hosted,
        FLAG_OVERRIDES: "agents.hosted_ai=false,ai.assistant_watches=true",
      })
    ).status,
  ).toBe(404);
  const loaded = await settings();
  if (!loaded.ok) throw new Error(await loaded.text());
  expect(await loaded.json()).toMatchObject({
    tasks: [{ request: task.request }],
    watches: [],
  });
  const input = {
    operation: newId(),
    destination: id,
    thread: threadId,
    request: task.request,
    source: id,
    event: "comment",
    hours: 24,
    credits: 20,
  };
  const save = (body: Record<string, unknown>, cookie = alice.cookie) =>
    api(app as never, R.aiWatches, cookie, { method: "POST", body }, hosted);
  expect((await save(input, bob.cookie)).status).toBe(404);
  expect((await save({ ...input, credits: 0 })).status).toBe(400);
  const off = {
    ...hosted,
    FLAG_OVERRIDES: "agents.hosted_ai=true,ai.assistant_watches=false",
  };
  for (const [path, method, body] of [
    [R.aiWatches, "GET", undefined],
    [R.aiWatches, "POST", input],
    [R.aiWatchStop(newId()), "POST", {}],
  ] as const) {
    expect(
      (await api(app as never, path, alice.cookie, { method, body }, off))
        .status,
    ).toBe(404);
  }
  const start = await save(input);
  if (!start.ok) throw new Error(await start.text());
  const watch = (await start.json()) as { id: string };
  expect(watch).toMatchObject({
    operation: input.operation,
    state: "watching",
    cap: 20,
    source: id,
    used: 0,
    reserved: 0,
  });
  if (owner.kind !== "user" || other.kind !== "user")
    throw Error("Missing caller");
  const reads = {
    ...hosted,
    FLAG_OVERRIDES: `${hosted.FLAG_OVERRIDES},ai.tool_search=true`,
  };
  const ctx = {
    env: reads,
    user: owner.user,
    caller: owner,
    agent: hostedAiAgentAttr(),
    images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
    artifactId: id,
    threadId,
    effects: {
      postedComments: [],
      published: [],
      editedDocs: [],
      savedMemories: 0,
    },
  };
  const flags = await runtimeFlags(reads, owner.user);
  expect(turnCatalog(ctx, flags, []).allowed.has("following")).toBe(true);
  expect(
    turnCatalog({ ...ctx, threadId: undefined }, flags, []).allowed.has(
      "following",
    ),
  ).toBe(false);
  const current = () => threadWatches(reads, owner, id, threadId);
  const rows = await current();
  expect(rows).toEqual([
    {
      event: "comment",
      source: id,
      expires: expect.any(String),
      creditCap: 20,
    },
  ]);
  expect(await threadWatches(reads, other, id, threadId)).toEqual([]);
  expect(await threadWatches(reads, owner, id, newId())).toEqual([]);
  const result = await executeBusRead(ctx, "following", {});
  expect(result.output.content).toContain(
    '<untrusted_content source="following">',
  );
  expect(result.output.content).toContain(JSON.stringify(rows));
  for (const disabled of [
    hosted,
    { ...off, FLAG_OVERRIDES: `${off.FLAG_OVERRIDES},ai.tool_search=true` },
    { ...reads, HOSTED: undefined },
  ])
    expect(
      (await executeBusRead({ ...ctx, env: disabled }, "following", {})).ok,
    ).toBe(false);
  expect(
    (await executeBusRead(ctx, "following", { threadId: newId() })).ok,
  ).toBe(false);
  // Reload after an ambiguous response can reconcile the operation with a GET.
  expect(await (await settings()).json()).toMatchObject({
    watches: [{ id: watch.id, operation: input.operation }],
  });
  expect(await (await save(input)).json()).toEqual(watch);
  expect((await save({ ...input, credits: 21 })).status).toBe(409);
  expect(await (await settings(bob.cookie)).json()).toMatchObject({
    tasks: [],
    watches: [],
  });
  const stop = (cookie: string) =>
    api(
      app as never,
      R.aiWatchStop(watch.id),
      cookie,
      { method: "POST", body: {} },
      hosted,
    );
  expect((await stop(bob.cookie)).status).toBe(404);
  for (let i = 0; i < 2; ++i)
    expect(await (await stop(alice.cookie)).json()).toEqual({
      id: watch.id,
      state: "stopped",
    });
  expect(await (await save(input)).json()).toMatchObject({ state: "stopped" });
  expect(await current()).toEqual([]);
  const source = (
    (await (
      await post(R.artifacts, {
        title: "Personal source",
        format: "html",
        content: "<p>Ready</p>",
        visibility: "private",
      })
    ).json()) as { id: string }
  ).id;
  const cross = { ...input, operation: newId(), source, event: "version" };
  const privateWatch = (await (await save(cross)).json()) as { id: string };
  expect(privateWatch).toMatchObject({ state: "watching", source });
  const repo = `org/${tag}`;
  if (owner.kind !== "user") throw new Error("Missing caller");
  const config = {
    repo,
    visibility: "private" as const,
    installationId: 31,
    allowedUserIds: [bob.userId],
  };
  await putGithubRepo(hosted, owner.user, config);
  const github = {
    ...input,
    source: repo,
    event: "pr_merged",
    operation: newId(),
  };
  expect((await save(github)).status).toBe(404);
  expect(await (await settings()).json()).toMatchObject({ repos: [] });
  await setGithubRepoAccess(hosted, owner.user, repo, [alice.userId]);
  expect(await (await settings()).json()).toMatchObject({ repos: [repo] });
  expect(await (await save(github)).json()).toMatchObject({
    state: "watching",
    source: repo,
  });
  await setGithubRepoAccess(hosted, owner.user, repo, []);
  await setGithubRepoAccess(hosted, owner.user, repo, [alice.userId]);
  const revoked = await (await save(github)).json();
  expect(revoked).toMatchObject({ state: "access" });
  expect(revoked).not.toHaveProperty("source");
  const next = { ...github, operation: newId() };
  expect(await (await save(next)).json()).toMatchObject({ state: "watching" });
  await deleteGithubRepo(hosted, repo, owner.user);
  await putGithubRepo(hosted, owner.user, {
    ...config,
    allowedUserIds: [alice.userId],
  });
  expect(await (await save(next)).json()).toMatchObject({ state: "access" });
  await post(R.shares(id), { email, role: "editor" }, "PUT");
  expect(await current()).toEqual([]);
  const afterShare = (await (await settings()).json()) as {
    watches: { id: string }[];
  };
  const lost = afterShare.watches.find((row) => row.id === privateWatch.id);
  expect(lost).toMatchObject({ state: "access" });
  expect(lost).not.toHaveProperty("source");
  expect(lost).not.toHaveProperty("title");
  expect((await save({ ...cross, operation: newId() })).status).toBe(404);
  expect(await watchTask(on, owner, task)).toMatchObject({ personal: false });
  expect(await watchTask(on, other, task)).toBeNull();
  await post(R.commentThread(id, threadId), { status: "resolved" }, "PATCH");
  expect(await watchTask(on, owner, task)).toBeNull();
  await post(R.commentThread(id, threadId), { status: "open" }, "PATCH");
  expect(await watchTask(on, owner, task)).toMatchObject({
    request: task.request,
  });
  await post(R.meInboxMutes, {
    kind: "agent",
    artifactId: id,
    threadId,
    agentKey: HOSTED_AI_AGENT_KEY,
  });
  expect(await watchTask(on, owner, task)).toBeNull();
});

it("rate limits repeated watch saves without locking out list or stop", async () => {
  const member = await login(`limit-${newId().toLowerCase()}@x.com`, "owner");
  const hosted = {
    ...on,
    HOSTED: "1",
    FLAG_OVERRIDES: "agents.hosted_ai=true,ai.assistant_watches=true",
  };
  const post = (path: string) =>
    api(
      app as never,
      path,
      member.cookie,
      { method: "POST", body: {} },
      hosted,
    );
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    for (let i = 0; i < 12; i++)
      expect((await post(R.aiWatches)).status).toBe(400);
    expect((await post(R.aiWatches)).status).toBe(429);
    expect((await post(R.aiWatchStop(newId()))).status).toBe(404);
    expect(
      (await api(app as never, R.aiWatches, member.cookie, {}, hosted)).status,
    ).toBe(200);
  } finally {
    clock.mockRestore();
  }
});
