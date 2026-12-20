import { env } from "cloudflare:workers";
import { HOSTED_AI_AGENT_KEY, HOSTED_AI_FLAG, newId, R } from "@oa/shared";
import { expect, it } from "vitest";
import { app } from "../src/app.js";
import type { Env } from "../src/env.js";
import {
  mintHostedAiJobCaller,
  watchTask,
  watchTasks,
} from "../src/page-reads/index.js";
import { api, login } from "./helpers.js";

const on: Env = {
  ...env,
  FLAG_OVERRIDES: HOSTED_AI_FLAG + "=true",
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
  const alice = await login("task-" + tag + "@x.com", "owner");
  const email = "other-" + tag + "@x.com";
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
  });
  if (!task) throw new Error("No task");
  expect(await watchTask(on, owner, { ...task, request: newId() })).toBeNull();
  expect(await watchTasks(on, other)).toEqual([]);
  await post(R.shares(id), { email, role: "editor" }, "PUT");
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
