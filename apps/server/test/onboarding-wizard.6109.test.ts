import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { publicFromPkcs8, verifyRequest } from "@oa/auth-core";
import {
  AI_ASK_RESUME_FLAG,
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  HOSTED_AI_FLAG,
  type Member,
  MICRO_USD_PER_AI_CREDIT,
  newId,
  ONBOARDING_WIZARD_V1_FLAG,
  OnboardingSchema,
  OnboardingStarterResponseSchema,
  OnboardingWizardStateSchema,
  R,
} from "@oa/shared";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import {
  authorizePage,
  pauseHostedAi,
  publishOrdinary,
} from "../src/page-reads/index.js";
import { addThread } from "../src/services/comments.js";
import {
  createOnboardingStarter,
  patchOnboardingWizard,
  STARTER_ASK_MICRO_USD_BUDGET,
  starterClaimKey,
} from "../src/services/onboarding-wizard.js";
import { getUser } from "../src/services/users.js";
import { direct, TEST_BROKER_KEY } from "./auth-helpers.js";
import { api, deferred, fetchAndWait, login } from "./helpers.js";

const app = createApp();
const tag = () => newId().slice(0, 6).toLowerCase();

const wizardOffEnv = (over: Record<string, unknown> = {}) =>
  ({
    ...(env as object),
    FLAG_OVERRIDES: `${ONBOARDING_WIZARD_V1_FLAG}=false`,
    ...over,
  }) as Env;

const wizardOnEnv = (over: Record<string, unknown> = {}) =>
  ({
    ...(env as object),
    FLAG_OVERRIDES: `${ONBOARDING_WIZARD_V1_FLAG}=true,${HOSTED_AI_FLAG}=true,${AI_ASSISTANT_PERSONALIZATION_FLAG}=true`,
    ...over,
  }) as Env;

