// #5948: an agent's reply to a message sent from the Library conversation is
// filed back into that conversation, once, and only for its own member.
import { runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, type ClientFrame, newId } from "@oa/bus-protocol";
import { type LibraryThread, R } from "@oa/shared";
import { afterEach, expect, it, vi } from "vitest";
import { assistant } from "../../src/ai/assistant-stub.js";
import { app } from "../../src/app.js";
import { BusHub } from "../../src/bus/hub.js";
import type { Env } from "../../src/env.js";
import { api, deferred } from "../helpers.js";
import {
  daemon,
  e,
  hello,
  hubOf,
  machine,
  member,
  up,
  waitFor,
} from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

const flags =
  "agents.hosted_ai=true,ai.connectors=false,ai.library_thread=true";

function configure(instance: object, env: Partial<Env>) {
  const obj = instance as { env: Env };
  obj.env = { ...obj.env, ...env };
}

async function scene() {
  const m = await member("owner");
  const hub = await hubOf(m.userId);
  const a = assistant(e, m.userId);
  const replies: unknown[] = [];
  const run = vi.fn(async () => replies.shift() ?? { response: "Sent." });
  const overrides = {
    FLAG_OVERRIDES: flags,
    PLAN: "paid",
    AI: { run } as unknown as Ai,
  };
  await runInDurableObject(hub, (i) => configure(i, overrides));
  await runInDurableObject(a, (i) => configure(i, overrides));
  const d = await daemon((await machine("Laptop", m.userId)).token);
  d.send({
    ...hello(),
    caps: [BUS_CAPS.ids, BUS_CAPS.links, BUS_CAPS.roles],
  } as ClientFrame);
  await waitFor(d, "hello_ok");
  d.send(up("up", "peer", "Design", "project"));
  await waitFor(d, "agent_ok");
  const env = { ...e, ...overrides } as Env;
  const call = (
    path: string,
    method = "GET",
    body?: unknown,
    over: Partial<Env> = {},
  ) => api(app as never, path, m.cookie, { method, body }, { ...env, ...over });
  const thread = async () =>
    (await (await call(R.assistantThread)).json()) as LibraryThread;
  /** Sends one reply and returns how the hub settled it. */
  const answer = async (body: string) => {
    d.send(reply(body));
    for (let i = 0; i < 50; i++) {
      const f = await d.next();
      if (f.type === "error") return "refused";
      if (f.type === "receipt" && f.state === "refused") return "refused";
      if (f.type === "receipt_update") return f.state;
    }
    return "none";
  };
  return { ...m, hub, a, d, run, replies, call, thread, answer };
}

const reply = (body: string) =>
  ({
    v: 1,
    type: "send",
    id: newId(),
    from_ref: "peer",
    to_name: "Assistant",
    body,
  }) as ClientFrame;

it("files an agent's reply to the member's own message, once", async () => {
  const s = await scene();
  const sent = await s.call(R.assistantThreadMessages, "POST", {
    prompt: "Are the signup screens final?",
    to: { name: "Design" },
  });
  expect(sent.status, await sent.clone().text()).toBe(202);
  expect((await s.thread()).pending.map((p) => p.agent)).toEqual(["Design"]);

  expect(await s.answer("All but the invite screen.")).toBe("delivered");
  const t = await s.thread();
  expect(t.entries.at(-1)).toMatchObject({
    role: "agent",
    agent: "Design",
    body: "All but the invite screen.",
    saveable: true,
  });
  const replyId = t.entries.at(-1)?.id;
  const saved = await s.call(R.assistantThreadPromote, "POST", {
    entryId: replyId,
    audience: "private",
  });
  expect(saved.status, await saved.clone().text()).toBe(201);
  expect((await s.thread()).entries.at(-1)?.made).toMatchObject({
    audience: "private",
    place: "Library",
  });
  expect(t.pending).toEqual([]);
  // The agent's words are shown as written: no model ran.
  expect(s.run).not.toHaveBeenCalled();

  expect(await s.answer("And another thing.")).toBe("refused");
  expect((await s.thread()).entries).toHaveLength(t.entries.length + 1);
});

