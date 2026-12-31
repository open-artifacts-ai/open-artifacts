// #6108 Slice 1: Per-member Assistant personalization (@handle + avatar) backend,
// flag-off fail-closed, workspace-wide uniqueness, raster-only avatar upload security,
// two-member isolation, anti-spoofing, and all parity checks.
import { env } from "cloudflare:workers";
import {
  AI_ASK_RESUME_FLAG,
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  type ArtifactAgent,
  ASSISTANT_AVATAR_MAX_BYTES,
  type AssistantHandleCheck,
  type AssistantIdentity,
  type CommentThread,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  HOSTED_AI_IDENTITY_ID,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeAnswer } from "../src/ai/answer.js";
import {
  claimRequestedMention,
  resolveRequestedMention,
} from "../src/ai/comment-mentions.js";
import {
  executeHostedAiCommentReplyJob,
  setHostedAiTaskObserver,
} from "../src/ai/dispatch.js";
import { bodyMentionsHostedAi, hostedAiAgentAttr } from "../src/ai/identity.js";
import {
  extractLibraryMentionSites,
  resolveExplicitLibraryTargets,
  resolveLibraryMentions,
} from "../src/ai/library-mentions.js";
import { buildSystemPrompt } from "../src/ai/loop.js";
import {
  type HostedAiMeter,
  registerHostedAiMeter,
} from "../src/ai/meter-types.js";
import { app } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { stmt } from "../src/db/stmt.js";
import type { Env } from "../src/env.js";
import { mintHostedAiJobCaller } from "../src/page-reads/index.js";
import type { AnswerTask } from "../src/runtime/assistant-answer.js";
import { publish } from "../src/services/artifacts.js";
import {
  addReply,
  addThread,
  setThreadAgent,
} from "../src/services/comments.js";
import { addMute, mutedSet } from "../src/services/inbox-mutes.js";
import {
  getAssistantPrefs,
  putAssistantPrefs,
} from "../src/services/instance-config-apply.js";
import { putShare } from "../src/services/shares.js";
import { getUser, setDisplayName } from "../src/services/users.js";
import { api, login, NO_CHARGE } from "./helpers.js";
import {
  contains,
  gif,
  heic,
  jpeg,
  png,
  SECRET,
  svg,
  webp,
} from "./picture-fixtures.js";

const meter: HostedAiMeter = {
  reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
  settleTurn: async () => NO_CHARGE,
  releaseTurn: async () => {},
};

const tasks: Promise<unknown>[] = [];
const settle = async () => {
  for (let i = 0; i < tasks.length; i++) await tasks[i];
};

beforeEach(() => {
  setHostedAiTaskObserver((task) => tasks.push(task));
  registerHostedAiMeter(meter);
});

afterEach(async () => {
  await settle();
  tasks.length = 0;
  setHostedAiTaskObserver(null);
  registerHostedAiMeter(null);
});

const FLAGS_ON = [
  `${HOSTED_AI_FLAG}=true`,
  `${AI_ASSISTANT_PERSONALIZATION_FLAG}=true`,
  `${LIBRARY_THREAD_FLAG}=true`,
  `${AI_ASK_RESUME_FLAG}=true`,
  "folders.enabled=true",
].join(",");

const FLAGS_OFF = [
  `${HOSTED_AI_FLAG}=true`,
  `${AI_ASSISTANT_PERSONALIZATION_FLAG}=false`,
  `${LIBRARY_THREAD_FLAG}=true`,
  `${AI_ASK_RESUME_FLAG}=true`,
  "folders.enabled=true",
].join(",");

