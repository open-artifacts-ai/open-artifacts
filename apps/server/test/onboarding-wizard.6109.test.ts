import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { publicFromPkcs8, verifyRequest } from "@oa/auth-core";
import {
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  HOSTED_AI_FLAG,
  newId,
  ONBOARDING_WIZARD_V1_FLAG,
  OnboardingSchema,
  OnboardingStarterResponseSchema,
  OnboardingWizardStateSchema,
  R,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import { direct, TEST_BROKER_KEY } from "./auth-helpers.js";
import { api, fetchAndWait, login } from "./helpers.js";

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
});
