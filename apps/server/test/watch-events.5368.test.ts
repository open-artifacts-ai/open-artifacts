import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { expect, it, vi } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { collectWatchEvent } from "../src/ai/watch-events.js";
import { drainWatches, runWatch } from "../src/ai/watch-run.js";
import {
  endWatch,
  insertWatch,
  ownerWatches,
  type Watch,
} from "../src/ai/watch-store.js";
import { app } from "../src/app.js";
import type { Env } from "../src/env.js";
import { mintHostedAiJobCaller, watchTasks } from "../src/page-reads/index.js";
import { runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import { handleGithubWebhook, putGithubRepo } from "../src/services/github.js";
import { api, login } from "./helpers.js";

async function setup(event: Watch["event"], response = "Event reviewed.") {
  const email = `events-${newId().toLowerCase()}@x.com`;
  const { userId, cookie } = await login(email, "owner");
  const messages: string[] = [];
  let onRun = async () => {};
  const local = {
    ...env,
    FLAG_OVERRIDES: "agents.hosted_ai=true,ai.assistant_watches=true",
    AI: {
      async run(_model: unknown, input: unknown) {
        messages.push(JSON.stringify(input));
        await onRun();
        return {
          choices: [{ message: { content: response }, finish_reason: "stop" }],
          usage: { prompt_tokens: 120, completion_tokens: 10 },
        };
      },
    } as unknown as Ai,
  } as Env;
  const hosted = {
    ...local,
    HOSTED: "1",
    TIER: "team",
    OWNER_EMAIL: email,
  } as Env;
  const post = async (
    path: string,
    body: Record<string, unknown>,
    e: Env = hosted,
  ) => {
    const response = await api(
      app as never,
      path,
      cookie,
      { method: "POST", body },
      e,
    );
    if (!response.ok) throw new Error(await response.text());
    return (await response.json()) as {
      id: string;
      threadId: string;
      comments: { id: string }[];
    };
  };
  const { id } = await post(
    R.artifacts,
    {
      title: "Testing",
      format: "html",
      content: "<p>start</p>",
      visibility: "private",
      comments: "signed-in",
    },
    local,
  );
  const { threadId } = await post(
    R.artifactAiAsk(id),
    { prompt: "Summarize blockers" },
    local,
  );
  const auth = await mintHostedAiJobCaller(hosted, userId);
  if (!auth) throw new Error("Missing session");
  const [task] = await watchTasks(hosted, auth.caller);
  if (!task) throw new Error("Missing task");
  messages.length = 0;
  const source = event.startsWith("pr_") ? `org/${id.toLowerCase()}` : id;
  if (event.startsWith("pr_"))
    await putGithubRepo(hosted, auth.user, {
      repo: source,
      visibility: "private",
      installationId: 381,
      allowedUserIds: [auth.user.id],
    });
  const watch = await insertWatch(
    env.DB,
    userId,
    {
      operation: newId(),
      destination: id,
      thread: threadId,
      request: task.request,
      source,
      event,
      hours: 1,
      credits: 10,
    },
    Date.now() - 1,
  );
  const read = async () => (await ownerWatches(env.DB, userId, Date.now()))[0];
  const thread = () => runtimeStub(env, id).commentsGet(threadId);
  const comment = () =>
    post(R.comments(id), { body: "Human update", anchor: { kind: "note" } });
  const stop = async () => {
    await endWatch(env.DB, userId, watch.id, "stopped");
  };
  return {
    id,
    thread,
    read,
    watch,
    auth,
    hosted,
    post,
    comment,
    messages,
    stop,
    during: (fn: typeof onRun) => {
      onRun = fn;
    },
  };
}
it("skips the sender gate on a recorded comment replay", async () => {
  const f = await setup("comment");
  const trigger = {
    source: f.id,
    event: "comment" as const,
    occurred: Date.now(),
    delivery: `${newId()}:${newId()}`,
  };
  let gates = 0;
  const allow = async () => {
    gates++;
    return true;
  };
  await collectWatchEvent(f.hosted, trigger, allow);
  await collectWatchEvent(f.hosted, trigger, allow);
  expect(gates).toBe(1);
  await f.stop();
});

it("runs a typed comment once under concurrent drains, with no tool loop", async () => {
  const f = await setup("comment");
  const c = await f.comment();
  const delivery = c.id + ":" + c.comments[0]?.id;
  await collectWatchEvent(
    f.hosted,
    {
      source: f.id,
      event: "comment",
      occurred: Date.now(),
      delivery,
    },
    async () => true,
  );
  const initial = await f.thread();
  expect(f.messages).toEqual([]);
  await Promise.all([drainWatches(f.hosted), drainWatches(f.hosted)]);
  await drainWatches(f.hosted);
  expect(f.messages).toHaveLength(1);
  expect(f.messages[0]).toContain("Human update");
  expect(f.messages[0]).not.toContain("publish_artifact");
  const t = await f.thread();
  expect(t.comments).toHaveLength(initial.comments.length + 1);
  expect(t.comments.at(-1)?.body).toBe("Event reviewed.");
  expect(await f.read()).toMatchObject({
    state: "watching",
    reserved: 0,
    running: null,
  });
  expect((await f.read())?.used).toBeGreaterThan(0);
});
it("checks stop after inference and settles the actual cost without posting", async () => {
  const f = await setup("comment");
  await f.comment();
  const initial = await f.thread();
  f.during(f.stop);
  await runWatch(f.hosted, f.watch.id);
  expect(f.messages).toHaveLength(1);
  expect((await f.thread()).comments).toHaveLength(initial.comments.length);
  expect(await f.read()).toMatchObject({ state: "stopped", reserved: 0 });
  expect((await f.read())?.used).toBeGreaterThan(0);
});
it("only runs a later page version and reads the exact entry", async () => {
  const f = await setup("version");
  await collectWatchEvent(f.hosted, {
    source: f.id,
    event: "version",
    delivery: "1",
    occurred: f.watch.created,
  });
  await f.post(R.versions(f.id), {
    format: "html",
    content: "<p>Second build</p>",
    expectedVersion: 1,
  });
  await drainWatches(f.hosted);
  expect(f.messages).toHaveLength(1);
  expect(f.messages[0]).toContain("Second build");
});
async function receipts(id: string) {
  return (
    await env.DB.prepare(
      "select delivery,claimed from assistant_watch_events where watch=? order by occurred,delivery",
    )
      .bind(id)
      .all<{ delivery: string; claimed: number | null }>()
  ).results;
}

it("only retires stopped receipts on an enabled tick", async () => {
  const f = await setup("comment");
  await f.comment();
  await f.stop();
  const off = {
    ...f.hosted,
    FLAG_OVERRIDES: "agents.hosted_ai=true,ai.assistant_watches=false",
  };
  await drainWatches(off);
  expect(await receipts(f.watch.id)).toHaveLength(1);
  await drainWatches(f.hosted);
  expect(await receipts(f.watch.id)).toEqual([]);
  expect(f.messages).toEqual([]);
});

it.each([
  "agents.hosted_ai=true,ai.assistant_watches=false",
  "agents.hosted_ai=false,ai.assistant_watches=true",
])(
  "does not enqueue, claim or retire watches with %s",
  async (flags) => {
    for (const event of [
      "comment",
      "version",
      "pr_opened",
      "pr_merged",
    ] as const) {
      const f = await setup(event);
      const off = { ...f.hosted, FLAG_OVERRIDES: flags };
      const trigger = {
        source: f.watch.source,
        event,
        delivery: newId(),
        occurred: Date.now(),
      };
      const allow = vi.fn(async () => true);
      await collectWatchEvent(off, trigger, allow);
      expect(allow).not.toHaveBeenCalled();
      expect(await receipts(f.watch.id)).toEqual([]);
      await collectWatchEvent(f.hosted, trigger, allow);
      const before = await receipts(f.watch.id);
      expect(before).toHaveLength(1);
      await drainWatches({ ...f.hosted, HOSTED: undefined });
      await drainWatches(off);
      expect(await receipts(f.watch.id)).toEqual(before);
      expect(f.messages).toEqual([]);
      expect(await f.read()).toMatchObject({
        state: "watching",
        reserved: 0,
        used: 0,
        running: null,
      });
      await f.stop();
    }
  },
  30000,
);

it("does not queue an Assistant publication or its own generated reply", async () => {
  const f = await setup("version");
  await publish(
    f.hosted,
    f.auth.user,
    {
      id: f.id,
      format: "html",
      content: "<p>Automated</p>",
      expectedVersion: 1,
    },
    hostedAiAgentAttr(),
  );
  expect(await receipts(f.watch.id)).toEqual([]);
  const g = await setup("comment");
  await g.comment();
  await drainWatches(g.hosted);
  expect(await receipts(g.watch.id)).toHaveLength(1);
  expect(g.messages).toHaveLength(1);
  await g.stop();
  await f.stop();
});

it("checks synchronous exclusions and charges one recipient slot for multiple tasks", async () => {
  const f = await setup("comment");
  await f.post(
    R.artifactAiAsk(f.id),
    { prompt: "Check launch readiness" },
    { ...f.hosted, HOSTED: undefined },
  );
  const tasks = await watchTasks(f.hosted, f.auth.caller);
  const task = tasks.find((t) => t.thread !== f.watch.thread);
  if (!task) throw new Error("Missing second task");
  const second = await insertWatch(
    env.DB,
    f.watch.owner,
    {
      operation: newId(),
      destination: f.id,
      thread: task.thread,
      request: task.request,
      source: f.id,
      event: "comment",
      hours: 1,
      credits: 10,
    },
    Date.now() - 1,
  );
  const allow = vi.fn(async () => true);
  const trigger = {
    source: f.id,
    event: "comment" as const,
    delivery: newId(),
    occurred: Date.now(),
  };
  await collectWatchEvent(f.hosted, trigger, allow, () => false);
  expect(allow).not.toHaveBeenCalled();
  await collectWatchEvent(f.hosted, trigger, allow);
  expect(allow).toHaveBeenCalledOnce();
  expect(await receipts(f.watch.id)).toHaveLength(1);
  expect(await receipts(second.id)).toHaveLength(1);
  await endWatch(env.DB, f.watch.owner, second.id, "stopped");
  await f.stop();
});

it("bounds pending receipts and defers a busy sender until the next tick", async () => {
  const f = await setup("comment");
  await f.comment();
  const initial = await receipts(f.watch.id);
  expect(initial).toHaveLength(1);
  const now = Date.now();
  const time = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await env.DB.prepare(
      "insert or replace into counters (key,n,day) values (?,999,?)",
    )
      .bind(
        `prefs:ai:${f.watch.owner}`,
        new Date(now).toISOString().slice(0, 16),
      )
      .run();
    await runWatch(f.hosted, f.watch.id);
    expect(await receipts(f.watch.id)).toEqual(initial);
    expect(await f.read()).toMatchObject({
      state: "watching",
      reserved: 0,
      used: 0,
      running: null,
    });
    expect(f.messages).toEqual([]);
    time.mockReturnValue(now + 120000);
    await runWatch(f.hosted, f.watch.id);
    expect(f.messages).toHaveLength(1);
    for (let i = 0; i < 6; i++)
      await collectWatchEvent(
        f.hosted,
        {
          source: f.id,
          event: "comment",
          delivery: newId(),
          occurred: Date.now(),
        },
        async () => true,
      );
    expect(
      (await receipts(f.watch.id)).filter((x) => x.claimed === null),
    ).toHaveLength(3);
    await runWatch(f.hosted, f.watch.id);
    expect(
      (await receipts(f.watch.id)).filter((x) => x.claimed === null),
    ).toHaveLength(3);
  } finally {
    time.mockRestore();
    await f.stop();
  }
});

