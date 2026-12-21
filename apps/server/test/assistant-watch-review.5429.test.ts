import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { expect, it } from "vitest";
import { watchReview, watchSource } from "../src/ai/watch-review.js";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { appOrigin } from "../src/http/errors.js";
import { mintHostedAiJobCaller, watchTasks } from "../src/page-reads/index.js";
import { createSealedFolder, makeFolder } from "../src/services/folders.js";
import { putGithubRepo, setGithubRepoAccess } from "../src/services/github.js";
import { api, login } from "./helpers.js";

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
  return { e, id, epoch, task, actor, post, read, rows };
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
