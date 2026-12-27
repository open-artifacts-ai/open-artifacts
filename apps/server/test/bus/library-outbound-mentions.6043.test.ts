// #6043: end-to-end bus + Durable Object tests for routing outbound @mentions
// from the Library composer to roles & explicitly named live agents, with
// truthful delivery states and replies correlated back into the same thread.
import { runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, type ClientFrame, newId } from "@oa/bus-protocol";
import { type CommentPictureReserved, type LibraryThread, R } from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantAgent } from "../../src/ai/assistant-agent.js";
import { assistant } from "../../src/ai/assistant-stub.js";
import { app } from "../../src/app.js";
import { BusHub } from "../../src/bus/hub.js";
import type { Env } from "../../src/env.js";
import * as libraryThreadDb from "../../src/services/library-thread.js";
import { api, deferred } from "../helpers.js";
import { png } from "../picture-fixtures.js";
import {
  daemon,
  e,
  fence,
  framesSeen,
  hello,
  hubOf,
  machine,
  member,
  waitFor,
} from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

const FLAGS =
  "agents.hosted_ai=true,ai.connectors=false,ai.library_thread=true";

function configure(instance: object, env: Partial<Env>) {
  const obj = instance as { env: Env };
  obj.env = { ...obj.env, ...env };
}

const namedUp = (
  id: string,
  ref: string,
  name: string,
  namespace: string,
  kind: "opencode" | "antigravity" | "pi" = "opencode",
  nameChosen = true,
): ClientFrame => ({
  v: 1,
  id,
  type: "agent_up",
  agent_ref: ref,
  kind,
  proposed_name: name,
  namespace,
  global: false,
  ...(nameChosen ? { name_chosen: true as const } : {}),
});

async function setupScene(hosted: boolean) {
  const m = await member("owner");
  const hub = await hubOf(m.userId);
  const a = assistant(e, m.userId);
  const aiRun = vi.fn(async () => ({ response: "Hosted assistant answer." }));
  const overrides: Partial<Env> = {
    FLAG_OVERRIDES: FLAGS,
    PLAN: "paid",
    ...(hosted ? { HOSTED: "1", FEATURES: "bus", TIER: "team" } : {}),
    AI: { run: aiRun } as unknown as Ai,
  };
  await runInDurableObject(hub, (i) => configure(i, overrides));
  await runInDurableObject(a, (i) => configure(i, overrides));

  const mach = await machine("Workstation", m.userId);
  const connectDaemon = async (token = mach.token) => {
    const sock = await daemon(token);
    sock.send({
      ...hello(`h-${newId()}`),
      caps: [BUS_CAPS.ids, BUS_CAPS.links, BUS_CAPS.roles, BUS_CAPS.nameChosen],
    } as ClientFrame);
    await waitFor(sock, "hello_ok");
    return sock;
  };
  const d = await connectDaemon();

  // Register a live session and assign explicit Role "Product".
  d.send(namedUp("up-prod", "prod-ref", "ProdSession", "project"));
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
  const thread = async () =>
    (await (await call(R.assistantThread)).json()) as LibraryThread;

  const ackAndFence = async (
    sock: Awaited<ReturnType<typeof connectDaemon>>,
    msgId: string,
    ref: string,
  ) => {
    sock.send({
      v: 1,
      id: newId(),
      type: "ack",
      msg_id: msgId,
    } as ClientFrame);
    sock.send({
      v: 1,
      id: newId(),
      type: "list",
      from_ref: ref,
    } as ClientFrame);
    await waitFor(sock, "roster");
  };

  const replyFrom = async (
    sock: Awaited<ReturnType<typeof connectDaemon>>,
    ref: string,
    body: string,
  ) => {
    sock.send({
      v: 1,
      id: newId(),
      type: "send",
      from_ref: ref,
      to_name: "Assistant",
      body,
    } as ClientFrame);
    for (let i = 0; i < 50; i++) {
      const f = await sock.next();
      if (f.type === "error") return "refused";
      if (f.type === "receipt" && f.state === "refused") return "refused";
      if (f.type === "receipt_update") return f.state;
    }
    return "none";
  };

  return {
    ...m,
    hub,
    a,
    d,
    mach,
    env,
    aiRun,
    connectDaemon,
    call,
    thread,
    ackAndFence,
    replyFrom,
  };
}

