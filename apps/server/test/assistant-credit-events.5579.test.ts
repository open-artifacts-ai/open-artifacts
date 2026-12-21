import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { AssistantCreditDenialSchema, newId, R } from "@oa/shared";
import { expect, it, onTestFinished } from "vitest";
import { app } from "../src/app.js";
import type { Env } from "../src/env.js";
import { appOrigin } from "../src/http/errors.js";
import { EVENTS_CREDIT_HEADER, sendCreditDenial } from "../src/runtime/do.js";
import { api, fetchAndWait, login } from "./helpers.js";

it("delivers only on interactive comment sockets for this member and never trusts a supplied credit header", async () => {
  const who = await login(`author-${newId()}@x.com`, "member");
  const other = await login(`reader-${newId()}@x.com`, "member");
  const posted = await api(app as never, R.artifacts, who.cookie, {
    method: "POST",
    body: {
      title: "Budget",
      format: "markdown",
      content: "Team",
      visibility: "team",
    },
  });
  expect(posted.status).toBe(201);
  const { id } = (await posted.json()) as { id: string };
  const hosted = {
    ...env,
    HOSTED: "1",
    TIER: "team",
    FLAG_OVERRIDES: "agents.hosted_ai=true,ai.member_credits=true",
  } as Env;
  const open = async (
    e: Env,
    cookie: string,
    extra: Record<string, string> = {},
  ) => {
    const res = await fetchAndWait(
      app as never,
      new Request(`http://app.localhost${R.events(id)}`, {
        headers: {
          upgrade: "websocket",
          origin: appOrigin(e),
          cookie,
          [EVENTS_CREDIT_HEADER]: "1",
          ...extra,
        },
      }),
      e,
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket;
    if (!ws) throw new Error("Missing events socket");
    onTestFinished(() => ws.close());
    const frames: unknown[] = [];
    const done = new Promise<void>((resolve) => {
      ws.addEventListener("message", (e) => {
        if (e.data === "done") return resolve();
        const value = JSON.parse(String(e.data));
        if (value.type === "assistant_credit_denial") frames.push(value);
      });
    });
    ws.accept();
    return { frames, done };
  };
  const clients = [
    await open(hosted, who.cookie),
    await open(hosted, other.cookie),
    await open(
      {
        ...hosted,
        FLAG_OVERRIDES: "agents.hosted_ai=true,ai.member_credits=false",
      },
      who.cookie,
    ),
    await open({ ...hosted, HOSTED: undefined }, who.cookie),
    await open(hosted, who.cookie, { authorization: "Basic ignored" }),
  ];
  const denial = AssistantCreditDenialSchema.parse({
    type: "assistant_credit_denial",
    recipientId: who.userId,
    threadId: newId(),
    triggerId: newId(),
    replyId: newId(),
  });
  await runInDurableObject(
    env.ARTIFACT_RUNTIME.get(env.ARTIFACT_RUNTIME.idFromName(id)),
    async (_, ctx) => {
      sendCreditDenial(ctx, denial);
      for (const ws of ctx.getWebSockets()) ws.send("done");
    },
  );
  await Promise.all(clients.map((c) => c.done));
  expect(clients.map((c) => c.frames)).toEqual([[denial], [], [], [], []]);
});
