// #6222: overlapping sends to the same peer from the same destination (Library
// thread or same page thread) correlate safely to the latest open route instead
// of failing with Refused (closed), distinct destinations stay isolated, and
// assistant:routes is never wiped on refused/uncorrelated replies.
import { runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, type ClientFrame, newId } from "@oa/bus-protocol";
import { type CommentList, type LibraryThread, R } from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assistant } from "../../src/ai/assistant-stub.js";
import { BUS_ROUTE_TTL } from "../../src/ai/bus.js";
import { setHostedAiTaskObserver } from "../../src/ai/dispatch.js";
import { app } from "../../src/app.js";
import { BusHub } from "../../src/bus/hub.js";
import type { Env } from "../../src/env.js";
import * as libraryThreadDb from "../../src/services/library-thread.js";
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
  waitForId,
} from "./helpers.js";

const tasks: Promise<unknown>[] = [];
afterEach(async () => {
  await Promise.all(tasks.splice(0));
  setHostedAiTaskObserver(null);
  vi.restoreAllMocks();
});

const FLAGS =
  "agents.hosted_ai=true,ai.connectors=false,ai.library_thread=true";

function configure(instance: object, env: Partial<Env>) {
  const obj = instance as { env: Env };
  obj.env = { ...obj.env, ...env };
}

type StoredRoute = {
  agentId: string;
  namespace: string;
  name: string;
  chainId: string;
  at: number;
  hop: number;
  dest?: string;
};

async function setupScene(hosted: boolean) {
  const m = await member("owner");
  const hub = await hubOf(m.userId);
  const a = assistant(e, m.userId);
  const run = vi.fn(async () => ({ response: "Peer reply processed." }));
  const overrides: Partial<Env> = {
    FLAG_OVERRIDES: FLAGS,
    PLAN: "paid",
    ...(hosted ? { HOSTED: "1", FEATURES: "bus", TIER: "team" } : {}),
    AI: { run } as unknown as Ai,
  };
  await runInDurableObject(hub, (i) => configure(i, overrides));
  await runInDurableObject(a, (i) => configure(i, overrides));
  setHostedAiTaskObserver((task) => tasks.push(task));

  const mach = await machine("Workstation", m.userId);
  const d = await daemon(mach.token);
  d.send({
    ...hello(),
    caps: [BUS_CAPS.ids, BUS_CAPS.links, BUS_CAPS.roles, BUS_CAPS.nameChosen],
  } as ClientFrame);
  await waitFor(d, "hello_ok");

  // Register a live session holding the "Product" role (matching #6222).
  d.send({
    ...up("up-prod", "prod-ref", "ProdSession", "project"),
    name_chosen: true,
  } as ClientFrame);
  await waitFor(d, "agent_ok");
  const prodId = (await hub.snapshot()).agents.find(
    (x) => x.name === "ProdSession",
  )?.id;
  if (!prodId) throw new Error("missing ProdSession agent");
  expect((await hub.putRole("project", "Product", prodId)).ok).toBe(true);

  const env = { ...e, ...overrides } as Env;
  const call = (
    path: string,
    method = "GET",
    body?: unknown,
    over: Partial<Env> = {},
  ) => api(app as never, path, m.cookie, { method, body }, { ...env, ...over });
  const libraryThread = async () =>
    (await (await call(R.assistantThread)).json()) as LibraryThread;

  const createPageThread = async (title = "Spec") => {
    const created = await call(R.artifacts, "POST", {
      title,
      format: "markdown",
      content: `# ${title}`,
      visibility: "private",
    });
    expect(created.status).toBe(201);
    const { id: artifactId } = await created.json<{ id: string }>();
    return startThreadOnPage(artifactId);
  };

  const startThreadOnPage = async (artifactId: string) => {
    const comment = await call(R.comments(artifactId), "POST", {
      anchor: { kind: "note" },
      body: "Check with Product",
    });
    expect(comment.status).toBe(201);
    const { id: threadId } = await comment.json<{ id: string }>();
    return { artifactId, threadId };
  };

  const pageComments = async (artifactId: string, threadId?: string) => {
    const r = await call(R.comments(artifactId));
    const list = await r.json<CommentList>();
    const match = threadId
      ? list.threads.find((t) => t.id === threadId)
      : list.threads[0];
    return match?.comments ?? [];
  };

  const sendReply = async (body: string) => {
    const id = newId();
    d.send({
      v: 1,
      type: "send",
      id,
      from_ref: "prod-ref",
      to_name: "Assistant",
      to_namespace: "hosted",
      body,
    } as ClientFrame);
    const receipt = await waitForId(d, "receipt", id);
    const update = await waitFor(d, "receipt_update");
    return { receipt, update };
  };

  const storedRoutes = async () =>
    runInDurableObject(
      hub,
      (_, state) =>
        state.storage.kv.get<StoredRoute[]>("assistant:routes") ?? [],
    );

  return {
    ...m,
    hub,
    a,
    d,
    run,
    prodId,
    call,
    libraryThread,
    createPageThread,
    startThreadOnPage,
    pageComments,
    sendReply,
    storedRoutes,
  };
}