describe.each([
  ["self-hosted", false],
  ["hosted", true],
] as const)(
  "Library composer outbound @mentions (#6043) [%s]",
  (_mode, hosted) => {
    it("routes direct @Role (case-insensitive) without prior reply, tracks truthful delivery state, and files reply back in thread", async () => {
      const s = await setupScene(hosted);

      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@product are the launch notes final?",
      });
      expect(res.status, await res.clone().text()).toBe(202);
      expect(await res.json()).toMatchObject({ status: "sent" });

      const delivered = await waitFor(s.d, "deliver");
      expect(delivered.body).toBe("@product are the launch notes final?");

      // Live role holder before ack: pending (NEVER falsely away/queued).
      const beforeAck = await s.thread();
      expect(beforeAck.entries).toHaveLength(1);
      expect(beforeAck.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "pending", namespace: "project" },
      ]);
      expect(beforeAck.pending.map((p) => p.agent)).toEqual(["Product"]);

      // After daemon ack: reconciles to delivered.
      await s.ackAndFence(s.d, delivered.msg_id, "prod-ref");
      const afterAck = await s.thread();
      expect(afterAck.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "delivered", namespace: "project" },
      ]);

      // Agent replies to Assistant: lands back in the same persistent Library thread.
      expect(
        await s.replyFrom(s.d, "prod-ref", "Launch notes are final."),
      ).toBe("delivered");
      const afterReply = await s.thread();
      expect(afterReply.entries).toHaveLength(2);
      expect(afterReply.entries[1]).toMatchObject({
        role: "agent",
        agent: "Product",
        replyTo: 1,
        body: "Launch notes are final.",
        saveable: true,
      });
      expect(afterReply.pending).toEqual([]);
      // No LLM model call ran for direct peer routing or reply filing.
      expect(s.aiRun).not.toHaveBeenCalled();
    });

    it("enforces Role-wins-on-collision for @Runtime, Reply-to, and vacant colliding roles", async () => {
      const s = await setupScene(hosted);

      // Role "Runtime" in project-a.
      s.d.send(
        namedUp("up-rt-role", "rt-role-ref", "RuntimeHolder", "project-a"),
      );
      await waitFor(s.d, "agent_ok");
      const roleHolderId = (await s.hub.snapshot()).agents.find(
        (x) => x.name === "RuntimeHolder",
      )?.id;
      if (!roleHolderId) throw new Error("missing RuntimeHolder");
      expect(
        (await s.hub.putRole("project-a", "Runtime", roleHolderId)).ok,
      ).toBe(true);

      // Shadow live explicitly-named agent "Runtime" in project-b on a separate daemon.
      const mach2 = await machine("ShadowBox", s.userId);
      const dShadow = await s.connectDaemon(mach2.token);
      dShadow.send(
        namedUp("up-rt-shadow", "rt-shadow-ref", "Runtime", "project-b"),
      );
      await waitFor(dShadow, "agent_ok");

      // 1. Outbound @Runtime MUST route strictly to Role Runtime (project-a).
      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Runtime check p99 latency",
      });
      expect(res.status, await res.clone().text()).toBe(202);
      const delivered = await waitFor(s.d, "deliver");
      expect(delivered.to_ref).toBe("rt-role-ref");
      await fence(dShadow);
      expect(
        framesSeen(dShadow).filter((f) => f.type === "deliver"),
      ).toHaveLength(0);

      // Reply from Role Runtime lands back in thread.
      expect(await s.replyFrom(s.d, "rt-role-ref", "p99 is 42ms.")).toBe(
        "delivered",
      );
      expect((await s.thread()).entries.at(-1)).toMatchObject({
        role: "agent",
        agent: "Runtime",
        body: "p99 is 42ms.",
      });

      // 2. Direct "Reply to Runtime" (without namespace) ALSO routes strictly to Role Runtime.
      const replyRes = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "Check staging too",
        to: { name: "Runtime" },
      });
      expect(replyRes.status, await replyRes.clone().text()).toBe(202);
      const delivered2 = await waitFor(s.d, "deliver");
      expect(delivered2.to_ref).toBe("rt-role-ref");
      await fence(dShadow);
      expect(
        framesSeen(dShadow).filter((f) => f.type === "deliver"),
      ).toHaveLength(0);

      // 3. Vacating Role Runtime MUST NOT fall through to the shadowed agent in project-b.
      expect((await s.hub.putRole("project-a", "Runtime", null)).ok).toBe(true);
      const vacantRes = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Runtime still there?",
      });
      expect(vacantRes.status).toBe(409);
      const vacantErr = (await vacantRes.json()) as {
        error: { message: string };
      };
      expect(vacantErr.error.message).toContain("@Runtime");
      await fence(dShadow);
      expect(
        framesSeen(dShadow).filter((f) => f.type === "deliver"),
      ).toHaveLength(0);
    });

    it("routes explicitly named live agents and rejects auto-named handles (@agy-2, @agent-2, @pi-2)", async () => {
      const s = await setupScene(hosted);

      s.d.send(
        namedUp(
          "up-spec",
          "spec-ref",
          "SpecWriter",
          "project",
          "opencode",
          true,
        ),
      );
      await waitFor(s.d, "agent_ok");
      s.d.send(
        namedUp("up-agy", "agy-ref", "agy-2", "project", "antigravity", false),
      );
      await waitFor(s.d, "agent_ok");
      s.d.send(
        namedUp("up-ag", "ag-ref", "agent-2", "project", "opencode", false),
      );
      await waitFor(s.d, "agent_ok");
      s.d.send(namedUp("up-pi", "pi-ref", "pi-2", "project", "pi", false));
      await waitFor(s.d, "agent_ok");

      // Auto-named handles MUST be rejected with 409 and never receive mail.
      for (const handle of ["agy-2", "agent-2", "pi-2"]) {
        const bad = await s.call(R.assistantThreadMessages, "POST", {
          prompt: `@${handle} do this`,
        });
        expect(bad.status).toBe(409);
        const body = (await bad.json()) as { error: { message: string } };
        expect(body.error.message).toContain(`@${handle}`);
        expect(body.error.message).toContain("isn't a named agent or role");
      }
      expect((await s.thread()).entries).toEqual([]);
      expect((await s.thread()).pending).toEqual([]);
      await fence(s.d);
      expect(framesSeen(s.d).filter((f) => f.type === "deliver")).toHaveLength(
        0,
      );

      // Explicitly named live agent routes cleanly and replies back in thread.
      const ok = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@SpecWriter review section 2",
      });
      expect(ok.status, await ok.clone().text()).toBe(202);
      const del = await waitFor(s.d, "deliver");
      expect(del.to_ref).toBe("spec-ref");
      expect(await s.replyFrom(s.d, "spec-ref", "Section 2 looks solid.")).toBe(
        "delivered",
      );
      expect((await s.thread()).entries.at(-1)).toMatchObject({
        role: "agent",
        agent: "SpecWriter",
        body: "Section 2 looks solid.",
      });
    });

    it("keeps emails, @Assistant, and @oa/shared routing normally to Hosted @Assistant", async () => {
      const s = await setupScene(hosted);
      const started: { userId: string; runId: string }[] = [];
      const held = {
        idFromName: (name: string) => name,
        get: () => ({
          startLibraryTurn: async (userId: string, runId: string) => {
            started.push({ userId, runId });
            return true;
          },
          checkLibraryTurn: async () => "running" as const,
        }),
      } as unknown as Env["ASSISTANT_AGENT"];

      for (const prompt of [
        "Send the draft to me@example.com",
        "@Assistant what changed in @oa/shared?",
        "Keep `@Product` as a literal example",
      ]) {
        const res = await s.call(
          R.assistantThreadMessages,
          "POST",
          { prompt },
          { ASSISTANT_AGENT: held },
        );
        expect(res.status, await res.clone().text()).toBe(202);
        const json = (await res.json()) as { status: string };
        expect(["delivered", "queued"]).toContain(json.status);
      }
      expect(started.length).toBeGreaterThanOrEqual(1);
      await fence(s.d);
      expect(framesSeen(s.d).filter((f) => f.type === "deliver")).toHaveLength(
        0,
      );
    });

    it("returns clear 409 for unknown/typo agent and rejects pictures before claiming them", async () => {
      const s = await setupScene(hosted);

      // 1. Typo / unknown agent returns 409 with zero entries left behind.
      const unknown = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Prodct check this",
      });
      expect(unknown.status).toBe(409);
      const unknownBody = (await unknown.json()) as {
        error: { message: string };
      };
      expect(unknownBody.error.message).toContain(
        "No agent or role named @Prodct",
      );
      expect((await s.thread()).entries).toEqual([]);

      // 2. Picture attached with explicit @Product mention is rejected BEFORE claiming.
      const bytes = png(16, 16);
      const reserveRes = await s.call(R.assistantThreadPictures, "POST", {
        type: "image/png",
        bytes: bytes.byteLength,
      });
      expect(reserveRes.status, await reserveRes.clone().text()).toBe(201);
      const reserved = (await reserveRes.json()) as CommentPictureReserved;
      const putRes = await app.fetch(
        new Request(new URL(reserved.url, "http://app.localhost"), {
          method: "PUT",
          headers: {
            cookie: s.cookie,
            "content-type": "image/png",
            "content-length": String(bytes.byteLength),
            "x-oa-request": "1",
          },
          body: new Blob([bytes as unknown as BlobPart], { type: "image/png" }),
        }),
        s.env,
      );
      expect(putRes.status, await putRes.clone().text()).toBe(200);

      const withPic = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product look at this screenshot",
        pictures: [{ pictureId: reserved.pictureId }],
      });
      expect(withPic.status).toBe(400);
      const picErr = (await withPic.json()) as { error: { message: string } };
      expect(picErr.error.message).toContain(
        "Pictures can only be sent to @Assistant",
      );

      // Picture row remains untouched ('received'), never leaked into 'claiming' or 'attached'.
      const picRow = await e.DB.prepare(
        "select status, entry_id from assistant_thread_pictures where id = ?",
      )
        .bind(reserved.pictureId)
        .first<{ status: string; entry_id: string | null }>();
      expect(picRow).toEqual({ status: "received", entry_id: null });
      expect((await s.thread()).entries).toEqual([]);
    });

    it("handles multi-mention delivery + replies, deduplicates repeated mentions, and rejects partial typos atomically", async () => {
      const s = await setupScene(hosted);

      s.d.send(
        namedUp("up-des", "des-ref", "Design", "project", "opencode", true),
      );
      await waitFor(s.d, "agent_ok");

      // 1. One valid + one typo fails upfront before delivering to Product.
      const partialBad = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product and @Desgn please review",
      });
      expect(partialBad.status).toBe(409);
      await fence(s.d);
      expect(framesSeen(s.d).filter((f) => f.type === "deliver")).toHaveLength(
        0,
      );
      expect((await s.thread()).entries).toEqual([]);

      // 2. Repeated mention deduplicates cleanly to 1 delivery.
      const dupRes = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product please confirm, @product thanks",
      });
      expect(dupRes.status, await dupRes.clone().text()).toBe(202);
      const dupDel = await waitFor(s.d, "deliver");
      expect(dupDel.to_ref).toBe("prod-ref");
      expect(await s.replyFrom(s.d, "prod-ref", "Confirmed once.")).toBe(
        "delivered",
      );
      const afterDup = await s.thread();
      expect(afterDup.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "delivered", namespace: "project" },
      ]);

      // 3. Multi-mention routes to BOTH Product and Design and correlates BOTH replies.
      const multiRes = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product and @Design please align on the header",
      });
      expect(multiRes.status, await multiRes.clone().text()).toBe(202);
      const d1 = await waitFor(s.d, "deliver");
      const d2 = await waitFor(s.d, "deliver");
      expect(new Set([d1.to_ref, d2.to_ref])).toEqual(
        new Set(["prod-ref", "des-ref"]),
      );

      expect(await s.replyFrom(s.d, "prod-ref", "Product sign-off.")).toBe(
        "delivered",
      );
      expect(await s.replyFrom(s.d, "des-ref", "Design sign-off.")).toBe(
        "delivered",
      );
      const afterMulti = await s.thread();
      const userMsg = afterMulti.entries.find(
        (x) => x.body === "@Product and @Design please align on the header",
      );
      expect(userMsg?.sentTo?.map((x) => x.name).sort()).toEqual([
        "Design",
        "Product",
      ]);
      const agentReplies = afterMulti.entries.filter(
        (x) => x.role === "agent" && x.replyTo === userMsg?.seq,
      );
      expect(agentReplies.map((r) => `${r.agent}: ${r.body}`).sort()).toEqual([
        "Design: Design sign-off.",
        "Product: Product sign-off.",
      ]);
    });

    it("queues outbound @Role truthfully when its machine is offline and clears away on reconnect", async () => {
      const s = await setupScene(hosted);

      s.d.close();
      await s.d.closed;

      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product check this when back",
      });
      expect(res.status, await res.clone().text()).toBe(202);

      const whileAway = await s.thread();
      expect(whileAway.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "queued", namespace: "project" },
      ]);

      const d2 = await s.connectDaemon();
      d2.send(namedUp("up-prod-2", "prod-ref", "Product", "project"));
      await waitFor(d2, "agent_ok");
      const flushed = await waitFor(d2, "deliver");
      expect(flushed.body).toBe("@Product check this when back");

      const onceLive = await s.thread();
      expect(onceLive.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "pending", namespace: "project" },
      ]);

      await s.ackAndFence(d2, flushed.msg_id, "prod-ref");
      const afterAck = await s.thread();
      expect(afterAck.entries[0]?.sentTo).toEqual([
        { name: "Product", state: "delivered", namespace: "project" },
      ]);
    });

    it("returns clear 409 notice when bus is disabled or user cannot connect", async () => {
      const s = await setupScene(hosted);

      // 1. Bus disabled (hosted without bus feature).
      const busOff = await s.call(
        R.assistantThreadMessages,
        "POST",
        { prompt: "@Product hello" },
        { HOSTED: "1", FEATURES: "" },
      );
      expect(busOff.status).toBe(409);
      const busOffBody = (await busOff.json()) as {
        error: { message: string };
      };
      expect(busOffBody.error.message).toContain(
        "Agent messaging isn't available here right now.",
      );
      expect((await s.thread()).entries).toEqual([]);

      // 2. Restricted member (canConnect === false) is refused fail-closed (404).
      await e.DB.prepare(
        "update users set role = 'member', restricted_manual = 1 where id = ?",
      )
        .bind(s.userId)
        .run();
      const restricted = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product hello",
      });
      expect(restricted.status).toBe(404);
    });

    it("honors explicit targets (excluding unticked peers) and still rejects unknown body @mentions + auto-named direct to + peer retryEntryId", async () => {
      const s = await setupScene(hosted);

      // Add Design & Manager roles alongside Product plus an auto-named agent.
      s.d.send(namedUp("up-des", "des-ref", "DesSession", "project"));
      await waitFor(s.d, "agent_ok");
      s.d.send(namedUp("up-mgr", "mgr-ref", "MgrSession", "project"));
      await waitFor(s.d, "agent_ok");
      s.d.send(
        namedUp(
          "up-auto",
          "auto-ref",
          "agy-2",
          "project",
          "antigravity",
          false,
        ),
      );
      await waitFor(s.d, "agent_ok");

      const snap = await s.hub.snapshot();
      const desId = snap.agents.find((x) => x.name === "DesSession")?.id ?? "";
      const mgrId = snap.agents.find((x) => x.name === "MgrSession")?.id ?? "";
      expect((await s.hub.putRole("project", "Design", desId)).ok).toBe(true);
      expect((await s.hub.putRole("project", "Manager", mgrId)).ok).toBe(true);

      // 1. Typing @Product @Design @Manager with Design unticked -> ONLY Product & Manager receive.
      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product @Design @Manager check release",
        targets: [
          { name: "Product", namespace: "project" },
          { name: "Manager", namespace: "project" },
        ],
      });
      expect(res.status, await res.clone().text()).toBe(202);
      const sentBody = (await res.json()) as {
        id: string;
        status: string;
        sentTo?: { name: string; state: string }[];
      };
      expect(sentBody.sentTo?.map((x) => x.name).sort()).toEqual([
        "Manager",
        "Product",
      ]);
      const d1 = await waitFor(s.d, "deliver");
      const d2 = await waitFor(s.d, "deliver");
      expect(new Set([d1.to_ref, d2.to_ref])).toEqual(
        new Set(["prod-ref", "mgr-ref"]),
      );
      // Fence the daemon to confirm Design never received anything.
      await fence(s.d);
      const allDelivers = framesSeen(s.d).filter((f) => f.type === "deliver");
      expect(allDelivers.some((f) => f.to_ref === "des-ref")).toBe(false);

      // 2. Explicit targets + unknown @Typo in body still fails closed with 409.
      const badTypo = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product @Typo check release",
        targets: [{ name: "Product", namespace: "project" }],
      });
      expect(badTypo.status).toBe(409);

      // 3. Direct `to` with an auto-named handle is rejected EVEN when namespace is supplied.
      const badDirect = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "Ping auto handle",
        to: { name: "agy-2", namespace: "project" },
      });
      expect(badDirect.status).toBe(409);

      // 4. retryEntryId targeting a peer-agent entry is refused (400) and never routed to @Assistant.
      const badRetry = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "",
        retryEntryId: sentBody.id,
      });
      expect(badRetry.status).toBe(400);
    });

    it("surfaces truthful partial failure, preserves entry, and retries ONLY the failed target without double-sending", async () => {
      const s = await setupScene(hosted);
      s.d.send(namedUp("up-des", "des-ref", "DesSession", "project"));
      await waitFor(s.d, "agent_ok");
      const desId =
        (await s.hub.snapshot()).agents.find((x) => x.name === "DesSession")
          ?.id ?? "";
      expect((await s.hub.putRole("project", "Design", desId)).ok).toBe(true);

      // Make Design fail with mailbox_full while Product succeeds.
      const orig = BusHub.prototype.assistantSendMessage;
      let failDesignOnce = true;
      vi.spyOn(BusHub.prototype, "assistantSendMessage").mockImplementation(
        async function (this: BusHub, ...args) {
          const input = args[1] as { to: string };
          if (input.to === "Design" && failDesignOnce) {
            failDesignOnce = false;
            return { ok: false as const, error: "mailbox_full" };
          }
          return orig.apply(this, args);
        },
      );

      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product @Design please review",
        targets: [
          { name: "Product", namespace: "project" },
          { name: "Design", namespace: "project" },
        ],
      });
      expect(res.status, await res.clone().text()).toBe(202);
      const body = (await res.json()) as {
        id: string;
        sentTo?: { name: string; state: string; error?: string }[];
      };
      expect(body.sentTo).toEqual([
        expect.objectContaining({ name: "Product", state: "pending" }),
        expect.objectContaining({
          name: "Design",
          state: "failed",
          error: expect.stringContaining("inbox is full"),
        }),
      ]);

      const dProd = await waitFor(s.d, "deliver");
      expect(dProd.to_ref).toBe("prod-ref");
      await s.ackAndFence(s.d, dProd.msg_id, "prod-ref");

      // Thread persists BOTH delivered Product and failed Design truthfully.
      const thread = await s.thread();
      const entry = thread.entries.find((x) => x.id === body.id);
      expect(entry?.sentTo).toEqual([
        expect.objectContaining({ name: "Product", state: "delivered" }),
        expect.objectContaining({
          name: "Design",
          state: "failed",
          namespace: "project",
        }),
      ]);

      // Retrying ONLY Design delivers to Design and NEVER double-sends to Product.
      const retryRes = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product @Design please review",
        targets: [{ name: "Design", namespace: "project" }],
      });
      expect(retryRes.status, await retryRes.clone().text()).toBe(202);
      const dDes = await waitFor(s.d, "deliver");
      expect(dDes.to_ref).toBe("des-ref");
      await fence(s.d);
      const prodDeliverCount = framesSeen(s.d).filter(
        (f) => f.type === "deliver" && f.to_ref === "prod-ref",
      ).length;
      expect(prodDeliverCount).toBe(1);
    });

    it("preserves entry, origin correlation, and inbound reply when post-accept settleSend throws", async () => {
      const s = await setupScene(hosted);

      vi.spyOn(libraryThreadDb, "settleSend").mockRejectedValueOnce(
        new Error("d1_transient_error"),
      );

      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product post-accept durability test",
      });
      expect(res.status, await res.clone().text()).toBe(202);
      const delivered = await waitFor(s.d, "deliver");
      expect(delivered.to_ref).toBe("prod-ref");

      // Entry MUST NOT have been dropped, and inbound reply MUST still correlate!
      expect(await s.replyFrom(s.d, "prod-ref", "Correlation survived!")).toBe(
        "delivered",
      );
      const thread = await s.thread();
      expect(thread.entries.map((x) => x.body)).toEqual([
        "@Product post-accept durability test",
        "Correlation survived!",
      ]);
    });

    it("continues to remaining targets and records uncertain state without dropping entry when one target RPC throws", async () => {
      const s = await setupScene(hosted);
      s.d.send(namedUp("up-des", "des-ref", "DesSession", "project"));
      await waitFor(s.d, "agent_ok");
      const desId =
        (await s.hub.snapshot()).agents.find((x) => x.name === "DesSession")
          ?.id ?? "";
      expect((await s.hub.putRole("project", "Design", desId)).ok).toBe(true);

      const orig = BusHub.prototype.assistantSendMessage;
      vi.spyOn(BusHub.prototype, "assistantSendMessage").mockImplementation(
        async function (this: BusHub, ...args) {
          const input = args[1] as { to: string };
          if (input.to === "Product") {
            throw new Error("rpc_timeout_after_accept");
          }
          return orig.apply(this, args);
        },
      );

      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product @Design rpc resilience check",
        targets: [
          { name: "Product", namespace: "project" },
          { name: "Design", namespace: "project" },
        ],
      });
      expect(res.status, await res.clone().text()).toBe(202);
      const dDes = await waitFor(s.d, "deliver");
      expect(dDes.to_ref).toBe("des-ref");
      await s.ackAndFence(s.d, dDes.msg_id, "des-ref");

      const thread = await s.thread();
      expect(thread.entries).toHaveLength(1);
      expect(thread.entries[0]?.sentTo).toEqual([
        expect.objectContaining({
          name: "Product",
          state: "uncertain",
          namespace: "project",
        }),
        expect.objectContaining({
          name: "Design",
          state: "delivered",
          namespace: "project",
        }),
      ]);
    });

    it("blocks TOCTOU holder reassignment between roster snapshot and hub delivery (Blocker 2)", async () => {
      const s = await setupScene(hosted);

      // Register a second daemon session "AltSession" ready to take over Product.
      s.d.send(namedUp("up-alt", "alt-ref", "AltSession", "project"));
      await waitFor(s.d, "agent_ok");
      const altId =
        (await s.hub.snapshot()).agents.find((x) => x.name === "AltSession")
          ?.id ?? "";
      expect(altId).toBeTruthy();

      // Reassign Product role to AltSession right as assistantSendMessage is called
      // (after busView snapshot resolved original ProdSession's agentId).
      const origSend = BusHub.prototype.assistantSendMessage;
      let swapped = false;
      vi.spyOn(BusHub.prototype, "assistantSendMessage").mockImplementation(
        async function (this: BusHub, ...args) {
          if (!swapped) {
            swapped = true;
            await this.putRole("project", "Product", altId);
          }
          return origSend.apply(this, args);
        },
      );

      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product secret update",
      });
      expect(res.status).toBe(409);
      const errBody = (await res.json()) as { error: { message: string } };
      expect(errBody.error.message).toContain("changed while sending");

      // AltSession MUST NOT have received the message and no entry was persisted.
      await fence(s.d);
      const altDelivers = framesSeen(s.d).filter(
        (f) => f.type === "deliver" && f.to_ref === "alt-ref",
      );
      expect(altDelivers).toHaveLength(0);
      expect((await s.thread()).entries).toEqual([]);
    });

    it("preserves agentNamespace on inbound replies, rejects to + @Typo and vacant longer-name prefix @Product Ops (Blockers 3 & 4)", async () => {
      const s = await setupScene(hosted);

      // Create a vacant multi-word role "Product Ops" alongside live "Product".
      expect((await s.hub.putRole("project", "Product Ops", null)).ok).toBe(
        true,
      );

      // 1. Reply-to `to` + unknown `@Typo` in prompt MUST fail closed with 409.
      const toTypo = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Typo please also check",
        to: { name: "Product", namespace: "project" },
      });
      expect(toTypo.status).toBe(409);

      // 2. Vacant longer name `@Product Ops` MUST fail closed with 409 (never routing to shorter `Product`).
      const vacantPrefix = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product Ops check rollout",
      });
      expect(vacantPrefix.status).toBe(409);
      const vacantBody = (await vacantPrefix.json()) as {
        error: { message: string };
      };
      expect(vacantBody.error.message).toContain("@Product Ops");

      // Even if a stale client sends targets: [Product] with prompt "@Product Ops ...", server refuses 409.
      const staleTargets = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product Ops check rollout",
        targets: [{ name: "Product", namespace: "project" }],
      });
      expect(staleTargets.status).toBe(409);

      // Confirm Product received ZERO deliveries from the rejected calls above.
      await fence(s.d);
      expect(
        framesSeen(s.d).filter(
          (f) => f.type === "deliver" && f.to_ref === "prod-ref",
        ),
      ).toHaveLength(0);

      // 3. Valid send + reply preserves exact `agentNamespace` on the reply entry.
      const okSend = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product namespace check",
      });
      expect(okSend.status).toBe(202);
      await waitFor(s.d, "deliver");
      expect(await s.replyFrom(s.d, "prod-ref", "From project.")).toBe(
        "delivered",
      );
      const t = await s.thread();
      const agentEntry = t.entries.find((x) => x.role === "agent");
      expect(agentEntry).toMatchObject({
        role: "agent",
        agent: "Product",
        agentNamespace: "project",
        body: "From project.",
      });
    });

    it("durably preserves partial failed, uncertain, and delivered outcomes with namespaces even when D1 setMeta fails (Blocker 5)", async () => {
      const s = await setupScene(hosted);
      s.d.send(namedUp("up-des", "des-ref", "DesSession", "project"));
      await waitFor(s.d, "agent_ok");
      s.d.send(namedUp("up-mgr", "mgr-ref", "MgrSession", "project"));
      await waitFor(s.d, "agent_ok");
      const snap = await s.hub.snapshot();
      const desId = snap.agents.find((x) => x.name === "DesSession")?.id ?? "";
      const mgrId = snap.agents.find((x) => x.name === "MgrSession")?.id ?? "";
      expect((await s.hub.putRole("project", "Design", desId)).ok).toBe(true);
      expect((await s.hub.putRole("project", "Manager", mgrId)).ok).toBe(true);

      // Inject D1 setMeta failure AND mixed outcomes: Product throws RPC (uncertain),
      // Design returns mailbox_full (failed), Manager succeeds (delivered).
      vi.spyOn(libraryThreadDb, "setMeta").mockRejectedValueOnce(
        new Error("d1_meta_write_failed"),
      );
      const orig = BusHub.prototype.assistantSendMessage;
      vi.spyOn(BusHub.prototype, "assistantSendMessage").mockImplementation(
        async function (this: BusHub, ...args) {
          const input = args[1] as { to: string };
          if (input.to === "Product") throw new Error("rpc_timeout");
          if (input.to === "Design") {
            return { ok: false as const, error: "mailbox_full" };
          }
          return orig.apply(this, args);
        },
      );

      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product @Design @Manager durable ledger test",
        targets: [
          { name: "Product", namespace: "project" },
          { name: "Design", namespace: "project" },
          { name: "Manager", namespace: "project" },
        ],
      });
      expect(res.status, await res.clone().text()).toBe(202);
      const dMgr = await waitFor(s.d, "deliver");
      expect(dMgr.to_ref).toBe("mgr-ref");
      await s.ackAndFence(s.d, dMgr.msg_id, "mgr-ref");

      // GET /thread MUST still recover ALL 3 outcomes & namespaces from durable DO KV ledger!
      const thread = await s.thread();
      expect(thread.entries).toHaveLength(1);
      expect(thread.entries[0]?.sentTo).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "Product",
            namespace: "project",
            state: "uncertain",
          }),
          expect.objectContaining({
            name: "Design",
            namespace: "project",
            state: "failed",
            error: expect.stringContaining("inbox is full"),
          }),
          expect.objectContaining({
            name: "Manager",
            namespace: "project",
            state: "delivered",
          }),
        ]),
      );
    });

    it("rejects retryEntryId prompt tampering and format combined with peer @mentions (Blocker 6)", async () => {
      const s = await setupScene(hosted);

      // 1. format combined with peer @mention is rejected 400 (never leaks to @Assistant).
      const formatMention = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product draft a release doc",
        format: "doc",
      });
      expect(formatMention.status).toBe(400);
      expect(s.aiRun).not.toHaveBeenCalled();

      // 2. Create a normal Assistant entry, then attempt retryEntryId with tampered prompt "@Product private".
      await libraryThreadDb.ensureThread(e, s.userId);
      const origId = newId();
      await libraryThreadDb.appendEntry(e, s.userId, {
        id: origId,
        author: "user",
        body: "Summarize my notes",
        status: "failed",
      });

      const tampered = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product private",
        retryEntryId: origId,
      });
      expect(tampered.status).toBe(400);
      const tamperedBody = (await tampered.json()) as {
        error: { message: string };
      };
      expect(tamperedBody.error.message).toContain(
        "Retry must match the original message.",
      );
      expect(s.aiRun).not.toHaveBeenCalled();
    });

    it("never attaches stale DO KV ledger records from an erased thread to a fresh seq=1 entry (R3 Blocker A)", async () => {
      const s = await setupScene(hosted);
      s.d.send(namedUp("up-des", "des-ref", "DesSession", "project"));
      await waitFor(s.d, "agent_ok");
      const desId =
        (await s.hub.snapshot()).agents.find((x) => x.name === "DesSession")
          ?.id ?? "";
      expect((await s.hub.putRole("project", "Design", desId)).ok).toBe(true);

      // 1. Send to Product (seq = 1) so DO KV ledger stores a record at messageSeq = 1.
      const first = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product before erase",
      });
      expect(first.status).toBe(202);
      const dProd = await waitFor(s.d, "deliver");
      await s.ackAndFence(s.d, dProd.msg_id, "prod-ref");

      // 2. Force clearLibrarySends to throw during DELETE (erase), leaving stale seq=1 in DO KV.
      vi.spyOn(
        AssistantAgent.prototype,
        "clearLibrarySends",
      ).mockRejectedValueOnce(new Error("kv_clear_failed"));
      expect((await s.call(R.assistantThread, "DELETE")).status).toBe(200);

      // 3. Send a fresh Design-only message (D1 reuses seq = 1, new immutable entryId).
      const second = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Design after erase",
      });
      expect(second.status, await second.clone().text()).toBe(202);
      const dDes = await waitFor(s.d, "deliver");
      await s.ackAndFence(s.d, dDes.msg_id, "des-ref");

      // GET /thread MUST contain ONLY Design (stale Product ledger row MUST NOT bleed in)
      // AND scoped recovery MUST purge the stale Product entry from DO KV ledger itself!
      const t = await s.thread();
      expect(t.entries).toHaveLength(1);
      expect(t.entries[0]?.sentTo).toEqual([
        { name: "Design", state: "delivered", namespace: "project" },
      ]);
      const ledgerAfter = await s.a.librarySendLedger(s.userId);
      expect(ledgerAfter.map((r) => r.name)).toEqual(["Design"]);
      expect(ledgerAfter[0]?.entryId).toBe(t.entries[0]?.id);
    });

    it("guards setMeta by immutable entry id so a delayed meta write after erase never resurrects old outcomes on reused seq=1 (R4 Blocker A)", async () => {
      const s = await setupScene(hosted);
      s.d.send(namedUp("up-des", "des-ref", "DesSession", "project"));
      await waitFor(s.d, "agent_ok");
      const desId =
        (await s.hub.snapshot()).agents.find((x) => x.name === "DesSession")
          ?.id ?? "";
      expect((await s.hub.putRole("project", "Design", desId)).ok).toBe(true);

      // Pause the first setMeta write while Product fails with mailbox_full and Design succeeds.
      const origSend = BusHub.prototype.assistantSendMessage;
      let failProductOnce = true;
      vi.spyOn(BusHub.prototype, "assistantSendMessage").mockImplementation(
        async function (this: BusHub, ...args) {
          const input = args[1] as { to: string };
          if (input.to === "Product" && failProductOnce) {
            failProductOnce = false;
            return { ok: false as const, error: "mailbox_full" };
          }
          return origSend.apply(this, args);
        },
      );

      const origSetMeta = libraryThreadDb.setMeta;
      const metaEntered = deferred<void>();
      const releaseMeta = deferred<void>();
      let interceptFirst = true;
      vi.spyOn(libraryThreadDb, "setMeta").mockImplementation(
        async (...args) => {
          if (interceptFirst) {
            interceptFirst = false;
            metaEntered.resolve();
            await releaseMeta.promise;
          }
          return origSetMeta(...args);
        },
      );

      const firstSendPromise = s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product @Design old",
        targets: [
          { name: "Product", namespace: "project" },
          { name: "Design", namespace: "project" },
        ],
      });
      await metaEntered.promise;
      const dDesOld = await waitFor(s.d, "deliver");
      await s.ackAndFence(s.d, dDesOld.msg_id, "des-ref");

      // Erase the thread and send a fresh Design-only message (reuses seq=1 with a brand new id).
      expect((await s.call(R.assistantThread, "DELETE")).status).toBe(200);
      const fresh = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Design fresh",
      });
      expect(fresh.status, await fresh.clone().text()).toBe(202);
      const dDesFresh = await waitFor(s.d, "deliver");
      await s.ackAndFence(s.d, dDesFresh.msg_id, "des-ref");

      // Release the delayed old setMeta write — it MUST match 0 rows and NEVER mutate "@Design fresh"!
      releaseMeta.resolve();
      const firstRes = await firstSendPromise;
      expect(firstRes.status).toBe(202);

      const t = await s.thread();
      expect(t.entries).toHaveLength(1);
      expect(t.entries[0]?.body).toBe("@Design fresh");
      expect(t.entries[0]?.sentTo).toEqual([
        { name: "Design", state: "delivered", namespace: "project" },
      ]);
    });

    it("chunks existingEntryIds cleanly past D1's 100 bind-parameter limit when pruning 150 stale DO KV ledger entries (R5)", async () => {
      const s = await setupScene(hosted);

      const liveRes = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product live entry",
      });
      expect(liveRes.status).toBe(202);
      const dProd = await waitFor(s.d, "deliver");
      await s.ackAndFence(s.d, dProd.msg_id, "prod-ref");

      const before = await s.thread();
      const liveId = before.entries[0]?.id ?? "";
      expect(liveId).toBeTruthy();

      // Seed 150 stale ledger records alongside the live entry in DO KV.
      const staleIds = Array.from({ length: 150 }, () => newId());
      await runInDurableObject(s.a, (_instance, state) => {
        const cur =
          (state.storage.kv.get("bus:library_sends") as unknown[]) ?? [];
        const stale = staleIds.map((entryId, i) => ({
          chainId: newId(),
          entryId,
          messageSeq: i + 10,
          name: "StaleAgent",
          namespace: "project",
          state: "delivered",
          at: Date.now() - 10_000,
        }));
        state.storage.kv.put("bus:library_sends", [...stale, ...cur]);
      });

      // Direct existingEntryIds check across 151 IDs (150 stale + 1 live).
      const alive = await libraryThreadDb.existingEntryIds(e, s.userId, [
        ...staleIds,
        liveId,
      ]);
      expect([...alive]).toEqual([liveId]);

      // GET /thread MUST succeed without D1_ERROR and purge all 150 stale KV rows while keeping liveId.
      const after = await s.thread();
      expect(after.entries).toHaveLength(1);
      expect(after.entries[0]?.id).toBe(liveId);
      const ledgerAfter = await s.a.librarySendLedger(s.userId);
      expect(ledgerAfter).toHaveLength(1);
      expect(ledgerAfter[0]?.entryId).toBe(liveId);
    });

    it("preserves both same-name namespaces and failed target after total DO KV ledger eviction (R3 Blocker B)", async () => {
      const s = await setupScene(hosted);

      // Add a second Product role in namespace "other".
      s.d.send(
        namedUp("up-prod-other", "prod-other-ref", "OtherProd", "other"),
      );
      await waitFor(s.d, "agent_ok");
      const otherProdId =
        (await s.hub.snapshot()).agents.find((x) => x.name === "OtherProd")
          ?.id ?? "";
      expect((await s.hub.putRole("other", "Product", otherProdId)).ok).toBe(
        true,
      );

      // Make Product (other) fail with mailbox_full while Product (project) succeeds.
      const orig = BusHub.prototype.assistantSendMessage;
      vi.spyOn(BusHub.prototype, "assistantSendMessage").mockImplementation(
        async function (this: BusHub, ...args) {
          const input = args[1] as { to: string; to_namespace?: string };
          if (input.to === "Product" && input.to_namespace === "other") {
            return { ok: false as const, error: "mailbox_full" };
          }
          return orig.apply(this, args);
        },
      );

      const res = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product cross-project partial check",
        targets: [
          { name: "Product", namespace: "project" },
          { name: "Product", namespace: "other" },
        ],
      });
      expect(res.status, await res.clone().text()).toBe(202);
      const dProd = await waitFor(s.d, "deliver");
      await s.ackAndFence(s.d, dProd.msg_id, "prod-ref");

      // Simulate total 200-item DO KV ledger eviction.
      await runInDurableObject(s.a, (_instance, state) => {
        state.storage.kv.delete("bus:library_sends");
      });

      // GET /thread MUST STILL reconstruct BOTH Product (project, delivered) AND Product (other, failed)!
      const t = await s.thread();
      expect(t.entries).toHaveLength(1);
      expect(t.entries[0]?.sentTo).toEqual([
        expect.objectContaining({
          name: "Product",
          namespace: "project",
          state: "delivered",
        }),
        expect.objectContaining({
          name: "Product",
          namespace: "other",
          state: "failed",
          error: expect.stringContaining("inbox is full"),
        }),
      ]);
    });

    it("rejects shadowed vacant roles and disconnected role holders in explicit-target body validation unless exactly excluded (R3 Blocker C)", async () => {
      const s = await setupScene(hosted);

      // (a) Shadowed vacant role: Runtime is vacant in "project-a" while a live named agent
      // "Runtime" exists in "project-b". Role MUST win -> 409 on Reply-to Product + "@Runtime".
      expect((await s.hub.putRole("project-a", "Runtime", null)).ok).toBe(true);
      s.d.send(namedUp("up-rt-shadow", "rt-ref", "Runtime", "project-b"));
      await waitFor(s.d, "agent_ok");

      const shadowedRes = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Runtime check shadow",
        to: { name: "Product", namespace: "project" },
      });
      expect(shadowedRes.status).toBe(409);
      const shadowedBody = (await shadowedRes.json()) as {
        error: { message: string };
      };
      expect(shadowedBody.error.message).toContain("@Runtime");
      expect(shadowedBody.error.message).toContain("no active agent");

      // (b) Disconnected role holder: put Design on a live second machine, disconnect Product's machine.
      const mach2 = await machine("Laptop-2", s.userId);
      const d2 = await s.connectDaemon(mach2.token);
      d2.send(namedUp("up-des-2", "des-ref", "DesSession", "project"));
      await waitFor(d2, "agent_ok");
      const desId =
        (await s.hub.snapshot()).agents.find((x) => x.name === "DesSession")
          ?.id ?? "";
      expect((await s.hub.putRole("project", "Design", desId)).ok).toBe(true);

      s.d.close();
      await s.d.closed;

      // Without exclusion -> 409 offline.
      const unexcluded = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product check while disconnected",
        to: { name: "Design", namespace: "project" },
      });
      expect(unexcluded.status).toBe(409);

      // With wrong-namespace exclusion -> STILL 409 (no cross-namespace wildcard).
      const wrongNsExcl = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product check while disconnected",
        to: { name: "Design", namespace: "project" },
        excluded: [{ name: "Product", namespace: "other" }],
      });
      expect(wrongNsExcl.status).toBe(409);

      // With exact (name, namespace) exclusion -> 202 delivered ONLY to Design!
      const exactExcl = await s.call(R.assistantThreadMessages, "POST", {
        prompt: "@Product check while disconnected",
        to: { name: "Design", namespace: "project" },
        excluded: [{ name: "Product", namespace: "project" }],
      });
      expect(exactExcl.status, await exactExcl.clone().text()).toBe(202);
      const dDes = await waitFor(d2, "deliver");
      expect(dDes.to_ref).toBe("des-ref");
    });
  },
);