it.each(["pr_opened", "pr_merged"] as const)(
  "uses only verified fields for %s and ignores events that predate a watch",
  async (event) => {
    const f = await setup(event);
    const repo = f.watch.source;
    const merged = event === "pr_merged";
    const e = {
      ...f.hosted,
      GITHUB_WEBHOOK_SECRET: "watch-fixture-signing-key-not-for-real-use",
    };
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(e.GITHUB_WEBHOOK_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const request = async (at: number, number: number) => {
      const raw = new TextEncoder().encode(
        JSON.stringify({
          installation: { id: 381 },
          repository: { id: 22, full_name: repo, private: true },
          sender: { login: "maintainer", type: "User" },
          action: merged ? "closed" : "opened",
          pull_request: {
            number,
            merged,
            title: "Do not include this title",
            body: "or the body",
            author_association: "MEMBER",
            user: { login: "maintainer" },
            head: { sha: "1".repeat(40), repo: { id: 22, full_name: repo } },
            created_at: new Date(at).toISOString(),
            merged_at: merged ? new Date(at).toISOString() : undefined,
          },
        }),
      );
      const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, raw));
      const signature256 = `sha256=${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}`;
      const result = await handleGithubWebhook(e, raw, {
        deliveryId: newId(),
        event: "pull_request",
        signature256,
      });
      if (result.status !== 202) throw Error("Webhook was declined");
      await result.background;
    };
    await request(f.watch.created - 5000, 44);
    await drainWatches(e);
    expect(f.messages).toEqual([]);
    await request(Date.now(), 45);
    await drainWatches(e);
    expect(f.messages).toHaveLength(1);
    expect(f.messages[0]).toContain("45");
    expect(f.messages[0]).not.toContain("Do not include");
  },
);

it("charges for an irrelevant event once without posting a reply", async () => {
  const f = await setup("comment", "SKIP");
  const count = (await f.thread()).comments.length;
  await f.comment();
  await drainWatches(f.hosted);
  await drainWatches(f.hosted);
  expect(f.messages).toHaveLength(1);
  expect((await f.thread()).comments).toHaveLength(count);
  expect(await f.read()).toMatchObject({
    state: "watching",
    reserved: 0,
    running: null,
  });
  expect((await f.read())?.used).toBeGreaterThan(0);
});
it("checks the live gate before reading or charging for a queued version", async () => {
  const f = await setup("version");
  await f.post(R.versions(f.id), {
    format: "html",
    content: "<p>New build</p>",
    expectedVersion: 1,
  });
  await drainWatches({
    ...f.hosted,
    FLAG_OVERRIDES: "agents.hosted_ai=true,ai.assistant_watches=false",
  });
  expect(f.messages).toEqual([]);
  expect(await f.read()).toMatchObject({
    state: "watching",
    reserved: 0,
    used: 0,
  });
});