function fakeAi(replies: string[] = ["Done."]) {
  const calls: Record<string, unknown>[] = [];
  let idx = 0;
  const AI = {
    async run(_model: string, input: Record<string, unknown>) {
      calls.push(input);
      const text = replies[Math.min(idx++, replies.length - 1)] ?? "Done.";
      return {
        choices: [{ message: { content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 40, completion_tokens: 10 },
      };
    },
  } as unknown as Ai;
  return { AI, calls };
}

function makeEnv(flags: string, ai?: Ai, hosted?: "1"): Env {
  return {
    ...(env as Env),
    FLAG_OVERRIDES: flags,
    PLAN: "paid",
    FEATURES: "spaces",
    HOSTED: hosted,
    TIER: "team",
    ASSISTANT_AGENT: undefined,
    ...(ai ? { AI: ai } : {}),
  } as Env;
}

type TestUser = {
  cookie: string;
  userId: string;
  member: Member;
  email: string;
};

async function makeMember(
  prefix: string,
  role: Member["role"] = "member",
  displayName?: string,
): Promise<TestUser> {
  const email = `${prefix}-${newId().slice(0, 6).toLowerCase()}@x.com`;
  const l = await login(email, role);
  if (displayName) {
    await setDisplayName(env as Env, l.userId, { displayName });
  }
  const member = await getUser(env as Env, l.userId);
  if (!member) throw new Error("missing user");
  return { ...l, member, email };
}

async function putRawAvatar(
  e: Env,
  cookie: string,
  bytes: Uint8Array,
  contentType = "application/octet-stream",
): Promise<Response> {
  const req = new Request(`http://app.localhost${R.assistantIdentityAvatar}`, {
    method: "PUT",
    headers: {
      cookie,
      "x-oa-request": "1",
      "content-type": contentType,
      "content-length": String(bytes.byteLength),
    },
    body: bytes as BodyInit,
  });
  return (app as unknown as { fetch: typeof fetch }).fetch(req, e as never);
}

describe("Assistant personalization backend (#6108 Slice 1)", () => {
  it("fails closed (404) on all personalization endpoints when ai.assistant_personalization is OFF", async () => {
    const leo = await makeMember("flagoff-leo", "owner", "Leo");
    const eOff = makeEnv(FLAGS_OFF, fakeAi().AI);

    expect(
      (await api(app as never, R.assistantIdentity, leo.cookie, {}, eOff))
        .status,
    ).toBe(404);
    expect(
      (
        await api(
          app as never,
          `${R.assistantIdentityHandle}?handle=Jarvis`,
          leo.cookie,
          {},
          eOff,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await api(
          app as never,
          R.assistantIdentity,
          leo.cookie,
          { method: "PATCH", body: { handle: "Jarvis" } },
          eOff,
        )
      ).status,
    ).toBe(404);
    expect((await putRawAvatar(eOff, leo.cookie, png())).status).toBe(404);
    expect(
      (
        await api(
          app as never,
          R.assistantIdentityAvatar,
          leo.cookie,
          { method: "DELETE" },
          eOff,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await api(
          app as never,
          R.assistantAvatar(leo.userId, 1),
          leo.cookie,
          {},
          eOff,
        )
      ).status,
    ).toBe(404);

    // Library availability omits `assistant` when flag is OFF.
    const lib = await api(app as never, R.aiLibrary, leo.cookie, {}, eOff);
    expect(lib.status).toBe(200);
    expect((await lib.json()) as Record<string, unknown>).not.toHaveProperty(
      "assistant",
    );
  });

  it("enforces handle format, reserved keywords, and workspace-wide case-insensitive uniqueness", async () => {
    const leo = await makeMember("uniq-leo", "owner", "Leo");
    const maya = await makeMember("uniq-maya", "member", "Maya");
    const eOn = makeEnv(FLAGS_ON, fakeAi().AI);

    // Give Maya a personal user handle `@maya`.
    const mayaHandle = `maya_${newId().slice(0, 4).toLowerCase()}`;
    await setDisplayName(eOn, maya.userId, { handle: mayaHandle });

    // Format and reserved checks.
    const check = async (who: TestUser, handle: string) => {
      const r = await api(
        app as never,
        `${R.assistantIdentityHandle}?handle=${encodeURIComponent(handle)}`,
        who.cookie,
        {},
        eOn,
      );
      expect(r.status).toBe(200);
      return (await r.json()) as AssistantHandleCheck;
    };

    expect(await check(leo, "")).toMatchObject({
      available: false,
      reason: "empty",
    });
    expect(await check(leo, "a")).toMatchObject({
      available: false,
      reason: "length",
    });
    expect(await check(leo, "a".repeat(25))).toMatchObject({
      available: false,
      reason: "length",
    });
    expect(await check(leo, "Bad-Name")).toMatchObject({
      available: false,
      reason: "format",
    });
    expect(await check(leo, "Assistant")).toMatchObject({
      available: false,
      reason: "fallback",
    });
    expect(await check(leo, "everyone")).toMatchObject({
      available: false,
      reason: "reserved_keyword",
    });
    expect(await check(leo, "ADMIN")).toMatchObject({
      available: false,
      reason: "reserved_keyword",
    });

    // Rejects collision with teammate user handle (case-insensitive).
    expect(await check(leo, mayaHandle.toUpperCase())).toMatchObject({
      available: false,
      reason: "taken_member",
    });
    const takenByMember = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { handle: mayaHandle.toUpperCase() } },
      eOn,
    );
    expect(takenByMember.status).toBe(409);

    // Rejects collision with an active workspace bus role (from a connected bus machine).
    await stmt(
      eOn.DB,
      `insert into bus_machines (id, user_id, label, token_hash, created_at, last_used_at)
       values (?1, ?2, 'mac', ?3, ?4, ?4)`,
    )
      .bind(newId(), leo.userId, `hash-${newId()}`, Date.now())
      .run();
    const roleHub = {
      async snapshot() {
        return {
          connected: ["m1"],
          agents: [],
          roles: [
            {
              id: "r1",
              name: "Design",
              namespace: "oa",
              autoName: false,
            },
          ],
        };
      },
    };
    const eWithBus: Env = {
      ...eOn,
      BUS_HUB: {
        idFromName: () => "hub-id",
        get: () => roleHub,
      } as unknown as Env["BUS_HUB"],
    };
    const roleCheck = await api(
      app as never,
      `${R.assistantIdentityHandle}?handle=design`,
      leo.cookie,
      {},
      eWithBus,
    );
    expect(roleCheck.status).toBe(200);
    expect((await roleCheck.json()) as AssistantHandleCheck).toMatchObject({
      available: false,
      reason: "reserved_role",
    });
    const rolePatch = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { handle: "Design" } },
      eWithBus,
    );
    expect(rolePatch.status).toBe(409);

    // Leo claims `Jarvis_<tag>` preserving display case.
    const jarvis = `Jarvis_${newId().slice(0, 4)}`;
    expect(await check(leo, jarvis)).toMatchObject({
      available: true,
      reason: "ok",
    });
    const savedRes = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { handle: jarvis } },
      eOn,
    );
    expect(savedRes.status).toBe(200);
    const saved = (await savedRes.json()) as AssistantIdentity;
    expect(saved.handle).toBe(jarvis);
    expect(saved.displayHandle).toBe(`@${jarvis}`);
    expect(saved.fallbackHandle).toBe("@Assistant");

    // Leo can update casing of his own handle without colliding with himself.
    const reCased = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { handle: jarvis.toUpperCase() } },
      eOn,
    );
    expect(reCased.status).toBe(200);
    expect(((await reCased.json()) as AssistantIdentity).handle).toBe(
      jarvis.toUpperCase(),
    );
    await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { handle: jarvis } },
      eOn,
    );

    // Maya CANNOT claim Leo's assistant handle (case-insensitive).
    expect(await check(maya, jarvis.toLowerCase())).toMatchObject({
      available: false,
      reason: "taken_assistant",
    });
    const mayaConflict = await api(
      app as never,
      R.assistantIdentity,
      maya.cookie,
      { method: "PATCH", body: { handle: jarvis.toLowerCase() } },
      eOn,
    );
    expect(mayaConflict.status).toBe(409);

    // Maya also CANNOT claim Leo's assistant handle as her own user `@handle`!
    const meHandleCheck = await api(
      app as never,
      `${R.meHandle}?handle=${encodeURIComponent(jarvis.toLowerCase())}`,
      maya.cookie,
      {},
      eOn,
    );
    expect(meHandleCheck.status).toBe(200);
    expect(
      ((await meHandleCheck.json()) as { available: boolean }).available,
    ).toBe(false);
    const meHandlePatch = await api(
      app as never,
      R.me,
      maya.cookie,
      { method: "PATCH", body: { handle: jarvis.toLowerCase() } },
      eOn,
    );
    expect(meHandlePatch.status).toBe(409);

    // Library availability includes `assistant` identity when flag is ON.
    const libOn = await api(app as never, R.aiLibrary, leo.cookie, {}, eOn);
    expect(libOn.status).toBe(200);
    expect(
      ((await libOn.json()) as { assistant?: AssistantIdentity }).assistant,
    ).toMatchObject({
      handle: jarvis,
      displayHandle: `@${jarvis}`,
      fallbackHandle: "@Assistant",
    });
  });

  it("supports built-in animal marks and strict raster-only avatar uploads with EXIF stripping and R2 cleanup", async () => {
    const leo = await makeMember("av-leo", "owner", "Leo");
    const maya = await makeMember("av-maya", "member", "Maya");
    const guest = await makeMember("av-guest", "guest", "Guest");
    const eOn = makeEnv(FLAGS_ON, fakeAi().AI);
    const eOff = makeEnv(FLAGS_OFF, fakeAi().AI);

    // 1. Animal mark validation & persistence.
    const badAnimal = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      {
        method: "PATCH",
        body: { avatar: { kind: "animal", animal: "unicorn", color: 1 } },
      },
      eOn,
    );
    expect(badAnimal.status).toBe(400);

    const animalRes = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      {
        method: "PATCH",
        body: { avatar: { kind: "animal", animal: "fox", color: 8 } },
      },
      eOn,
    );
    expect(animalRes.status).toBe(200);
    expect(((await animalRes.json()) as AssistantIdentity).avatar).toEqual({
      kind: "animal",
      animal: "fox",
      color: 8,
    });

    // 2. Reject SVG (even disguised as image/png), HTML, GIF, HEIC, corrupt, empty, and >2 MB.
    expect(
      (await putRawAvatar(eOn, leo.cookie, svg(), "image/png")).status,
    ).toBe(400);
    expect(
      (
        await putRawAvatar(
          eOn,
          leo.cookie,
          new TextEncoder().encode("<script>alert(1)</script>"),
          "image/png",
        )
      ).status,
    ).toBe(400);
    expect(
      (await putRawAvatar(eOn, leo.cookie, gif(), "image/gif")).status,
    ).toBe(400);
    expect(
      (await putRawAvatar(eOn, leo.cookie, heic(), "image/heic")).status,
    ).toBe(400);
    expect(
      (
        await putRawAvatar(
          eOn,
          leo.cookie,
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]),
          "image/png",
        )
      ).status,
    ).toBe(400);
    expect(
      (await putRawAvatar(eOn, leo.cookie, new Uint8Array(0))).status,
    ).toBe(400);
    expect(
      (
        await putRawAvatar(
          eOn,
          leo.cookie,
          new Uint8Array(ASSISTANT_AVATAR_MAX_BYTES + 1),
          "image/png",
        )
      ).status,
    ).toBe(413);

    // 3. Accept PNG, JPEG, and WebP with magic-byte verification (ignoring bogus Content-Type) & strip EXIF/metadata!
    for (const [label, bytes, expectedMime] of [
      ["png", png(), "image/png"],
      ["jpeg", jpeg(), "image/jpeg"],
      ["webp", webp(), "image/webp"],
    ] as const) {
      expect(contains(bytes, SECRET), `${label} fixture has metadata`).toBe(
        true,
      );
      const up = await putRawAvatar(eOn, leo.cookie, bytes, "text/plain");
      expect(up.status, label).toBe(200);
      const id = (await up.json()) as AssistantIdentity;
      expect(id.avatar.kind).toBe("upload");
      if (id.avatar.kind !== "upload") throw new Error("expected upload");
      const url = id.avatar.url;

      // Another active workspace member can fetch the avatar with safe headers & stripped metadata.
      const got = await api(app as never, url, maya.cookie, {}, eOn);
      expect(got.status, label).toBe(200);
      expect(got.headers.get("content-type")).toBe(expectedMime);
      expect(got.headers.get("x-content-type-options")).toBe("nosniff");
      expect(got.headers.get("content-disposition")).toBe("inline");
      expect(got.headers.get("content-security-policy")).toBe(
        "default-src 'none'",
      );
      expect(got.headers.get("cache-control")).toBe("private, max-age=300");
      const etag = got.headers.get("etag");
      expect(etag).toBeTruthy();
      const servedBytes = new Uint8Array(await got.arrayBuffer());
      expect(servedBytes.byteLength).toBeGreaterThan(0);
      expect(
        contains(servedBytes, SECRET),
        `${label} EXIF/metadata stripped`,
      ).toBe(false);

      // ETag conditional request -> 304.
      const notMod = await api(
        app as never,
        url,
        maya.cookie,
        { headers: { "if-none-match": etag ?? "" } },
        eOn,
      );
      expect(notMod.status).toBe(304);
    }

    // Read the stored R2 key after WebP upload, then verify authz + cleanup.
    const row1 = await stmt(
      eOn.DB,
      "select avatar_key from assistant_prefs where user_id = ?1",
    )
      .bind(leo.userId)
      .first<{ avatar_key: string | null }>();
    expect(row1?.avatar_key).toBeTruthy();
    const key1 = row1?.avatar_key as string;
    expect(await eOn.FILES.get(key1)).not.toBeNull();

    // Guest, anonymous, and PAT (non-interactive) are refused on avatar fetch.
    const avatarPath = R.assistantAvatar(leo.userId);
    expect(
      (await api(app as never, avatarPath, guest.cookie, {}, eOn)).status,
    ).toBe(404);
    expect((await api(app as never, avatarPath, "", {}, eOn)).status).toBe(401);
    const { token } = await createPat(eOn, maya.userId, "pat-av");
    const patRes = await api(
      app as never,
      avatarPath,
      "",
      { headers: { authorization: `Bearer ${token}` } },
      eOn,
    );
    expect(patRes.status).toBe(403);

    // Flag OFF -> 404 even with valid uploaded avatar.
    expect(
      (await api(app as never, avatarPath, maya.cookie, {}, eOff)).status,
    ).toBe(404);

    // Replacing avatar deletes the old R2 object cleanly.
    const up2 = await putRawAvatar(eOn, leo.cookie, png(), "image/png");
    expect(up2.status).toBe(200);
    const row2 = await stmt(
      eOn.DB,
      "select avatar_key from assistant_prefs where user_id = ?1",
    )
      .bind(leo.userId)
      .first<{ avatar_key: string | null }>();
    const key2 = row2?.avatar_key as string;
    expect(key2).not.toBe(key1);
    expect(await eOn.FILES.get(key1)).toBeNull();
    expect(await eOn.FILES.get(key2)).not.toBeNull();

    // Reset deletes the current R2 object and reverts handle + avatar to default.
    const resetRes = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { reset: true } },
      eOn,
    );
    expect(resetRes.status).toBe(200);
    expect((await resetRes.json()) as AssistantIdentity).toMatchObject({
      handle: null,
      displayHandle: "@Assistant",
      avatar: { kind: "default" },
    });
    expect(await eOn.FILES.get(key2)).toBeNull();
    expect(
      (await api(app as never, avatarPath, leo.cookie, {}, eOn)).status,
    ).toBe(404);
  });

  it("Parity 1 (Library): caller mixed-case alias and @Assistant reach the same private conversation; teammate cannot wake owner or silently route to a same-named local agent", async () => {
    const leo = await makeMember("lib-leo", "owner", "Leo");
    const maya = await makeMember("lib-maya", "member", "Maya");
    const { AI, calls } = fakeAi(["First reply", "Second reply"]);
    const eOn = makeEnv(FLAGS_ON, AI);

    const jarvis = `Jarvis_${newId().slice(0, 4)}`;
    expect(
      (
        await api(
          app as never,
          R.assistantIdentity,
          leo.cookie,
          { method: "PATCH", body: { handle: jarvis } },
          eOn,
        )
      ).status,
    ).toBe(200);

    // Leo sends mixed-case custom alias -> reaches Leo's private Library conversation.
    const r1 = await api(
      app as never,
      R.assistantThreadMessages,
      leo.cookie,
      {
        method: "POST",
        body: { prompt: `@${jarvis.toLowerCase()} hello one` },
      },
      eOn,
    );
    expect(r1.status).toBe(202);
    await settle();

    // Leo sends fallback `@Assistant` -> reaches the EXACT same private Library conversation!
    const r2 = await api(
      app as never,
      R.assistantThreadMessages,
      leo.cookie,
      { method: "POST", body: { prompt: "@Assistant hello two" } },
      eOn,
    );
    expect(r2.status).toBe(202);
    await settle();

    const leoThreadRes = await api(
      app as never,
      R.assistantThread,
      leo.cookie,
      {},
      eOn,
    );
    expect(leoThreadRes.status).toBe(200);
    const leoThread = (await leoThreadRes.json()) as LibraryThread;
    expect(
      leoThread.entries.filter((e) => e.role === "user").map((e) => e.body),
    ).toEqual([`@${jarvis.toLowerCase()} hello one`, "@Assistant hello two"]);
    expect(
      leoThread.entries.filter((e) => e.role === "assistant"),
    ).toHaveLength(2);
    const callsBeforeMaya = calls.length;

    // Maya types Leo's alias in Library body -> 409 conflict, NEVER wakes Leo's assistant!
    const mayaBody = await api(
      app as never,
      R.assistantThreadMessages,
      maya.cookie,
      { method: "POST", body: { prompt: `@${jarvis} steal leo data` } },
      eOn,
    );
    expect(mayaBody.status).toBe(409);

    // Maya targets Leo's alias explicitly via `to` -> 409 conflict!
    const mayaTo = await api(
      app as never,
      R.assistantThreadMessages,
      maya.cookie,
      {
        method: "POST",
        body: {
          prompt: "steal leo data",
          to: { name: jarvis.toLowerCase() },
        },
      },
      eOn,
    );
    expect(mayaTo.status).toBe(409);
    await settle();
    expect(calls.length).toBe(callsBeforeMaya);

    // Verify peer routing NEVER silently routes to a same-named local bus agent!
    const otherMap = new Map([[jarvis.toLowerCase(), jarvis]]);
    const fakeBusView = {
      live: true,
      roles: [],
      agents: [
        {
          id: "ag-1",
          name: jarvis,
          namespace: "work",
          state: "live" as const,
          kind: "claude-code",
          machineId: "m1",
          machineLabel: "mac.local",
          global: false,
          running: true,
          since: null,
          updatedAt: new Date().toISOString(),
        },
      ],
    };
    const sites = extractLibraryMentionSites(`@${jarvis.toLowerCase()} ping`);
    expect(() =>
      resolveLibraryMentions(sites, fakeBusView, {
        otherAssistantHandles: otherMap,
      }),
    ).toThrow(/another member's personal assistant/i);
    expect(() =>
      resolveExplicitLibraryTargets(
        [{ name: jarvis, namespace: "work" }],
        fakeBusView,
        `@${jarvis} ping`,
        undefined,
        { otherAssistantHandles: otherMap },
      ),
    ).toThrow(/another member's personal assistant/i);
  });

  it("Parity 2 (Comments, Shared Pages, Anti-Spoofing & Explicit Mention Guard): enforces per-user isolation, server-verified attribution, and @Jarvis please mention @Design", async () => {
    const leoName = `Leo${newId().slice(0, 4)}`;
    const leo = await makeMember("cmt-leo", "owner", leoName);
    const maya = await makeMember(
      "cmt-maya",
      "member",
      `Maya${newId().slice(0, 4)}`,
    );
    const guest = await makeMember("cmt-guest", "guest", "Guest");
    const { AI } = fakeAi(["Summary ready."]);
    const eOn = makeEnv(FLAGS_ON, AI);
    const eOff = makeEnv(FLAGS_OFF, AI);

    const jarvis = `Jarvis_${newId().slice(0, 4)}`;
    await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      {
        method: "PATCH",
        body: {
          handle: jarvis,
          avatar: { kind: "animal", animal: "owl", color: 4 },
        },
      },
      eOn,
    );

    const page = await publish(
      eOn,
      leo.member,
      {
        title: "Shared Spec",
        format: "html",
        content: "<p>Q4 Launch</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );
    await putShare(eOn, leo.member, page.id, {
      email: maya.email,
      role: "editor",
    });
    await putShare(eOn, leo.member, page.id, {
      email: guest.email,
      role: "commenter",
    });

    // Helper checks: bodyMentionsHostedAi matches caller's custom handle & @Assistant, never another handle.
    expect(
      bodyMentionsHostedAi(`@${jarvis.toLowerCase()} check this`, jarvis),
    ).toBe(true);
    expect(bodyMentionsHostedAi("@Assistant check this", jarvis)).toBe(true);
    expect(bodyMentionsHostedAi(`@${jarvis} check this`, null)).toBe(false);
    expect(bodyMentionsHostedAi(`@${jarvis} check this`, "Nova")).toBe(false);

    // Roster for Leo shows personalized @Jarvis + avatar + fallbackHandle; Maya sees default @Assistant (her own).
    const leoRoster = (await (
      await api(app as never, R.artifactAgents(page.id), leo.cookie, {}, eOn)
    ).json()) as ArtifactAgent[];
    expect(leoRoster.find((a) => a.key === HOSTED_AI_AGENT_KEY)).toMatchObject({
      key: HOSTED_AI_AGENT_KEY,
      name: jarvis,
      hosted: true,
      fallbackHandle: "@Assistant",
      avatar: { kind: "animal", animal: "owl", color: 4 },
    });

    // #6138: GET /api/v1/artifacts/:id pageAgent also preserves personalized handle AND custom avatar for Leo!
    const leoArtifact = (await (
      await api(app as never, R.artifact(page.id), leo.cookie, {}, eOn)
    ).json()) as {
      pageAgent?: {
        key: string;
        name: string;
        hosted?: boolean;
        avatar?: unknown;
      };
    };
    expect(leoArtifact.pageAgent).toMatchObject({
      key: HOSTED_AI_AGENT_KEY,
      name: jarvis,
      hosted: true,
      avatar: { kind: "animal", animal: "owl", color: 4 },
    });

    const mayaRoster = (await (
      await api(app as never, R.artifactAgents(page.id), maya.cookie, {}, eOn)
    ).json()) as ArtifactAgent[];
    expect(mayaRoster.find((a) => a.key === HOSTED_AI_AGENT_KEY)).toMatchObject(
      {
        key: HOSTED_AI_AGENT_KEY,
        name: "Assistant",
        hosted: true,
      },
    );
    expect(
      mayaRoster.find((a) => a.key === HOSTED_AI_AGENT_KEY)?.avatar,
    ).toBeUndefined();

    // Member B (Maya) posting `@Jarvis` in a comment MUST NOT mention or wake Leo's assistant!
    const mayaPost = await api(
      app as never,
      R.comments(page.id),
      maya.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: `@${jarvis} please summarize Leo's private docs`,
          notifyPageAgent: false,
        },
      },
      eOn,
    );
    expect(mayaPost.status).toBe(201);
    const mayaThread = (await mayaPost.json()) as CommentThread;
    expect(mayaThread.comments[0]?.mentions ?? []).toEqual([]);

    // Member A (Leo) posts `@jarvis please mention @Design` -> triggers Leo's assistant.
    const leoPost = await api(
      app as never,
      R.comments(page.id),
      leo.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: `@${jarvis.toLowerCase()} please mention @Design`,
        },
      },
      eOn,
    );
    expect(leoPost.status).toBe(201);
    const leoThread = (await leoPost.json()) as CommentThread;
    expect(leoThread.comments[0]?.mentions?.[0]).toMatchObject({
      key: HOSTED_AI_AGENT_KEY,
      name: jarvis,
      hosted: true,
      avatar: { kind: "animal", animal: "owl", color: 4 },
    });

    // Execute Leo's assistant reply on the thread.
    const jobAuth = await mintHostedAiJobCaller(eOn, leo.userId);
    if (!jobAuth) throw new Error("expected job caller");
    const caller = jobAuth.caller;
    await executeHostedAiCommentReplyJob({
      env: eOn,
      userId: leo.userId,
      artifactId: page.id,
      threadId: leoThread.id,
      commentId: leoThread.comments[0]?.id,
      prompt: `@${jarvis.toLowerCase()} please mention @Design`,
    });

    // Verify Inbox Updates for Leo also show personalized `@Jarvis`, `for: "Leo"`, and animal avatar when ON, and fail closed when OFF.
    const inboxOn = (await (
      await api(app as never, R.meInbox, leo.cookie, {}, eOn)
    ).json()) as {
      updates: { actor?: { name?: string; for?: string; avatar?: unknown } }[];
    };
    const replyUpdateOn = inboxOn.updates.find((u) => u.actor?.name === jarvis);
    expect(replyUpdateOn?.actor).toMatchObject({
      name: jarvis,
      for: leoName,
      avatar: { kind: "animal", animal: "owl", color: 4 },
    });
    const inboxOff = (await (
      await api(app as never, R.meInbox, leo.cookie, {}, eOff)
    ).json()) as {
      updates: { actor?: { name?: string; for?: string; avatar?: unknown } }[];
    };
    expect(inboxOff.updates.some((u) => u.actor?.name === jarvis)).toBe(false);
    const replyUpdateOff = inboxOff.updates.find(
      (u) => u.actor?.name === "Assistant",
    );
    expect(replyUpdateOff?.actor?.avatar).toBeUndefined();

    // Maya reads the shared thread (flag ON): sees `@Jarvis`, server-verified `for: "Leo"`, `hosted: true`, and animal avatar!
    const mayaThreadsOn = (await (
      await api(app as never, R.comments(page.id), maya.cookie, {}, eOn)
    ).json()) as { threads: CommentThread[] };
    const sharedThread = mayaThreadsOn.threads.find(
      (t) => t.id === leoThread.id,
    );
    const asstReply = sharedThread?.comments.find(
      (c) => c.author.kind === "agent",
    );
    expect(asstReply?.author).toMatchObject({
      kind: "agent",
      id: leo.userId,
      name: jarvis,
      for: leoName,
      hosted: true,
      avatar: { kind: "animal", animal: "owl", color: 4 },
    });

    // Guest reading the same shared thread NEVER sees custom handle or custom avatar!
    const guestThreads = (await (
      await api(app as never, R.comments(page.id), guest.cookie, {}, eOn)
    ).json()) as { threads: CommentThread[] };
    const guestAsstReply = guestThreads.threads
      .find((t) => t.id === leoThread.id)
      ?.comments.find((c) => c.author.kind === "agent");
    expect(guestAsstReply?.author.name).toBe(`${leoName}'s agent`);
    expect(guestAsstReply?.author.avatar).toBeUndefined();

    // Flag OFF -> fails closed to `Assistant` + no custom `avatar` for Maya too!
    const mayaThreadsOff = (await (
      await api(app as never, R.comments(page.id), maya.cookie, {}, eOff)
    ).json()) as { threads: CommentThread[] };
    const asstReplyOff = mayaThreadsOff.threads
      .find((t) => t.id === leoThread.id)
      ?.comments.find((c) => c.author.kind === "agent");
    expect(asstReplyOff?.author).toMatchObject({
      kind: "agent",
      id: leo.userId,
      name: "Assistant",
      for: leoName,
      hosted: true,
    });
    expect(asstReplyOff?.author.avatar).toBeUndefined();

    // Explicit mention guard (`@Jarvis please mention @Design`) with a mocked live bus hub:
    await stmt(
      eOn.DB,
      `insert into bus_machines (id, user_id, label, token_hash, created_at, last_used_at)
       values (?1, ?2, 'mac', ?3, ?4, ?4)`,
    )
      .bind(newId(), leo.userId, `hash-${newId()}`, Date.now())
      .run();
    const designHub = {
      async snapshot() {
        return {
          connected: ["m1"],
          agents: [
            {
              id: "ag-design",
              name: "Design",
              namespace: "oa",
              state: "live",
              kind: "claude-code",
              machineLabel: "mac.local",
            },
          ],
          roles: [],
        };
      },
      async busyOf() {
        return { identities: [], roles: [], names: [] };
      },
    };
    const busEnv: Env = {
      ...eOn,
      BUS_HUB: {
        idFromName: () => "hub-id",
        get: () => designHub,
      } as unknown as Env["BUS_HUB"],
    };
    const triggerId = leoThread.comments[0]?.id as string;
    const toolCtx = {
      env: busEnv,
      artifactId: page.id,
      threadId: leoThread.id,
      user: leo.member,
      caller,
      agent: hostedAiAgentAttr(),
      effects: {
        postedComments: [],
        published: [],
        editedDocs: [],
        savedMemories: 0,
      },
    } as unknown as Parameters<typeof resolveRequestedMention>[0];

    const resolved = await resolveRequestedMention(toolCtx, {
      triggerId,
      prompt: `@${jarvis.toLowerCase()} please mention @Design`,
    });
    expect(resolved).toBeDefined();
    expect(resolved?.used).toBe(false);

    // Action/target tampering is rejected.
    expect(
      await resolveRequestedMention(toolCtx, {
        triggerId,
        prompt: `@${jarvis.toLowerCase()} please mention @Other`,
      }),
    ).toBeUndefined();

    // Self-mention (`@Jarvis please mention @Jarvis`) is rejected.
    expect(
      await resolveRequestedMention(toolCtx, {
        triggerId,
        prompt: `@${jarvis} please mention @${jarvis}`,
      }),
    ).toBeUndefined();

    // At most ONE requested notification: first claim succeeds, second throws forbidden.
    toolCtx.mention = resolved;
    await claimRequestedMention(toolCtx, {
      id: page.id,
      threadId: leoThread.id,
      body: "Looping in @Design.",
      mentions: [{ key: resolved?.key as string }],
    });
    expect(resolved?.used).toBe(true);
    await expect(
      claimRequestedMention(toolCtx, {
        id: page.id,
        threadId: leoThread.id,
        body: "Looping in @Design again.",
        mentions: [{ key: resolved?.key as string }],
      }),
    ).rejects.toThrow(/Mention only the requested agent once/);

    // Flag OFF rejects `@Jarvis please mention @Design` (only `@Assistant` works when off).
    const busEnvOff: Env = { ...busEnv, FLAG_OVERRIDES: FLAGS_OFF };
    expect(
      await resolveRequestedMention(
        { ...toolCtx, env: busEnvOff },
        {
          triggerId,
          prompt: `@${jarvis.toLowerCase()} please mention @Design`,
        },
      ),
    ).toBeUndefined();
  });

  it("Parity 3 (Prompts): updates buildSystemPrompt and tool-free Ask continuation with custom handle when ON, reverts to @Assistant when OFF", async () => {
    // 1. Direct buildSystemPrompt unit verification.
    const defaultPrompt = buildSystemPrompt(
      [],
      [],
      false,
      "page",
      "Keep replies short.",
      null,
    );
    expect(defaultPrompt).toContain(
      "You are @Assistant, the built-in Open Artifacts assistant.",
    );
    expect(defaultPrompt).toContain(
      "Invoking user's own @Assistant instructions",
    );

    const customPrompt = buildSystemPrompt(
      [],
      [],
      false,
      "page",
      "Keep replies short.",
      "Jarvis",
    );
    expect(customPrompt).toContain(
      "You are @Jarvis (fallback alias @Assistant), the built-in Open Artifacts assistant.",
    );
    expect(customPrompt).toContain("Invoking user's own @Jarvis instructions");

    // 2. One-time Ask continuation (`executeAnswer`): tool-free + personalized when ON, `@Assistant` when OFF.
    const leo = await makeMember("cont-leo", "owner", "Leo");
    const jarvis = `Jarvis_${newId().slice(0, 4)}`;
    const eSetup = makeEnv(FLAGS_ON);
    await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { handle: jarvis } },
      eSetup,
    );
    const page = await publish(
      eSetup,
      leo.member,
      {
        title: "Ask Continuation Page",
        format: "html",
        content: "<p>Draft</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );
    const leoJob = await mintHostedAiJobCaller(eSetup, leo.userId);
    if (!leoJob) throw new Error("expected job caller");
    const thread = await addThread(
      eSetup,
      { id: page.id, format: "html", currentVersion: 1 },
      { kind: "user", id: leo.userId, typed: true },
      {
        userId: leo.userId,
        short: null,
        caller: leoJob.caller,
        moderator: true,
        owner: true,
      },
      { anchor: { kind: "note" }, body: "Help choose." },
    );

    const reqId = newId();
    const makeTask = (): AnswerTask => ({
      userId: leo.userId,
      threadId: thread.id,
      commentId: thread.comments[0]?.id as string,
      requestId: reqId,
      model: HOSTED_AI_DEFAULT_MODEL,
      expiresAt: Date.now() + 60_000,
      tokensLeft: 10_000,
      microUsdLeft: 100_000,
    });
    const live = () => ({
      requestId: reqId,
      prompt: "Pick an option",
      question: "Ship now?",
      answer: {
        at: new Date().toISOString(),
        choice: "Yes",
        optionId: "yes",
      },
    });

    const aiOn = fakeAi(["Continued cleanly."]);
    const okOn = await executeAnswer(
      makeEnv(FLAGS_ON, aiOn.AI),
      page.id,
      makeTask(),
      live,
    );
    expect(okOn).toBe(true);
    expect(aiOn.calls).toHaveLength(1);
    const callOn = aiOn.calls[0] as {
      messages?: { role: string; content: string }[];
      tools?: unknown;
    };
    expect(callOn.tools).toBeUndefined();
    expect(callOn.messages?.[0]?.content).toContain(
      `You are @${jarvis} (fallback alias @Assistant).`,
    );

    const aiOff = fakeAi(["Continued default."]);
    const okOff = await executeAnswer(
      makeEnv(FLAGS_OFF, aiOff.AI),
      page.id,
      makeTask(),
      live,
    );
    expect(okOff).toBe(true);
    expect(aiOff.calls).toHaveLength(1);
    const callOff = aiOff.calls[0] as {
      messages?: { role: string; content: string }[];
      tools?: unknown;
    };
    expect(callOff.tools).toBeUndefined();
    expect(callOff.messages?.[0]?.content).toContain("You are @Assistant.");
    expect(callOff.messages?.[0]?.content).not.toContain(jarvis);
  });

  it("Parity 4 (Prefs retention & participation/mute binding): retains handle across model/instructions edits and keeps participation/mutes owner-bound through rename, reset, and flag-off", async () => {
    const leo = await makeMember("pref-leo", "owner", "Leo");
    const maya = await makeMember("pref-maya", "member", "Maya");
    const eOn = makeEnv(FLAGS_ON);
    const eOff = makeEnv(FLAGS_OFF);

    const jarvis = `Jarvis_${newId().slice(0, 4)}`;
    const friday = `Friday_${newId().slice(0, 4)}`;
    await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { handle: jarvis } },
      eOn,
    );

    // Changing model and customInstructions retains `@Jarvis` in BOTH responses!
    const updated = await putAssistantPrefs(
      eOn,
      leo.userId,
      {
        model: HOSTED_AI_DEFAULT_MODEL,
        customInstructions: "Always answer in bullet points.",
      },
      Date.now(),
      { personalizationEnabled: true },
    );
    expect(updated.handle).toBe(`@${jarvis}`);
    expect(updated.customInstructions).toBe("Always answer in bullet points.");

    const fetchedOn = await getAssistantPrefs(eOn, leo.userId, {
      personalizationEnabled: true,
    });
    expect(fetchedOn.handle).toBe(`@${jarvis}`);
    expect(fetchedOn.customInstructions).toBe(
      "Always answer in bullet points.",
    );

    // Flag OFF fails closed to `@Assistant` while preserving stored custom instructions.
    const fetchedOff = await getAssistantPrefs(eOff, leo.userId, {
      personalizationEnabled: false,
    });
    expect(fetchedOff.handle).toBe("@Assistant");
    expect(fetchedOff.customInstructions).toBe(
      "Always answer in bullet points.",
    );

    // Participation & mute stay bound to Leo across rename -> reset -> flag-off.
    // Maya owns the artifact, yet STILL cannot mutate Leo's hosted assistant participation!
    const page = await publish(
      eOn,
      maya.member,
      {
        title: "Owner Isolation Page",
        format: "html",
        content: "<p>Hello</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );
    await putShare(eOn, maya.member, page.id, {
      email: leo.email,
      role: "editor",
    });

    const leoJob = await mintHostedAiJobCaller(eOn, leo.userId);
    if (!leoJob) throw new Error("expected job caller");
    const thread = await addThread(
      eOn,
      { id: page.id, format: "html", currentVersion: 1 },
      { kind: "user", id: leo.userId, typed: true },
      {
        userId: leo.userId,
        short: null,
        caller: leoJob.caller,
        moderator: true,
      },
      {
        anchor: { kind: "note" },
        body: `@${jarvis} join this thread`,
        mentions: [{ key: HOSTED_AI_AGENT_KEY }],
      },
    );
    await addReply(
      eOn,
      page.id,
      thread.id,
      { kind: "user", id: leo.userId, agent: hostedAiAgentAttr() },
      {
        userId: leo.userId,
        short: null,
        agent: hostedAiAgentAttr(),
        caller: leoJob.caller,
        moderator: true,
      },
      "Joined.",
    );

    // Mute Leo's hosted assistant via the thread-agent mute path.
    await addMute(eOn, leo.member, {
      kind: "agent",
      artifactId: page.id,
      threadId: thread.id,
      agentKey: HOSTED_AI_AGENT_KEY,
    });

    // Rename `@Jarvis` -> `@Friday`.
    expect(
      (
        await api(
          app as never,
          R.assistantIdentity,
          leo.cookie,
          { method: "PATCH", body: { handle: friday } },
          eOn,
        )
      ).status,
    ).toBe(200);

    // Mute still bound to Leo's hosted assistant.
    expect(
      (await mutedSet(eOn, leo.userId)).agents.has(HOSTED_AI_IDENTITY_ID),
    ).toBe(true);

    // Maya (even as artifact owner!) gets 404 trying to remove Leo's hosted assistant participant.
    await expect(
      setThreadAgent(
        eOn,
        page.id,
        thread.id,
        HOSTED_AI_AGENT_KEY,
        { userId: maya.userId, short: null, owner: true },
        true,
      ),
    ).rejects.toThrow(/Not found/);

    // Leo removes his own assistant after rename -> succeeds.
    await setThreadAgent(
      eOn,
      page.id,
      thread.id,
      HOSTED_AI_AGENT_KEY,
      { userId: leo.userId, short: null },
      true,
    );

    // Reset handle back to default `@Assistant`, then resume participation with flag OFF -> still bound to Leo!
    await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { reset: true } },
      eOn,
    );
    await setThreadAgent(
      eOff,
      page.id,
      thread.id,
      HOSTED_AI_AGENT_KEY,
      { userId: leo.userId, short: null },
      false,
    );
    expect(
      (await mutedSet(eOff, leo.userId)).agents.has(HOSTED_AI_IDENTITY_ID),
    ).toBe(true);
  });

  it("R2-1: rejects uppercased teammate display names and prevents cross-table handle collisions under concurrent races", async () => {
    const leo = await makeMember("r2-race-leo", "owner", "Leo");
    const upperDisplay = `VALKYRIE_${newId().slice(0, 4).toUpperCase()}`;
    await makeMember("r2-race-upper", "member", upperDisplay);
    // Also test a teammate with only an uppercased SSO `name` (display_name IS NULL, handle IS NULL).
    const ssoOnly = await makeMember("r2-race-sso", "member");
    const upperSsoName = `APOLLO_${newId().slice(0, 4).toUpperCase()}`;
    await stmt(
      env.DB,
      "update users set name = ?1, display_name = null, handle = null where id = ?2",
    )
      .bind(upperSsoName, ssoOnly.userId)
      .run();

    const maya = await makeMember("r2-race-maya", "member", "Maya");
    const eOn = makeEnv(FLAGS_ON, fakeAi().AI);

    // 1. Uppercased teammate display_name (with handle = null) blocks both GET /handle and PATCH.
    const upperCheck = await api(
      app as never,
      `${R.assistantIdentityHandle}?handle=${encodeURIComponent(upperDisplay.toLowerCase())}`,
      leo.cookie,
      {},
      eOn,
    );
    expect(upperCheck.status).toBe(200);
    expect((await upperCheck.json()) as AssistantHandleCheck).toMatchObject({
      available: false,
      reason: "taken_member",
    });
    expect(
      (
        await api(
          app as never,
          R.assistantIdentity,
          leo.cookie,
          { method: "PATCH", body: { handle: upperDisplay.toLowerCase() } },
          eOn,
        )
      ).status,
    ).toBe(409);

    // SSO-only uppercased name also blocks both GET /handle and PATCH.
    expect(
      (await (
        await api(
          app as never,
          `${R.assistantIdentityHandle}?handle=${encodeURIComponent(upperSsoName.toLowerCase())}`,
          leo.cookie,
          {},
          eOn,
        )
      ).json()) as AssistantHandleCheck,
    ).toMatchObject({
      available: false,
      reason: "taken_member",
    });
    expect(
      (
        await api(
          app as never,
          R.assistantIdentity,
          leo.cookie,
          { method: "PATCH", body: { handle: upperSsoName.toLowerCase() } },
          eOn,
        )
      ).status,
    ).toBe(409);

    // 2. Interleaved concurrent race: Maya claims `raceHandle` in `users` WHILE Leo's PATCH
    //    is paused inside the bus snapshot callback -> Leo's PATCH MUST return 409 with zero partial write!
    await stmt(
      eOn.DB,
      `insert into bus_machines (id, user_id, label, token_hash, created_at, last_used_at)
       values (?1, ?2, 'mac', ?3, ?4, ?4)`,
    )
      .bind(newId(), leo.userId, `hash-${newId()}`, Date.now())
      .run();

    const raceHandle = `Race_${newId().slice(0, 4)}`;
    let didInterleave = false;
    const raceEnv: Env = {
      ...eOn,
      BUS_HUB: {
        idFromName: () => "hub-race",
        get: () => ({
          async snapshot() {
            if (!didInterleave) {
              didInterleave = true;
              await setDisplayName(
                eOn,
                maya.userId,
                { handle: raceHandle.toLowerCase() },
                { checkAssistantHandles: true },
              );
            }
            return { connected: ["m1"], agents: [], roles: [] };
          },
        }),
      } as unknown as Env["BUS_HUB"],
    };

    // Combined handle + avatar PATCH losing the race must NOT write either handle or avatar.
    const leoRaceRes = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      {
        method: "PATCH",
        body: {
          handle: raceHandle,
          avatar: { kind: "animal", animal: "fox", color: 3 },
        },
      },
      raceEnv,
    );
    expect(didInterleave).toBe(true);
    expect(leoRaceRes.status).toBe(409);

    // Verify ZERO partial write on Leo's assistant_prefs and Maya cleanly owns the handle.
    const leoRow = await stmt(
      eOn.DB,
      "select handle, handle_lower, avatar_kind, avatar_animal from assistant_prefs where user_id = ?1",
    )
      .bind(leo.userId)
      .first<{
        handle: string | null;
        handle_lower: string | null;
        avatar_kind: string | null;
        avatar_animal: string | null;
      }>();
    expect(leoRow?.handle_lower ?? null).toBeNull();
    expect(leoRow?.avatar_animal ?? null).toBeNull();
    const mayaRow = await stmt(eOn.DB, "select handle from users where id = ?1")
      .bind(maya.userId)
      .first<{ handle: string | null }>();
    expect(mayaRow?.handle).toBe(raceHandle.toLowerCase());

    // 3. Reverse direction: Leo claims `raceHandle2` first -> Maya's setDisplayName MUST fail with 409.
    const raceHandle2 = `RaceTwo_${newId().slice(0, 4)}`;
    const leoWin = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { handle: raceHandle2 } },
      raceEnv,
    );
    expect(leoWin.status).toBe(200);
    await expect(
      setDisplayName(
        eOn,
        maya.userId,
        { handle: raceHandle2.toLowerCase() },
        { checkAssistantHandles: true },
      ),
    ).rejects.toThrow(/is taken/);
  });

  it("R2-2: fails closed on throwing bus role lookup and checks owners beyond 50 without per-keystroke fanout", async () => {
    const leo = await makeMember("r2-bus-leo", "owner", "Leo");
    const eOn = makeEnv(FLAGS_ON, fakeAi().AI);

    // Seed a connected machine for Leo and make the hub throw.
    await stmt(
      eOn.DB,
      `insert into bus_machines (id, user_id, label, token_hash, created_at, last_used_at)
       values (?1, ?2, 'mac', ?3, ?4, ?4)`,
    )
      .bind(newId(), leo.userId, `hash-${newId()}`, Date.now())
      .run();

    const throwingEnv: Env = {
      ...eOn,
      BUS_HUB: {
        idFromName: () => "hub-throw",
        get: () => ({
          async snapshot() {
            throw new Error("DO unavailable");
          },
        }),
      } as unknown as Env["BUS_HUB"],
    };

    const candidate = `Orion_${newId().slice(0, 4)}`;
    const getFail = await api(
      app as never,
      `${R.assistantIdentityHandle}?handle=${candidate}`,
      leo.cookie,
      {},
      throwingEnv,
    );
    expect(getFail.status).toBe(503);

    const patchFail = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { handle: candidate } },
      throwingEnv,
    );
    expect(patchFail.status).toBe(503);

    // Seed 55 distinct workspace members with connected bus machines (beyond the old 50-owner cap);
    // owner #55 holds active role `Scout_<tag>`.
    const now = Date.now();
    const scoutRole = `Scout_${newId().slice(0, 4)}`;
    const ownerIds: string[] = [];
    for (let i = 0; i < 55; i++) {
      const uid = newId();
      ownerIds.push(uid);
      await stmt(
        eOn.DB,
        `insert into users (id, email, name, role, created_at)
         values (?1, ?2, ?3, 'member', ?4)`,
      )
        .bind(uid, `bus55-${i}-${uid.slice(0, 4)}@x.com`, `BusUser${i}`, now)
        .run();
      await stmt(
        eOn.DB,
        `insert into bus_machines (id, user_id, label, token_hash, created_at, last_used_at)
         values (?1, ?2, 'mac', ?3, ?4, ?4)`,
      )
        .bind(newId(), uid, `tok-${uid}`, now)
        .run();
    }
    const targetOwnerId = ownerIds[54] as string;
    let hubSnapshotCalls = 0;
    const manyHubsEnv: Env = {
      ...eOn,
      BUS_HUB: {
        idFromName: (name: string) => name,
        get: (hubId: unknown) => ({
          async snapshot() {
            hubSnapshotCalls++;
            const idStr = String(hubId);
            if (idStr.includes(targetOwnerId)) {
              return {
                connected: ["m55"],
                agents: [],
                roles: [
                  {
                    id: "role-55",
                    name: scoutRole,
                    namespace: "oa",
                    autoName: false,
                  },
                ],
              };
            }
            return { connected: ["m"], agents: [], roles: [] };
          },
        }),
      } as unknown as Env["BUS_HUB"],
    };

    // Owner #55's role MUST block both availability check and PATCH!
    const scoutCheck = await api(
      app as never,
      `${R.assistantIdentityHandle}?handle=${scoutRole.toLowerCase()}`,
      leo.cookie,
      {},
      manyHubsEnv,
    );
    expect(scoutCheck.status).toBe(200);
    expect((await scoutCheck.json()) as AssistantHandleCheck).toMatchObject({
      available: false,
      reason: "reserved_role",
    });
    expect(hubSnapshotCalls).toBeGreaterThanOrEqual(55);

    // Subsequent keystroke GET /handle within TTL performs ZERO hub RPCs (served from D1 sync cache)!
    const callsAfterWarm = hubSnapshotCalls;
    const secondKeystroke = await api(
      app as never,
      `${R.assistantIdentityHandle}?handle=${candidate}`,
      leo.cookie,
      {},
      manyHubsEnv,
    );
    expect(secondKeystroke.status).toBe(200);
    expect(
      (await secondKeystroke.json()) as AssistantHandleCheck,
    ).toMatchObject({
      available: true,
      reason: "ok",
    });
    expect(hubSnapshotCalls).toBe(callsAfterWarm);

    // PATCH claiming owner #55's role MUST return 409 conflict.
    const scoutPatch = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { handle: scoutRole } },
      manyHubsEnv,
    );
    expect(scoutPatch.status).toBe(409);

    // Clean up synthetic bus_machines so later tests in the file don't pay extra hub calls.
    for (const uid of ownerIds) {
      await stmt(eOn.DB, "delete from bus_machines where user_id = ?1")
        .bind(uid)
        .run();
    }
    await stmt(eOn.DB, "delete from bus_machines where user_id = ?1")
      .bind(leo.userId)
      .run();
  });

  it("R2-3: concurrent handle-only PATCH and avatar updates never clobber each other in either order", async () => {
    const leo = await makeMember("r2-lost-leo", "owner", "Leo");
    const eOn = makeEnv(FLAGS_ON, fakeAi().AI);

    await stmt(
      eOn.DB,
      `insert into bus_machines (id, user_id, label, token_hash, created_at, last_used_at)
       values (?1, ?2, 'mac', ?3, ?4, ?4)`,
    )
      .bind(newId(), leo.userId, `hash-${newId()}`, Date.now())
      .run();

    // Order A: handle-only PATCH pauses inside bus snapshot while animal avatar (owl) commits.
    const h1 = `Atlas_${newId().slice(0, 4)}`;
    let ranOwl = false;
    const envOrderA: Env = {
      ...eOn,
      BUS_HUB: {
        idFromName: () => "hub-a",
        get: () => ({
          async snapshot() {
            if (!ranOwl) {
              ranOwl = true;
              const owlRes = await api(
                app as never,
                R.assistantIdentity,
                leo.cookie,
                {
                  method: "PATCH",
                  body: { avatar: { kind: "animal", animal: "owl", color: 4 } },
                },
                eOn,
              );
              expect(owlRes.status).toBe(200);
            }
            return { connected: ["m1"], agents: [], roles: [] };
          },
        }),
      } as unknown as Env["BUS_HUB"],
    };

    const resA = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { handle: h1 } },
      envOrderA,
    );
    expect(ranOwl).toBe(true);
    expect(resA.status).toBe(200);
    expect((await resA.json()) as AssistantIdentity).toMatchObject({
      handle: h1,
      avatar: { kind: "animal", animal: "owl", color: 4 },
    });

    // Order B: handle-only PATCH pauses inside bus snapshot while custom PNG upload commits.
    const h2 = `Echo_${newId().slice(0, 4)}`;
    let ranUpload = false;
    const envOrderB: Env = {
      ...eOn,
      BUS_HUB: {
        idFromName: () => "hub-b",
        get: () => ({
          async snapshot() {
            if (!ranUpload) {
              ranUpload = true;
              const upRes = await putRawAvatar(
                eOn,
                leo.cookie,
                png(),
                "image/png",
              );
              expect(upRes.status).toBe(200);
            }
            return { connected: ["m1"], agents: [], roles: [] };
          },
        }),
      } as unknown as Env["BUS_HUB"],
    };

    const resB = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      { method: "PATCH", body: { handle: h2 } },
      envOrderB,
    );
    expect(ranUpload).toBe(true);
    expect(resB.status).toBe(200);
    const idB = (await resB.json()) as AssistantIdentity;
    expect(idB.handle).toBe(h2);
    expect(idB.avatar.kind).toBe("upload");

    // Order C: avatar-only PATCH (fox) preserves `h2` without touching handle.
    const resC = await api(
      app as never,
      R.assistantIdentity,
      leo.cookie,
      {
        method: "PATCH",
        body: { avatar: { kind: "animal", animal: "fox", color: 6 } },
      },
      eOn,
    );
    expect(resC.status).toBe(200);
    expect((await resC.json()) as AssistantIdentity).toMatchObject({
      handle: h2,
      avatar: { kind: "animal", animal: "fox", color: 6 },
    });

    await stmt(eOn.DB, "delete from bus_machines where user_id = ?1")
      .bind(leo.userId)
      .run();
  });

  it("R2-4: preserves author-time Assistant handle & avatar on posted comments across renames, avatar switches, deleted uploads, and flag-off", async () => {
    const leoName = `LeoHist${newId().slice(0, 4)}`;
    const leo = await makeMember("r2-hist-leo", "owner", leoName);
    const maya = await makeMember(
      "r2-hist-maya",
      "member",
      `MayaHist${newId().slice(0, 4)}`,
    );
    const eOn = makeEnv(FLAGS_ON, fakeAi().AI);
    const eOff = makeEnv(FLAGS_OFF, fakeAi().AI);

    const jarvis = `Jarvis_${newId().slice(0, 4)}`;
    const nova = `Nova_${newId().slice(0, 4)}`;

    // 1. Set Leo's assistant to Jarvis + owl (color 4).
    expect(
      (
        await api(
          app as never,
          R.assistantIdentity,
          leo.cookie,
          {
            method: "PATCH",
            body: {
              handle: jarvis,
              avatar: { kind: "animal", animal: "owl", color: 4 },
            },
          },
          eOn,
        )
      ).status,
    ).toBe(200);

    const page = await publish(
      eOn,
      leo.member,
      {
        title: "Historical Authorship Page",
        format: "html",
        content: "<p>Immutable history</p>",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );
    await putShare(eOn, leo.member, page.id, {
      email: maya.email,
      role: "editor",
    });

    const leoJob = await mintHostedAiJobCaller(eOn, leo.userId);
    if (!leoJob) throw new Error("expected job caller");

    // Leo mentions @Jarvis, and Jarvis (owl) posts reply #1.
    const thread = await addThread(
      eOn,
      { id: page.id, format: "html", currentVersion: 1 },
      { kind: "user", id: leo.userId, typed: true },
      {
        userId: leo.userId,
        short: null,
        caller: leoJob.caller,
        moderator: true,
        owner: true,
      },
      {
        anchor: { kind: "note" },
        body: `@${jarvis} summarize v1`,
        mentions: [{ key: HOSTED_AI_AGENT_KEY }],
      },
    );
    const reply1 = await addReply(
      eOn,
      page.id,
      thread.id,
      { kind: "user", id: leo.userId, agent: hostedAiAgentAttr() },
      {
        userId: leo.userId,
        short: null,
        agent: hostedAiAgentAttr(),
        caller: leoJob.caller,
        moderator: true,
        owner: true,
      },
      "Reply from Jarvis.",
    );

    // 2. Rename Jarvis -> Nova AND switch owl -> fox (color 7).
    expect(
      (
        await api(
          app as never,
          R.assistantIdentity,
          leo.cookie,
          {
            method: "PATCH",
            body: {
              handle: nova,
              avatar: { kind: "animal", animal: "fox", color: 7 },
            },
          },
          eOn,
        )
      ).status,
    ).toBe(200);

    // Post reply #2 as Nova (fox).
    const reply2 = await addReply(
      eOn,
      page.id,
      thread.id,
      { kind: "user", id: leo.userId, agent: hostedAiAgentAttr() },
      {
        userId: leo.userId,
        short: null,
        agent: hostedAiAgentAttr(),
        caller: leoJob.caller,
        moderator: true,
        owner: true,
      },
      "Reply from Nova.",
    );

    // 3. Reread as Maya (flag ON): reply #1 MUST STILL show Jarvis + owl; reply #2 shows Nova + fox!
    const mayaThreadsOn = (await (
      await api(app as never, R.comments(page.id), maya.cookie, {}, eOn)
    ).json()) as { threads: CommentThread[] };
    const tOn = mayaThreadsOn.threads.find((t) => t.id === thread.id);
    const r1On = tOn?.comments.find((c) => c.id === reply1.id);
    const r2On = tOn?.comments.find((c) => c.id === reply2.id);

    expect(r1On?.author).toMatchObject({
      kind: "agent",
      id: leo.userId,
      name: jarvis,
      for: leoName,
      hosted: true,
      animal: { id: "owl", color: 4 },
      avatar: { kind: "animal", animal: "owl", color: 4 },
    });
    expect(r2On?.author).toMatchObject({
      kind: "agent",
      id: leo.userId,
      name: nova,
      for: leoName,
      hosted: true,
      animal: { id: "fox", color: 7 },
      avatar: { kind: "animal", animal: "fox", color: 7 },
    });
    // Original human comment mention stays `@Jarvis` (not rewritten to `@Nova`).
    expect(tOn?.comments[0]?.body).toBe(`@${jarvis} summarize v1`);

    // 4. Reread as Maya with flag OFF: BOTH historical replies mask cleanly to `Assistant` + default mark,
    //    and `@Jarvis` in the body masks cleanly to `@Assistant`!
    const mayaThreadsOff = (await (
      await api(app as never, R.comments(page.id), maya.cookie, {}, eOff)
    ).json()) as { threads: CommentThread[] };
    const tOff = mayaThreadsOff.threads.find((t) => t.id === thread.id);
    const r1Off = tOff?.comments.find((c) => c.id === reply1.id);
    const r2Off = tOff?.comments.find((c) => c.id === reply2.id);
    expect(r1Off?.author).toMatchObject({
      kind: "agent",
      id: leo.userId,
      name: "Assistant",
      for: leoName,
      hosted: true,
    });
    expect(r1Off?.author.avatar).toBeUndefined();
    expect(r2Off?.author).toMatchObject({
      kind: "agent",
      id: leo.userId,
      name: "Assistant",
      for: leoName,
      hosted: true,
    });
    expect(r2Off?.author.avatar).toBeUndefined();
    expect(tOff?.comments[0]?.body).toBe("@Assistant summarize v1");

    // 5. Upload a custom PNG avatar (v=1) for Nova, post reply #3, then replace/delete the upload:
    //    reply #3 gracefully falls back to default mark (no broken URL) and old `?v=1` returns 404!
    const up1Res = await putRawAvatar(eOn, leo.cookie, png(), "image/png");
    expect(up1Res.status).toBe(200);
    const up1 = (await up1Res.json()) as AssistantIdentity;
    if (up1.avatar.kind !== "upload") throw new Error("expected upload");
    const v1Url = up1.avatar.url;
    const v1Num = up1.avatar.version;

    const reply3 = await addReply(
      eOn,
      page.id,
      thread.id,
      { kind: "user", id: leo.userId, agent: hostedAiAgentAttr() },
      {
        userId: leo.userId,
        short: null,
        agent: hostedAiAgentAttr(),
        caller: leoJob.caller,
        moderator: true,
        owner: true,
      },
      "Reply with uploaded avatar.",
    );

    // While v1 upload is current, reply #3 serves v1 upload URL and GET returns 200.
    const beforeDel = (await (
      await api(app as never, R.comments(page.id), maya.cookie, {}, eOn)
    ).json()) as { threads: CommentThread[] };
    const r3Before = beforeDel.threads
      .find((t) => t.id === thread.id)
      ?.comments.find((c) => c.id === reply3.id);
    expect(r3Before?.author).toMatchObject({
      name: nova,
      avatar: { kind: "upload", url: v1Url, version: v1Num },
    });
    expect((await api(app as never, v1Url, maya.cookie, {}, eOn)).status).toBe(
      200,
    );

    // Replace upload with a new PNG (v2): old `?v=1` MUST return 404 (never serve v2!),
    // and reply #3 gracefully falls back to default mark while preserving `name: nova`!
    const up2Res = await putRawAvatar(eOn, leo.cookie, png(), "image/png");
    expect(up2Res.status).toBe(200);
    expect((await api(app as never, v1Url, maya.cookie, {}, eOn)).status).toBe(
      404,
    );

    const afterReplace = (await (
      await api(app as never, R.comments(page.id), maya.cookie, {}, eOn)
    ).json()) as { threads: CommentThread[] };
    const r3After = afterReplace.threads
      .find((t) => t.id === thread.id)
      ?.comments.find((c) => c.id === reply3.id);
    expect(r3After?.author).toMatchObject({
      kind: "agent",
      id: leo.userId,
      name: nova,
      for: leoName,
      hosted: true,
    });
    expect(r3After?.author.avatar).toBeUndefined();
  });

  it("R3-1: large workspace (101 owners) makes bounded forward progress across calls, converges to 200 for unused handle, and rejects a role in the last batch", async () => {
    const leo = await makeMember("r3-101-leo", "owner", "Leo");
    const eOn = makeEnv(FLAGS_ON, fakeAi().AI);
    const now = Date.now();

    // Seed caller + 100 other distinct machine owners = 101 connected owners total.
    await stmt(
      eOn.DB,
      `insert into bus_machines (id, user_id, label, token_hash, created_at, last_used_at)
       values (?1, ?2, 'mac', ?3, ?4, ?4)`,
    )
      .bind(newId(), leo.userId, `tok-leo-${newId()}`, now)
      .run();

    const otherOwnerIds: string[] = [];
    for (let i = 0; i < 100; i++) {
      const uid = newId();
      otherOwnerIds.push(uid);
      await stmt(
        eOn.DB,
        `insert into users (id, email, name, role, created_at)
         values (?1, ?2, ?3, 'member', ?4)`,
      )
        .bind(uid, `bus101-${i}-${uid.slice(0, 4)}@x.com`, `Owner${i}`, now)
        .run();
      await stmt(
        eOn.DB,
        `insert into bus_machines (id, user_id, label, token_hash, created_at, last_used_at)
         values (?1, ?2, 'mac', ?3, ?4, ?4)`,
      )
        .bind(newId(), uid, `tok-${uid}`, now)
        .run();
    }

    // Pick the lexicographically LAST user_id so it is guaranteed to sit in batch 2
    // (`order by coalesce(s.synced_at, 0) asc, m.user_id asc`)!
    const allOwnerIds = [leo.userId, ...otherOwnerIds].sort();
    const lastBatchOwnerId = allOwnerIds[allOwnerIds.length - 1] as string;
    const lastBatchRole = `Vanguard_${newId().slice(0, 4)}`;
    const freeHandle = `Zephyr_${newId().slice(0, 4)}`;

    const seenHubs: string[] = [];
    const env101: Env = {
      ...eOn,
      BUS_HUB: {
        idFromName: (name: string) => name,
        get: (hubId: unknown) => ({
          async snapshot() {
            const idStr = String(hubId);
            seenHubs.push(idStr);
            if (idStr.includes(lastBatchOwnerId)) {
              return {
                connected: ["m-last"],
                agents: [],
                roles: [
                  {
                    id: "role-last-batch",
                    name: lastBatchRole,
                    namespace: "oa",
                    autoName: false,
                  },
                ],
              };
            }
            return { connected: ["m"], agents: [], roles: [] };
          },
        }),
      } as unknown as Env["BUS_HUB"],
    };

    try {
      // Call 1 (PATCH claiming the role in batch 2): MUST sync batch 1 (100 owners) and fail closed (503),
      // NEVER returning 200 before batch 2 is synced and NEVER making 0 snapshot calls!
      const p1 = await api(
        app as never,
        R.assistantIdentity,
        leo.cookie,
        { method: "PATCH", body: { handle: lastBatchRole } },
        env101,
      );
      expect(p1.status).toBe(503);
      expect(seenHubs.length).toBe(100);

      // Call 2 (PATCH claiming the role in batch 2): syncs the remaining owner (#101), discovers the role,
      // and rejects with 409 conflict!
      const p2 = await api(
        app as never,
        R.assistantIdentity,
        leo.cookie,
        { method: "PATCH", body: { handle: lastBatchRole } },
        env101,
      );
      expect(p2.status).toBe(409);
      expect(seenHubs.length).toBe(101);

      // GET /handle for the last-batch role now returns unavailable cleanly from D1 with 0 extra hub calls.
      const gRole = await api(
        app as never,
        `${R.assistantIdentityHandle}?handle=${lastBatchRole.toLowerCase()}`,
        leo.cookie,
        {},
        env101,
      );
      expect(gRole.status).toBe(200);
      expect((await gRole.json()) as AssistantHandleCheck).toMatchObject({
        available: false,
        reason: "reserved_role",
      });
      expect(seenHubs.length).toBe(101);

      // Now that all 101 owners have converged, PATCH for an unused handle succeeds with 200!
      const pFree = await api(
        app as never,
        R.assistantIdentity,
        leo.cookie,
        { method: "PATCH", body: { handle: freeHandle } },
        env101,
      );
      expect(pFree.status).toBe(200);
      expect(((await pFree.json()) as AssistantIdentity).handle).toBe(
        freeHandle,
      );
      expect(seenHubs.length).toBe(101);

      // Also verify direct 2-call convergence from cold state for an unused handle:
      // Call 1 returns 503 after syncing 100 owners; Call 2 syncs owner #101 and returns 200!
      for (const uid of allOwnerIds) {
        await stmt(
          eOn.DB,
          "delete from workspace_bus_role_sync where user_id = ?1",
        )
          .bind(uid)
          .run();
      }
      seenHubs.length = 0;
      const freeHandle2 = `Solstice_${newId().slice(0, 4)}`;
      const cold1 = await api(
        app as never,
        R.assistantIdentity,
        leo.cookie,
        { method: "PATCH", body: { handle: freeHandle2 } },
        env101,
      );
      expect(cold1.status).toBe(503);
      expect(seenHubs.length).toBe(100);

      const cold2 = await api(
        app as never,
        R.assistantIdentity,
        leo.cookie,
        { method: "PATCH", body: { handle: freeHandle2 } },
        env101,
      );
      expect(cold2.status).toBe(200);
      expect(((await cold2.json()) as AssistantIdentity).handle).toBe(
        freeHandle2,
      );
      expect(seenHubs.length).toBe(101);
    } finally {
      for (const uid of allOwnerIds) {
        await stmt(eOn.DB, "delete from bus_machines where user_id = ?1")
          .bind(uid)
          .run();
        await stmt(
          eOn.DB,
          "delete from workspace_bus_role_sync where user_id = ?1",
        )
          .bind(uid)
          .run();
        await stmt(eOn.DB, "delete from workspace_bus_roles where user_id = ?1")
          .bind(uid)
          .run();
      }
    }
  });
});