describe("5-Screen Onboarding Wizard backend (#6109 Slice 1)", () => {
  it("fails closed with 404 (and zero DB side effects) when onboarding.wizard_v1 is OFF", async () => {
    resetFlagsMemoryCache();
    const o = await login(`wiz-off-${tag()}@example.com`, "owner");
    const offEnv = wizardOffEnv();

    // Legacy GET /api/v1/onboarding still succeeds and omits `wizard`.
    const legacyRes = await api(app, R.onboarding, o.cookie, {}, offEnv);
    expect(legacyRes.status).toBe(200);
    const legacy = OnboardingSchema.parse(await legacyRes.json());
    expect(legacy.wizard).toBeUndefined();

    // All new wizard endpoints return 404 fail-closed.
    const getWiz = await api(app, R.onboardingWizard, o.cookie, {}, offEnv);
    expect(getWiz.status).toBe(404);

    const patchRes = await api(
      app,
      R.onboarding,
      o.cookie,
      {
        method: "PATCH",
        body: {
          orgName: "Should Not Save",
          displayName: "Nope",
          useCase: "team_docs",
          role: "engineering",
          companySize: "11_50",
          currentStep: 2,
        },
      },
      offEnv,
    );
    expect(patchRes.status).toBe(404);

    const starterRes = await api(
      app,
      R.onboardingStarter,
      o.cookie,
      { method: "POST", body: { templateId: "adr" } },
      offEnv,
    );
    expect(starterRes.status).toBe(404);

    // Zero DB writes happened.
    const row = await env.DB.prepare(
      "select user_id from user_onboarding where user_id = ?1",
    )
      .bind(o.userId)
      .first();
    expect(row).toBeNull();
  });

  it("runs the full owner 5-screen flow and triggers a live personalized Assistant reply when the starter Ask is answered", async () => {
    resetFlagsMemoryCache();
    const o = await login(`wiz-owner-${tag()}@example.com`, "owner");
    const onEnv = wizardOnEnv();

    // Initial GET /api/v1/onboarding/wizard AND GET /api/v1/onboarding (with wizard attached).
    const initRes = await api(app, R.onboardingWizard, o.cookie, {}, onEnv);
    expect(initRes.status).toBe(200);
    const init = OnboardingWizardStateSchema.parse(await initRes.json());
    expect(init.status).toBe("not_started");
    expect(init.shouldShow).toBe(true);
    expect(init.isOwner).toBe(true);
    expect(init.currentStep).toBe(1);
    expect(init.completedSteps).toEqual([]);
    expect(init.allStarters).toHaveLength(28);
    expect(init.recommendedStarters).toHaveLength(4);
    expect(init.finishSetup).toEqual([
      { id: "personalize_assistant", done: false },
      { id: "connect_ai_apps", done: false },
      { id: "import_memory", done: false },
      { id: "publish_starter", done: false },
    ]);

    const combinedRes = await api(app, R.onboarding, o.cookie, {}, onEnv);
    expect(combinedRes.status).toBe(200);
    const combined = OnboardingSchema.parse(await combinedRes.json());
    expect(combined.wizard?.status).toBe("not_started");

    // Screen 1: Owner saves orgName + displayName atomically.
    const s1Res = await api(
      app,
      R.onboarding,
      o.cookie,
      {
        method: "PATCH",
        body: {
          orgName: "Acme Studio",
          displayName: "Leo Urbina",
          currentStep: 2,
          completedSteps: [1],
        },
      },
      onEnv,
    );
    expect(s1Res.status).toBe(200);
    const s1 = OnboardingWizardStateSchema.parse(await s1Res.json());
    expect(s1.status).toBe("in_progress");
    expect(s1.orgName).toBe("Acme Studio");
    expect(s1.displayName).toBe("Leo Urbina");
    expect(s1.currentStep).toBe(2);
    expect(s1.completedSteps).toEqual([1]);

    // Verify instance.name and users.display_name actually persisted.
    const settingsRes = await api(app, R.settings, o.cookie, {}, onEnv);
    expect(((await settingsRes.json()) as { name: string }).name).toBe(
      "Acme Studio",
    );
    const meRes = await api(app, R.me, o.cookie, {}, onEnv);
    expect(((await meRes.json()) as { displayName: string }).displayName).toBe(
      "Leo Urbina",
    );

    // Screen 2: Background chips (useCase + role + companySize) tailor handle suggestions & starters.
    const s2Res = await api(
      app,
      R.onboarding,
      o.cookie,
      {
        method: "PATCH",
        body: {
          useCase: "team_docs",
          role: "engineering",
          companySize: "11_50",
          currentStep: 3,
          completedSteps: [1, 2],
        },
      },
      onEnv,
    );
    expect(s2Res.status).toBe(200);
    const s2 = OnboardingWizardStateSchema.parse(await s2Res.json());
    expect(s2.useCase).toBe("team_docs");
    expect(s2.role).toBe("engineering");
    expect(s2.companySize).toBe("11_50");
    expect(s2.handleSuggestions).toEqual([
      "Jarvis",
      "Atlas",
      "Bolt",
      "Kernel",
      "Forge",
    ]);
    expect(s2.recommendedStarters.map((t) => t.id)).toEqual([
      "adr",
      "postmortem",
      "tech-brief",
      "rfc",
    ]);

    // Screen 3: Personalize Assistant via #6108 (#6111) so starter Ask uses @Jarvis + fox mark.
    const customHandle = `Jarvis_${tag()}`;
    const idRes = await api(
      app,
      R.assistantIdentity,
      o.cookie,
      {
        method: "PATCH",
        body: {
          handle: customHandle,
          avatar: { kind: "animal", animal: "fox", color: 2 },
        },
      },
      onEnv,
    );
    expect(idRes.status).toBe(200);

    // Screen 4: Background memory opt-in.
    const s4Res = await api(
      app,
      R.onboarding,
      o.cookie,
      {
        method: "PATCH",
        body: {
          bgMemoryOptIn: true,
          currentStep: 5,
          completedSteps: [1, 2, 3, 4],
        },
      },
      onEnv,
    );
    expect(s4Res.status).toBe(200);
    const s4 = OnboardingWizardStateSchema.parse(await s4Res.json());
    expect(s4.bgMemoryOptIn).toBe(true);
    expect(s4.finishSetup).toEqual([
      { id: "personalize_assistant", done: true },
      { id: "connect_ai_apps", done: false },
      { id: "import_memory", done: true },
      { id: "publish_starter", done: false },
    ]);

    // Screen 5: Publish starter artifact with live Ask authored by personalized @Jarvis.
    const starterRes = await api(
      app,
      R.onboardingStarter,
      o.cookie,
      { method: "POST", body: { templateId: "adr" } },
      onEnv,
    );
    expect(starterRes.status).toBe(201);
    const starter = OnboardingStarterResponseSchema.parse(
      await starterRes.json(),
    );
    expect(starter.created).toBe(true);
    expect(starter.url).toBe(`/a/${starter.artifactId}`);
    expect(starter.threadId).toBeTruthy();
    expect(starter.commentId).toBeTruthy();
    expect(starter.onboarding.status).toBe("completed");
    expect(starter.onboarding.shouldShow).toBe(false);
    expect(starter.onboarding.starterArtifactId).toBe(starter.artifactId);
    expect(starter.onboarding.completedAt).toBeTruthy();
    expect(starter.onboarding.finishSetup).toContainEqual({
      id: "publish_starter",
      done: true,
    });

    // Artifact is private (`Only me`) in the user's Library.
    const artRes = await api(
      app,
      R.artifact(starter.artifactId),
      o.cookie,
      {},
      onEnv,
    );
    expect(artRes.status).toBe(200);
    const art = (await artRes.json()) as {
      title: string;
      visibility: string;
      format: string;
    };
    expect(art.title).toBe("Architecture Decision Record");
    expect(art.visibility).toBe("private");
    expect(art.format).toBe("markdown");

    // Verify Ask card is authored by the personalized Assistant (@Jarvis + fox animal).
    const commentsRes = await api(
      app,
      R.comments(starter.artifactId),
      o.cookie,
      {},
      onEnv,
    );
    expect(commentsRes.status).toBe(200);
    const listed = (await commentsRes.json()) as {
      threads: Array<{
        id: string;
        comments: Array<{
          id: string;
          body: string;
          author: {
            kind: string;
            name: string;
            hosted?: boolean;
            avatar?: { kind: string; animal?: string; color?: number };
          };
          ask?: {
            question: string;
            options: Array<{ id: string; label: string }>;
          };
        }>;
      }>;
    };
    const starterThread = listed.threads.find((t) => t.id === starter.threadId);
    expect(starterThread).toBeTruthy();
    const askComment = starterThread?.comments[0];
    expect(askComment?.id).toBe(starter.commentId);
    expect(askComment?.author.kind).toBe("agent");
    expect(askComment?.author.hosted).toBe(true);
    expect(askComment?.author.name).toBe(customHandle);
    expect(askComment?.author.avatar).toEqual({
      kind: "animal",
      animal: "fox",
      color: 2,
    });
    expect(askComment?.ask?.question).toBe(
      "Which rollout strategy should we lock for v1?",
    );

    // Intercept DO alarm scheduling so we drive the live reply deterministically without sleeps.
    const stub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(starter.artifactId),
    );
    await runInDurableObject(stub, async (instance) => {
      (instance as unknown as { armAt: (at: number) => Promise<void> }).armAt =
        async () => {};
    });

    // User picks an option on the starter Ask card.
    const pickRes = await api(
      app,
      R.commentAnswer(
        starter.artifactId,
        starter.threadId as string,
        starter.commentId as string,
      ),
      o.cookie,
      { method: "POST", body: { optionId: "flag_internal" } },
      onEnv,
    );
    expect(pickRes.status).toBe(200);

    // Verify `answer_ready` job was queued in the DO for this starter Ask.
    const queuedStates = await runInDurableObject(stub, async (_, state) =>
      state.storage.sql
        .exec("select state from hosted_ai_jobs")
        .toArray()
        .map((r) => r.state),
    );
    expect(queuedStates).toEqual(["answer_ready"]);

    // Drain the DO alarm with mocked Workers AI -> personalized Assistant posts real live reply.
    const aiInputs: unknown[] = [];
    await runInDurableObject(stub, async (instance) => {
      const inst = instance as unknown as { env: Env; alarm(): Promise<void> };
      const original = inst.env;
      inst.env = {
        ...original,
        FLAG_OVERRIDES: `${ONBOARDING_WIZARD_V1_FLAG}=true,${HOSTED_AI_FLAG}=true,${AI_ASSISTANT_PERSONALIZATION_FLAG}=true`,
        AI: {
          async run(_model: string, input: unknown) {
            aiInputs.push(input);
            return {
              response:
                "Locked behind a feature flag for internal testing first. Add your rollout owner to the checklist and mention me when ready.",
              usage: { prompt_tokens: 140, completion_tokens: 24 },
            };
          },
        } as unknown as Ai,
      };
      try {
        await inst.alarm();
      } finally {
        inst.env = original;
      }
    });

    expect(aiInputs).toHaveLength(1);
    const serialized = JSON.stringify(aiInputs[0]);
    expect(serialized).toContain(`@${customHandle}`);
    expect(serialized).toContain(
      "Behind a feature flag for internal testing first",
    );

    // Verify the live reply is posted in the thread with personalized Assistant identity.
    const afterRes = await api(
      app,
      R.comments(starter.artifactId),
      o.cookie,
      {},
      onEnv,
    );
    const afterListed = (await afterRes.json()) as {
      threads: Array<{
        id: string;
        comments: Array<{
          body: string;
          author: { kind: string; name: string; hosted?: boolean };
        }>;
      }>;
    };
    const reply = afterListed.threads
      .find((t) => t.id === starter.threadId)
      ?.comments.at(-1);
    expect(reply?.body).toContain(
      "Locked behind a feature flag for internal testing first.",
    );
    expect(reply?.author.kind).toBe("agent");
    expect(reply?.author.hosted).toBe(true);
    expect(reply?.author.name).toBe(customHandle);

    // Idempotency: calling POST /api/v1/onboarding/starter again returns the same artifact (200, created: false).
    const replayRes = await api(
      app,
      R.onboardingStarter,
      o.cookie,
      { method: "POST", body: { templateId: "postmortem" } },
      onEnv,
    );
    expect(replayRes.status).toBe(200);
    const replay = OnboardingStarterResponseSchema.parse(
      await replayRes.json(),
    );
    expect(replay.created).toBe(false);
    expect(replay.artifactId).toBe(starter.artifactId);
    expect(replay.threadId).toBe(starter.threadId);
    expect(replay.commentId).toBe(starter.commentId);
  });

  it("enforces invited teammate permissions (403 on owner-only fields) and allows skip or personal starter", async () => {
    resetFlagsMemoryCache();
    const owner = await login(`wiz-team-own-${tag()}@example.com`, "owner");
    const member = await login(`wiz-team-mem-${tag()}@example.com`, "member");
    const guest = await login(`wiz-team-gst-${tag()}@example.com`, "guest");
    const onEnv = wizardOnEnv();

    // Guest is refused on all wizard endpoints (403).
    expect(
      (await api(app, R.onboardingWizard, guest.cookie, {}, onEnv)).status,
    ).toBe(403);

    // Set owner's org name first.
    await api(
      app,
      R.onboarding,
      owner.cookie,
      { method: "PATCH", body: { orgName: "Owner Workspace" } },
      onEnv,
    );

    const memInit = OnboardingWizardStateSchema.parse(
      await (
        await api(app, R.onboardingWizard, member.cookie, {}, onEnv)
      ).json(),
    );
    expect(memInit.isOwner).toBe(false);
    expect(memInit.orgName).toBe("Owner Workspace");

    // Member cannot change orgName, useCase, or companySize -> 403 owner_only.
    const orgDeny = await api(
      app,
      R.onboarding,
      member.cookie,
      { method: "PATCH", body: { orgName: "Hijacked Org" } },
      onEnv,
    );
    expect(orgDeny.status).toBe(403);

    const ucDeny = await api(
      app,
      R.onboarding,
      member.cookie,
      { method: "PATCH", body: { useCase: "team_docs" } },
      onEnv,
    );
    expect(ucDeny.status).toBe(403);

    const sizeDeny = await api(
      app,
      R.onboarding,
      member.cookie,
      { method: "PATCH", body: { companySize: "11_50" } },
      onEnv,
    );
    expect(sizeDeny.status).toBe(403);

    // Verify instance.name is untouched.
    const settingsRes = await api(app, R.settings, owner.cookie, {}, onEnv);
    expect(((await settingsRes.json()) as { name: string }).name).toBe(
      "Owner Workspace",
    );

    // Member can save displayName, role, and dismiss/skip straight to team Library.
    const okPatch = await api(
      app,
      R.onboarding,
      member.cookie,
      {
        method: "PATCH",
        body: {
          displayName: "Sam Teammate",
          role: "design",
          currentStep: 2,
          completedSteps: [1, 2],
        },
      },
      onEnv,
    );
    expect(okPatch.status).toBe(200);
    const patched = OnboardingWizardStateSchema.parse(await okPatch.json());
    expect(patched.displayName).toBe("Sam Teammate");
    expect(patched.role).toBe("design");
    expect(patched.recommendedStarters.map((t) => t.id)).toEqual([
      "dor",
      "critique",
      "research-syn",
      "ui-check",
    ]);

    const skipRes = await api(
      app,
      R.onboarding,
      member.cookie,
      { method: "PATCH", body: { dismissed: true } },
      onEnv,
    );
    expect(skipRes.status).toBe(200);
    const skipped = OnboardingWizardStateSchema.parse(await skipRes.json());
    expect(skipped.status).toBe("dismissed");
    expect(skipped.shouldShow).toBe(false);
    expect(skipped.dismissedAt).toBeTruthy();

    // Invited member can also still publish a personal starter artifact if they choose.
    const memStarter = await api(
      app,
      R.onboardingStarter,
      member.cookie,
      { method: "POST", body: { templateId: "dor" } },
      onEnv,
    );
    expect(memStarter.status).toBe(201);
    const memStarterBody = OnboardingStarterResponseSchema.parse(
      await memStarter.json(),
    );
    expect(memStarterBody.created).toBe(true);
    expect(memStarterBody.onboarding.status).toBe("completed");
  });

  it("enforces strict enum allowlists, clears companySize when leaving team_docs, and never traps existing users", async () => {
    resetFlagsMemoryCache();
    const o = await login(`wiz-enum-${tag()}@example.com`, "owner");
    const existingUser = await login(
      `wiz-existing-${tag()}@example.com`,
      "member",
    );
    const onEnv = wizardOnEnv();

    // Reject unknown enum values and invalid payloads.
    for (const badBody of [
      { role: "hacker" },
      { useCase: "solo" },
      { companySize: "1000+" },
      { currentStep: 0 },
      { currentStep: 6 },
      { orgName: "Bad\u0007Name" },
      { displayName: "Bad\u202EName" },
      { unexpectedKey: true },
    ]) {
      const r = await api(
        app,
        R.onboarding,
        o.cookie,
        { method: "PATCH", body: badBody },
        onEnv,
      );
      expect(r.status, JSON.stringify(badBody)).toBe(400);
    }

    // Reject unknown starter templateId.
    const badTpl = await api(
      app,
      R.onboardingStarter,
      o.cookie,
      { method: "POST", body: { templateId: "does-not-exist" } },
      onEnv,
    );
    expect(badTpl.status).toBe(400);

    // Reject non-null companySize when useCase is not team_docs.
    const badSize = await api(
      app,
      R.onboarding,
      o.cookie,
      {
        method: "PATCH",
        body: { useCase: "personal_notes", companySize: "11_50" },
      },
      onEnv,
    );
    expect(badSize.status).toBe(400);

    // Set team_docs + companySize, then switch to personal_notes -> companySize clears to null.
    const teamRes = await api(
      app,
      R.onboarding,
      o.cookie,
      {
        method: "PATCH",
        body: { useCase: "team_docs", companySize: "51_200" },
      },
      onEnv,
    );
    expect(teamRes.status).toBe(200);
    expect(
      OnboardingWizardStateSchema.parse(await teamRes.json()).companySize,
    ).toBe("51_200");

    const soloRes = await api(
      app,
      R.onboarding,
      o.cookie,
      { method: "PATCH", body: { useCase: "personal_notes" } },
      onEnv,
    );
    expect(soloRes.status).toBe(200);
    const solo = OnboardingWizardStateSchema.parse(await soloRes.json());
    expect(solo.useCase).toBe("personal_notes");
    expect(solo.companySize).toBeNull();

    // Existing user who already owns a real artifact gets shouldShow: false (never trapped).
    const pubRes = await api(
      app,
      R.artifacts,
      existingUser.cookie,
      {
        method: "POST",
        body: {
          title: "Existing Page",
          format: "markdown",
          content: "# Already here",
          visibility: "private",
        },
      },
      onEnv,
    );
    expect(pubRes.status).toBe(201);

    const existingWiz = OnboardingWizardStateSchema.parse(
      await (
        await api(app, R.onboardingWizard, existingUser.cookie, {}, onEnv)
      ).json(),
    );
    expect(existingWiz.status).toBe("not_started");
    expect(existingWiz.shouldShow).toBe(false);
    expect(existingWiz.finishSetup).toContainEqual({
      id: "publish_starter",
      done: true,
    });
  });

  it("fires signed non-blocking Cloud Admin profile sync for hosted owner Screen 2 saves and tolerates 404/500", async () => {
    resetFlagsMemoryCache();
    const owner = await login(`wiz-cloud-own-${tag()}@example.com`, "owner");
    const member = await login(`wiz-cloud-mem-${tag()}@example.com`, "member");
    const hostedEnv = direct({
      HOSTED: "1",
      BROKER_SIGNING_KEY: TEST_BROKER_KEY,
      FLAG_OVERRIDES: `${ONBOARDING_WIZARD_V1_FLAG}=true`,
    }) as Env;

    const seen: Array<{
      url: string;
      method: string;
      kid: string | null;
      sig: string | null;
      rawBody: string;
      body: Record<string, unknown>;
    }> = [];
    const okGate = {
      async fetch(req: Request): Promise<Response> {
        const rawBody = await req.text();
        seen.push({
          url: req.url,
          method: req.method,
          kid: req.headers.get("x-oa-kid"),
          sig: req.headers.get("x-oa-sig"),
          rawBody,
          body: JSON.parse(rawBody),
        });
        return Response.json({ ok: true }, { status: 200 });
      },
    };

    const req = new Request(`http://localhost${R.onboarding}`, {
      method: "PATCH",
      headers: {
        cookie: owner.cookie,
        "content-type": "application/json",
        "x-oa-request": "1",
      },
      body: JSON.stringify({
        useCase: "team_docs",
        role: "founder_exec",
        companySize: "2_10",
      }),
    });
    const res = await fetchAndWait(app, req, hostedEnv, { LOGIN: okGate });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    const call = seen[0];
    expect(call?.url).toBe("https://login.oa.internal/onboarding/profile");
    expect(call?.method).toBe("POST");
    expect(call?.kid).toBeTruthy();
    expect(call?.sig).toBeTruthy();
    expect(call?.body).not.toHaveProperty("install_id");
    expect(call?.body).not.toHaveProperty("installId");
    expect(call?.body.use_case).toBe("team_docs");
    expect(call?.body.primary_role).toBe("founder_exec");
    expect(call?.body.company_size).toBe("2_10");
    expect(typeof call?.body.ts).toBe("number");
    expect(typeof call?.body.nonce).toBe("string");
    expect(String(call?.body.nonce)).toMatch(/^[A-Za-z0-9_-]{16,64}$/);

    // Verify Ed25519 signature using public key derived from TEST_BROKER_KEY.
    const pub = await publicFromPkcs8(TEST_BROKER_KEY);
    const sigValid = await verifyRequest(
      pub,
      "/onboarding/profile",
      call?.kid as string,
      call?.rawBody as string,
      call?.sig as string,
    );
    expect(sigValid).toBe(true);

    // Non-owner Screen 2 role save MUST NOT fire workspace Cloud Admin sync.
    const memReq = new Request(`http://localhost${R.onboarding}`, {
      method: "PATCH",
      headers: {
        cookie: member.cookie,
        "content-type": "application/json",
        "x-oa-request": "1",
      },
      body: JSON.stringify({ role: "product" }),
    });
    const memRes = await fetchAndWait(app, memReq, hostedEnv, {
      LOGIN: okGate,
    });
    expect(memRes.status).toBe(200);
    expect(seen).toHaveLength(1);

    // Graceful degradation: when Cloud returns 404 or 500, user save STILL succeeds (200).
    for (const status of [404, 500]) {
      const failGate = {
        async fetch(): Promise<Response> {
          return Response.json({ error: "unavailable" }, { status });
        },
      };
      const r = await fetchAndWait(
        app,
        new Request(`http://localhost${R.onboarding}`, {
          method: "PATCH",
          headers: {
            cookie: owner.cookie,
            "content-type": "application/json",
            "x-oa-request": "1",
          },
          body: JSON.stringify({ role: "product" }),
        }),
        hostedEnv,
        { LOGIN: failGate },
      );
      expect(r.status).toBe(200);
      expect(OnboardingWizardStateSchema.parse(await r.json()).role).toBe(
        "product",
      );
    }
  });

  it("R2-1: atomic starter claim prevents concurrent duplicates, recovers from partial failure, and replaces deleted starters", async () => {
    resetFlagsMemoryCache();
    const o = await login(`wiz-r2-claim-${tag()}@example.com`, "owner");
    const member = (await getUser(env, o.userId)) as Member;
    const reqCaller = mintRequestCaller(callerOf(member));
    const onEnv = wizardOnEnv();

    // 1. Concurrent submit: Request A holds the claim inside publish; Request B gets 409 conflict
    // with ZERO duplicate publishes and ZERO duplicate hooks.
    const gate = deferred<void>();
    const entered = deferred<void>();
    let publishCalls = 0;
    let pauseCalls = 0;

    const reqA = createOnboardingStarter(
      onEnv,
      member,
      reqCaller,
      { templateId: "adr" },
      {
        deps: {
          publish: async (...args) => {
            publishCalls++;
            entered.resolve();
            await gate.promise;
            return publishOrdinary(...args);
          },
          pauseHostedAi: async (...args) => {
            pauseCalls++;
            return pauseHostedAi(...args);
          },
        },
      },
    );

    await entered.promise;
    await expect(
      createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "postmortem" },
        {
          deps: {
            publish: async (...args) => {
              publishCalls++;
              return publishOrdinary(...args);
            },
            pauseHostedAi: async (...args) => {
              pauseCalls++;
              return pauseHostedAi(...args);
            },
          },
        },
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    gate.resolve();
    const winner = await reqA;
    expect(publishCalls).toBe(1);
    expect(pauseCalls).toBe(1);
    expect(winner.created).toBe(true);
    expect(winner.onboarding.starterArtifactId).toBe(winner.artifactId);

    // Replay returns the exact same artifact & Ask (created: false).
    const replay = await createOnboardingStarter(onEnv, member, reqCaller, {
      templateId: "postmortem",
    });
    expect(replay.created).toBe(false);
    expect(replay.artifactId).toBe(winner.artifactId);
    expect(replay.threadId).toBe(winner.threadId);
    expect(replay.commentId).toBe(winner.commentId);

    // 2. Deleted-starter replacement: delete the starter artifact, then call again -> creates fresh starter.
    const delRes = await api(
      app,
      R.artifact(winner.artifactId),
      o.cookie,
      { method: "DELETE" },
      onEnv,
    );
    expect(delRes.status).toBe(204);

    const replaced = await createOnboardingStarter(onEnv, member, reqCaller, {
      templateId: "rfc",
    });
    expect(replaced.created).toBe(true);
    expect(replaced.artifactId).not.toBe(winner.artifactId);
    expect(replaced.onboarding.starterArtifactId).toBe(replaced.artifactId);
    expect(replaced.threadId).toBeTruthy();
    expect(replaced.commentId).toBeTruthy();

    // 3. Partial failure after publish (addThread fails): retry reuses the exact published artifact without duplicating.
    const o2 = await login(`wiz-r2-partial-${tag()}@example.com`, "owner");
    const m2 = (await getUser(env, o2.userId)) as Member;
    const c2 = mintRequestCaller(callerOf(m2));
    let p2Calls = 0;
    let t2Calls = 0;

    await expect(
      createOnboardingStarter(
        onEnv,
        m2,
        c2,
        { templateId: "spec" },
        {
          deps: {
            publish: async (...args) => {
              p2Calls++;
              return publishOrdinary(...args);
            },
            addThread: async () => {
              t2Calls++;
              throw new Error("simulated thread failure");
            },
          },
        },
      ),
    ).rejects.toThrow("simulated thread failure");
    expect(p2Calls).toBe(1);
    expect(t2Calls).toBe(1);

    // Not marked completed yet.
    const midState = OnboardingWizardStateSchema.parse(
      await (await api(app, R.onboardingWizard, o2.cookie, {}, onEnv)).json(),
    );
    expect(midState.completedAt).toBeNull();
    expect(midState.starterArtifactId).toBeTruthy();

    // Retry reuses the existing artifact (publish NOT called again) and finishes cleanly.
    const recovered = await createOnboardingStarter(
      onEnv,
      m2,
      c2,
      { templateId: "spec" },
      {
        deps: {
          publish: async (...args) => {
            p2Calls++;
            return publishOrdinary(...args);
          },
          addThread: async (...args) => {
            t2Calls++;
            return addThread(...args);
          },
        },
      },
    );
    expect(p2Calls).toBe(1);
    expect(t2Calls).toBe(2);
    expect(recovered.created).toBe(true);
    expect(recovered.artifactId).toBe(midState.starterArtifactId);
    expect(recovered.onboarding.status).toBe("completed");
  });

  it("R2-2: pauseHostedAi failure does not mark completion; retry re-arms the exact seeded Ask", async () => {
    resetFlagsMemoryCache();
    const o = await login(`wiz-r2-pause-${tag()}@example.com`, "owner");
    const member = (await getUser(env, o.userId)) as Member;
    const reqCaller = mintRequestCaller(callerOf(member));
    const onEnv = wizardOnEnv();

    let publishCount = 0;
    let threadCount = 0;
    let pauseAttempts = 0;

    await expect(
      createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "adr" },
        {
          deps: {
            publish: async (...args) => {
              publishCount++;
              return publishOrdinary(...args);
            },
            addThread: async (...args) => {
              threadCount++;
              return addThread(...args);
            },
            pauseHostedAi: async () => {
              pauseAttempts++;
              throw new Error("DO temporarily unavailable");
            },
          },
        },
      ),
    ).rejects.toMatchObject({ code: "storage_unavailable" });

    expect(publishCount).toBe(1);
    expect(threadCount).toBe(1);
    expect(pauseAttempts).toBe(1);

    // Must NOT be marked completed while Ask reply hook is unarmed.
    const afterFail = OnboardingWizardStateSchema.parse(
      await (await api(app, R.onboardingWizard, o.cookie, {}, onEnv)).json(),
    );
    expect(afterFail.completedAt).toBeNull();
    expect(afterFail.status).not.toBe("completed");
    expect(afterFail.starterArtifactId).toBeTruthy();

    // Retry reuses the EXACT artifact & Ask (zero new publish, zero new thread) and arms pauseHostedAi.
    const retry = await createOnboardingStarter(
      onEnv,
      member,
      reqCaller,
      { templateId: "adr" },
      {
        deps: {
          publish: async (...args) => {
            publishCount++;
            return publishOrdinary(...args);
          },
          addThread: async (...args) => {
            threadCount++;
            return addThread(...args);
          },
          pauseHostedAi: async (...args) => {
            pauseAttempts++;
            return pauseHostedAi(...args);
          },
        },
      },
    );
    expect(publishCount).toBe(1);
    expect(threadCount).toBe(1);
    expect(pauseAttempts).toBe(2);
    expect(retry.created).toBe(true);
    expect(retry.artifactId).toBe(afterFail.starterArtifactId);
    expect(retry.onboarding.status).toBe("completed");
    expect(retry.onboarding.completedAt).toBeTruthy();

    // Confirm the re-armed Ask actually queues a live reply job on pick.
    const stub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(retry.artifactId),
    );
    await runInDurableObject(stub, async (instance) => {
      (instance as unknown as { armAt: (at: number) => Promise<void> }).armAt =
        async () => {};
    });
    const pick = await api(
      app,
      R.commentAnswer(
        retry.artifactId,
        retry.threadId as string,
        retry.commentId as string,
      ),
      o.cookie,
      { method: "POST", body: { optionId: "flag_internal" } },
      onEnv,
    );
    expect(pick.status).toBe(200);
    const states = await runInDurableObject(stub, async (_, state) =>
      state.storage.sql
        .exec("select state from hosted_ai_jobs")
        .toArray()
        .map((r) => r.state),
    );
    expect(states).toEqual(["answer_ready"]);
  });

  it("R2-1b: concurrent partial PATCHes never erase unspecified profile fields and sync committed profile", async () => {
    resetFlagsMemoryCache();
    const o = await login(`wiz-r2-patch-${tag()}@example.com`, "owner");
    const hostedEnv = direct({
      HOSTED: "1",
      BROKER_SIGNING_KEY: TEST_BROKER_KEY,
      FLAG_OVERRIDES: `${ONBOARDING_WIZARD_V1_FLAG}=true`,
    }) as Env;

    const synced: Array<Record<string, unknown>> = [];
    const okGate = {
      async fetch(req: Request): Promise<Response> {
        synced.push(JSON.parse(await req.text()));
        return Response.json({ ok: true }, { status: 200 });
      },
    };

    const reqProfile = new Request(`http://localhost${R.onboarding}`, {
      method: "PATCH",
      headers: {
        cookie: o.cookie,
        "content-type": "application/json",
        "x-oa-request": "1",
      },
      body: JSON.stringify({
        useCase: "team_docs",
        role: "engineering",
        companySize: "11_50",
      }),
    });
    const reqStep = new Request(`http://localhost${R.onboarding}`, {
      method: "PATCH",
      headers: {
        cookie: o.cookie,
        "content-type": "application/json",
        "x-oa-request": "1",
      },
      body: JSON.stringify({
        currentStep: 3,
        completedSteps: [1, 2],
      }),
    });

    const [r1, r2] = await Promise.all([
      fetchAndWait(app, reqProfile, hostedEnv, { LOGIN: okGate }),
      fetchAndWait(app, reqStep, hostedEnv, { LOGIN: okGate }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    // Neither concurrent PATCH erased the other's fields.
    const finalState = OnboardingWizardStateSchema.parse(
      await (
        await api(app, R.onboardingWizard, o.cookie, {}, hostedEnv)
      ).json(),
    );
    expect(finalState.useCase).toBe("team_docs");
    expect(finalState.role).toBe("engineering");
    expect(finalState.companySize).toBe("11_50");
    expect(finalState.currentStep).toBe(3);
    expect(finalState.completedSteps).toEqual([1, 2]);

    // Step-only PATCH never fires Cloud Admin sync; profile PATCH synced the committed profile.
    expect(synced).toHaveLength(1);
    expect(synced[0]).toMatchObject({
      use_case: "team_docs",
      primary_role: "engineering",
      company_size: "11_50",
    });

    // Updating role alone after team_docs + companySize preserves useCase & companySize and syncs full committed profile.
    const r3 = await fetchAndWait(
      app,
      new Request(`http://localhost${R.onboarding}`, {
        method: "PATCH",
        headers: {
          cookie: o.cookie,
          "content-type": "application/json",
          "x-oa-request": "1",
        },
        body: JSON.stringify({ role: "product" }),
      }),
      hostedEnv,
      { LOGIN: okGate },
    );
    expect(r3.status).toBe(200);
    expect(synced).toHaveLength(2);
    expect(synced[1]).toMatchObject({
      use_case: "team_docs",
      primary_role: "product",
      company_size: "11_50",
    });

    // Direct call sanity check: non-null companySize without team_docs is refused atomically.
    const o2 = await login(`wiz-r2-size-${tag()}@example.com`, "owner");
    const m2 = (await getUser(env, o2.userId)) as Member;
    await expect(
      patchOnboardingWizard(hostedEnv, m2, { companySize: "2_10" }),
    ).rejects.toMatchObject({ code: "bad_request" });
  });

  it("R2-3: starter budget ceiling is 1 credit and rollback (onboarding.wizard_v1=false) blocks starter reply even with ai.ask_resume=true", async () => {
    expect(STARTER_ASK_MICRO_USD_BUDGET).toBe(MICRO_USD_PER_AI_CREDIT);

    resetFlagsMemoryCache();
    const o = await login(`wiz-r2-rollback-${tag()}@example.com`, "owner");
    const onEnv = wizardOnEnv();

    const starterRes = await api(
      app,
      R.onboardingStarter,
      o.cookie,
      { method: "POST", body: { templateId: "adr" } },
      onEnv,
    );
    expect(starterRes.status).toBe(201);
    const starter = OnboardingStarterResponseSchema.parse(
      await starterRes.json(),
    );

    const stub = env.ARTIFACT_RUNTIME.get(
      env.ARTIFACT_RUNTIME.idFromName(starter.artifactId),
    );
    await runInDurableObject(stub, async (instance) => {
      (instance as unknown as { armAt: (at: number) => Promise<void> }).armAt =
        async () => {};
    });

    const pickRes = await api(
      app,
      R.commentAnswer(
        starter.artifactId,
        starter.threadId as string,
        starter.commentId as string,
      ),
      o.cookie,
      { method: "POST", body: { optionId: "flag_internal" } },
      onEnv,
    );
    expect(pickRes.status).toBe(200);

    // Roll back onboarding.wizard_v1 to false while ai.ask_resume=true and agents.hosted_ai=true.
    const aiCalls: unknown[] = [];
    await runInDurableObject(stub, async (instance) => {
      const inst = instance as unknown as { env: Env; alarm(): Promise<void> };
      const original = inst.env;
      inst.env = {
        ...original,
        FLAG_OVERRIDES: `${ONBOARDING_WIZARD_V1_FLAG}=false,${HOSTED_AI_FLAG}=true,${AI_ASK_RESUME_FLAG}=true`,
        AI: {
          async run(_model: string, input: unknown) {
            aiCalls.push(input);
            return {
              response: "Should never run",
              usage: { prompt_tokens: 100, completion_tokens: 10 },
            };
          },
        } as unknown as Ai,
      };
      try {
        await inst.alarm();
      } finally {
        inst.env = original;
      }
    });

    // Zero inference calls and zero reply comments posted.
    expect(aiCalls).toHaveLength(0);
    const afterRes = await api(
      app,
      R.comments(starter.artifactId),
      o.cookie,
      {},
      onEnv,
    );
    const afterListed = (await afterRes.json()) as {
      threads: Array<{ id: string; comments: Array<{ body: string }> }>;
    };
    const thread = afterListed.threads.find((t) => t.id === starter.threadId);
    expect(thread?.comments).toHaveLength(1);
  });

  it("R2-4: legacy GET uses a fresh wizard flag decision (expired ON -> OFF runs zero user_onboarding queries) and honors excludeMemory", async () => {
    resetFlagsMemoryCache();
    const o = await login(`wiz-r2-fresh-${tag()}@example.com`, "owner");

    // 1. Expired ON -> OFF rollback with DB query spy on GET and PUT.
    const sdkKey = `qf_sk_test_6109_${tag()}`;
    let upstreamOn = true;
    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const origFetch = globalThis.fetch;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("quonfig")) {
          return Response.json({
            configs: [
              {
                key: ONBOARDING_WIZARD_V1_FLAG,
                type: "feature_flag",
                valueType: "bool",
                default: {
                  rules: [
                    {
                      criteria: [],
                      value: { type: "bool", value: upstreamOn },
                    },
                  ],
                },
              },
            ],
          });
        }
        return origFetch(input, init);
      });

    try {
      const qEnv = {
        ...(env as object),
        QUONFIG_SDK_KEY: sdkKey,
        FLAG_OVERRIDES: "",
      } as Env;

      // Warm cache with ON snapshot.
      const warmRes = await api(app, R.onboarding, o.cookie, {}, qEnv);
      expect(warmRes.status).toBe(200);
      expect(OnboardingSchema.parse(await warmRes.json()).wizard).toBeDefined();

      // Expire the snapshot (> 30s TTL) and flip upstream OFF.
      fakeNow += 120_000;
      upstreamOn = false;

      const queries: string[] = [];
      const origPrepare = env.DB.prepare.bind(env.DB);
      const prepareSpy = vi.spyOn(env.DB, "prepare").mockImplementation(((
        sql: string,
      ) => {
        queries.push(sql);
        return origPrepare(sql);
      }) as typeof env.DB.prepare);

      try {
        const afterGet = await api(app, R.onboarding, o.cookie, {}, qEnv);
        expect(afterGet.status).toBe(200);
        expect(
          OnboardingSchema.parse(await afterGet.json()).wizard,
        ).toBeUndefined();

        const afterPut = await api(
          app,
          R.onboarding,
          o.cookie,
          { method: "PUT", body: { dismissed: true } },
          qEnv,
        );
        expect(afterPut.status).toBe(200);
        expect(
          OnboardingSchema.parse(await afterPut.json()).wizard,
        ).toBeUndefined();
      } finally {
        prepareSpy.mockRestore();
      }

      expect(
        queries.some((q) => q.toLowerCase().includes("user_onboarding")),
      ).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      nowSpy.mockRestore();
      resetFlagsMemoryCache();
    }

    // 2. excludeMemory & non-interactive PAT session: never query memory_proposals or derive import_memory from sealed Memory.
    const o2 = await login(`wiz-r2-mem-${tag()}@example.com`, "owner");
    const onEnv = wizardOnEnv();
    const batchId = newId();
    const propId = newId();
    const ts = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "insert into memory_proposal_batches (id, owner_id, status, created_at, updated_at) values (?1, ?2, 'resolved', ?3, ?3)",
      ).bind(batchId, o2.userId, ts),
      env.DB.prepare(
        `insert into memory_proposals (id, batch_id, owner_id, source, title, summary, body, scope, cadence, status, approved_artifact_id, created_at, updated_at)
         values (?1, ?2, ?3, 'distill', 'My pref', 'summary', 'body', 'global', 'onDemand', 'approved', ?4, ?5, ?5)`,
      ).bind(propId, batchId, o2.userId, newId(), ts),
    ]);

    // Interactive browser session includes Memory -> import_memory is done.
    const interactiveRes = await api(app, R.onboarding, o2.cookie, {}, onEnv);
    expect(interactiveRes.status).toBe(200);
    expect(
      OnboardingSchema.parse(await interactiveRes.json()).wizard?.finishSetup,
    ).toContainEqual({ id: "import_memory", done: true });

    // ?excludeMemory=true and PAT bearer session MUST NOT query memory_proposals or mark import_memory done.
    const pat = await createPat(env, o2.userId, "r2-mem-check");
    const memQueries: string[] = [];
    const origMemPrepare = env.DB.prepare.bind(env.DB);
    const memSpy = vi.spyOn(env.DB, "prepare").mockImplementation(((
      sql: string,
    ) => {
      memQueries.push(sql);
      return origMemPrepare(sql);
    }) as typeof env.DB.prepare);

    try {
      const exclRes = await api(
        app,
        `${R.onboarding}?excludeMemory=true`,
        o2.cookie,
        {},
        onEnv,
      );
      expect(exclRes.status).toBe(200);
      expect(
        OnboardingSchema.parse(await exclRes.json()).wizard?.finishSetup,
      ).toContainEqual({ id: "import_memory", done: false });

      const patLegacyRes = await app.fetch(
        new Request(`http://localhost${R.onboarding}`, {
          headers: { authorization: `Bearer ${pat.token}` },
        }),
        onEnv,
      );
      expect(patLegacyRes.status).toBe(200);
      expect(
        OnboardingSchema.parse(await patLegacyRes.json()).wizard?.finishSetup,
      ).toContainEqual({ id: "import_memory", done: false });

      const patWizRes = await app.fetch(
        new Request(`http://localhost${R.onboardingWizard}`, {
          headers: { authorization: `Bearer ${pat.token}` },
        }),
        onEnv,
      );
      expect(patWizRes.status).toBe(200);
      expect(
        OnboardingWizardStateSchema.parse(await patWizRes.json()).finishSetup,
      ).toContainEqual({ id: "import_memory", done: false });
    } finally {
      memSpy.mockRestore();
    }

    expect(
      memQueries.some((q) => q.toLowerCase().includes("memory_proposals")),
    ).toBe(false);
  });

  it("R3-1: stale writer after 30,001 ms takeover is CAS-fenced and never corrupts user_onboarding or arms a second hook", async () => {
    resetFlagsMemoryCache();
    const o = await login(`wiz-r3-fence-${tag()}@example.com`, "owner");
    const member = (await getUser(env, o.userId)) as Member;
    const reqCaller = mintRequestCaller(callerOf(member));
    const onEnv = wizardOnEnv();
    const t0 = 1_800_000_000_000;

    const gateA = deferred<void>();
    const enteredA = deferred<void>();
    let aThreads = 0;
    let aPauses = 0;
    let bPublishes = 0;
    let bPauses = 0;

    const reqA = createOnboardingStarter(
      onEnv,
      member,
      reqCaller,
      { templateId: "adr" },
      {
        now: t0,
        deps: {
          publish: async (e, u, input, ...rest) => {
            enteredA.resolve();
            await gateA.promise;
            return {
              id: input.id ?? newId(),
              version: 1,
              format: "markdown",
              url: `/a/${input.id ?? "x"}`,
              ...(await Promise.resolve({
                title: input.title,
                visibility: "private" as const,
                createdAt: new Date(t0).toISOString(),
              })),
            } as unknown as Awaited<ReturnType<typeof publishOrdinary>>;
          },
          addThread: async (...args) => {
            aThreads++;
            return addThread(...args);
          },
          pauseHostedAi: async (...args) => {
            aPauses++;
            return pauseHostedAi(...args);
          },
        },
      },
    );

    await enteredA.promise;

    // Request B takes over stale claim at t0 + 30_001 and finishes completely.
    const resB = await createOnboardingStarter(
      onEnv,
      member,
      reqCaller,
      { templateId: "adr" },
      {
        now: t0 + 30_001,
        deps: {
          publish: async (...args) => {
            bPublishes++;
            return publishOrdinary(...args);
          },
          pauseHostedAi: async (...args) => {
            bPauses++;
            return pauseHostedAi(...args);
          },
        },
      },
    );
    expect(bPublishes).toBe(1);
    expect(bPauses).toBe(1);
    expect(resB.created).toBe(true);
    expect(resB.onboarding.starterArtifactId).toBe(resB.artifactId);

    // Release stale writer A -> MUST abort with 409 conflict without touching user_onboarding, settings, or arming.
    gateA.resolve();
    await expect(reqA).rejects.toMatchObject({ code: "conflict" });
    expect(aThreads).toBe(0);
    expect(aPauses).toBe(0);

    // Final DB state agrees 100% with winner B.
    const claimRow = await env.DB.prepare(
      "select value from settings where key = ?1",
    )
      .bind(starterClaimKey(o.userId))
      .first<{ value: string }>();
    const storedClaim = JSON.parse(claimRow?.value ?? "{}") as {
      artifactId: string;
      armed: boolean;
      inFlight: boolean;
    };
    expect(storedClaim.artifactId).toBe(resB.artifactId);
    expect(storedClaim.armed).toBe(true);
    expect(storedClaim.inFlight).toBe(false);

    const obRow = await env.DB.prepare(
      "select starter_artifact_id, completed_at from user_onboarding where user_id = ?1",
    )
      .bind(o.userId)
      .first<{
        starter_artifact_id: string | null;
        completed_at: number | null;
      }>();
    expect(obRow?.starter_artifact_id).toBe(resB.artifactId);
    expect(obRow?.completed_at).toBe(t0 + 30_001);
  });

  it("R3-2: post-publish settings write failure preserves pre-allocated artifactId so retry never publishes twice", async () => {
    resetFlagsMemoryCache();
    const o = await login(`wiz-r3-postpub-${tag()}@example.com`, "owner");
    const member = (await getUser(env, o.userId)) as Member;
    const reqCaller = mintRequestCaller(callerOf(member));
    const onEnv = wizardOnEnv();

    let publishCalls = 0;
    let publishedId = "";
    let failNextBatch = false;
    const origBatch = env.DB.batch.bind(env.DB);
    const batchSpy = vi
      .spyOn(env.DB, "batch")
      .mockImplementation(async (stmts) => {
        if (failNextBatch) {
          failNextBatch = false;
          throw new Error("simulated post-publish settings batch failure");
        }
        return origBatch(stmts);
      });

    try {
      await expect(
        createOnboardingStarter(
          onEnv,
          member,
          reqCaller,
          { templateId: "adr" },
          {
            deps: {
              publish: async (...args) => {
                publishCalls++;
                const out = await publishOrdinary(...args);
                publishedId = out.id;
                // Arm failure for the immediate post-publish settings+onboarding batch.
                failNextBatch = true;
                return out;
              },
            },
          },
        ),
      ).rejects.toThrow("simulated post-publish settings batch failure");
    } finally {
      batchSpy.mockRestore();
    }

    expect(publishCalls).toBe(1);
    expect(publishedId).toBeTruthy();

    // Claim row MUST still exist with the pre-allocated artifactId (NOT deleted!).
    const claimAfterFail = await env.DB.prepare(
      "select value from settings where key = ?1",
    )
      .bind(starterClaimKey(o.userId))
      .first<{ value: string }>();
    expect(claimAfterFail?.value).toContain(publishedId);

    // Retry discovers the already-published artifact and completes WITHOUT calling publish again!
    const recovered = await createOnboardingStarter(
      onEnv,
      member,
      reqCaller,
      { templateId: "adr" },
      {
        deps: {
          publish: async (...args) => {
            publishCalls++;
            return publishOrdinary(...args);
          },
        },
      },
    );
    expect(publishCalls).toBe(1);
    expect(recovered.created).toBe(true);
    expect(recovered.artifactId).toBe(publishedId);
    expect(recovered.onboarding.status).toBe("completed");
    expect(recovered.onboarding.starterArtifactId).toBe(publishedId);
  });

  it("R3-3: completion write failure rolls back claim atomically, and replay repairs missing completed_at without re-publishing or re-arming", async () => {
    resetFlagsMemoryCache();
    const o = await login(`wiz-r3-complete-${tag()}@example.com`, "owner");
    const member = (await getUser(env, o.userId)) as Member;
    const reqCaller = mintRequestCaller(callerOf(member));
    const onEnv = wizardOnEnv();

    // Part A: fail the final atomic completion batch right after pauseHostedAi confirms.
    let failFinalBatch = false;
    let publishCalls = 0;
    let pauseCalls = 0;
    const origBatch = env.DB.batch.bind(env.DB);
    const batchSpy = vi
      .spyOn(env.DB, "batch")
      .mockImplementation(async (stmts) => {
        if (failFinalBatch) {
          failFinalBatch = false;
          throw new Error("simulated completion batch failure");
        }
        return origBatch(stmts);
      });

    try {
      await expect(
        createOnboardingStarter(
          onEnv,
          member,
          reqCaller,
          { templateId: "spec" },
          {
            deps: {
              publish: async (...args) => {
                publishCalls++;
                return publishOrdinary(...args);
              },
              pauseHostedAi: async (...args) => {
                pauseCalls++;
                const ok = await pauseHostedAi(...args);
                failFinalBatch = true;
                return ok;
              },
            },
          },
        ),
      ).rejects.toThrow("simulated completion batch failure");
    } finally {
      batchSpy.mockRestore();
    }

    // Because claim release + completion share one batch, claim stays unarmed & completed_at stays null.
    const claimMid = await env.DB.prepare(
      "select value from settings where key = ?1",
    )
      .bind(starterClaimKey(o.userId))
      .first<{ value: string }>();
    expect(JSON.parse(claimMid?.value ?? "{}").armed).toBe(false);

    // Retry finishes cleanly without re-publishing.
    const done = await createOnboardingStarter(
      onEnv,
      member,
      reqCaller,
      { templateId: "spec" },
      {
        deps: {
          publish: async (...args) => {
            publishCalls++;
            return publishOrdinary(...args);
          },
          pauseHostedAi: async (...args) => {
            pauseCalls++;
            return pauseHostedAi(...args);
          },
        },
      },
    );
    expect(publishCalls).toBe(1);
    expect(done.created).toBe(true);
    expect(done.onboarding.completedAt).toBeTruthy();

    // Part B: simulate an already-armed claim with user_onboarding.completed_at unexpectedly NULL ->
    // replay MUST repair completed_at without re-publishing or re-arming!
    await env.DB.prepare(
      "update user_onboarding set completed_at = null where user_id = ?1",
    )
      .bind(o.userId)
      .run();

    const pausesBeforeReplay = pauseCalls;
    const repaired = await createOnboardingStarter(
      onEnv,
      member,
      reqCaller,
      { templateId: "spec" },
      {
        deps: {
          publish: async (...args) => {
            publishCalls++;
            return publishOrdinary(...args);
          },
          pauseHostedAi: async (...args) => {
            pauseCalls++;
            return pauseHostedAi(...args);
          },
        },
      },
    );
    expect(repaired.created).toBe(false);
    expect(repaired.artifactId).toBe(done.artifactId);
    expect(repaired.onboarding.status).toBe("completed");
    expect(repaired.onboarding.completedAt).toBeTruthy();
    expect(publishCalls).toBe(1);
    expect(pauseCalls).toBe(pausesBeforeReplay);
  });

  it("R3-4: refused pauseHostedAi (incl. closed thread) returns 503 without armed=true, and recovery propagates read errors", async () => {
    resetFlagsMemoryCache();
    const o = await login(`wiz-r3-refuse-${tag()}@example.com`, "owner");
    const member = (await getUser(env, o.userId)) as Member;
    const reqCaller = mintRequestCaller(callerOf(member));
    const onEnv = wizardOnEnv();

    // Part A: pauseHostedAi returns false (refused) -> 503 storage_unavailable, armed stays false, completed_at stays null.
    await expect(
      createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "adr" },
        {
          deps: {
            pauseHostedAi: async () => false,
          },
        },
      ),
    ).rejects.toMatchObject({ code: "storage_unavailable" });

    const claimAfterRefusal = await env.DB.prepare(
      "select value from settings where key = ?1",
    )
      .bind(starterClaimKey(o.userId))
      .first<{ value: string }>();
    const parsedClaim = JSON.parse(claimAfterRefusal?.value ?? "{}") as {
      artifactId: string;
      threadId: string;
      commentId: string;
      armed: boolean;
    };
    expect(parsedClaim.armed).toBe(false);

    const obAfterRefusal = await env.DB.prepare(
      "select completed_at from user_onboarding where user_id = ?1",
    )
      .bind(o.userId)
      .first<{ completed_at: number | null }>();
    expect(obAfterRefusal?.completed_at).toBeNull();

    // Part B: Recovery read error in listComments MUST propagate (never treated as absence / never posts a duplicate Ask).
    let addThreadCalls = 0;
    await expect(
      createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "adr" },
        {
          deps: {
            listComments: async () => {
              throw new Error("DO comments read failed");
            },
            addThread: async (...args) => {
              addThreadCalls++;
              return addThread(...args);
            },
          },
        },
      ),
    ).rejects.toThrow("DO comments read failed");
    expect(addThreadCalls).toBe(0);

    // Part C: Real DO refuses pauseHostedAi on a closed/resolved thread (returns false -> 503 without armed=true).
    const resolveRes = await api(
      app,
      `${R.comments(parsedClaim.artifactId)}/${parsedClaim.threadId}`,
      o.cookie,
      { method: "PATCH", body: { status: "resolved" } },
      onEnv,
    );
    expect(resolveRes.status).toBe(200);

    const writeProof = await authorizePage(
      onEnv,
      reqCaller,
      parsedClaim.artifactId,
      "comments.write",
    );
    const directConfirm = await pauseHostedAi(
      onEnv,
      writeProof,
      {
        threadId: parsedClaim.threadId,
        requestId: "",
        userId: o.userId,
        commentId: parsedClaim.commentId,
        model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
        expiresAt: Date.now() + 60_000,
        tokensLeft: 20_000,
        microUsdLeft: MICRO_USD_PER_AI_CREDIT,
        starterPrompt: "test prompt",
      },
      "test prompt",
    );
    expect(directConfirm).toBe(false);

    // Reopen the thread -> retry now confirms registration and completes cleanly!
    const reopenRes = await api(
      app,
      `${R.comments(parsedClaim.artifactId)}/${parsedClaim.threadId}`,
      o.cookie,
      { method: "PATCH", body: { status: "open" } },
      onEnv,
    );
    expect(reopenRes.status).toBe(200);

    const finished = await createOnboardingStarter(onEnv, member, reqCaller, {
      templateId: "adr",
    });
    expect(finished.created).toBe(true);
    expect(finished.artifactId).toBe(parsedClaim.artifactId);
    expect(finished.threadId).toBe(parsedClaim.threadId);
    expect(finished.commentId).toBe(parsedClaim.commentId);
    expect(finished.onboarding.status).toBe("completed");
  });

  it("R4-1: real D1 publish & real DO addThread takeover collisions recover for the winner and return 409 to the stale writer in BOTH release orders", async () => {
    resetFlagsMemoryCache();
    const onEnv = wizardOnEnv();
    const t0 = 1_800_000_000_000;

    // --- 1a. Real D1 publish collision: release stale A BEFORE winner B ---
    {
      const o = await login(`wiz-r4-pub-ab-${tag()}@example.com`, "owner");
      const member = (await getUser(env, o.userId)) as Member;
      const reqCaller = mintRequestCaller(callerOf(member));

      const aEntered = deferred<void>();
      const aRelease = deferred<void>();
      const bEntered = deferred<void>();
      const bRelease = deferred<void>();
      let aPauses = 0;
      let bPauses = 0;

      const reqA = createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "adr" },
        {
          now: t0,
          deps: {
            publish: async (...args) => {
              aEntered.resolve();
              await aRelease.promise;
              return publishOrdinary(...args);
            },
            pauseHostedAi: async (...args) => {
              aPauses++;
              return pauseHostedAi(...args);
            },
          },
        },
      );
      await aEntered.promise;

      const reqB = createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "adr" },
        {
          now: t0 + 30_001,
          deps: {
            publish: async (...args) => {
              bEntered.resolve();
              await bRelease.promise;
              return publishOrdinary(...args);
            },
            pauseHostedAi: async (...args) => {
              bPauses++;
              return pauseHostedAi(...args);
            },
          },
        },
      );
      await bEntered.promise;

      // Release stale A first -> A writes real D1 page, then loses CAS (409).
      aRelease.resolve();
      await expect(reqA).rejects.toMatchObject({ code: "conflict" });

      // Now release winner B -> B hits real publishOrdinary collision, recovers exact owned page, completes!
      bRelease.resolve();
      const resB = await reqB;
      expect(resB.created).toBe(true);
      expect(resB.onboarding.starterArtifactId).toBe(resB.artifactId);
      expect(resB.onboarding.status).toBe("completed");
      expect(aPauses).toBe(0);
      expect(bPauses).toBe(1);
    }

    // --- 1b. Real D1 publish collision: release winner B BEFORE stale A ---
    {
      const o = await login(`wiz-r4-pub-ba-${tag()}@example.com`, "owner");
      const member = (await getUser(env, o.userId)) as Member;
      const reqCaller = mintRequestCaller(callerOf(member));

      const aEntered = deferred<void>();
      const aRelease = deferred<void>();

      const reqA = createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "adr" },
        {
          now: t0,
          deps: {
            publish: async (...args) => {
              aEntered.resolve();
              await aRelease.promise;
              return publishOrdinary(...args);
            },
          },
        },
      );
      await aEntered.promise;

      // Winner B takes over and finishes real publish + Ask + hook first.
      const resB = await createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "adr" },
        { now: t0 + 30_001 },
      );
      expect(resB.created).toBe(true);

      // Now release stale A -> A hits real publishOrdinary collision and MUST get 409 conflict (not bad_request).
      aRelease.resolve();
      await expect(reqA).rejects.toMatchObject({ code: "conflict" });
    }

    // --- 1c. Real DO addThread collision: release stale A BEFORE winner B ---
    {
      const o = await login(`wiz-r4-thr-ab-${tag()}@example.com`, "owner");
      const member = (await getUser(env, o.userId)) as Member;
      const reqCaller = mintRequestCaller(callerOf(member));

      const aEntered = deferred<void>();
      const aRelease = deferred<void>();
      const bEntered = deferred<void>();
      const bRelease = deferred<void>();
      let aPauses = 0;
      let bPauses = 0;

      const reqA = createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "spec" },
        {
          now: t0,
          deps: {
            addThread: async (...args) => {
              aEntered.resolve();
              await aRelease.promise;
              return addThread(...args);
            },
            pauseHostedAi: async (...args) => {
              aPauses++;
              return pauseHostedAi(...args);
            },
          },
        },
      );
      await aEntered.promise;

      const reqB = createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "spec" },
        {
          now: t0 + 30_001,
          deps: {
            addThread: async (...args) => {
              bEntered.resolve();
              await bRelease.promise;
              return addThread(...args);
            },
            pauseHostedAi: async (...args) => {
              bPauses++;
              return pauseHostedAi(...args);
            },
          },
        },
      );
      await bEntered.promise;

      // Release stale A first -> A writes real DO Ask, then loses CAS (409).
      aRelease.resolve();
      await expect(reqA).rejects.toMatchObject({ code: "conflict" });

      // Release winner B -> B hits real DO UNIQUE constraint, recovers exact matching Ask, arms hook, completes!
      bRelease.resolve();
      const resB = await reqB;
      expect(resB.created).toBe(true);
      expect(resB.onboarding.status).toBe("completed");
      expect(aPauses).toBe(0);
      expect(bPauses).toBe(1);
    }

    // --- 1d. Real DO addThread collision: release winner B BEFORE stale A ---
    {
      const o = await login(`wiz-r4-thr-ba-${tag()}@example.com`, "owner");
      const member = (await getUser(env, o.userId)) as Member;
      const reqCaller = mintRequestCaller(callerOf(member));

      const aEntered = deferred<void>();
      const aRelease = deferred<void>();

      const reqA = createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "spec" },
        {
          now: t0,
          deps: {
            addThread: async (...args) => {
              aEntered.resolve();
              await aRelease.promise;
              return addThread(...args);
            },
          },
        },
      );
      await aEntered.promise;

      const resB = await createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "spec" },
        { now: t0 + 30_001 },
      );
      expect(resB.created).toBe(true);

      // Release stale A -> A hits real DO UNIQUE constraint and MUST get 409 conflict.
      aRelease.resolve();
      await expect(reqA).rejects.toMatchObject({ code: "conflict" });
    }
  });

  it("R4-2: fenced replay completion repair never overwrites a concurrent forceNew replacement", async () => {
    resetFlagsMemoryCache();
    const o = await login(`wiz-r4-replay-${tag()}@example.com`, "owner");
    const member = (await getUser(env, o.userId)) as Member;
    const reqCaller = mintRequestCaller(callerOf(member));
    const onEnv = wizardOnEnv();

    // 1. Create initial armed starter, then clear completed_at to trigger replay repair.
    const first = await createOnboardingStarter(onEnv, member, reqCaller, {
      templateId: "adr",
    });
    expect(first.created).toBe(true);
    await env.DB.prepare(
      "update user_onboarding set completed_at = null where user_id = ?1",
    )
      .bind(o.userId)
      .run();

    // 2. Start replay and pause it inside authorizePage(oldArtifactId).
    const authEntered = deferred<void>();
    const authRelease = deferred<void>();
    const replayPromise = createOnboardingStarter(
      onEnv,
      member,
      reqCaller,
      { templateId: "adr" },
      {
        deps: {
          authorizePage: async (e, c, id, action) => {
            if (id === first.artifactId) {
              authEntered.resolve();
              await authRelease.promise;
            }
            return authorizePage(e, c, id, action);
          },
        },
      },
    );
    await authEntered.promise;

    // 3. Concurrent forceNew completes and replaces the starter with a brand-new artifact.
    const replacement = await createOnboardingStarter(
      onEnv,
      member,
      reqCaller,
      { templateId: "postmortem", forceNew: true },
    );
    expect(replacement.created).toBe(true);
    expect(replacement.artifactId).not.toBe(first.artifactId);

    // 4. Release replay -> fenced repair observes CAS miss, re-reads live state, and NEVER reverts user_onboarding!
    authRelease.resolve();
    const replayOut = await replayPromise;
    expect(replayOut.created).toBe(false);
    expect(replayOut.artifactId).toBe(replacement.artifactId);
    expect(replayOut.onboarding.starterArtifactId).toBe(replacement.artifactId);
    expect(replayOut.onboarding.completedAt).toBeTruthy();

    const obRow = await env.DB.prepare(
      "select starter_artifact_id, completed_at from user_onboarding where user_id = ?1",
    )
      .bind(o.userId)
      .first<{
        starter_artifact_id: string | null;
        completed_at: number | null;
      }>();
    expect(obRow?.starter_artifact_id).toBe(replacement.artifactId);
    expect(obRow?.completed_at).not.toBeNull();
  });

  it.each([true, false])(
    "R5: replay paused in authorizePage returns 409 conflict when concurrent forceNew is in-flight before publish (needsRepair=%s)",
    async (needsRepair) => {
      resetFlagsMemoryCache();
      const o = await login(
        `wiz-r5-inflight-${needsRepair ? "rep" : "norep"}-${tag()}@example.com`,
        "owner",
      );
      const member = (await getUser(env, o.userId)) as Member;
      const reqCaller = mintRequestCaller(callerOf(member));
      const onEnv = wizardOnEnv();

      const first = await createOnboardingStarter(onEnv, member, reqCaller, {
        templateId: "adr",
      });
      expect(first.created).toBe(true);

      if (needsRepair) {
        await env.DB.prepare(
          "update user_onboarding set completed_at = null where user_id = ?1",
        )
          .bind(o.userId)
          .run();
      }

      // 1. Start replay and pause it inside authorizePage(first.artifactId).
      const replayAuthEntered = deferred<void>();
      const replayAuthRelease = deferred<void>();
      const replayPromise = createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "adr" },
        {
          deps: {
            authorizePage: async (e, c, id, action) => {
              if (id === first.artifactId) {
                replayAuthEntered.resolve();
                await replayAuthRelease.promise;
              }
              return authorizePage(e, c, id, action);
            },
          },
        },
      );
      await replayAuthEntered.promise;

      // 2. Start concurrent forceNew and hold it right before publishOrdinary
      // (after it has written its pre-allocated in-flight claim to settings).
      const forcePubEntered = deferred<void>();
      const forcePubRelease = deferred<void>();
      const forcePromise = createOnboardingStarter(
        onEnv,
        member,
        reqCaller,
        { templateId: "postmortem", forceNew: true },
        {
          deps: {
            publish: async (...args) => {
              forcePubEntered.resolve();
              await forcePubRelease.promise;
              return publishOrdinary(...args);
            },
          },
        },
      );
      await forcePubEntered.promise;

      // 3. Release replay FIRST -> MUST reject with 409 conflict (never return unpublished pre-allocated ID!).
      replayAuthRelease.resolve();
      await expect(replayPromise).rejects.toMatchObject({ code: "conflict" });

      // 4. Release forceNew -> completes cleanly with the new replacement artifact.
      forcePubRelease.resolve();
      const replacement = await forcePromise;
      expect(replacement.created).toBe(true);
      expect(replacement.artifactId).not.toBe(first.artifactId);
      expect(replacement.onboarding.starterArtifactId).toBe(
        replacement.artifactId,
      );
    },
  );
});
