import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  AI_ASSISTANT_WATCHES_FLAG,
  type ArtifactAgent,
  type CommentList,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_AGENT_NAME,
  HOSTED_AI_FLAG,
  HOSTED_AI_IDENTITY_ID,
  HOSTED_AI_IDENTITY_KIND,
  HOSTED_AI_IDENTITY_NAMESPACE,
  newId,
  R,
} from "@oa/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  executeHostedAiCommentReplyJob,
  runHostedAiAsk,
  runHostedAiDraft,
  setHostedAiTaskObserver,
} from "../src/ai/dispatch.js";
import {
  HOSTED_AI_PARTICIPANT_KEY_PREFIX,
  hostedAiParticipantKey,
} from "../src/ai/identity.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import {
  type HostedAiMeter,
  type HostedAiMeterReserveInput,
  type HostedAiMeterSettleInput,
  registerHostedAiMeter,
} from "../src/ai/meter-types.js";
import { watchEnabled } from "../src/ai/watch-access.js";
import { runWatch } from "../src/ai/watch-run.js";
import { enqueueWatchEvent, insertWatch } from "../src/ai/watch-store.js";
import { app } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { CHECK_KEY, PLAN_KEY } from "../src/billing/plan.js";
import type { Env } from "../src/env.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import {
  assistantFollowsThread,
  authorizePage,
  mintHostedAiJobCaller,
} from "../src/page-reads/index.js";
import { setParticipantRemoved } from "../src/runtime/comments-store.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import { saveMemory } from "../src/services/memory.js";
import { relinkAgent } from "../src/services/relink-agent.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

type AiCall = {
  model: string;
  input: Record<string, unknown>;
};

function makeMockAi(
  handler: (call: AiCall, index: number) => Record<string, unknown>,
) {
  const calls: AiCall[] = [];
  const AI = {
    async run(model: string, input: Record<string, unknown>) {
      const idx = calls.length;
      const rec: AiCall = { model, input };
      calls.push(rec);
      return handler(rec, idx);
    },
  };
  return { AI: AI as unknown as Env["AI"], calls };
}

function makeMeter() {
  const reservations: HostedAiMeterReserveInput[] = [];
  const settlements: HostedAiMeterSettleInput[] = [];
  const releases: string[] = [];
  const meter: HostedAiMeter = {
    async reserveTurn(input) {
      reservations.push(input);
      return {
        allowed: true,
        reservationId: `res_${reservations.length}_${input.userId}`,
        reservedMicroUsd: 1000,
      };
    },
    async settleTurn(input) {
      settlements.push(input);
    },
    async releaseTurn(input) {
      releases.push(input.reservationId);
    },
  };
  return { meter, reservations, settlements, releases };
}

function envWith(overrides: Partial<Env>): Env {
  return { ...(env as Env), ...overrides };
}

const pendingHostedAiTasks: Promise<unknown>[] = [];

async function flushHostedAiTasks(): Promise<void> {
  while (pendingHostedAiTasks.length > 0) {
    const batch = pendingHostedAiTasks.splice(0, pendingHostedAiTasks.length);
    await Promise.all(batch);
  }
}

async function listQueuedJobs(
  e: Env,
  artifactId: string,
  threadId: string,
): Promise<{ user_id: string; prompt: string }[]> {
  await flushHostedAiTasks();
  return runInDurableObject(
    runtimeStub(e, artifactId) as unknown as DurableObjectStub<ArtifactRuntime>,
    (_i, state) =>
      state.storage.sql
        .exec<{ user_id: string; prompt: string }>(
          "select user_id, prompt from hosted_ai_jobs where thread_id = ? order by created_at asc",
          threadId,
        )
        .toArray(),
  );
}

async function clearQueuedJobs(
  e: Env,
  artifactId: string,
  threadId: string,
): Promise<void> {
  await runInDurableObject(
    runtimeStub(e, artifactId) as unknown as DurableObjectStub<ArtifactRuntime>,
    (_i, state) => {
      state.storage.sql.exec(
        "delete from hosted_ai_jobs where thread_id = ?",
        threadId,
      );
    },
  );
}