describe.each([
  ["self-hosted", false],
  ["hosted", true],
] as const)(
  "BusHub assistant route correlation (#6222) [%s]",
  (_mode, hosted) => {
    it("accepts ack + 2 replies for 2 overlapping Library messages to the same peer, then refuses a 3rd", async () => {
      const s = await setupScene(hosted);

      // Send 2 overlapping messages from the Library thread to @Product before any reply arrives.
      const send1 = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product first question on pricing",
      });
      expect(send1.status, await send1.clone().text()).toBe(202);
      await waitFor(s.d, "deliver");

      const send2 = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product second follow-up on launch date",
      });
      expect(send2.status, await send2.clone().text()).toBe(202);
      await waitFor(s.d, "deliver");

      // Both open routes exist for the same Library destination.
      const routesBefore = await s.storedRoutes();
      expect(routesBefore).toHaveLength(2);
      expect(routesBefore[0]?.dest).toBe(`library:${s.userId}`);
      expect(routesBefore[1]?.dest).toBe(`library:${s.userId}`);

      // Peer sends a short ack first — must be accepted WITHOUT consuming routes.
      const ack = await s.sendReply("Got it!");
      expect(ack.update.state).toBe("delivered");
      expect(await s.storedRoutes()).toHaveLength(2);

      // Peer sends Reply 1 — correlates to the latest open Library route (msg #2).
      const r1 = await s.sendReply("Launch date is Friday.");
      expect(r1.update.state).toBe("delivered");
      expect(await s.storedRoutes()).toHaveLength(1);

      const after1 = await s.libraryThread();
      expect(after1.entries.at(-1)).toMatchObject({
        role: "agent",
        agent: "Product",
        replyTo: 2,
        body: "Launch date is Friday.",
      });

      // Peer sends Reply 2 — correlates to the remaining open Library route (msg #1).
      const r2 = await s.sendReply("Pricing stays at $29.");
      expect(r2.update.state).toBe("delivered");
      expect(await s.storedRoutes()).toHaveLength(0);

      const after2 = await s.libraryThread();
      expect(after2.entries.at(-1)).toMatchObject({
        role: "agent",
        agent: "Product",
        replyTo: 1,
        body: "Pricing stays at $29.",
      });
      expect(after2.pending).toEqual([]);
      expect(s.run).not.toHaveBeenCalled();

      // Unsolicited 3rd reply is cleanly refused.
      const r3 = await s.sendReply("One more unsolicited message.");
      expect(r3.receipt).toMatchObject({ state: "refused", reason: "closed" });
      expect(r3.update.state).toBe("refused");
    });

    it("correlates 2 overlapping sends from the same page thread to the latest route, then the earlier route", async () => {
      const s = await setupScene(hosted);
      const origin = await s.createPageThread("Shared Page");

      const m1 = await s.a.sendBusMessage(
        s.userId,
        { to: "Product", text: "First review question" },
        origin,
      );
      expect(m1).toMatchObject({ ok: true });
      await waitFor(s.d, "deliver");

      const m2 = await s.a.sendBusMessage(
        s.userId,
        { to: "Product", text: "Second review question" },
        origin,
      );
      expect(m2).toMatchObject({ ok: true });
      await waitFor(s.d, "deliver");

      const routes = await s.storedRoutes();
      expect(routes).toHaveLength(2);
      expect(routes.map((r) => r.dest)).toEqual([
        `page:${origin.artifactId}:${origin.threadId}`,
        `page:${origin.artifactId}:${origin.threadId}`,
      ]);

      // First reply correlates to latest open route and posts into the page thread.
      const r1 = await s.sendReply("Answer to question 2.");
      expect(r1.update.state).toBe("delivered");
      await Promise.all(tasks.splice(0));
      expect(await s.storedRoutes()).toHaveLength(1);
      expect(
        await s.pageComments(origin.artifactId, origin.threadId),
      ).toHaveLength(2);

      // Second reply correlates to the remaining open route in the same page thread.
      const r2 = await s.sendReply("Answer to question 1.");
      expect(r2.update.state).toBe("delivered");
      await Promise.all(tasks.splice(0));
      expect(await s.storedRoutes()).toHaveLength(0);
      expect(
        await s.pageComments(origin.artifactId, origin.threadId),
      ).toHaveLength(3);
      expect(s.run).toHaveBeenCalledTimes(2);

      // 3rd reply refuses cleanly.
      const r3 = await s.sendReply("Extra reply.");
      expect(r3.receipt).toMatchObject({ state: "refused", reason: "closed" });
      expect(r3.update.state).toBe("refused");
    });

    it("refuses overlapping routes across two distinct page threads without wiping assistant:routes", async () => {
      const s = await setupScene(hosted);
      const now = Date.now();
      const setClock = (ms: number) =>
        runInDurableObject(s.hub, (i: BusHub) => BusHub.setTestClock(i, ms));
      await setClock(now);

      const pageA = await s.createPageThread("Private A");
      const pageB = await s.createPageThread("Private B");

      const sentA = await s.a.sendBusMessage(
        s.userId,
        { to: "Product", text: "Check Private A" },
        pageA,
      );
      expect(sentA).toMatchObject({ ok: true });
      await waitFor(s.d, "deliver");

      await setClock(now + 30 * 60_000);
      const sentB = await s.a.sendBusMessage(
        s.userId,
        { to: "Product", text: "Check Private B" },
        pageB,
      );
      expect(sentB).toMatchObject({ ok: true });
      await waitFor(s.d, "deliver");

      // Overlapping across two distinct artifacts MUST refuse cleanly.
      const refused = await s.sendReply("Here is my private reply.");
      expect(refused.receipt).toMatchObject({
        state: "refused",
        reason: "closed",
      });
      expect(refused.update.state).toBe("refused");
      await Promise.all(tasks.splice(0));
      expect(s.run).not.toHaveBeenCalled();
      expect(
        await s.pageComments(pageA.artifactId, pageA.threadId),
      ).toHaveLength(1);
      expect(
        await s.pageComments(pageB.artifactId, pageB.threadId),
      ).toHaveLength(1);

      // Crucial (#6222): assistant:routes MUST NOT be wiped on refusal.
      const routesAfterRefusal = await s.storedRoutes();
      expect(routesAfterRefusal).toHaveLength(2);
      expect(routesAfterRefusal.map((r) => r.dest)).toEqual([
        `page:${pageA.artifactId}:${pageA.threadId}`,
        `page:${pageB.artifactId}:${pageB.threadId}`,
      ]);

      // Once route A expires past BUS_ROUTE_TTL, route B is still intact and accepts the reply.
      await setClock(now + BUS_ROUTE_TTL + 1_000);
      const accepted = await s.sendReply("Reply specifically for Private B.");
      expect(accepted.update.state).toBe("delivered");
      await Promise.all(tasks.splice(0));
      expect(s.run).toHaveBeenCalledTimes(1);
      expect(
        await s.pageComments(pageA.artifactId, pageA.threadId),
      ).toHaveLength(1);
      expect(
        await s.pageComments(pageB.artifactId, pageB.threadId),
      ).toHaveLength(2);
      expect(await s.storedRoutes()).toHaveLength(0);
    });

    it("refuses overlapping routes between Library thread and a private page thread without wiping routes", async () => {
      const s = await setupScene(hosted);
      const page = await s.createPageThread("Private Spec");

      const libSend = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product quick Library check",
      });
      expect(libSend.status).toBe(202);
      await waitFor(s.d, "deliver");

      const pageSend = await s.a.sendBusMessage(
        s.userId,
        { to: "Product", text: "Private page review" },
        page,
      );
      expect(pageSend).toMatchObject({ ok: true });
      await waitFor(s.d, "deliver");

      const refused = await s.sendReply("Ambiguous reply across surfaces.");
      expect(refused.receipt).toMatchObject({
        state: "refused",
        reason: "closed",
      });
      expect(refused.update.state).toBe("refused");
      await Promise.all(tasks.splice(0));

      // Neither Library nor the private page received the ambiguous reply.
      expect(s.run).not.toHaveBeenCalled();
      expect((await s.libraryThread()).entries).toHaveLength(1);
      expect(await s.pageComments(page.artifactId, page.threadId)).toHaveLength(
        1,
      );

      // Both routes are preserved in assistant:routes (not wiped).
      const routes = await s.storedRoutes();
      expect(routes).toHaveLength(2);
      expect(routes.map((r) => r.dest)).toEqual([
        `library:${s.userId}`,
        `page:${page.artifactId}:${page.threadId}`,
      ]);
    });

    it("preserves assistant:routes when receiveBusMessage fails transiently so a retry succeeds", async () => {
      const s = await setupScene(hosted);

      const sent = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product please confirm release notes",
      });
      expect(sent.status).toBe(202);
      await waitFor(s.d, "deliver");
      expect(await s.storedRoutes()).toHaveLength(1);

      // Simulate a transient AssistantAgent RPC failure (e.g. DO unavailable).
      const realAssistant = (await runInDurableObject(
        s.hub,
        (i) => (i as unknown as { env: Env }).env.ASSISTANT_AGENT,
      )) as Env["ASSISTANT_AGENT"];
      const failingAssistant = {
        idFromName: (name: string) => realAssistant?.idFromName(name),
        get: () => ({
          receiveBusMessage: async () => {
            throw new Error("transient_rpc_error");
          },
        }),
      } as unknown as Env["ASSISTANT_AGENT"];
      await runInDurableObject(s.hub, (i) =>
        configure(i, { ASSISTANT_AGENT: failingAssistant }),
      );

      const failed = await s.sendReply("Release notes confirmed.");
      expect(failed.receipt).toMatchObject({
        state: "refused",
        reason: "closed",
      });
      expect(failed.update.state).toBe("refused");

      // Route MUST still be present in assistant:routes after the transient failure.
      expect(await s.storedRoutes()).toHaveLength(1);

      // Restore AssistantAgent and retry with a fresh message frame -> succeeds cleanly.
      await runInDurableObject(s.hub, (i) =>
        configure(i, { ASSISTANT_AGENT: realAssistant }),
      );
      const retried = await s.sendReply("Release notes confirmed.");
      expect(retried.update.state).toBe("delivered");
      expect(await s.storedRoutes()).toHaveLength(0);
      expect((await s.libraryThread()).entries.at(-1)).toMatchObject({
        role: "agent",
        agent: "Product",
        body: "Release notes confirmed.",
      });
    });

    it("handles legacy routes without dest safely (single matches, 2+ fail closed without wiping)", async () => {
      const s = await setupScene(hosted);

      // Create 1 real Library send, then strip `dest` from KV to simulate a pre-#6222 route.
      const sent1 = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product legacy single check",
      });
      expect(sent1.status).toBe(202);
      await waitFor(s.d, "deliver");

      await runInDurableObject(s.hub, (_, state) => {
        const routes =
          state.storage.kv.get<StoredRoute[]>("assistant:routes") ?? [];
        state.storage.kv.put(
          "assistant:routes",
          routes.map(({ dest: _drop, ...rest }) => rest),
        );
      });

      const singleReply = await s.sendReply("Legacy single reply works.");
      expect(singleReply.update.state).toBe("delivered");
      expect(await s.storedRoutes()).toHaveLength(0);

      // Now create 2 sends and strip `dest` from both -> must fail closed and keep routes intact.
      for (const prompt of ["@Product legacy A", "@Product legacy B"]) {
        const res = await s.call(R.assistantThreadMessages, "POST", { prompt });
        expect(res.status).toBe(202);
        await waitFor(s.d, "deliver");
      }
      await runInDurableObject(s.hub, (_, state) => {
        const routes =
          state.storage.kv.get<StoredRoute[]>("assistant:routes") ?? [];
        state.storage.kv.put(
          "assistant:routes",
          routes.map(({ dest: _drop, ...rest }) => rest),
        );
      });

      const legacyAmbiguous = await s.sendReply("Legacy ambiguous reply.");
      expect(legacyAmbiguous.receipt).toMatchObject({
        state: "refused",
        reason: "closed",
      });
      expect(legacyAmbiguous.update.state).toBe("refused");
      expect(await s.storedRoutes()).toHaveLength(2);
    });

    it("serializes two concurrent back-to-back replies against 2 overlapping Library sends so both deliver", async () => {
      const s = await setupScene(hosted);

      const send1 = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product first concurrent question",
      });
      expect(send1.status, await send1.clone().text()).toBe(202);
      await waitFor(s.d, "deliver");

      const send2 = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product second concurrent question",
      });
      expect(send2.status, await send2.clone().text()).toBe(202);
      await waitFor(s.d, "deliver");

      expect(await s.storedRoutes()).toHaveLength(2);

      // Send both replies back-to-back on the socket without awaiting between them.
      const id1 = newId();
      const id2 = newId();
      s.d.send({
        v: 1,
        type: "send",
        id: id1,
        from_ref: "prod-ref",
        to_name: "Assistant",
        to_namespace: "hosted",
        body: "Concurrent reply one.",
      } as ClientFrame);
      s.d.send({
        v: 1,
        type: "send",
        id: id2,
        from_ref: "prod-ref",
        to_name: "Assistant",
        to_namespace: "hosted",
        body: "Concurrent reply two.",
      } as ClientFrame);

      const receipts = new Map<string, { msg_id: string; state: string }>();
      const updates = new Map<string, string>();
      for (let i = 0; i < 20 && (receipts.size < 2 || updates.size < 2); i++) {
        const frame = await s.d.next();
        if (
          frame.type === "receipt" &&
          (frame.id === id1 || frame.id === id2)
        ) {
          receipts.set(frame.id, { msg_id: frame.msg_id, state: frame.state });
        } else if (frame.type === "receipt_update") {
          updates.set(frame.msg_id, frame.state);
        }
      }
      expect(receipts.size).toBe(2);
      const r1 = receipts.get(id1);
      const r2 = receipts.get(id2);
      expect(r1?.state).toBe("pending");
      expect(r2?.state).toBe("pending");
      expect(r1?.msg_id).not.toBe(r2?.msg_id);
      expect(updates.get(r1?.msg_id ?? "")).toBe("delivered");
      expect(updates.get(r2?.msg_id ?? "")).toBe("delivered");

      const thread = await s.libraryThread();
      expect(thread.pending).toEqual([]);
      const agentBodies = thread.entries
        .filter((e) => e.role === "agent")
        .map((e) => e.body)
        .sort();
      expect(agentBodies).toEqual([
        "Concurrent reply one.",
        "Concurrent reply two.",
      ]);
      expect(await s.storedRoutes()).toHaveLength(0);
      expect(
        await runInDurableObject(
          s.a,
          (_, state) => state.storage.kv.get<unknown[]>("bus:origins") ?? [],
        ),
      ).toHaveLength(0);

      // A 3rd unsolicited reply is still refused.
      const r3 = await s.sendReply("Third concurrent unsolicited reply.");
      expect(r3.receipt).toMatchObject({ state: "refused", reason: "closed" });
      expect(r3.update.state).toBe("refused");
    });

    it("preserves BUS_ORIGINS and assistant:routes when libraryThreadOn is temporarily off, succeeds on retry, and blocks duplicate delivery", async () => {
      const s = await setupScene(hosted);

      const sent = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product confirm after brief Library toggle",
      });
      expect(sent.status, await sent.clone().text()).toBe(202);
      await waitFor(s.d, "deliver");

      // Temporarily disable ai.library_thread on AssistantAgent -> real receiveBusMessage returns "unavailable".
      await runInDurableObject(s.a, (i) =>
        configure(i, {
          FLAG_OVERRIDES:
            "agents.hosted_ai=true,ai.connectors=false,ai.library_thread=false",
        }),
      );

      const refused = await s.sendReply("Confirmed while Library was off.");
      expect(refused.receipt).toMatchObject({
        state: "refused",
        reason: "closed",
      });
      expect(refused.update.state).toBe("refused");

      // Both BusHub routes AND AssistantAgent BUS_ORIGINS must remain intact, with no BUS_STARTS slot burned.
      expect(await s.storedRoutes()).toHaveLength(1);
      expect(
        await runInDurableObject(
          s.a,
          (_, state) => state.storage.kv.get<unknown[]>("bus:origins") ?? [],
        ),
      ).toHaveLength(1);
      expect(
        await runInDurableObject(
          s.a,
          (_, state) => state.storage.kv.get<unknown[]>("bus:starts") ?? [],
        ),
      ).toHaveLength(0);

      // Re-enable ai.library_thread and retry -> accepted and filed cleanly.
      await runInDurableObject(s.a, (i) =>
        configure(i, { FLAG_OVERRIDES: FLAGS }),
      );
      const retryFrame: ClientFrame = {
        v: 1,
        type: "send",
        id: newId(),
        from_ref: "prod-ref",
        to_name: "Assistant",
        to_namespace: "hosted",
        body: "Confirmed after Library restored.",
      };
      s.d.send(retryFrame);
      const acceptedReceipt = await waitForId(s.d, "receipt", retryFrame.id);
      const acceptedUpdate = await waitFor(s.d, "receipt_update");
      expect(acceptedReceipt.state).toBe("pending");
      expect(acceptedUpdate).toMatchObject({
        msg_id: acceptedReceipt.msg_id,
        state: "delivered",
      });

      const afterRetry = await s.libraryThread();
      expect(afterRetry.entries).toHaveLength(2);
      expect(afterRetry.entries.at(-1)).toMatchObject({
        role: "agent",
        agent: "Product",
        body: "Confirmed after Library restored.",
      });
      expect(afterRetry.pending).toEqual([]);
      expect(await s.storedRoutes()).toHaveLength(0);
      expect(
        await runInDurableObject(
          s.a,
          (_, state) => state.storage.kv.get<unknown[]>("bus:origins") ?? [],
        ),
      ).toHaveLength(0);

      // Strict duplicate-delivery protection: replaying the exact accepted frame
      // returns the same msg_id without duplicating the Library entry, and a
      // brand-new follow-up reply is refused.
      s.d.send(retryFrame);
      const dedupedReceipt = await waitForId(s.d, "receipt", retryFrame.id);
      const dedupedUpdate = await waitFor(s.d, "receipt_update");
      expect(dedupedReceipt.msg_id).toBe(acceptedReceipt.msg_id);
      expect(dedupedUpdate).toMatchObject({
        msg_id: acceptedReceipt.msg_id,
        state: "delivered",
      });
      const dup = await s.sendReply("Duplicate follow-up.");
      expect(dup.receipt).toMatchObject({ state: "refused", reason: "closed" });
      expect(dup.update.state).toBe("refused");
      expect((await s.libraryThread()).entries).toHaveLength(2);
    });

    it("counts in-flight reservations toward global and per-sender rate limits under concurrent barriered replies", async () => {
      const s = await setupScene(hosted);

      // Register a second live peer ("Design") on the same daemon.
      s.d.send({
        ...up("up-des", "des-ref", "DesSession", "project"),
        name_chosen: true,
      } as ClientFrame);
      await waitFor(s.d, "agent_ok");
      const desId = (await s.hub.snapshot()).agents.find(
        (x) => x.name === "DesSession",
      )?.id;
      if (!desId) throw new Error("missing DesSession agent");
      expect((await s.hub.putRole("project", "Design", desId)).ok).toBe(true);

      // Open one Library send to @Product and one to @Design.
      const sendProd = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product check launch blocker",
      });
      expect(sendProd.status, await sendProd.clone().text()).toBe(202);
      await waitFor(s.d, "deliver");

      const sendDes = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Design check launch blocker",
      });
      expect(sendDes.status, await sendDes.clone().text()).toBe(202);
      await waitFor(s.d, "deliver");

      // Seed 5 recent starts so exactly 1 global slot remains (5/6).
      const now = Date.now();
      await runInDurableObject(s.a, (_, state) => {
        state.storage.kv.put(
          "bus:starts",
          Array.from({ length: 5 }, (_, i) => ({
            sender: `prior-peer-${i}`,
            at: now,
          })),
        );
      });

      // Pause the first takeReply call at a barrier while the second peer replies concurrently.
      const origTakeReply = libraryThreadDb.takeReply;
      const gate = deferred<void>();
      let takeReplyCalls = 0;
      vi.spyOn(libraryThreadDb, "takeReply").mockImplementation(
        async (...args) => {
          takeReplyCalls += 1;
          await gate.promise;
          return origTakeReply(...args);
        },
      );

      const prodFrameId = newId();
      const desFrameId = newId();
      try {
        // Send both replies back-to-back from distinct peers so BusHub dispatches
        // both AssistantAgent.receiveBusMessage RPCs concurrently.
        s.d.send({
          v: 1,
          type: "send",
          id: prodFrameId,
          from_ref: "prod-ref",
          to_name: "Assistant",
          to_namespace: "hosted",
          body: "Product reply competing for slot 6.",
        } as ClientFrame);
        s.d.send({
          v: 1,
          type: "send",
          id: desFrameId,
          from_ref: "des-ref",
          to_name: "Assistant",
          to_namespace: "hosted",
          body: "Design reply competing for slot 6.",
        } as ClientFrame);

        // One peer holds slot 6 at the takeReply barrier; the other MUST fail
        // immediately with rate_limited BEFORE the barrier is released.
        let refusedFrameId: string | undefined;
        let refusedUpdateSeen = false;
        for (
          let i = 0;
          i < 20 && (!refusedFrameId || !refusedUpdateSeen);
          i++
        ) {
          const frame = await s.d.next();
          if (
            frame.type === "error" &&
            (frame.id === prodFrameId || frame.id === desFrameId)
          ) {
            expect(frame.code).toBe("rate_limited");
            refusedFrameId = frame.id;
          } else if (frame.type === "receipt_update") {
            expect(frame).toMatchObject({
              state: "refused",
              reason: "inbox_full",
            });
            refusedUpdateSeen = true;
          }
        }
        expect(refusedFrameId).toBeTruthy();
        expect(refusedUpdateSeen).toBe(true);

        // Release the takeReply barrier so the admitted peer commits to 6/6.
        gate.resolve();
        const winnerFrameId =
          refusedFrameId === prodFrameId ? desFrameId : prodFrameId;
        const winnerPeer = winnerFrameId === prodFrameId ? "Product" : "Design";
        const refusedPeer =
          winnerFrameId === prodFrameId ? "Design" : "Product";

        const winnerReceipt = await waitForId(s.d, "receipt", winnerFrameId);
        expect(winnerReceipt.state).toBe("pending");
        const winnerUpdate = await waitFor(s.d, "receipt_update");
        expect(winnerUpdate).toMatchObject({
          msg_id: winnerReceipt.msg_id,
          state: "delivered",
        });

        expect(takeReplyCalls).toBe(1);
        const starts = await runInDurableObject(
          s.a,
          (_, state) => state.storage.kv.get<unknown[]>("bus:starts") ?? [],
        );
        expect(starts).toHaveLength(6);

        // The rate-limited peer's origin and route remain intact; only the winner was filed.
        const remainingOrigins = await runInDurableObject(
          s.a,
          (_, state) =>
            state.storage.kv.get<{ peer: string }[]>("bus:origins") ?? [],
        );
        expect(remainingOrigins).toHaveLength(1);
        expect(remainingOrigins[0]?.peer).toBe(refusedPeer);
        const remainingRoutes = await s.storedRoutes();
        expect(remainingRoutes).toHaveLength(1);
        expect(remainingRoutes[0]?.name).toBe(refusedPeer);

        const thread = await s.libraryThread();
        const agentReplies = thread.entries.filter((e) => e.role === "agent");
        expect(agentReplies).toHaveLength(1);
        expect(agentReplies[0]).toMatchObject({
          agent: winnerPeer,
          body: `${winnerPeer} reply competing for slot 6.`,
        });
      } finally {
        gate.resolve();
      }
    });
  },
);