it("sends from a turn and takes the reply into the same conversation", async () => {
  const s = await scene();
  s.replies.push(
    {
      response: "",
      tool_calls: [
        {
          name: "send_message",
          arguments: { to: "Design", text: "Are the screens final?" },
        },
      ],
    },
    { response: "Sent to Design. Their reply will show here." },
  );
  // Hold the alarm and run the turn in the object ourselves, so the test
  // knows exactly when it has finished.
  const started: { userId: string; runId: string }[] = [];
  const held = {
    idFromName: (name: string) => name,
    get: () => ({
      startLibraryTurn: async (userId: string, runId: string) => {
        started.push({ userId, runId });
      },
    }),
  } as unknown as Env["ASSISTANT_AGENT"];
  const sent = await s.call(
    R.assistantThreadMessages,
    "POST",
    { prompt: "Ask Design if the screens are final" },
    { ASSISTANT_AGENT: held },
  );
  expect(sent.status, await sent.clone().text()).toBe(202);
  expect((await s.thread()).status).toBe("delivered");
  const [run] = started;
  await runInDurableObject(s.a, (instance) =>
    (
      instance as unknown as { runLibraryTurn(r: unknown): Promise<void> }
    ).runLibraryTurn(run),
  );
  await waitFor(s.d, "deliver");
  const before = await s.thread();
  expect(before.status).toBe("answered");
  expect(before.entries[0].sentTo?.map((r) => r.name)).toEqual(["Design"]);

  expect(await s.answer("Yes, final.")).toBe("delivered");
  expect((await s.thread()).entries.at(-1)).toMatchObject({
    role: "agent",
    body: "Yes, final.",
  });
});

it("takes a reply that arrives before the send has returned", async () => {
  const s = await scene();
  const send = BusHub.prototype.assistantSendMessage;
  let admitted: unknown;
  vi.spyOn(BusHub.prototype, "assistantSendMessage").mockImplementation(
    async function (this: BusHub, ...args) {
      const result = await send.apply(this, args);
      admitted = await assistant(e, s.userId).receiveBusMessage(s.userId, {
        from: "Design",
        senderId: "fast",
        namespace: "project",
        text: "Instantly.",
        chainId: args[2],
        hop: 2,
      });
      return result;
    },
  );
  const sent = await s.call(R.assistantThreadMessages, "POST", {
    prompt: "Status?",
    to: { name: "Design" },
  });
  expect(sent.status).toBe(202);
  expect(admitted).toBe("accepted");
  const t = await s.thread();
  expect(t.entries.map((x) => x.body)).toEqual(["Status?", "Instantly."]);
  expect(t.pending).toEqual([]);
});

it("leaves nothing behind when the agent cannot be reached", async () => {
  const s = await scene();
  const sent = await s.call(R.assistantThreadMessages, "POST", {
    prompt: "Status?",
    to: { name: "Nobody" },
  });
  expect(sent.status).toBe(409);
  expect((await s.thread()).entries).toEqual([]);
  expect((await s.thread()).pending).toEqual([]);
});

it("refuses a reply after the conversation was erased, or with the flag off", async () => {
  const s = await scene();
  const ask = () =>
    s.call(R.assistantThreadMessages, "POST", {
      prompt: "Status?",
      to: { name: "Design" },
    });
  expect((await ask()).status).toBe(202);
  expect((await s.call(R.assistantThread, "DELETE")).status).toBe(200);
  expect(await s.answer("Done.")).toBe("refused");
  expect((await s.thread()).empty).toBe(true);

  expect((await ask()).status).toBe(202);
  await runInDurableObject(s.a, (i) =>
    configure(i, { FLAG_OVERRIDES: "agents.hosted_ai=true" }),
  );
  expect(await s.answer("Done.")).toBe("refused");
  expect((await s.thread()).entries.map((x) => x.role)).toEqual(["user"]);
});

it("never files a reply into another member's conversation", async () => {
  const alice = await scene();
  const bob = await scene();
  const sent = await alice.call(R.assistantThreadMessages, "POST", {
    prompt: "Status?",
    to: { name: "Design" },
  });
  expect(sent.status).toBe(202);
  // Bob's agent, with the same name, on Bob's own bus.
  expect(await bob.answer("I am not yours.")).toBe("refused");
  expect((await alice.thread()).entries).toHaveLength(1);
  expect((await bob.thread()).empty).toBe(true);
  // Alice's address cannot be used with Bob's id either.
  expect(
    await alice.a.receiveBusMessage(bob.userId, {
      from: "Design",
      senderId: "x",
      namespace: "project",
      text: "spoof",
      chainId: newId(),
      hop: 2,
    }),
  ).toBe("unavailable");
});