describe("Per-user @Assistant auto-follow & restricted-member fail-closed (#5586)", () => {
  let alice: { cookie: string; userId: string };
  let bob: { cookie: string; userId: string };
  let charlie: { cookie: string; userId: string };
  let guest: { cookie: string; userId: string };
  let outside: { cookie: string; userId: string };
  let aliceSecretPageId: string;

  beforeAll(async () => {
    setHostedAiTaskObserver((task) => {
      pendingHostedAiTasks.push(task);
    });
    alice = await login("alice-5586@corp.example", "owner");
    bob = await login("bob-5586@corp.example", "member");
    charlie = await login("charlie-5586@corp.example", "member");
    guest = await login("guest-5586@corp.example", "guest");
    outside = await login("outsider-5586@external.other", "member");

    // Give Alice and Bob distinct display names so `Assistant · for <User>` attribution is unambiguous.
    await env.DB.batch([
      env.DB.prepare("update users set name = ? where id = ?").bind(
        "Alice Anderson",
        alice.userId,
      ),
      env.DB.prepare("update users set name = ? where id = ?").bind(
        "Bob Baker",
        bob.userId,
      ),
      // Seed an active hosted Team plan + fresh check timestamp so multi-member HOSTED=1 turns run with Team seats.
      env.DB.prepare(
        "insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value",
      ).bind(
        PLAN_KEY,
        JSON.stringify({
          tier: "team",
          status: "active",
          trialEndsAt: null,
          graceUntil: null,
          version: 1,
          asOf: Date.now(),
        }),
      ),
      env.DB.prepare(
        "insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value",
      ).bind(
        CHECK_KEY,
        JSON.stringify({
          checkedAt: Date.now(),
          failingSince: null,
          lastGoodAt: Date.now(),
        }),
      ),
    ]);

    const aliceUser = await getUser(env as Env, alice.userId);
    if (!aliceUser) throw new Error("Missing Alice user");
    const secret = await publish(
      env as Env,
      aliceUser,
      {
        title: "Alice Top Secret Budget",
        content: "# Secret\n\nALICE_PRIVATE_SECRET_TOKEN_5586",
        format: "markdown",
        visibility: "private",
      },
      null,
    );
    aliceSecretPageId = secret.id;

    // Seed Alice's private always-on memory rule to verify Bob's @Assistant never sees it.
    await saveMemory(
      envWith({ FLAG_OVERRIDES: "memory.enabled=true" }),
      aliceUser,
      {
        title: "Alice Private Preference",
        summary: "Alice private preference summary",
        body: "ALICE_SEALED_MEMORY_SECRET_5586",
        alwaysOn: true,
      },
      null,
    );
  });

  afterAll(() => {
    setHostedAiTaskObserver(null);
  });

  afterEach(async () => {
    await flushHostedAiTasks();
    registerHostedAiMeter(null);
    // Restore Charlie to unrestricted active member after each test.
    await env.DB.prepare(
      "update users set status = 'active', restricted_manual = 0, restricted_sync = 0 where id = ?",
    )
      .bind(charlie.userId)
      .run();
    await env.DB.prepare("delete from inbox_mutes where user_id in (?, ?, ?)")
      .bind(alice.userId, bob.userId, charlie.userId)
      .run();
  });

  async function createSharedPage(e: Env) {
    const aliceUser = await getUser(e, alice.userId);
    if (!aliceUser) throw new Error("Missing Alice user");
    const page = await publish(
      e,
      aliceUser,
      {
        title: `Shared 5586 ${newId()}`,
        content: "# Shared Doc\n\nTeam notes.",
        format: "markdown",
        visibility: "private",
      },
      null,
    );
    for (const [email, role] of [
      ["bob-5586@corp.example", "editor"],
      ["charlie-5586@corp.example", "editor"],
      ["outsider-5586@external.other", "editor"],
      ["guest-5586@corp.example", "commenter"],
    ] as const) {
      const share = await api(
        app as never,
        R.shares(page.id),
        alice.cookie,
        { method: "PUT", body: { email, role } },
        e,
      );
      expect(share.ok).toBe(true);
    }
    // Prevent ArtifactRuntime alarms from draining queued hosted_ai_jobs before assertions read them (#5586).
    await runInDurableObject(
      runtimeStub(e, page.id) as unknown as DurableObjectStub<ArtifactRuntime>,
      async (instance, state) => {
        await state.storage.deleteAlarm();
        (
          instance as unknown as { armAt: (at: number) => Promise<void> }
        ).armAt = async () => {};
      },
    );
    return page.id;
  }

  it.each(["1", undefined] as const)(
    "enforces per-user autofollow_summoner_persists, ACL/credit/memory isolation, and independent remove/mute (HOSTED=%s)",
    async (mode) => {
      const m = makeMeter();
      registerHostedAiMeter(m.meter);
      const mock = makeMockAi((call) => {
        const serialized = JSON.stringify(call.input);
        return {
          choices: [
            {
              message: {
                content: serialized.includes("bob-5586")
                  ? "Reply for Bob."
                  : "Reply for Alice.",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 15 },
        };
      });
      const testEnv = envWith({
        HOSTED: mode,
        FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true,memory.enabled=true`,
        AI: mock.AI,
      });

      const pageId = await createSharedPage(testEnv);

      // 1. Alice mentions @Assistant -> activates (threadId, alice.userId).
      const start = await api(
        app as never,
        R.comments(pageId),
        alice.cookie,
        {
          method: "POST",
          body: {
            anchor: { kind: "note" },
            body: "@Assistant help draft this section",
          },
        },
        testEnv,
      );
      expect(start.status).toBe(201);
      const created = (await start.json()) as {
        id: string;
        comments: { id: string }[];
      };
      const threadId = created.id;
      const queuedStart = await listQueuedJobs(testEnv, pageId, threadId);
      expect(queuedStart).toEqual([
        { user_id: alice.userId, prompt: "@Assistant help draft this section" },
      ]);
      await clearQueuedJobs(testEnv, pageId, threadId);

      // Run Alice's turn so @Assistant posts its attributed reply.
      const aliceRan = await executeHostedAiCommentReplyJob({
        env: testEnv,
        artifactId: pageId,
        threadId,
        commentId: created.comments[0]?.id,
        userId: alice.userId,
        prompt: "@Assistant help draft this section",
        meter: m.meter,
      });
      expect(aliceRan).toBe(true);
      if (mode === "1") {
        expect(m.reservations.map((r) => r.userId)).toEqual([alice.userId]);
        expect(m.settlements).toHaveLength(1);
      }

      const fetchThread = async (cookie: string) => {
        const res = await api(
          app as never,
          R.comments(pageId),
          cookie,
          {},
          testEnv,
        );
        expect(res.status).toBe(200);
        return ((await res.json()) as CommentList).threads.find(
          (t) => t.id === threadId,
        );
      };

      // Alice sees her own canonical @Assistant participant; Bob does NOT see Alice's participation.
      const aliceView1 = await fetchThread(alice.cookie);
      expect(aliceView1?.agents).toHaveLength(1);
      expect(aliceView1?.agents?.[0]).toMatchObject({
        key: HOSTED_AI_AGENT_KEY,
        name: HOSTED_AI_AGENT_NAME,
        hosted: true,
        canRemove: true,
        canMute: true,
      });
      const bobView1 = await fetchThread(bob.cookie);
      expect(bobView1?.agents ?? []).toEqual([]);
      // Bob still sees Alice's @Assistant reply attributed to Alice.
      expect(bobView1?.comments[1]?.author).toMatchObject({
        kind: "agent",
        name: HOSTED_AI_AGENT_NAME,
        hosted: true,
      });

      // 2. Alice's unmentioned follow-up wakes Alice's @Assistant.
      const aliceFollow1 = await api(
        app as never,
        R.commentReplies(pageId, threadId),
        alice.cookie,
        { method: "POST", body: { body: "Can you tighten the intro too?" } },
        testEnv,
      );
      expect(aliceFollow1.status).toBe(201);
      expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([
        { user_id: alice.userId, prompt: "Can you tighten the intro too?" },
      ]);
      await clearQueuedJobs(testEnv, pageId, threadId);

      // 3. Bob replies WITHOUT mentioning @Assistant -> 0 turns fired, 0 credits debited!
      const reservationsBeforeBobPlain = m.reservations.length;
      const aiCallsBeforeBobPlain = mock.calls.length;
      const bobPlain = await api(
        app as never,
        R.commentReplies(pageId, threadId),
        bob.cookie,
        { method: "POST", body: { body: "Looks good to me Alice!" } },
        testEnv,
      );
      expect(bobPlain.status).toBe(201);
      expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([]);
      expect(m.reservations).toHaveLength(reservationsBeforeBobPlain);
      expect(mock.calls).toHaveLength(aiCallsBeforeBobPlain);

      // Even if Bob passes notify: [{ key: "hosted:assistant" }] without mentioning @Assistant, 0 turns fire.
      const bobNotifyProbe = await api(
        app as never,
        R.commentReplies(pageId, threadId),
        bob.cookie,
        {
          method: "POST",
          body: {
            body: "No mention here either",
            notify: [{ key: HOSTED_AI_AGENT_KEY }],
          },
        },
        testEnv,
      );
      expect(bobNotifyProbe.status).toBe(201);
      expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([]);

      // 4. Alice replies again WITHOUT mentioning @Assistant AFTER Bob's replies -> STILL wakes Alice (autofollow_summoner_persists)!
      const aliceFollow2 = await api(
        app as never,
        R.commentReplies(pageId, threadId),
        alice.cookie,
        { method: "POST", body: { body: "Thanks Bob, also add metrics." } },
        testEnv,
      );
      expect(aliceFollow2.status).toBe(201);
      expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([
        { user_id: alice.userId, prompt: "Thanks Bob, also add metrics." },
      ]);
      await clearQueuedJobs(testEnv, pageId, threadId);

      // 5. Bob cannot remove or mute Alice's @Assistant before summoning his own (404, no leak/mutation).
      const bobDelBefore = await api(
        app as never,
        R.commentThreadAgent(pageId, threadId, HOSTED_AI_AGENT_KEY),
        bob.cookie,
        { method: "DELETE" },
        testEnv,
      );
      expect(bobDelBefore.status).toBe(404);
      const bobMuteBefore = await api(
        app as never,
        R.meInboxMutes,
        bob.cookie,
        {
          method: "POST",
          body: {
            kind: "agent",
            artifactId: pageId,
            threadId,
            agentKey: HOSTED_AI_AGENT_KEY,
          },
        },
        testEnv,
      );
      expect(bobMuteBefore.status).toBe(404);
      // Alice's row is still active.
      expect(
        (await fetchThread(alice.cookie))?.agents?.[0]?.removed,
      ).toBeUndefined();

      // 6. Bob explicitly mentions @Assistant -> runs strictly as Bob (Bob's ACLs, credits, Memory) & activates Bob's follow-up.
      const bobMention = await api(
        app as never,
        R.commentReplies(pageId, threadId),
        bob.cookie,
        {
          method: "POST",
          body: {
            body: `@Assistant summarize risks and check page ${aliceSecretPageId}`,
          },
        },
        testEnv,
      );
      expect(bobMention.status).toBe(201);
      const bobMentionComment = (await bobMention.json()) as { id: string };
      expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([
        {
          user_id: bob.userId,
          prompt: `@Assistant summarize risks and check page ${aliceSecretPageId}`,
        },
      ]);
      await clearQueuedJobs(testEnv, pageId, threadId);

      const bobCallIndex = mock.calls.length;
      const bobRan = await executeHostedAiCommentReplyJob({
        env: testEnv,
        artifactId: pageId,
        threadId,
        commentId: bobMentionComment.id,
        userId: bob.userId,
        prompt: `@Assistant summarize risks and check page ${aliceSecretPageId}`,
        meter: m.meter,
      });
      expect(bobRan).toBe(true);
      // Bob's turn never receives Alice's private always-on memory or Alice's secret artifact.
      const bobModelPayload = JSON.stringify(mock.calls[bobCallIndex]?.input);
      expect(bobModelPayload).not.toContain("ALICE_SEALED_MEMORY_SECRET_5586");
      expect(bobModelPayload).not.toContain("ALICE_PRIVATE_SECRET_TOKEN_5586");
      if (mode === "1") {
        expect(m.reservations.at(-1)?.userId).toBe(bob.userId);
      }

      // Bob's reply is attributed to Assistant for Bob, and Bob now sees his own single @Assistant participant.
      const bobView2 = await fetchThread(bob.cookie);
      expect(bobView2?.agents).toHaveLength(1);
      expect(bobView2?.agents?.[0]).toMatchObject({
        key: HOSTED_AI_AGENT_KEY,
        name: HOSTED_AI_AGENT_NAME,
        hosted: true,
        canRemove: true,
        canMute: true,
      });
      const bobAssistantComment = bobView2?.comments.at(-1);
      expect(bobAssistantComment?.author).toMatchObject({
        kind: "agent",
        name: HOSTED_AI_AGENT_NAME,
        hosted: true,
      });
      // Attribution "for" Bob (never Alice).
      expect(bobAssistantComment?.author.for).toBe("Bob Baker");
      expect(aliceView1?.agents?.[0]?.for).toBe("Alice Anderson");
      expect(bobView2?.agents?.[0]?.for).toBe("Bob Baker");

      // Bob's own unmentioned follow-up now wakes ONLY Bob's @Assistant.
      const bobFollow = await api(
        app as never,
        R.commentReplies(pageId, threadId),
        bob.cookie,
        { method: "POST", body: { body: "Expand point two please" } },
        testEnv,
      );
      expect(bobFollow.status).toBe(201);
      expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([
        { user_id: bob.userId, prompt: "Expand point two please" },
      ]);
      await clearQueuedJobs(testEnv, pageId, threadId);

      // 7. Alice (even as artifact owner!) removing @Assistant stops ONLY Alice, NOT Bob.
      const aliceRemove = await api(
        app as never,
        R.commentThreadAgent(pageId, threadId, HOSTED_AI_AGENT_KEY),
        alice.cookie,
        { method: "DELETE" },
        testEnv,
      );
      expect(aliceRemove.status).toBe(204);

      // Internal storage key targeting Bob is rejected with 404 even for artifact owner Alice.
      const aliceTargetBobInternal = await api(
        app as never,
        R.commentThreadAgent(
          pageId,
          threadId,
          hostedAiParticipantKey(bob.userId),
        ),
        alice.cookie,
        { method: "DELETE" },
        testEnv,
      );
      expect(aliceTargetBobInternal.status).toBe(404);

      expect((await fetchThread(alice.cookie))?.agents?.[0]?.removed).toBe(
        true,
      );
      expect(
        (await fetchThread(bob.cookie))?.agents?.[0]?.removed,
      ).toBeUndefined();

      // Alice plain reply -> 0 turns fired.
      const aliceAfterRemove = await api(
        app as never,
        R.commentReplies(pageId, threadId),
        alice.cookie,
        { method: "POST", body: { body: "Alice plain after remove" } },
        testEnv,
      );
      expect(aliceAfterRemove.status).toBe(201);
      expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([]);

      // Bob plain reply -> STILL wakes Bob's @Assistant!
      const bobAfterAliceRemove = await api(
        app as never,
        R.commentReplies(pageId, threadId),
        bob.cookie,
        { method: "POST", body: { body: "Bob plain still wakes" } },
        testEnv,
      );
      expect(bobAfterAliceRemove.status).toBe(201);
      expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([
        { user_id: bob.userId, prompt: "Bob plain still wakes" },
      ]);
      await clearQueuedJobs(testEnv, pageId, threadId);

      // 8. Bob muting @Assistant stops ONLY Bob; Alice re-enabling via PUT wakes ONLY Alice.
      const bobMute = await api(
        app as never,
        R.meInboxMutes,
        bob.cookie,
        {
          method: "POST",
          body: {
            kind: "agent",
            artifactId: pageId,
            threadId,
            agentKey: HOSTED_AI_AGENT_KEY,
          },
        },
        testEnv,
      );
      expect(bobMute.ok).toBe(true);
      const aliceRestore = await api(
        app as never,
        R.commentThreadAgent(pageId, threadId, HOSTED_AI_AGENT_KEY),
        alice.cookie,
        { method: "PUT" },
        testEnv,
      );
      expect(aliceRestore.status).toBe(204);

      const bobAfterMute = await api(
        app as never,
        R.commentReplies(pageId, threadId),
        bob.cookie,
        { method: "POST", body: { body: "Bob plain while muted" } },
        testEnv,
      );
      expect(bobAfterMute.status).toBe(201);
      expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([]);

      const aliceAfterRestore = await api(
        app as never,
        R.commentReplies(pageId, threadId),
        alice.cookie,
        { method: "POST", body: { body: "Alice plain after restore" } },
        testEnv,
      );
      expect(aliceAfterRestore.status).toBe(201);
      expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([
        { user_id: alice.userId, prompt: "Alice plain after restore" },
      ]);
      await clearQueuedJobs(testEnv, pageId, threadId);
    },
  );

  it("stays backward-compatible with pre-#5586 legacy canonical hosted:assistant rows", async () => {
    const testEnv = envWith({
      HOSTED: "1",
      FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true`,
    });
    const pageId = await createSharedPage(testEnv);
    const start = await api(
      app as never,
      R.comments(pageId),
      alice.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Legacy seed",
          notifyPageAgent: false,
        },
      },
      testEnv,
    );
    expect(start.status).toBe(201);
    const { id: threadId } = (await start.json()) as { id: string };

    // Seed pre-#5586 canonical row (key = "hosted:assistant", owner = alice.userId).
    await runInDurableObject(
      runtimeStub(
        testEnv,
        pageId,
      ) as unknown as DurableObjectStub<ArtifactRuntime>,
      (_i, state) => {
        state.storage.sql.exec(
          `insert into comment_participants (thread_id, key, name, owner, namespace, page, removed, identity, joined_at)
           values (?, ?, ?, ?, ?, 0, 0, ?, ?)`,
          threadId,
          HOSTED_AI_AGENT_KEY,
          HOSTED_AI_AGENT_NAME,
          alice.userId,
          HOSTED_AI_IDENTITY_NAMESPACE,
          JSON.stringify({
            identityId: HOSTED_AI_IDENTITY_ID,
            kind: HOSTED_AI_IDENTITY_KIND,
          }),
          new Date().toISOString(),
        );
      },
    );

    // Bob's plain reply MUST NOT wake @Assistant on a legacy Alice-owned row.
    const bobPlain = await api(
      app as never,
      R.commentReplies(pageId, threadId),
      bob.cookie,
      { method: "POST", body: { body: "Bob plain on legacy thread" } },
      testEnv,
    );
    expect(bobPlain.status).toBe(201);
    expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([]);

    // Alice's plain reply STILL wakes Alice's @Assistant.
    const alicePlain = await api(
      app as never,
      R.commentReplies(pageId, threadId),
      alice.cookie,
      { method: "POST", body: { body: "Alice plain on legacy thread" } },
      testEnv,
    );
    expect(alicePlain.status).toBe(201);
    expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([
      { user_id: alice.userId, prompt: "Alice plain on legacy thread" },
    ]);
    await clearQueuedJobs(testEnv, pageId, threadId);

    // Bob explicitly mentions @Assistant -> inserts Bob's scoped row without clobbering Alice's legacy row.
    const bobExplicit = await api(
      app as never,
      R.commentReplies(pageId, threadId),
      bob.cookie,
      {
        method: "POST",
        body: {
          body: "@Assistant join Bob on legacy thread",
          mentions: [{ key: HOSTED_AI_AGENT_KEY }],
        },
      },
      testEnv,
    );
    expect(bobExplicit.status).toBe(201);
    expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([
      { user_id: bob.userId, prompt: "@Assistant join Bob on legacy thread" },
    ]);
    await clearQueuedJobs(testEnv, pageId, threadId);

    // Alice removes @Assistant -> marks Alice's legacy row removed=1 while Bob's scoped row stays active.
    const aliceDel = await api(
      app as never,
      R.commentThreadAgent(pageId, threadId, HOSTED_AI_AGENT_KEY),
      alice.cookie,
      { method: "DELETE" },
      testEnv,
    );
    expect(aliceDel.status).toBe(204);

    const bobPlain2 = await api(
      app as never,
      R.commentReplies(pageId, threadId),
      bob.cookie,
      {
        method: "POST",
        body: { body: "Bob plain after Alice removed legacy" },
      },
      testEnv,
    );
    expect(bobPlain2.status).toBe(201);
    expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([
      {
        user_id: bob.userId,
        prompt: "Bob plain after Alice removed legacy",
      },
    ]);
    await clearQueuedJobs(testEnv, pageId, threadId);
  });

  it.each(["1", undefined] as const)(
    "blocks restricted members (manual & sync), Guests, and outside users across all @Assistant entry points (HOSTED=%s)",
    async (mode) => {
      const m = makeMeter();
      registerHostedAiMeter(m.meter);
      const mock = makeMockAi(() => ({
        choices: [
          { message: { content: "Should never run." }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 10 },
      }));
      const testEnv = envWith({
        HOSTED: mode,
        AUTH_DOMAINS: "corp.example",
        FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true,${AI_ASSISTANT_WATCHES_FLAG}=true`,
        AI: mock.AI,
      });

      const pageId = await createSharedPage(testEnv);

      // Charlie summons @Assistant while unrestricted, then gets restricted (manual & sync).
      const charlieStart = await api(
        app as never,
        R.comments(pageId),
        charlie.cookie,
        {
          method: "POST",
          body: {
            anchor: { kind: "note" },
            body: "@Assistant initial task for Charlie",
          },
        },
        testEnv,
      );
      expect(charlieStart.status).toBe(201);
      const { id: threadId } = (await charlieStart.json()) as { id: string };
      await clearQueuedJobs(testEnv, pageId, threadId);

      // Seed a watch for Charlie (in hosted mode) BEFORE restricting Charlie so we verify runWatch fails closed.
      let watchId: string | null = null;
      if (mode === "1") {
        const w = await insertWatch(
          testEnv.DB,
          charlie.userId,
          {
            operation: newId(),
            destination: pageId,
            thread: threadId,
            request: newId(),
            source: pageId,
            event: "comment",
            hours: 1,
            credits: 1,
          },
          Date.now(),
        );
        watchId = w.id;
        await enqueueWatchEvent(
          testEnv.DB,
          watchId,
          `ev_${newId()}`,
          Date.now(),
          Date.now(),
        );
      }

      // Check both manual restriction and directory-sync restriction on Charlie.
      for (const restrictionCol of [
        "restricted_manual",
        "restricted_sync",
      ] as const) {
        await testEnv.DB.prepare(
          `update users set restricted_manual = 0, restricted_sync = 0, ${restrictionCol} = 1 where id = ?`,
        )
          .bind(charlie.userId)
          .run();

        const restrictedMember = await getUser(testEnv, charlie.userId);
        if (!restrictedMember) throw new Error("Missing Charlie");
        const restrictedCaller = mintRequestCaller(callerOf(restrictedMember));

        // 1. mintHostedAiJobCaller & executeHostedAiCommentReplyJob fail closed.
        expect(await mintHostedAiJobCaller(testEnv, charlie.userId)).toBeNull();
        expect(
          await executeHostedAiCommentReplyJob({
            env: testEnv,
            artifactId: pageId,
            threadId,
            userId: charlie.userId,
            prompt: "Should not run",
            meter: m.meter,
          }),
        ).toBe(false);

        // 2. assistantFollowsThread fails closed even with an active pre-restriction participant row.
        const aliceMember = await getUser(testEnv, alice.userId);
        if (!aliceMember) throw new Error("Missing Alice");
        const aliceProof = await authorizePage(
          testEnv,
          mintRequestCaller(callerOf(aliceMember)),
          pageId,
          "comments.write",
        );
        expect(
          await assistantFollowsThread(
            testEnv,
            aliceProof,
            threadId,
            charlie.userId,
          ),
        ).toBe(false);

        // 3. GET /agents excludes hosted:assistant for restricted member.
        const agentsRes = await api(
          app as never,
          `/api/v1/artifacts/${pageId}/agents`,
          charlie.cookie,
          {},
          testEnv,
        );
        if (agentsRes.status === 200) {
          const list = (await agentsRes.json()) as ArtifactAgent[];
          expect(list.some((a) => a.key === HOSTED_AI_AGENT_KEY)).toBe(false);
        }

        // 4. HTTP /ai/ask, /ai/draft, and comment reply fail closed.
        const askRes = await api(
          app as never,
          `/api/v1/artifacts/${pageId}/ai/ask`,
          charlie.cookie,
          { method: "POST", body: { prompt: "Restricted ask" } },
          testEnv,
        );
        expect([403, 404]).toContain(askRes.status);
        const draftRes = await api(
          app as never,
          R.aiDraft,
          charlie.cookie,
          { method: "POST", body: { prompt: "Restricted draft" } },
          testEnv,
        );
        expect(draftRes.status).toBe(403);
        const replyRes = await api(
          app as never,
          R.commentReplies(pageId, threadId),
          charlie.cookie,
          { method: "POST", body: { body: "@Assistant restricted reply" } },
          testEnv,
        );
        expect([403, 404]).toContain(replyRes.status);

        // 5. Direct service entry points (runHostedAiAsk, runHostedAiDraft, runHostedAiTurn, relinkAgent, watchEnabled) all fail closed.
        await expect(
          runHostedAiAsk({
            env: testEnv,
            user: restrictedMember,
            caller: restrictedCaller,
            proof: aliceProof,
            input: { prompt: "Direct restricted ask" },
            meter: m.meter,
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
        await expect(
          runHostedAiDraft({
            env: testEnv,
            user: restrictedMember,
            caller: restrictedCaller,
            input: { prompt: "Direct restricted draft" },
            meter: m.meter,
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
        await expect(
          runHostedAiTurn({
            env: testEnv,
            user: restrictedMember,
            caller: restrictedCaller,
            prompt: "Direct restricted turn",
            entryPoint: "comment_mention",
            meter: m.meter,
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
        await expect(
          relinkAgent(testEnv, restrictedMember, pageId, {
            agentKey: HOSTED_AI_AGENT_KEY,
          }),
        ).rejects.toMatchObject({ code: "bad_request" });
        expect(await watchEnabled(testEnv, restrictedCaller)).toBe(false);
        if (watchId) {
          await runWatch(testEnv, watchId);
        }
      }

      // 6. Guest (with commenter share!) & Outside user (with editor share!) fail closed across mention, follow-up, /ai/ask, /ai/draft, watches, relink.
      for (const actor of [
        { label: "guest", ...guest },
        { label: "outside", ...outside },
      ] as const) {
        const member = await getUser(testEnv, actor.userId);
        if (!member) throw new Error(`Missing ${actor.label}`);
        const reqCaller = mintRequestCaller(callerOf(member));
        const proof = await authorizePage(
          testEnv,
          reqCaller,
          pageId,
          "comments.write",
        );

        // Seed a stale hosted row for actor to confirm follow-up still fails closed.
        await runInDurableObject(
          runtimeStub(
            testEnv,
            pageId,
          ) as unknown as DurableObjectStub<ArtifactRuntime>,
          (_i, state) => {
            state.storage.sql.exec(
              `insert or replace into comment_participants (thread_id, key, name, owner, namespace, page, removed, identity, joined_at)
               values (?, ?, ?, ?, ?, 0, 0, ?, ?)`,
              threadId,
              hostedAiParticipantKey(actor.userId),
              HOSTED_AI_AGENT_NAME,
              actor.userId,
              HOSTED_AI_IDENTITY_NAMESPACE,
              JSON.stringify({
                identityId: HOSTED_AI_IDENTITY_ID,
                kind: HOSTED_AI_IDENTITY_KIND,
              }),
              new Date().toISOString(),
            );
          },
        );
        expect(
          await assistantFollowsThread(testEnv, proof, threadId, actor.userId),
        ).toBe(false);

        // Plain body "@Assistant" comment posts without waking @Assistant or spending credits.
        const bodyMention = await api(
          app as never,
          R.commentReplies(pageId, threadId),
          actor.cookie,
          { method: "POST", body: { body: `@Assistant from ${actor.label}` } },
          testEnv,
        );
        expect(bodyMention.status).toBe(201);
        expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([]);

        // Explicit mentions: [{ key: "hosted:assistant" }] is rejected (400 or 403).
        const explicitMention = await api(
          app as never,
          R.commentReplies(pageId, threadId),
          actor.cookie,
          {
            method: "POST",
            body: {
              body: `@Assistant explicit from ${actor.label}`,
              mentions: [{ key: HOSTED_AI_AGENT_KEY }],
            },
          },
          testEnv,
        );
        expect([400, 403]).toContain(explicitMention.status);
        expect(await listQueuedJobs(testEnv, pageId, threadId)).toEqual([]);

        // /ai/ask and /ai/draft fail closed with 403.
        const askRes = await api(
          app as never,
          `/api/v1/artifacts/${pageId}/ai/ask`,
          actor.cookie,
          { method: "POST", body: { prompt: `${actor.label} ask` } },
          testEnv,
        );
        expect([403, 404]).toContain(askRes.status);
        const draftRes = await api(
          app as never,
          R.aiDraft,
          actor.cookie,
          { method: "POST", body: { prompt: `${actor.label} draft` } },
          testEnv,
        );
        expect(draftRes.status).toBe(403);

        // Watches fail closed for both guest and outside user.
        expect(await watchEnabled(testEnv, reqCaller)).toBe(false);
        const watchRes = await api(
          app as never,
          R.aiWatches,
          actor.cookie,
          {},
          testEnv,
        );
        expect([403, 404]).toContain(watchRes.status);

        // Direct runHostedAiTurn & mintHostedAiJobCaller fail closed.
        expect(await mintHostedAiJobCaller(testEnv, actor.userId)).toBeNull();
        await expect(
          runHostedAiTurn({
            env: testEnv,
            user: member,
            caller: reqCaller,
            prompt: `${actor.label} direct turn`,
            entryPoint: "comment_mention",
            meter: m.meter,
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
      }

      // Zero Workers AI calls and zero credit reservations/settlements across every blocked attempt!
      expect(mock.calls).toHaveLength(0);
      expect(m.reservations).toHaveLength(0);
      expect(m.settlements).toHaveLength(0);
    },
  );

  it("scopes setParticipantRemoved defense-in-depth when called directly with a per-user hosted key (#5586)", async () => {
    const testEnv = envWith({
      HOSTED: "1",
      FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true`,
    });
    const pageId = await createSharedPage(testEnv);
    const start = await api(
      app as never,
      R.comments(pageId),
      alice.cookie,
      {
        method: "POST",
        body: { anchor: { kind: "note" }, body: "@Assistant scope test" },
      },
      testEnv,
    );
    expect(start.status).toBe(201);
    const { id: threadId } = (await start.json()) as { id: string };
    await clearQueuedJobs(testEnv, pageId, threadId);

    const bobJoin = await api(
      app as never,
      R.commentReplies(pageId, threadId),
      bob.cookie,
      { method: "POST", body: { body: "@Assistant bob scope test" } },
      testEnv,
    );
    expect(bobJoin.status).toBe(201);
    await clearQueuedJobs(testEnv, pageId, threadId);

    await runInDurableObject(
      runtimeStub(
        testEnv,
        pageId,
      ) as unknown as DurableObjectStub<ArtifactRuntime>,
      (_i, state) => {
        const sql = state.storage.sql;
        // Empty owner suffix or mismatched owner fails closed.
        expect(
          setParticipantRemoved(
            sql,
            threadId,
            HOSTED_AI_PARTICIPANT_KEY_PREFIX,
            true,
          ),
        ).toBe(false);
        expect(
          setParticipantRemoved(
            sql,
            threadId,
            hostedAiParticipantKey(alice.userId),
            true,
            bob.userId,
          ),
        ).toBe(false);

        // Omitting owner with a scoped key mutates ONLY the key's owner (Alice), never Bob.
        expect(
          setParticipantRemoved(
            sql,
            threadId,
            hostedAiParticipantKey(alice.userId),
            true,
          ),
        ).toBe(true);

        const rows = sql
          .exec<{ key: string; owner: string; removed: number }>(
            "select key, owner, removed from comment_participants where thread_id = ? order by key",
            threadId,
          )
          .toArray();
        expect(rows).toEqual(
          [
            {
              key: hostedAiParticipantKey(alice.userId),
              owner: alice.userId,
              removed: 1,
            },
            {
              key: hostedAiParticipantKey(bob.userId),
              owner: bob.userId,
              removed: 0,
            },
          ].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
        );
      },
    );
  });
});
