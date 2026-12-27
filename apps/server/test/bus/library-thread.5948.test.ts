// #5948: an agent's reply to a message sent from the Library conversation is
// filed back into that conversation, once, and only for its own member.
import { runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, type ClientFrame, newId } from "@oa/bus-protocol";
import { type LibraryThread, R } from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assistant } from "../../src/ai/assistant-stub.js";
import { app } from "../../src/app.js";
import { BusHub } from "../../src/bus/hub.js";
import type { Env } from "../../src/env.js";
import {
  settleSend,
  updateSendState,
} from "../../src/services/library-thread.js";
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
    caps: [BUS_CAPS.ids, BUS_CAPS.links, BUS_CAPS.roles, BUS_CAPS.nameChosen],
  } as ClientFrame);
  await waitFor(d, "hello_ok");
  d.send({
    ...up("up", "peer", "Design", "project"),
    name_chosen: true,
  } as ClientFrame);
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

describe("Library thread live presence & away state reconciliation (#6024)", () => {
  async function roleScene(hosted: boolean) {
    const m = await member("owner");
    const hub = await hubOf(m.userId);
    const a = assistant(e, m.userId);
    const overrides: Partial<Env> = {
      FLAG_OVERRIDES: flags,
      PLAN: "paid",
      ...(hosted ? { HOSTED: "1", FEATURES: "bus", TIER: "team" } : {}),
      AI: { run: vi.fn(async () => ({ response: "Sent." })) } as unknown as Ai,
    };
    await runInDurableObject(hub, (i) => configure(i, overrides));
    await runInDurableObject(a, (i) => configure(i, overrides));
    const mach = await machine("Workstation", m.userId);
    const connectDaemon = async () => {
      const sock = await daemon(mach.token);
      sock.send({
        ...hello(),
        caps: [BUS_CAPS.ids, BUS_CAPS.links, BUS_CAPS.roles],
      } as ClientFrame);
      await waitFor(sock, "hello_ok");
      return sock;
    };
    const d = await connectDaemon();
    d.send(up("up-prod", "prod-ref", "ProdSession", "project"));
    await waitFor(d, "agent_ok");
    const agentId = (await hub.snapshot()).agents.find(
      (x) => x.name === "ProdSession",
    )?.id;
    if (!agentId) throw new Error("missing ProdSession agent");
    expect((await hub.putRole("project", "Product", agentId)).ok).toBe(true);
    const env = { ...e, ...overrides } as Env;
    const call = (path: string, method = "GET", body?: unknown) =>
      api(app as never, path, m.cookie, { method, body }, env);
    const thread = async () =>
      (await (await call(R.assistantThread)).json()) as LibraryThread;
    return { ...m, hub, a, d, mach, connectDaemon, call, thread };
  }

  describe.each([
    ["self-hosted", false],
    ["hosted", true],
  ] as const)("%s", (_mode, hosted) => {
    it("never marks a live role holder away (blank, idle, or working) and reconciles ack -> delivered", async () => {
      const s = await roleScene(hosted);

      // Test across blank status, explicit idle, and explicit working.
      for (const statusState of [undefined, "idle", "working"] as const) {
        if (statusState) {
          s.d.send({
            v: 1,
            id: newId(),
            type: "status",
            from_ref: "prod-ref",
            state: statusState,
            ...(statusState === "working" ? { label: "Reviewing spec" } : {}),
          } as ClientFrame);
        }
        const prompt = `Ping Product (${statusState ?? "blank"})`;
        const res = await s.call(R.assistantThreadMessages, "POST", {
          prompt,
          to: { name: "Product" },
        });
        expect(res.status, await res.clone().text()).toBe(202);
        const delivered = await waitFor(s.d, "deliver");

        // Before daemon ack: Product is live, so state MUST be "pending" (never "queued"/away).
        const beforeAck = await s.thread();
        const entryBefore = beforeAck.entries.find((x) => x.body === prompt);
        expect(entryBefore?.sentTo).toEqual([
          { name: "Product", state: "pending", namespace: "project" },
        ]);

        // After daemon ack: reconciles receipt state to "delivered" and persists to D1.
        s.d.send({
          v: 1,
          id: newId(),
          type: "ack",
          msg_id: delivered.msg_id,
        } as ClientFrame);
        // Ping the hub via a roster frame so the ack frame is guaranteed processed before reading.
        s.d.send({
          v: 1,
          id: newId(),
          type: "list",
          from_ref: "prod-ref",
        } as ClientFrame);
        await waitFor(s.d, "roster");

        const afterAck = await s.thread();
        const entryAfter = afterAck.entries.find((x) => x.body === prompt);
        expect(entryAfter?.sentTo).toEqual([
          { name: "Product", state: "delivered", namespace: "project" },
        ]);
      }

      // Cross-member isolation: another userId cannot query this hub's send states.
      const other = await member("member");
      expect(
        await s.hub.assistantSendStates(other.userId, [
          { chainId: newId(), agent: "Product" },
        ]),
      ).toEqual({});
    });

    it("marks a truly away/offline agent queued and clears away -> delivered when it reconnects", async () => {
      const s = await roleScene(hosted);

      // Disconnect the machine so Product is genuinely away (offline socket).
      s.d.close();
      await s.d.closed;

      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "Offline check for Product",
        to: { name: "Product" },
      });
      expect(res.status, await res.clone().text()).toBe(202);

      // While offline, state MUST be "queued" (away banner shown).
      const whileAway = await s.thread();
      expect(whileAway.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "queued", namespace: "project" },
      ]);

      // Machine reconnects and re-registers Product; hub flushes queued mail.
      const d2 = await s.connectDaemon();
      d2.send(up("up-prod-2", "prod-ref", "Product", "project"));
      await waitFor(d2, "agent_ok");
      const flushed = await waitFor(d2, "deliver");

      // Even before ack, Product is now live on the bus -> away state clears to "pending".
      const onceLive = await s.thread();
      expect(onceLive.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "pending", namespace: "project" },
      ]);

      // Once daemon acks, state transitions cleanly to "delivered".
      d2.send({
        v: 1,
        id: newId(),
        type: "ack",
        msg_id: flushed.msg_id,
      } as ClientFrame);
      d2.send({
        v: 1,
        id: newId(),
        type: "list",
        from_ref: "prod-ref",
      } as ClientFrame);
      await waitFor(d2, "roster");

      const afterAck = await s.thread();
      expect(afterAck.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "delivered", namespace: "project" },
      ]);
    });

    it("clears away immediately when a new live session takes over the Product role", async () => {
      const s = await roleScene(hosted);

      // Original holder's machine disconnects -> Product is away.
      s.d.close();
      await s.d.closed;

      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "Role handover check",
        to: { name: "Product" },
      });
      expect(res.status, await res.clone().text()).toBe(202);
      expect((await s.thread()).entries[0]?.sentTo).toEqual([
        { name: "Product", state: "queued", namespace: "project" },
      ]);

      // A brand-new session on a live second machine claims the Product role.
      const mach2 = await machine("Laptop-2", s.userId);
      const d2 = await daemon(mach2.token);
      d2.send({
        ...hello(),
        caps: [BUS_CAPS.ids, BUS_CAPS.links, BUS_CAPS.roles],
      } as ClientFrame);
      await waitFor(d2, "hello_ok");
      d2.send(up("up-new", "new-prod-ref", "NewSession", "project"));
      await waitFor(d2, "agent_ok");
      const newAgentId = (await s.hub.snapshot()).agents.find(
        (x) => x.name === "NewSession",
      )?.id;
      if (!newAgentId) throw new Error("missing NewSession agent");
      expect((await s.hub.putRole("project", "Product", newAgentId)).ok).toBe(
        true,
      );

      // Role Product now has a live holder -> away banner clears ("pending", never "queued").
      const afterTakeover = await s.thread();
      expect(afterTakeover.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "pending", namespace: "project" },
      ]);
    });

    it("marks sentTo delivered when the agent replies even without a prior ack", async () => {
      const s = await roleScene(hosted);
      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "Quick reply check",
        to: { name: "Product" },
      });
      expect(res.status, await res.clone().text()).toBe(202);
      await waitFor(s.d, "deliver");

      // Agent replies directly without sending an explicit ack frame first.
      s.d.send({
        v: 1,
        id: newId(),
        type: "send",
        from_ref: "prod-ref",
        to_name: "Assistant",
        body: "All green here.",
      } as ClientFrame);
      await waitFor(s.d, "receipt_update");

      const afterReply = await s.thread();
      expect(afterReply.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "delivered", namespace: "project" },
      ]);
      expect(afterReply.entries.at(-1)).toMatchObject({
        role: "agent",
        agent: "Product",
        body: "All green here.",
      });
    });

    it("reconciles send #51 past 50 older unresolved sends on reconnect and ack", async () => {
      const s = await roleScene(hosted);

      // Seed 50 older unresolved D1 sends within the last hour so a naive
      // single 50-item slice would truncate send #51.
      const baseAt = Date.now() - 10 * 60_000;
      await e.DB.prepare(
        "insert or ignore into assistant_threads (user_id, updated_at) values (?, ?)",
      )
        .bind(s.userId, baseAt)
        .run();
      for (let i = 1; i <= 50; i++) {
        await e.DB.prepare(
          "insert into assistant_thread_messages (user_id, seq, id, author, body, status, meta_json, created_at) values (?, ?, ?, 'user', ?, 'sent', null, ?)",
        )
          .bind(s.userId, i, newId(), `Older ask ${i}`, baseAt + i)
          .run();
        await e.DB.prepare(
          "insert into assistant_thread_sends (user_id, chain_id, message_seq, agent, state, created_at) values (?, ?, ?, 'GhostAgent', 'queued', ?)",
        )
          .bind(s.userId, newId(), i, baseAt + i)
          .run();
      }

      // Disconnect Product, then send #51 while away.
      s.d.close();
      await s.d.closed;

      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "Send #51 for Product",
        to: { name: "Product" },
      });
      expect(res.status, await res.clone().text()).toBe(202);

      const whileAway = await s.thread();
      expect(
        whileAway.entries.find((x) => x.body === "Send #51 for Product")
          ?.sentTo,
      ).toEqual([{ name: "Product", state: "queued", namespace: "project" }]);

      // Reconnect Product: hub flushes queued mail.
      const d2 = await s.connectDaemon();
      d2.send(up("up-prod-51", "prod-ref", "Product", "project"));
      await waitFor(d2, "agent_ok");
      const flushed = await waitFor(d2, "deliver");

      // Before ack: send #51 MUST be reconciled to "pending" (not stuck "queued").
      const onceLive = await s.thread();
      expect(
        onceLive.entries.find((x) => x.body === "Send #51 for Product")?.sentTo,
      ).toEqual([{ name: "Product", state: "pending", namespace: "project" }]);

      // After ack: send #51 MUST transition cleanly to "delivered".
      d2.send({
        v: 1,
        id: newId(),
        type: "ack",
        msg_id: flushed.msg_id,
      } as ClientFrame);
      d2.send({
        v: 1,
        id: newId(),
        type: "list",
        from_ref: "prod-ref",
      } as ClientFrame);
      await waitFor(d2, "roster");

      const afterAck = await s.thread();
      expect(
        afterAck.entries.find((x) => x.body === "Send #51 for Product")?.sentTo,
      ).toEqual([
        { name: "Product", state: "delivered", namespace: "project" },
      ]);
    });

    it("skips BusHub RPC when member only has revoked machines and keeps unresolved sends offline", async () => {
      const s = await roleScene(hosted);

      // Disconnect and send while offline -> "queued".
      s.d.close();
      await s.d.closed;
      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "Before revoke",
        to: { name: "Product" },
      });
      expect(res.status, await res.clone().text()).toBe(202);

      // Revoke the member's only machine in D1.
      await e.DB.prepare(
        "update bus_machines set revoked_at = ? where id = ? and user_id = ?",
      )
        .bind(Date.now(), s.mach.id, s.userId)
        .run();

      const spy = vi.spyOn(BusHub.prototype, "assistantSendStates");
      const t = await s.thread();
      expect(spy).not.toHaveBeenCalled();
      expect(t.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "queued", namespace: "project" },
      ]);
    });

    it("does not fall back to a stale queued away claim when BusHub verification fails", async () => {
      const s = await roleScene(hosted);

      // Disconnect and create a queued send, then simulate a hub RPC failure.
      s.d.close();
      await s.d.closed;
      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "Hub blip check",
        to: { name: "Product" },
      });
      expect(res.status, await res.clone().text()).toBe(202);

      vi.spyOn(BusHub.prototype, "assistantSendStates").mockRejectedValueOnce(
        new Error("hub_unavailable"),
      );
      const t = await s.thread();
      expect(t.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "pending", namespace: "project" },
      ]);
    });

    it("never clobbers a fast reply or terminal state in settleSend / updateSendState", async () => {
      const s = await roleScene(hosted);
      const send = BusHub.prototype.assistantSendMessage;
      let chainId = "";
      vi.spyOn(BusHub.prototype, "assistantSendMessage").mockImplementation(
        async function (this: BusHub, ...args) {
          chainId = args[2];
          const result = await send.apply(this, args);
          await assistant(e, s.userId).receiveBusMessage(s.userId, {
            from: "Product",
            senderId: "fast-prod",
            namespace: "project",
            text: "Instant answer.",
            chainId,
            hop: 2,
          });
          return result;
        },
      );
      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "Fast reply race",
        to: { name: "Product" },
      });
      expect(res.status, await res.clone().text()).toBe(202);

      // D1 row MUST remain "delivered" (not overwritten back to "pending" by settleSend).
      const row = await e.DB.prepare(
        "select state, answered_at from assistant_thread_sends where user_id = ? and chain_id = ?",
      )
        .bind(s.userId, chainId)
        .first<{ state: string; answered_at: number | null }>();
      expect(row?.state).toBe("delivered");
      expect(row?.answered_at).not.toBeNull();

      // Out-of-order settleSend / updateSendState calls must not regress state.
      await settleSend(e, s.userId, chainId, {
        agent: "Product",
        state: "queued",
      });
      await updateSendState(e, s.userId, chainId, "queued");
      const afterGuard = await e.DB.prepare(
        "select state from assistant_thread_sends where user_id = ? and chain_id = ?",
      )
        .bind(s.userId, chainId)
        .first<{ state: string }>();
      expect(afterGuard?.state).toBe("delivered");
    });

    it("scopes live presence to target namespace and ignores unrelated historical role moves", async () => {
      const s = await roleScene(hosted);
      const prodId = (await s.hub.snapshot()).agents.find(
        (x) => x.name === "Product",
      )?.id;
      if (!prodId) throw new Error("missing Product id");

      // Second live machine hosts:
      // 1) a live agent named "Product" in a DIFFERENT namespace ("other-ns"), and
      // 2) a live holder of an unrelated historical role ("OldRole") moved from prodId BEFORE the send.
      const mach2 = await machine("OtherBox", s.userId);
      const d2 = await daemon(mach2.token);
      d2.send({
        ...hello(),
        caps: [BUS_CAPS.ids, BUS_CAPS.links, BUS_CAPS.roles],
      } as ClientFrame);
      await waitFor(d2, "hello_ok");
      d2.send(up("up-other-prod", "other-prod-ref", "Product", "other-ns"));
      await waitFor(d2, "agent_ok");
      d2.send(up("up-old-holder", "old-holder-ref", "OldHolder", "project"));
      await waitFor(d2, "agent_ok");
      const oldHolderId = (await s.hub.snapshot()).agents.find(
        (x) => x.name === "OldHolder",
      )?.id;
      if (!oldHolderId) throw new Error("missing OldHolder id");
      expect((await s.hub.putRole("project", "OldRole", oldHolderId)).ok).toBe(
        true,
      );
      const oldRoleId = (await s.hub.listRoles()).find(
        (r) => r.name === "OldRole",
      )?.id;
      if (!oldRoleId) throw new Error("missing OldRole id");
      const pastAt = Date.now() - 60_000;
      await runInDurableObject(s.hub, (_inst, state) => {
        state.storage.sql.exec(
          `insert into role_moves
             (id, org_id, role_id, from_agent_id, from_ns, from_lname, from_identity, to_agent_id, held_from, at)
           values (?, 'owner', ?, ?, 'project', 'oldrole', null, ?, ?, ?)`,
          newId(),
          oldRoleId,
          prodId,
          oldHolderId,
          pastAt - 60_000,
          pastAt,
        );
      });

      // Disconnect Product in "project" -> send to Product in "project".
      s.d.close();
      await s.d.closed;
      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "Namespace-scoped offline check",
        to: { name: "Product", namespace: "project" },
      });
      expect(res.status, await res.clone().text()).toBe(202);

      // Must remain "queued" (away) — neither other-ns's live Product nor the
      // historical OldRole move may falsely mark project/Product as live.
      const t = await s.thread();
      expect(t.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "queued", namespace: "project" },
      ]);
    });
  });
});
