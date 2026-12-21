// #4143 Slice 3: Real-Time Multi-Editor Sync Durable Object & Live Presence
// behind Quonfig `artifacts.inline_edit`. Zero sleeps.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  INLINE_EDIT_FLAG,
  INLINE_EDIT_LIMITS,
  INLINE_EDIT_ROOM_LIMITS,
  type InlineEditClientMessage,
  type InlineEditLocator,
  type InlineEditServerMessage,
  InlineEditServerMessageSchema,
  newId,
  R,
  type VersionInfo,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import {
  INLINE_EDIT_CONTENT_HASH_HEADER,
  INLINE_EDIT_TAG,
  INLINE_EDIT_USER_HEADER,
  INLINE_EDIT_VERSION_HEADER,
  InlineEditRoom,
  type InlineEditRoomHost,
} from "../src/inline-edit/room.js";
import {
  createSealedFolder,
  createSealedPage,
} from "../src/page-reads/index.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import { installDelivery } from "../src/services/bus-delivery.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { fetchAndWait, login } from "./helpers.js";

const app = createApp();

const SAMPLE_HTML = `<!DOCTYPE html>
<html>
<head>
  <!-- Keep head comment -->
  <style>.hero { font-weight: 700; }</style>
</head>
<body>
  <h1 data-oa-id="h1">Initial Title</h1>
  <p data-oa-id="p1">Initial body copy.</p>
  <script>window.__untouched = 42;</script>
</body>
</html>
`;

const SAMPLE_MD = `---
title: Live MD
---

# Live Heading

Initial paragraph text.
`;

type TestSock = {
  ws: WebSocket;
  frames: InlineEditServerMessage[];
  send: (msg: InlineEditClientMessage) => void;
  sendRaw: (raw: string) => void;
  next: () => Promise<InlineEditServerMessage>;
  waitFor: <T extends InlineEditServerMessage["type"]>(
    type: T,
  ) => Promise<Extract<InlineEditServerMessage, { type: T }>>;
  closed: Promise<{ code: number; reason: string }>;
  close: (code?: number, reason?: string) => void;
};

function wrapSocket(ws: WebSocket): TestSock {
  const frames: InlineEditServerMessage[] = [];
  const waiters: Array<(msg: InlineEditServerMessage) => void> = [];
  let cursor = 0;

  ws.addEventListener("message", (ev) => {
    const parsed = InlineEditServerMessageSchema.parse(
      JSON.parse(String(ev.data)),
    );
    frames.push(parsed);
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
  });

  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (ev) => {
      const ce = ev as CloseEvent;
      resolve({ code: ce.code, reason: ce.reason });
    });
  });

  ws.accept();

  const next = (): Promise<InlineEditServerMessage> => {
    const idx = cursor++;
    const existing = frames[idx];
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      waiters.push(resolve);
    });
  };

  const waitFor = async <T extends InlineEditServerMessage["type"]>(
    type: T,
  ): Promise<Extract<InlineEditServerMessage, { type: T }>> => {
    while (true) {
      const msg = await next();
      if (msg.type === type) {
        return msg as Extract<InlineEditServerMessage, { type: T }>;
      }
    }
  };

  return {
    ws,
    frames,
    send: (msg) => ws.send(JSON.stringify(msg)),
    sendRaw: (raw) => ws.send(raw),
    next,
    waitFor,
    closed,
    close: (code = 1000, reason = "test") => {
      try {
        ws.close(code, reason);
      } catch {
        // already closed
      }
    },
  };
}

function sendReq(
  targetEnv: Env,
  path: string,
  auth: string | null,
  opts: {
    method?: string;
    upgrade?: boolean;
    origin?: string;
    body?: unknown;
  } = {},
) {
  const headers = new Headers();
  if (opts.upgrade) headers.set("upgrade", "websocket");
  if (opts.origin !== undefined) headers.set("origin", opts.origin);
  if (auth) {
    if (auth.startsWith("oa_pat_") || auth.startsWith("Bearer ")) {
      headers.set(
        "authorization",
        auth.startsWith("Bearer ") ? auth : `Bearer ${auth}`,
      );
    } else {
      headers.set("cookie", auth);
      if (opts.method && opts.method !== "GET" && opts.method !== "HEAD") {
        headers.set("x-oa-request", "1");
      }
    }
  }
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(opts.body);
  }
  return fetchAndWait(
    app,
    new Request(`http://app.localhost${path}`, {
      method: opts.method ?? "GET",
      headers,
      body,
    }),
    targetEnv,
  );
}

describe("inline edit live sync room (#4143 slice 3)", () => {
  const tag = newId()
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase()
    .slice(0, 8);

  const prevFlagOverrides = (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES;
  let owner: { cookie: string; userId: string; email: string };
  let editor: { cookie: string; userId: string; email: string };
  let editor2: { cookie: string; userId: string; email: string };
  let viewer: { cookie: string; userId: string; email: string };
  let commenter: { cookie: string; userId: string; email: string };
  let guest: { cookie: string; userId: string; email: string };
  let stranger: { cookie: string; userId: string; email: string };
  let ownerReadOnlyPat: string;
  let ownerFullPat: string;

  beforeAll(async () => {
    owner = {
      ...(await login(`ier-owner-${tag}@x.com`, "owner")),
      email: `ier-owner-${tag}@x.com`,
    };
    editor = {
      ...(await login(`ier-editor-${tag}@x.com`, "member")),
      email: `ier-editor-${tag}@x.com`,
    };
    editor2 = {
      ...(await login(`ier-editor2-${tag}@x.com`, "member")),
      email: `ier-editor2-${tag}@x.com`,
    };
    viewer = {
      ...(await login(`ier-viewer-${tag}@x.com`, "member")),
      email: `ier-viewer-${tag}@x.com`,
    };
    commenter = {
      ...(await login(`ier-commenter-${tag}@x.com`, "member")),
      email: `ier-commenter-${tag}@x.com`,
    };
    guest = {
      ...(await login(`ier-guest-${tag}@x.com`, "guest")),
      email: `ier-guest-${tag}@x.com`,
    };
    stranger = {
      ...(await login(`ier-stranger-${tag}@x.com`, "member")),
      email: `ier-stranger-${tag}@x.com`,
    };
    await env.DB.prepare("update users set display_name = ? where id = ?")
      .bind("Leo Urbina", owner.userId)
      .run();
    await env.DB.prepare("update users set display_name = ? where id = ?")
      .bind("Alex Rivera", editor.userId)
      .run();
    await env.DB.prepare("update users set display_name = ? where id = ?")
      .bind("Sam Chen", editor2.userId)
      .run();
    ownerReadOnlyPat = (
      await createPat(env, owner.userId, `ier-ro-${tag}`, "read")
    ).token;
    ownerFullPat = (await createPat(env, owner.userId, `ier-rw-${tag}`, "full"))
      .token;
  });

  afterAll(() => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES = prevFlagOverrides;
  });

  async function withFlagOn<T>(fn: () => Promise<T>): Promise<T> {
    const prev = (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES;
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `${INLINE_EDIT_FLAG}=true`;
    try {
      return await fn();
    } finally {
      (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES = prev;
    }
  }

  async function createArtifact(
    format: "html" | "markdown" | "code" = "html",
    content = format === "markdown" ? SAMPLE_MD : SAMPLE_HTML,
  ): Promise<string> {
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");
    const pub = await publish(
      env,
      member as never,
      {
        title: `Live Room ${format} ${tag}`,
        format,
        ...(format === "code" ? { language: "ts" } : {}),
        content: format === "code" ? "export const x = 1;\n" : content,
      } as never,
      null,
      undefined,
      "create",
    );
    return pub.id;
  }

  async function shareAllRoles(id: string): Promise<void> {
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");
    await putShare(env, member as never, id, {
      email: editor.email,
      role: "editor",
    });
    await putShare(env, member as never, id, {
      email: editor2.email,
      role: "editor",
    });
    await putShare(env, member as never, id, {
      email: viewer.email,
      role: "viewer",
    });
    await putShare(env, member as never, id, {
      email: commenter.email,
      role: "commenter",
    });
    await putShare(env, member as never, id, {
      email: guest.email,
      role: "editor",
    });
  }

  async function openRoom(id: string, cookie: string): Promise<TestSock> {
    const res = await sendReq(env, R.inlineEditWs(id), cookie, {
      upgrade: true,
    });
    expect(res.status).toBe(101);
    const ws = (res as Response & { webSocket?: WebSocket }).webSocket;
    if (!ws) throw new Error("missing client WebSocket");
    return wrapSocket(ws);
  }

  async function cleanupAlarm(id: string): Promise<void> {
    const stub = runtimeStub(
      env,
      id,
    ) as unknown as DurableObjectStub<ArtifactRuntime>;
    await runInDurableObject(stub, async (_rt: ArtifactRuntime, state) => {
      await state.storage.deleteAlarm();
    });
  }

  it("fails closed with 404 when artifacts.inline_edit is OFF", async () => {
    const id = await createArtifact("html");
    const offEnv: Env = {
      ...(env as object),
      FLAG_OVERRIDES: undefined,
    } as Env;
    const res = await sendReq(offEnv, R.inlineEditWs(id), owner.cookie, {
      upgrade: true,
    });
    expect(res.status).toBe(404);
  });

  it("strictly enforces Owner/Editor-only interactive ACL, CSRF Origin, upgrade, format, and sealed-page checks", async () => {
    const htmlId = await createArtifact("html");
    await shareAllRoles(htmlId);
    const codeId = await createArtifact("code");

    await withFlagOn(async () => {
      // Unauthenticated -> 401
      const anonRes = await sendReq(env, R.inlineEditWs(htmlId), null, {
        upgrade: true,
      });
      expect(anonRes.status).toBe(401);

      // Stranger -> 404 (no existence oracle)
      const strangerRes = await sendReq(
        env,
        R.inlineEditWs(htmlId),
        stranger.cookie,
        { upgrade: true },
      );
      expect(strangerRes.status).toBe(404);

      // Viewer -> 403 forbidden
      const viewerRes = await sendReq(
        env,
        R.inlineEditWs(htmlId),
        viewer.cookie,
        { upgrade: true },
      );
      expect(viewerRes.status).toBe(403);

      // Commenter -> 403 forbidden
      const commenterRes = await sendReq(
        env,
        R.inlineEditWs(htmlId),
        commenter.cookie,
        { upgrade: true },
      );
      expect(commenterRes.status).toBe(403);

      // Hosted (HOSTED=1): guest (even with editor share) -> 403/404 rejected
      const hostedGuestRes = await sendReq(
        { ...env, HOSTED: "1" },
        R.inlineEditWs(htmlId),
        guest.cookie,
        { upgrade: true },
      );
      expect([403, 404]).toContain(hostedGuestRes.status);

      // Self-hosted (#5619): guest with explicit editor share connects (101)
      const selfHostedGuestRes = await sendReq(
        env,
        R.inlineEditWs(htmlId),
        guest.cookie,
        { upgrade: true },
      );
      expect(selfHostedGuestRes.status).toBe(101);
      expect(selfHostedGuestRes.webSocket).toBeDefined();
      const guestSock = wrapSocket(selfHostedGuestRes.webSocket as WebSocket);
      await guestSock.waitFor("hello");
      guestSock.close(1000, "done");
      await guestSock.closed;

      // Read-only PAT -> 403 insufficient_scope
      const roRes = await sendReq(
        env,
        R.inlineEditWs(htmlId),
        ownerReadOnlyPat,
        { upgrade: true },
      );
      expect(roRes.status).toBe(403);

      // Full write PAT -> 403 human_session_required
      const patRes = await sendReq(env, R.inlineEditWs(htmlId), ownerFullPat, {
        upgrade: true,
      });
      expect(patRes.status).toBe(403);
      expect(
        ((await patRes.json()) as { error: { code: string } }).error.code,
      ).toBe("human_session_required");

      // Cross-site Origin -> 403 csrf
      const csrfRes = await sendReq(env, R.inlineEditWs(htmlId), owner.cookie, {
        upgrade: true,
        origin: "https://evil.example.com",
      });
      expect(csrfRes.status).toBe(403);

      // Missing Upgrade header by owner -> 426
      const noUpgradeRes = await sendReq(
        env,
        R.inlineEditWs(htmlId),
        owner.cookie,
      );
      expect(noUpgradeRes.status).toBe(426);

      // Unsupported format (code) -> 400 unsupported_format
      const codeRes = await sendReq(env, R.inlineEditWs(codeId), owner.cookie, {
        upgrade: true,
      });
      expect(codeRes.status).toBe(400);
      expect(
        ((await codeRes.json()) as { error: { code: string } }).error.code,
      ).toBe("unsupported_format");

      // Sealed memory page -> 403 forbidden
      const ownerMember = await getUser(env, owner.userId);
      if (!ownerMember) throw new Error("missing owner");
      const sealedFolder = await createSealedFolder(
        env,
        owner.userId,
        null,
        `Mem-${tag}`,
      );
      const sealedPage = await createSealedPage(
        env,
        ownerMember,
        sealedFolder.id,
        {
          title: "Sealed Memory HTML",
          format: "html",
          content: SAMPLE_HTML,
        },
      );
      const sealedRes = await sendReq(
        env,
        R.inlineEditWs(sealedPage.id),
        owner.cookie,
        { upgrade: true },
      );
      expect(sealedRes.status).toBe(403);
    });
  });

  it("syncs live presence, focus, and patches between editors, replays live state to late joiners, coalesces persistence cleanly with zero oa-bus pings", async () => {
    const id = await createArtifact("html");
    await shareAllRoles(id);

    const busDeliveries: unknown[] = [];
    const prevDelivery = installDelivery({
      async deliver(_env, _userId, notice) {
        busDeliveries.push(notice);
        return "delivered";
      },
    });

    try {
      await withFlagOn(async () => {
        const sockA = await openRoom(id, owner.cookie);
        const helloA = await sockA.waitFor("hello");
        expect(helloA.baseVersion).toBe(1);
        expect(helloA.editors).toHaveLength(1);
        expect(helloA.editors[0]).toMatchObject({
          userId: owner.userId,
          displayName: "Leo Urbina",
          initials: "LU",
          focusedLeafId: null,
        });
        expect(helloA.liveLeaves).toEqual([]);

        // Editor B joins -> B sees [A, B], A gets presence update [A, B] with distinct colors.
        const sockB = await openRoom(id, editor.cookie);
        const helloB = await sockB.waitFor("hello");
        const presA = await sockA.waitFor("presence");
        expect(helloB.editors).toHaveLength(2);
        expect(presA.editors).toHaveLength(2);
        expect(helloB.editors[0]?.color).not.toBe(helloB.editors[1]?.color);

        // Editor A focuses h1 -> B receives focus immediately.
        sockA.send({
          type: "focus",
          leafId: "leaf-0",
          locator: { kind: "oa_id", oaId: "h1" },
        });
        const focusB = await sockB.waitFor("focus");
        expect(focusB).toMatchObject({
          editorKey: helloA.editorKey,
          userId: owner.userId,
          displayName: "Leo Urbina",
          initials: "LU",
          leafId: "leaf-0",
          locator: { kind: "oa_id", oaId: "h1" },
        });

        // Editor A types live patch -> B receives live patch immediately ("Everyone editing sees it as you type").
        sockA.send({
          type: "patch",
          leafId: "leaf-0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "Initial Title",
          afterText: "Live Collaborator Title",
          clientSeq: 1,
        });
        const patchB = await sockB.waitFor("patch");
        expect(patchB).toMatchObject({
          editorKey: helloA.editorKey,
          userId: owner.userId,
          leafId: "leaf-0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "Initial Title",
          afterText: "Live Collaborator Title",
          clientSeq: 1,
        });

        // Late-joining Editor C immediately receives the in-flight liveLeaves & current focus state!
        const sockC = await openRoom(id, editor2.cookie);
        const helloC = await sockC.waitFor("hello");
        expect(helloC.editors).toHaveLength(3);
        expect(
          helloC.editors.find((e) => e.editorKey === helloA.editorKey)
            ?.focusedLeafId,
        ).toBe("leaf-0");
        expect(helloC.liveLeaves).toEqual([
          {
            leafId: "leaf-0",
            locator: { kind: "oa_id", oaId: "h1" },
            baseText: "Initial Title",
            text: "Live Collaborator Title",
            updatedBy: helloA.editorKey,
          },
        ]);

        // Editor B edits p1 too before flush -> coalesced into a single v2 save!
        sockB.send({
          type: "patch",
          leafId: "leaf-1",
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: "Initial body copy.",
          afterText: "Collaborator body & <safe> text.",
          clientSeq: 1,
        });
        await sockA.waitFor("patch");
        await sockC.waitFor("patch");

        // Trigger explicit flush (Done/pause) -> persists 1 clean human version v2, broadcasts `saved` silently!
        sockA.send({ type: "flush", requestId: "fl-1" });
        const savedA = await sockA.waitFor("saved");
        const flushedA = await sockA.waitFor("flushed");
        const savedB = await sockB.waitFor("saved");
        const savedC = await sockC.waitFor("saved");
        expect(savedA.version).toBe(2);
        expect(savedA.coalesced).toBe(false);
        expect(savedA.ackedSeqs).toEqual({
          [helloA.editorKey]: [1],
          [helloB.editorKey]: [1],
        });
        expect(savedB.version).toBe(2);
        expect(savedC.version).toBe(2);
        expect(flushedA).toMatchObject({
          type: "flushed",
          requestId: "fl-1",
          ok: true,
          version: 2,
        });

        // Second pause in the SAME room session -> coalesces into v2 (`coalesced: true`), version list stays [2, 1]!
        sockB.send({
          type: "patch",
          leafId: "leaf-0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "Live Collaborator Title",
          afterText: "Coalesced Session Title",
          clientSeq: 2,
        });
        await sockA.waitFor("patch");
        sockB.send({ type: "flush", requestId: "fl-2" });
        const saved2A = await sockA.waitFor("saved");
        expect(saved2A.version).toBe(2);
        expect(saved2A.coalesced).toBe(true);

        // Verify raw HTML bytes preserve <style>, <script>, comment verbatim & escaped XSS.
        const fileRes = await sendReq(
          env,
          R.versionFile(id, 2, "index.html"),
          owner.cookie,
        );
        expect(fileRes.status).toBe(200);
        expect(await fileRes.text()).toBe(
          SAMPLE_HTML.replace(
            "Initial Title",
            "Coalesced Session Title",
          ).replace(
            "Initial body copy.",
            "Collaborator body &amp; &lt;safe&gt; text.",
          ),
        );

        // Version list has ONLY 2 versions (v2 coalesced, human-attributed, ZERO agent).
        const versionsRes = await sendReq(env, R.versions(id), owner.cookie);
        const versions = (await versionsRes.json()) as VersionInfo[];
        expect(versions.map((v) => v.version)).toEqual([2, 1]);
        expect(versions[0]?.agent).toBeNull();

        // Q4 quiet_default: ZERO unsolicited oa-bus notifications!
        expect(busDeliveries).toHaveLength(0);

        sockA.close();
        sockB.close();
        sockC.close();
        await Promise.all([sockA.closed, sockB.closed, sockC.closed]);
        await cleanupAlarm(id);
      });
    } finally {
      installDelivery(prevDelivery);
    }
  });

  it("flushes pending edits automatically when the last editor disconnects without clicking Done", async () => {
    const id = await createArtifact("markdown");

    await withFlagOn(async () => {
      const sock = await openRoom(id, owner.cookie);
      await sock.waitFor("hello");

      sock.send({
        type: "patch",
        leafId: "leaf-1",
        locator: { kind: "markdown_block", line: 7, blockKind: "paragraph" },
        beforeText: "Initial paragraph text.",
        afterText: "Saved on disconnect cleanly.",
        clientSeq: 1,
      });
      // Wait for server to process patch by round-tripping a ping/pong (zero sleep!).
      sock.send({ type: "ping" });
      await sock.waitFor("pong");

      // Disconnect immediately without calling `flush`.
      sock.close(1000, "tab_closed");
      await sock.closed;

      // Run DO microtasks cleanly via a quick read-only inspect on the stub.
      const stub = runtimeStub(
        env,
        id,
      ) as unknown as DurableObjectStub<ArtifactRuntime>;
      await runInDurableObject(stub, async (_rt: ArtifactRuntime) => {
        // Ensures webSocketClose promise chain inside DO has settled.
      });

      const versionsRes = await sendReq(env, R.versions(id), owner.cookie);
      const versions = (await versionsRes.json()) as VersionInfo[];
      expect(versions.map((v) => v.version)).toEqual([2, 1]);

      const mdRes = await sendReq(
        env,
        R.versionFile(id, 2, "README.md"),
        owner.cookie,
      );
      expect(await mdRes.text()).toContain("Saved on disconnect cleanly.");
      await cleanupAlarm(id);
    });
  });

  it("broadcasts conflict immediately when an external/agent publish bumps the artifact version concurrently", async () => {
    const id = await createArtifact("html");
    await shareAllRoles(id);

    await withFlagOn(async () => {
      const sockA = await openRoom(id, owner.cookie);
      await sockA.waitFor("hello");
      const sockB = await openRoom(id, editor.cookie);
      await sockB.waitFor("hello");
      await sockA.waitFor("presence");

      // Editor A starts editing locally.
      sockA.send({
        type: "patch",
        leafId: "leaf-0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Initial Title",
        afterText: "Local Draft Title",
        clientSeq: 1,
      });
      await sockB.waitFor("patch");

      // Concurrent external publish via agent PAT bumps artifact to v2!
      const agentPub = await sendReq(env, R.versions(id), ownerFullPat, {
        method: "POST",
        body: {
          format: "html",
          content: SAMPLE_HTML.replace("Initial Title", "Agent v2 Title"),
        },
      });
      expect(agentPub.status).toBe(201);

      // Both connected editors immediately receive `conflict` with currentVersion: 2!
      const conflictA = await sockA.waitFor("conflict");
      const conflictB = await sockB.waitFor("conflict");
      expect(conflictA.currentVersion).toBe(2);
      expect(conflictB.currentVersion).toBe(2);

      sockA.close();
      sockB.close();
      await Promise.all([sockA.closed, sockB.closed]);
      await cleanupAlarm(id);
    });
  });

  it("enforces payload size caps, schema validation, rate limits, and closes sockets on share revocation", async () => {
    const id = await createArtifact("html");
    await shareAllRoles(id);

    await withFlagOn(async () => {
      const sock = await openRoom(id, editor.cookie);
      await sock.waitFor("hello");

      // Oversized text > 32,768 chars -> error frame (not broadcast).
      sock.send({
        type: "patch",
        leafId: "leaf-0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Initial Title",
        afterText: "x".repeat(INLINE_EDIT_LIMITS.maxPatchTextChars + 10),
        clientSeq: 1,
      });
      const sizeErr = await sock.waitFor("error");
      expect(["bad_request", "too_large"]).toContain(sizeErr.code);

      // Malformed JSON -> bad_request error frame.
      sock.sendRaw("{not-valid-json");
      const jsonErr = await sock.waitFor("error");
      expect(jsonErr.code).toBe("bad_request");

      // Exceed per-second message rate limit -> rate_limited error frame.
      for (let i = 0; i <= INLINE_EDIT_ROOM_LIMITS.maxMessagesPerSec + 2; i++) {
        sock.send({ type: "ping" });
      }
      const rlErr = await sock.waitFor("error");
      expect(rlErr.code).toBe("rate_limited");

      // Revoking the editor's share closes the live room socket with 4403!
      const ownerMember = await getUser(env, owner.userId);
      if (!ownerMember) throw new Error("missing owner");
      await deleteShare(env, ownerMember as never, id, editor.email);
      const closed = await sock.closed;
      expect(closed.code).toBe(4403);
      await cleanupAlarm(id);
    });
  });

  it("blocks room broadcasts and presence to a pending socket until access-change and touchPresence admission complete (Codex v1 #1)", async () => {
    const kv = new Map<string, unknown>();
    const accepted: Array<{ ws: WebSocket; tags: string[] }> = [];
    let nowMs = 10_000;
    let accessChanged: number | null = null;
    let resolvePresence!: (allowed: boolean) => void;
    let presenceGate: Promise<boolean> | null = null;

    const makeMockCtx = () =>
      ({
        acceptWebSocket(ws: WebSocket, tags: string[] = []) {
          let attachment: unknown = null;
          Object.defineProperty(ws, "serializeAttachment", {
            configurable: true,
            value: (v: unknown) => {
              attachment = structuredClone(v);
            },
          });
          Object.defineProperty(ws, "deserializeAttachment", {
            configurable: true,
            value: () => attachment,
          });
          ws.accept();
          accepted.push({ ws, tags });
        },
        getWebSockets(tag?: string) {
          return accepted
            .filter((entry) => !tag || entry.tags.includes(tag))
            .map((entry) => entry.ws);
        },
        storage: {
          kv: {
            get: <T>(k: string) => kv.get(k) as T | undefined,
            put: (k: string, v: unknown) => {
              kv.set(k, v);
            },
            delete: (k: string) => kv.delete(k),
          },
        },
      }) as unknown as DurableObjectState;

    const host: InlineEditRoomHost = {
      ctx: makeMockCtx(),
      artifactId: () => "art-race-1",
      now: () => nowMs,
      socketTtlMs: 600_000,
      armAt: async () => {},
      accessChangedAt: () => accessChanged,
      touchPresence: async () => {
        if (presenceGate) return presenceGate;
        return true;
      },
      reportToIndex: async () => {},
      persist: async () => {
        throw new Error("not expected");
      },
    };

    const room = new InlineEditRoom(host);

    const makeUpgradeReq = (userId: string, name: string, initials: string) =>
      new Request("https://runtime.invalid/inline-edit", {
        headers: {
          Upgrade: "websocket",
          [INLINE_EDIT_VERSION_HEADER]: "1",
          [INLINE_EDIT_USER_HEADER]: JSON.stringify({
            userId,
            displayName: name,
            initials,
          }),
        },
      });

    // 1. Admit Editor A cleanly.
    const resA = await room.handleFetch(
      makeUpgradeReq("u-a", "Alice Owner", "AO"),
      "u:u-a",
      "u-a",
      nowMs,
      true,
    );
    expect(resA.status).toBe(101);
    const sockA = wrapSocket(
      (resA as Response & { webSocket: WebSocket }).webSocket,
    );
    const helloA = await sockA.waitFor("hello");
    expect(helloA.editors).toHaveLength(1);
    const serverWsA = accepted[0]?.ws;
    expect(serverWsA).toBeDefined();

    // 2. Editor B starts connecting, paused inside touchPresence.
    presenceGate = new Promise<boolean>((resolve) => {
      resolvePresence = resolve;
    });
    const fetchBPromise = room.handleFetch(
      makeUpgradeReq("u-b", "Bob Revoked", "BR"),
      "u:u-b",
      "u-b",
      nowMs,
      true,
    );
    // Let handleFetch advance into `await touchPresence`.
    await Promise.resolve();
    await Promise.resolve();

    // While B is pending admission, A broadcasts a live patch & focus!
    await room.handleMessage(
      serverWsA as WebSocket,
      JSON.stringify({
        type: "focus",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
      }),
    );
    await room.handleMessage(
      serverWsA as WebSocket,
      JSON.stringify({
        type: "patch",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Secret A",
        afterText: "Secret Draft B",
        clientSeq: 1,
      }),
    );

    // Deny B's presence check (revoked!).
    resolvePresence(false);
    const resB = await fetchBPromise;
    expect(resB.status).toBe(101);
    const sockB = wrapSocket(
      (resB as Response & { webSocket: WebSocket }).webSocket,
    );
    const closedB = await sockB.closed;
    expect(closedB.code).toBe(4403);
    // B MUST have received ZERO room frames (never leaked patch/focus/hello!).
    expect(sockB.frames).toEqual([]);
    // A MUST NEVER have seen B in any presence broadcast.
    expect(sockA.frames.filter((f) => f.type === "presence")).toEqual([]);

    // 3. Stale accessChangedAt check rejects BEFORE calling ctx.acceptWebSocket at all!
    presenceGate = null;
    accessChanged = nowMs;
    const acceptedCountBefore = accepted.length;
    const resC = await room.handleFetch(
      makeUpgradeReq("u-c", "Carol Stale", "CS"),
      "u:u-c",
      "u-c",
      nowMs,
      true,
    );
    expect(resC.status).toBe(101);
    expect(accepted.length).toBe(acceptedCountBefore);
    const sockC = wrapSocket(
      (resC as Response & { webSocket: WebSocket }).webSocket,
    );
    expect((await sockC.closed).code).toBe(4403);
    expect(sockC.frames).toEqual([]);

    // 4. Revocation via onSocketsClosed while touchPresence is in flight also rejects B2!
    accessChanged = null;
    nowMs += 60_000;
    let resolveD!: (allowed: boolean) => void;
    presenceGate = new Promise<boolean>((resolve) => {
      resolveD = resolve;
    });
    const fetchDPromise = room.handleFetch(
      makeUpgradeReq("u-d", "Dan MidAwait", "DM"),
      "u:u-d",
      "u-d",
      nowMs,
      true,
    );
    await Promise.resolve();
    await Promise.resolve();
    const serverWsD = accepted.at(-1)?.ws;
    expect(serverWsD).toBeDefined();
    room.onSocketsClosed([serverWsD as WebSocket]);
    resolveD(true);
    const resD = await fetchDPromise;
    const sockD = wrapSocket(
      (resD as Response & { webSocket: WebSocket }).webSocket,
    );
    expect((await sockD.closed).code).toBe(4403);
    expect(sockD.frames).toEqual([]);
    expect(
      host.ctx.getWebSockets(INLINE_EDIT_TAG).length,
    ).toBeGreaterThanOrEqual(1);
    sockA.close();
  });

  it("keys dirty leaves by canonical locator so mismatched or colliding local leafIds across editors never corrupt or collide (Codex v1 #2)", async () => {
    const id = await createArtifact("html");
    await shareAllRoles(id);

    await withFlagOn(async () => {
      const sockA = await openRoom(id, owner.cookie);
      const helloA = await sockA.waitFor("hello");
      const sockB = await openRoom(id, editor.cookie);
      const helloB = await sockB.waitFor("hello");
      await sockA.waitFor("presence");

      // Editor A edits h1 with leafId "leaf-0".
      sockA.send({
        type: "patch",
        leafId: "leaf-0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Initial Title",
        afterText: "Title Step 1",
        clientSeq: 1,
      });
      await sockB.waitFor("patch");

      // Editor B edits the SAME h1 using a completely different local leafId "leaf-42".
      sockB.send({
        type: "patch",
        leafId: "leaf-42",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Title Step 1",
        afterText: "Title Step 2",
        clientSeq: 1,
      });
      await sockA.waitFor("patch");

      // Editor B ALSO edits p1 using the SAME leafId "leaf-0" that Editor A used for h1!
      sockB.send({
        type: "patch",
        leafId: "leaf-0",
        locator: { kind: "oa_id", oaId: "p1" },
        beforeText: "Initial body copy.",
        afterText: "Body Step 1",
        clientSeq: 2,
      });
      await sockA.waitFor("patch");

      // Flush -> both h1 ("Title Step 2") and p1 ("Body Step 1") persist cleanly into v2!
      sockA.send({ type: "flush", requestId: "fl-loc" });
      const savedA = await sockA.waitFor("saved");
      const flushedA = await sockA.waitFor("flushed");
      expect(flushedA).toMatchObject({ ok: true, version: 2 });
      expect(savedA.ackedSeqs).toEqual({
        [helloA.editorKey]: [1],
        [helloB.editorKey]: [1, 2],
      });

      const fileRes = await sendReq(
        env,
        R.versionFile(id, 2, "index.html"),
        owner.cookie,
      );
      expect(fileRes.status).toBe(200);
      const html = await fileRes.text();
      expect(html).toContain('<h1 data-oa-id="h1">Title Step 2</h1>');
      expect(html).toContain('<p data-oa-id="p1">Body Step 1</p>');

      sockA.close();
      sockB.close();
      await Promise.all([sockA.closed, sockB.closed]);
      await cleanupAlarm(id);
    });
  });

  it("clears stale conflicted dirty leaves and conflict flag when last editor disconnects so reconnect/Reload latest starts cleanly (Codex v1 #4)", async () => {
    const id = await createArtifact("html");

    await withFlagOn(async () => {
      const sock1 = await openRoom(id, owner.cookie);
      await sock1.waitFor("hello");

      // Create a dirty leaf in v1.
      sock1.send({
        type: "patch",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Initial Title",
        afterText: "Stale Conflicted Draft",
        clientSeq: 1,
      });
      sock1.send({ type: "ping" });
      await sock1.waitFor("pong");

      // External agent publishes v2 -> room enters conflicted state with dirty leaf.
      const agentPub = await sendReq(env, R.versions(id), ownerFullPat, {
        method: "POST",
        body: {
          format: "html",
          content: SAMPLE_HTML.replace("Initial Title", "Agent v2 Title"),
        },
      });
      expect(agentPub.status).toBe(201);
      const conflict = await sock1.waitFor("conflict");
      expect(conflict.currentVersion).toBe(2);

      // Last editor disconnects (e.g. clicks "Reload latest" or closes tab).
      sock1.close(1000, "reload_latest");
      await sock1.closed;

      // Ensure DO webSocketClose settled.
      const stub = runtimeStub(
        env,
        id,
      ) as unknown as DurableObjectStub<ArtifactRuntime>;
      await runInDurableObject(stub, async (_rt: ArtifactRuntime) => {});

      // Reconnecting editor connects cleanly to v2: MUST get baseVersion=2,
      // liveLeaves=[], and ZERO conflict frame!
      const sock2 = await openRoom(id, owner.cookie);
      const hello2 = await sock2.waitFor("hello");
      expect(hello2.baseVersion).toBe(2);
      expect(hello2.liveLeaves).toEqual([]);
      sock2.send({ type: "ping" });
      await sock2.waitFor("pong");
      expect(sock2.frames.filter((f) => f.type === "conflict")).toEqual([]);

      // New edits against v2 persist cleanly into v3!
      sock2.send({
        type: "patch",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Agent v2 Title",
        afterText: "Clean Post-Reload Title",
        clientSeq: 1,
      });
      sock2.send({ type: "flush", requestId: "fl-after-reload" });
      const saved = await sock2.waitFor("saved");
      const flushed = await sock2.waitFor("flushed");
      expect(saved.version).toBe(3);
      expect(flushed).toMatchObject({ ok: true, version: 3 });

      const v3Res = await sendReq(
        env,
        R.versionFile(id, 3, "index.html"),
        owner.cookie,
      );
      expect(await v3Res.text()).toContain("Clean Post-Reload Title");

      sock2.close();
      await sock2.closed;
      await cleanupAlarm(id);
    });
  });

  it("chunks multi-block edits exceeding 128 KiB across sequential coalesced persists on explicit flush and last-editor disconnect (Codex v1 #5)", async () => {
    const BLOCK_COUNT = 6;
    const BLOCK_LEN = 14_000; // ~28 KiB per patch (before+after) -> ~168 KiB total > 128 KiB!
    const initialBlocks = Array.from(
      { length: BLOCK_COUNT },
      (_, i) => `B${i}-${"a".repeat(BLOCK_LEN)}`,
    );
    const largeHtml = `<!DOCTYPE html>
<html><body>
${initialBlocks.map((txt, i) => `  <p data-oa-id="p${i}">${txt}</p>`).join("\n")}
</body></html>
`;
    const id = await createArtifact("html", largeHtml);

    await withFlagOn(async () => {
      // 1. Explicit flush with >128 KiB total pending patches across 6 blocks.
      const sock = await openRoom(id, owner.cookie);
      const hello = await sock.waitFor("hello");

      const updatedBlocks1 = initialBlocks.map(
        (_, i) => `U${i}-${"b".repeat(BLOCK_LEN)}`,
      );
      for (let i = 0; i < BLOCK_COUNT; i++) {
        sock.send({
          type: "patch",
          leafId: `oa_id:p${i}:0`,
          locator: { kind: "oa_id", oaId: `p${i}` },
          beforeText: initialBlocks[i] as string,
          afterText: updatedBlocks1[i] as string,
          clientSeq: i + 1,
        });
      }
      sock.send({ type: "flush", requestId: "fl-big" });
      const flushed = await sock.waitFor("flushed");
      expect(flushed).toMatchObject({
        type: "flushed",
        requestId: "fl-big",
        ok: true,
        version: 2,
      });

      // Multiple chunks were persisted sequentially, all coalesced into v2, acking every seq 1..6!
      const savedFrames = sock.frames.filter(
        (f): f is Extract<InlineEditServerMessage, { type: "saved" }> =>
          f.type === "saved",
      );
      expect(savedFrames.length).toBeGreaterThanOrEqual(2);
      const allAcked = savedFrames
        .flatMap((f) => f.ackedSeqs?.[hello.editorKey] ?? [])
        .sort((a, b) => a - b);
      expect(allAcked).toEqual([1, 2, 3, 4, 5, 6]);
      expect(sock.frames.filter((f) => f.type === "error")).toEqual([]);

      const v2Res = await sendReq(
        env,
        R.versionFile(id, 2, "index.html"),
        owner.cookie,
      );
      const v2Text = await v2Res.text();
      for (let i = 0; i < BLOCK_COUNT; i++) {
        expect(v2Text).toContain(
          `<p data-oa-id="p${i}">${updatedBlocks1[i]}</p>`,
        );
      }

      // 2. Last-editor disconnect with another >128 KiB batch also persists cleanly without getting stuck!
      const updatedBlocks2 = initialBlocks.map(
        (_, i) => `D${i}-${"c".repeat(BLOCK_LEN)}`,
      );
      for (let i = 0; i < BLOCK_COUNT; i++) {
        sock.send({
          type: "patch",
          leafId: `oa_id:p${i}:0`,
          locator: { kind: "oa_id", oaId: `p${i}` },
          beforeText: updatedBlocks1[i] as string,
          afterText: updatedBlocks2[i] as string,
          clientSeq: BLOCK_COUNT + i + 1,
        });
      }
      sock.send({ type: "ping" });
      await sock.waitFor("pong");
      sock.close(1000, "disconnect_big");
      await sock.closed;

      const stub = runtimeStub(
        env,
        id,
      ) as unknown as DurableObjectStub<ArtifactRuntime>;
      await runInDurableObject(stub, async (_rt: ArtifactRuntime, state) => {
        // Ensure dirty leaves were completely flushed and cleared!
        expect(state.storage.kv.get("ie:leaves")).toBeUndefined();
      });

      const v2AfterRes = await sendReq(
        env,
        R.versionFile(id, 2, "index.html"),
        owner.cookie,
      );
      const v2AfterText = await v2AfterRes.text();
      for (let i = 0; i < BLOCK_COUNT; i++) {
        expect(v2AfterText).toContain(
          `<p data-oa-id="p${i}">${updatedBlocks2[i]}</p>`,
        );
      }
      await cleanupAlarm(id);
    });
  });

  it("rechecks socket liveness and accessChangedAt after awaiting a size-triggered pre-flush before mutating leaves or broadcasting (Codex v2 #1)", async () => {
    const kv = new Map<string, unknown>();
    const accepted: Array<{ ws: WebSocket; tags: string[] }> = [];
    let nowMs = 20_000;
    let accessChanged: number | null = null;
    let persistGate: Promise<void> | null = null;
    let resolvePersist!: () => void;
    let persistedVersion = 1;

    const makeMockCtx = () =>
      ({
        acceptWebSocket(ws: WebSocket, tags: string[] = []) {
          ws.accept();
          accepted.push({ ws, tags });
        },
        getWebSockets(tag?: string) {
          return accepted
            .filter((entry) => !tag || entry.tags.includes(tag))
            .map((entry) => entry.ws);
        },
        storage: {
          kv: {
            get: <T>(k: string) => kv.get(k) as T | undefined,
            put: (k: string, v: unknown) => {
              kv.set(k, v);
            },
            delete: (k: string) => kv.delete(k),
          },
        },
      }) as unknown as DurableObjectState;

    const host: InlineEditRoomHost = {
      ctx: makeMockCtx(),
      artifactId: () => "art-post-await-revoke",
      now: () => nowMs,
      socketTtlMs: 600_000,
      armAt: async () => {},
      accessChangedAt: () => accessChanged,
      touchPresence: async () => true,
      reportToIndex: async () => {},
      persist: async (_userId, input) => {
        if (persistGate) await persistGate;
        persistedVersion += 1;
        return {
          id: "art-post-await-revoke",
          version: persistedVersion,
          previousVersion: input.expectedVersion,
          coalesced: false,
          editSessionId: input.editSessionId,
          contentHash: "a".repeat(64),
          appliedPatches: input.patches.length,
          url: "/a/art-post-await-revoke",
        };
      },
    };

    const room = new InlineEditRoom(host);
    const makeUpgradeReq = (userId: string, name: string, initials: string) =>
      new Request("https://runtime.invalid/inline-edit", {
        headers: {
          Upgrade: "websocket",
          [INLINE_EDIT_VERSION_HEADER]: String(persistedVersion),
          [INLINE_EDIT_USER_HEADER]: JSON.stringify({
            userId,
            displayName: name,
            initials,
          }),
        },
      });

    // Admit Editor A and Editor B.
    const resA = await room.handleFetch(
      makeUpgradeReq("u-a", "Alice Owner", "AO"),
      "u:u-a",
      "u-a",
      nowMs,
      true,
    );
    const sockA = wrapSocket(
      (resA as Response & { webSocket: WebSocket }).webSocket,
    );
    await sockA.waitFor("hello");
    const serverWsA = accepted[0]?.ws as WebSocket;

    const resB = await room.handleFetch(
      makeUpgradeReq("u-b", "Bob Peer", "BP"),
      "u:u-b",
      "u-b",
      nowMs,
      true,
    );
    const sockB = wrapSocket(
      (resB as Response & { webSocket: WebSocket }).webSocket,
    );
    await sockB.waitFor("hello");
    await sockA.waitFor("presence");

    // 72 KiB (24,000 3-byte UTF-8 chars) -> "x" -> 72 KiB triggers size-limit pre-flush!
    const large1 = "あ".repeat(24_000);
    const large2 = "い".repeat(24_000);

    // Part A: socket closed/revoked via onSocketsClosed while awaiting pre-flush.
    await room.handleMessage(
      serverWsA,
      JSON.stringify({
        type: "patch",
        leafId: "oa_id:p1:0",
        locator: { kind: "oa_id", oaId: "p1" },
        beforeText: large1,
        afterText: "x",
        clientSeq: 1,
      }),
    );
    await sockB.waitFor("patch");

    persistGate = new Promise<void>((resolve) => {
      resolvePersist = resolve;
    });
    const patch2Promise = room.handleMessage(
      serverWsA,
      JSON.stringify({
        type: "patch",
        leafId: "oa_id:p1:0",
        locator: { kind: "oa_id", oaId: "p1" },
        beforeText: "x",
        afterText: large2,
        clientSeq: 2,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();

    // Revoke A while size-triggered pre-flush is awaiting persist().
    room.onSocketsClosed([serverWsA]);
    resolvePersist();
    await patch2Promise;

    // Dirty leaves MUST be empty (A's post-revocation patch was NOT written),
    // and B MUST NOT receive a patch broadcast for seq 2!
    expect(kv.get("ie:leaves")).toBeUndefined();
    expect(
      sockB.frames.filter((f) => f.type === "patch" && f.clientSeq === 2),
    ).toEqual([]);

    // Part B: accessChangedAt() advances during pre-flush await without onSocketsClosed.
    nowMs += 10_000;
    const resC = await room.handleFetch(
      makeUpgradeReq("u-c", "Carol Editor", "CE"),
      "u:u-c",
      "u-c",
      nowMs,
      true,
    );
    const sockC = wrapSocket(
      (resC as Response & { webSocket: WebSocket }).webSocket,
    );
    await sockC.waitFor("hello");
    const serverWsC = accepted.at(-1)?.ws as WebSocket;

    persistGate = null;
    await room.handleMessage(
      serverWsC,
      JSON.stringify({
        type: "patch",
        leafId: "oa_id:p1:0",
        locator: { kind: "oa_id", oaId: "p1" },
        beforeText: large1,
        afterText: "y",
        clientSeq: 1,
      }),
    );
    await sockB.waitFor("patch");

    persistGate = new Promise<void>((resolve) => {
      resolvePersist = resolve;
    });
    const patchC2Promise = room.handleMessage(
      serverWsC,
      JSON.stringify({
        type: "patch",
        leafId: "oa_id:p1:0",
        locator: { kind: "oa_id", oaId: "p1" },
        beforeText: "y",
        afterText: large2,
        clientSeq: 2,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();

    // Advance accessChangedAt() to invalidate Carol's authzAt while persist is awaiting.
    accessChanged = nowMs;
    resolvePersist();
    await patchC2Promise;

    expect((await sockC.closed).code).toBe(4403);
    expect(kv.get("ie:leaves")).toBeUndefined();
    expect(
      sockB.frames.filter(
        (f) => f.type === "patch" && f.userId === "u-c" && f.clientSeq === 2,
      ),
    ).toEqual([]);

    sockA.close();
    sockB.close();
  });

  it("coalesces Markdown table_cell empty-refill under one canonical key in room.ts when occurrence changes (Codex v2 #2)", async () => {
    const mdTable = `# Table Doc

| ColA | ColB |
| --- | --- |
| Alpha | Alpha |
`;
    const id = await createArtifact("markdown", mdTable);

    await withFlagOn(async () => {
      const sock = await openRoom(id, owner.cookie);
      await sock.waitFor("hello");

      // Step 1: Clear col 1 (occurrence: 1) -> "".
      sock.send({
        type: "patch",
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 1,
        },
        beforeText: "Alpha",
        afterText: "",
        clientSeq: 1,
      });
      // Step 2: Refill col 1 ("" -> "Gamma") with occurrence omitted (shifted to 0).
      sock.send({
        type: "patch",
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
        },
        beforeText: "",
        afterText: "Gamma",
        clientSeq: 2,
      });
      sock.send({ type: "ping" });
      await sock.waitFor("pong");

      // Inspect DO KV: MUST contain ONLY 1 dirty leaf key for col 1 (never 2!).
      const stub = runtimeStub(
        env,
        id,
      ) as unknown as DurableObjectStub<ArtifactRuntime>;
      await runInDurableObject(stub, async (_rt: ArtifactRuntime, state) => {
        const stored =
          state.storage.kv.get<Record<string, unknown>>("ie:leaves");
        expect(stored).toBeDefined();
        expect(Object.keys(stored ?? {})).toHaveLength(1);
      });

      // Flush -> persists "| Alpha | Gamma |" cleanly without touching col 0!
      sock.send({ type: "flush", requestId: "fl-md-cell" });
      const flushed = await sock.waitFor("flushed");
      expect(flushed).toMatchObject({ ok: true, version: 2 });

      const v2Res = await sendReq(
        env,
        R.versionFile(id, 2, "README.md"),
        owner.cookie,
      );
      expect(await v2Res.text()).toContain("| Alpha | Gamma |");

      sock.close();
      await sock.closed;
      await cleanupAlarm(id);
    });
  });

  it("keeps A -> B -> A revert dirty while A -> B flush is in flight so a follow-up flush reverts storage back to A (Codex v2 #3)", async () => {
    const kv = new Map<string, unknown>();
    const accepted: Array<{ ws: WebSocket; tags: string[] }> = [];
    let nowMs = 30_000;
    let persistedVersion = 1;
    let persistedText = "A";
    const persistCalls: Array<{
      expectedVersion: number;
      beforeText: string;
      afterText: string;
    }> = [];
    let firstPersistGate!: Promise<void>;
    let resolveFirstPersist!: () => void;
    let armedDue: number | null = null;

    firstPersistGate = new Promise<void>((resolve) => {
      resolveFirstPersist = resolve;
    });

    const host: InlineEditRoomHost = {
      ctx: {
        acceptWebSocket(ws: WebSocket, tags: string[] = []) {
          ws.accept();
          accepted.push({ ws, tags });
        },
        getWebSockets(tag?: string) {
          return accepted
            .filter((entry) => !tag || entry.tags.includes(tag))
            .map((entry) => entry.ws);
        },
        storage: {
          kv: {
            get: <T>(k: string) => kv.get(k) as T | undefined,
            put: (k: string, v: unknown) => {
              kv.set(k, v);
            },
            delete: (k: string) => kv.delete(k),
          },
        },
      } as unknown as DurableObjectState,
      artifactId: () => "art-revert-inflight",
      now: () => nowMs,
      socketTtlMs: 600_000,
      armAt: async (t) => {
        armedDue = t;
      },
      accessChangedAt: () => null,
      touchPresence: async () => true,
      reportToIndex: async () => {},
      persist: async (_userId, input) => {
        const patch = input.patches[0];
        if (!patch) throw new Error("expected patch");
        persistCalls.push({
          expectedVersion: input.expectedVersion,
          beforeText: patch.beforeText,
          afterText: patch.afterText,
        });
        if (persistCalls.length === 1) {
          await firstPersistGate;
        }
        expect(patch.beforeText).toBe(persistedText);
        persistedText = patch.afterText;
        persistedVersion += 1;
        return {
          id: "art-revert-inflight",
          version: persistedVersion,
          previousVersion: input.expectedVersion,
          coalesced: false,
          editSessionId: input.editSessionId,
          contentHash: "b".repeat(64),
          appliedPatches: input.patches.length,
          url: "/a/art-revert-inflight",
        };
      },
    };

    const room = new InlineEditRoom(host);
    const res = await room.handleFetch(
      new Request("https://runtime.invalid/inline-edit", {
        headers: {
          Upgrade: "websocket",
          [INLINE_EDIT_VERSION_HEADER]: "1",
          [INLINE_EDIT_USER_HEADER]: JSON.stringify({
            userId: "u-a",
            displayName: "Alice",
            initials: "AL",
          }),
        },
      }),
      "u:u-a",
      "u-a",
      nowMs,
      true,
    );
    const sock = wrapSocket(
      (res as Response & { webSocket: WebSocket }).webSocket,
    );
    const hello = await sock.waitFor("hello");
    const serverWs = accepted[0]?.ws as WebSocket;

    // 1. User edits A -> B (seq 1) and triggers flush (paused in flight).
    await room.handleMessage(
      serverWs,
      JSON.stringify({
        type: "patch",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "A",
        afterText: "B",
        clientSeq: 1,
      }),
    );
    const flush1Promise = room.handleMessage(
      serverWs,
      JSON.stringify({ type: "flush", requestId: "fl-1" }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(persistCalls).toHaveLength(1);

    // 2. While A -> B is flushing to storage, user reverts B -> A (seq 2)!
    await room.handleMessage(
      serverWs,
      JSON.stringify({
        type: "patch",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "B",
        afterText: "A",
        clientSeq: 2,
      }),
    );
    // Leaf MUST NOT be deleted while in-flight flush is running!
    const midLeaves = kv.get("ie:leaves") as Record<string, { text: string }>;
    expect(midLeaves?.["oa_id:h1:0"]?.text).toBe("A");

    // 3. Complete Flush 1 (A -> B): storage now has B, room rebases leaf to baseText=B, text=A and arms follow-up flush!
    resolveFirstPersist();
    await flush1Promise;
    const saved1 = await sock.waitFor("saved");
    expect(saved1.ackedSeqs).toEqual({ [hello.editorKey]: [1] });
    expect(saved1.persistedLeaves).toEqual({ "oa_id:h1:0": "B" });
    expect(saved1.hasMoreDirty).toBe(true);
    expect(persistedText).toBe("B");
    expect(armedDue).not.toBeNull();

    // 4. Alarm fires -> follow-up flush reverts storage from B back to A and acks seq 2!
    const nextDue: number | null = armedDue;
    expect(nextDue).not.toBeNull();
    nowMs = (nextDue ?? nowMs) + 1;
    await room.onAlarm(nowMs);
    const saved2 = await sock.waitFor("saved");
    expect(saved2.ackedSeqs).toEqual({ [hello.editorKey]: [2] });
    expect(saved2.persistedLeaves).toEqual({ "oa_id:h1:0": "A" });
    expect(saved2.hasMoreDirty).toBeUndefined();
    expect(persistedText).toBe("A");
    expect(kv.get("ie:leaves")).toBeUndefined();
    expect(persistCalls).toEqual([
      { expectedVersion: 1, beforeText: "A", afterText: "B" },
      { expectedVersion: 2, beforeText: "B", afterText: "A" },
    ]);

    sock.close();
  });

  it("includes actual persistedLeaves in saved broadcast when a second editor overwrites the first before persistence (Codex v2 #4)", async () => {
    const id = await createArtifact("html");
    await shareAllRoles(id);

    await withFlagOn(async () => {
      const sockA = await openRoom(id, owner.cookie);
      const helloA = await sockA.waitFor("hello");
      const sockB = await openRoom(id, editor.cookie);
      const helloB = await sockB.waitFor("hello");
      await sockA.waitFor("presence");

      // Editor A writes "Edit A1" (seq 1), then Editor B overwrites the same leaf with "Edit B1" (seq 1).
      sockA.send({
        type: "patch",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Initial Title",
        afterText: "Edit A1",
        clientSeq: 1,
      });
      await sockB.waitFor("patch");

      sockB.send({
        type: "patch",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Edit A1",
        afterText: "Edit B1",
        clientSeq: 1,
      });
      await sockA.waitFor("patch");

      sockB.send({ type: "flush", requestId: "fl-cross" });
      const savedA = await sockA.waitFor("saved");
      expect(savedA.ackedSeqs).toEqual({
        [helloA.editorKey]: [1],
        [helloB.editorKey]: [1],
      });
      // `saved.persistedLeaves` carries the ACTUAL persisted text ("Edit B1"), NOT "Edit A1"!
      expect(savedA.persistedLeaves).toEqual({ "oa_id:h1:0": "Edit B1" });

      sockA.close();
      sockB.close();
      await Promise.all([sockA.closed, sockB.closed]);
      await cleanupAlarm(id);
    });
  });

  it("resets stale conflicted room state when any editor reloads to a newer version even while another editor is still connected (Codex v2 #5)", async () => {
    const id = await createArtifact("html");
    await shareAllRoles(id);

    await withFlagOn(async () => {
      const sockA = await openRoom(id, owner.cookie);
      await sockA.waitFor("hello");
      const sockB = await openRoom(id, editor.cookie);
      await sockB.waitFor("hello");
      await sockA.waitFor("presence");

      // Editor A creates a dirty draft in v1.
      sockA.send({
        type: "patch",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Initial Title",
        afterText: "Stale v1 Draft",
        clientSeq: 1,
      });
      await sockB.waitFor("patch");

      // External agent publishes v2 -> both A and B receive conflict!
      const agentPub = await sendReq(env, R.versions(id), ownerFullPat, {
        method: "POST",
        body: {
          format: "html",
          content: SAMPLE_HTML.replace("Initial Title", "Agent v2 Title"),
        },
      });
      expect(agentPub.status).toBe(201);
      expect((await sockA.waitFor("conflict")).currentVersion).toBe(2);
      expect((await sockB.waitFor("conflict")).currentVersion).toBe(2);

      // Editor A clicks "Reload latest" (disconnects & reconnects at v2)
      // WHILE Editor B is STILL connected on stale v1!
      sockA.close(1000, "reload_latest");
      await sockA.closed;
      await sockB.waitFor("presence");

      const sockA2 = await openRoom(id, owner.cookie);
      const helloA2 = await sockA2.waitFor("hello");
      // Editor A2 MUST start cleanly on v2 with zero stale conflicted leaves and ZERO conflict frame!
      expect(helloA2.baseVersion).toBe(2);
      expect(helloA2.liveLeaves).toEqual([]);
      sockA2.send({ type: "ping" });
      await sockA2.waitFor("pong");
      expect(sockA2.frames.filter((f) => f.type === "conflict")).toEqual([]);

      // Still-connected Editor B receives explicit `reset` for v2!
      const resetB = await sockB.waitFor("reset");
      expect(resetB).toEqual({
        type: "reset",
        baseVersion: 2,
        editSessionId: helloA2.editSessionId,
      });

      // Stale Editor B attempting to send a v1 patch MUST NOT corrupt the reset v2 room!
      sockB.send({
        type: "patch",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Initial Title",
        afterText: "Stale Corrupt Attempt",
        clientSeq: 9,
      });
      const rejectedConflictB = await sockB.waitFor("conflict");
      expect(rejectedConflictB.currentVersion).toBe(2);

      // Editor A2 edits v2 cleanly and persists into v3!
      sockA2.send({
        type: "patch",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Agent v2 Title",
        afterText: "Clean v3 After Reload",
        clientSeq: 1,
      });
      sockA2.send({ type: "flush", requestId: "fl-v3-clean" });
      const savedA2 = await sockA2.waitFor("saved");
      const flushedA2 = await sockA2.waitFor("flushed");
      expect(savedA2.version).toBe(3);
      expect(flushedA2).toMatchObject({ ok: true, version: 3 });

      const v3Res = await sendReq(
        env,
        R.versionFile(id, 3, "index.html"),
        owner.cookie,
      );
      expect(await v3Res.text()).toContain("Clean v3 After Reload");

      sockA2.close();
      sockB.close();
      await Promise.all([sockA2.closed, sockB.closed]);
      await cleanupAlarm(id);
    });
  });

  it("normalizes legacy occurrence-keyed stored leaves on load and merges duplicates by updatedAt (Codex v3 #1)", async () => {
    const kv = new Map<string, unknown>();
    const accepted: Array<{ ws: WebSocket; tags: string[] }> = [];
    let nowMs = 40_000;
    let persistedVersion = 1;
    const persistCalls: Array<{
      patches: Array<{
        locator: InlineEditLocator;
        beforeText: string;
        afterText: string;
      }>;
    }> = [];

    const host: InlineEditRoomHost = {
      ctx: {
        acceptWebSocket(ws: WebSocket, tags: string[] = []) {
          ws.accept();
          accepted.push({ ws, tags });
        },
        getWebSockets(tag?: string) {
          return accepted
            .filter((entry) => !tag || entry.tags.includes(tag))
            .map((entry) => entry.ws);
        },
        storage: {
          kv: {
            get: <T>(k: string) => kv.get(k) as T | undefined,
            put: (k: string, v: unknown) => {
              kv.set(k, v);
            },
            delete: (k: string) => kv.delete(k),
          },
        },
      } as unknown as DurableObjectState,
      artifactId: () => "art-legacy-key-norm",
      now: () => nowMs,
      socketTtlMs: 600_000,
      armAt: async () => {},
      accessChangedAt: () => null,
      touchPresence: async () => true,
      reportToIndex: async () => {},
      persist: async (_userId, input) => {
        persistCalls.push({ patches: [...input.patches] });
        persistedVersion += 1;
        return {
          id: "art-legacy-key-norm",
          version: persistedVersion,
          previousVersion: input.expectedVersion,
          coalesced: false,
          editSessionId: input.editSessionId,
          contentHash: "a".repeat(64),
          appliedPatches: input.patches.length,
          url: "/a/art-legacy-key-norm",
        };
      },
    };

    // Seed DO storage with TWO legacy occurrence-keyed entries for the SAME
    // Markdown table_cell (different occurrence indices, older + newer updatedAt)
    // plus an active room state so handleFetch does not reset dirty leaves.
    kv.set("ie:room", {
      baseVersion: 1,
      editSessionId: "ie-legacy-sess-1",
      sessionUserId: "u-a",
      lastEditorUserId: "u-a",
      flushDueAt: null,
      conflictVersion: null,
      hasEditedInRoom: true,
    });
    kv.set("ie:leaves", {
      "markdown_block:5:table_cell:1": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 1,
        },
        baseText: "Alpha",
        text: "",
        updatedBy: "ed-old",
        updatedByUserId: "u-a",
        updatedAt: 1_000,
        clientSeqs: { "ed-old": 1 },
      },
      "markdown_block:5:table_cell:0": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 0,
        },
        baseText: "",
        text: "Beta",
        updatedBy: "ed-old",
        updatedByUserId: "u-a",
        updatedAt: 2_000,
        clientSeqs: { "ed-old": 2 },
      },
    });

    const room = new InlineEditRoom(host);
    const res = await room.handleFetch(
      new Request("https://runtime.invalid/inline-edit", {
        headers: {
          Upgrade: "websocket",
          [INLINE_EDIT_VERSION_HEADER]: "1",
          [INLINE_EDIT_USER_HEADER]: JSON.stringify({
            userId: "u-a",
            displayName: "Alice",
            initials: "AL",
          }),
        },
      }),
      "u:u-a",
      "u-a",
      nowMs,
      true,
    );
    const sock = wrapSocket(
      (res as Response & { webSocket: WebSocket }).webSocket,
    );
    const hello = await sock.waitFor("hello");
    const serverWs = accepted[0]?.ws as WebSocket;

    // On load, the two legacy keys MUST normalize and merge into 1 canonical key,
    // preserving the anchored baseText/locator ("Alpha", occurrence: 1) and newer text ("Beta")!
    const canonicalKey =
      "markdown_block:5:table_cell:markdown_block:5:table_cell:c1";
    const afterLoad = kv.get("ie:leaves") as Record<
      string,
      {
        baseText: string;
        text: string;
        locator: InlineEditLocator;
        clientSeqs?: Record<string, number>;
      }
    >;
    expect(Object.keys(afterLoad)).toEqual([canonicalKey]);
    expect(afterLoad[canonicalKey]).toMatchObject({
      baseText: "Alpha",
      text: "Beta",
      locator: {
        kind: "markdown_block",
        line: 5,
        blockKind: "table_cell",
        occurrence: 1,
      },
      clientSeqs: { "ed-old": 2 },
    });
    expect(hello.liveLeaves).toHaveLength(1);
    expect(hello.liveLeaves[0]?.text).toBe("Beta");

    // Incoming patch on the same cell with omitted occurrence MUST coalesce into
    // that single canonical entry (NEVER creating a second entry!).
    nowMs += 500;
    await room.handleMessage(
      serverWs,
      JSON.stringify({
        type: "patch",
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
        },
        beforeText: "Beta",
        afterText: "Gamma",
        clientSeq: 1,
      }),
    );
    const afterPatch = kv.get("ie:leaves") as Record<string, { text: string }>;
    expect(Object.keys(afterPatch)).toEqual([canonicalKey]);
    expect(afterPatch[canonicalKey]?.text).toBe("Gamma");

    // Flush persists a single coalesced patch Alpha -> Gamma with occurrence: 1!
    await room.handleMessage(
      serverWs,
      JSON.stringify({ type: "flush", requestId: "fl-legacy" }),
    );
    const flushed = await sock.waitFor("flushed");
    expect(flushed).toMatchObject({ ok: true, version: 2 });
    expect(persistCalls).toEqual([
      {
        patches: [
          {
            locator: {
              kind: "markdown_block",
              line: 5,
              blockKind: "table_cell",
              occurrence: 1,
            },
            beforeText: "Alpha",
            afterText: "Gamma",
          },
        ],
      },
    ]);

    sock.close();
  });

  it("protects leaves in later snapshotted chunks from mid-flush revert deletion while chunk 0 is flushing (Codex v3 #2)", async () => {
    const kv = new Map<string, unknown>();
    const accepted: Array<{ ws: WebSocket; tags: string[] }> = [];
    let nowMs = 50_000;
    let persistedVersion = 1;
    let armedDue: number | null = null;
    const storedText = new Map<string, string>();
    const persistCalls: Array<{
      expectedVersion: number;
      patches: Array<{
        oaId: string;
        beforeText: string;
        afterText: string;
      }>;
    }> = [];

    let chunk0GateResolve!: () => void;
    const chunk0Gate = new Promise<void>((resolve) => {
      chunk0GateResolve = resolve;
    });

    const BLOCK_COUNT = 6;
    const BLOCK_LEN = 14_000; // ~28 KiB per patch -> 4 blocks in chunk 0, 2 blocks in chunk 1!
    const initTexts = Array.from(
      { length: BLOCK_COUNT },
      (_, i) => `A${i}-${"a".repeat(BLOCK_LEN)}`,
    );
    const editedTexts = Array.from(
      { length: BLOCK_COUNT },
      (_, i) => `B${i}-${"b".repeat(BLOCK_LEN)}`,
    );
    for (let i = 0; i < BLOCK_COUNT; i++) {
      storedText.set(`p${i}`, initTexts[i] as string);
    }

    const host: InlineEditRoomHost = {
      ctx: {
        acceptWebSocket(ws: WebSocket, tags: string[] = []) {
          ws.accept();
          accepted.push({ ws, tags });
        },
        getWebSockets(tag?: string) {
          return accepted
            .filter((entry) => !tag || entry.tags.includes(tag))
            .map((entry) => entry.ws);
        },
        storage: {
          kv: {
            get: <T>(k: string) => kv.get(k) as T | undefined,
            put: (k: string, v: unknown) => {
              kv.set(k, v);
            },
            delete: (k: string) => kv.delete(k),
          },
        },
      } as unknown as DurableObjectState,
      artifactId: () => "art-multichunk-revert",
      now: () => nowMs,
      socketTtlMs: 600_000,
      armAt: async (t) => {
        armedDue = t;
      },
      accessChangedAt: () => null,
      touchPresence: async () => true,
      reportToIndex: async () => {},
      persist: async (_userId, input) => {
        const callIndex = persistCalls.length;
        persistCalls.push({
          expectedVersion: input.expectedVersion,
          patches: input.patches.map((p) => ({
            oaId: p.locator.kind === "oa_id" ? p.locator.oaId : "",
            beforeText: p.beforeText,
            afterText: p.afterText,
          })),
        });
        if (callIndex === 0) {
          await chunk0Gate;
        }
        for (const p of input.patches) {
          if (p.locator.kind !== "oa_id") throw new Error("expected oa_id");
          expect(p.beforeText).toBe(storedText.get(p.locator.oaId));
          storedText.set(p.locator.oaId, p.afterText);
        }
        persistedVersion += 1;
        return {
          id: "art-multichunk-revert",
          version: persistedVersion,
          previousVersion: input.expectedVersion,
          coalesced: false,
          editSessionId: input.editSessionId,
          contentHash: "c".repeat(64),
          appliedPatches: input.patches.length,
          url: "/a/art-multichunk-revert",
        };
      },
    };

    const room = new InlineEditRoom(host);
    const res = await room.handleFetch(
      new Request("https://runtime.invalid/inline-edit", {
        headers: {
          Upgrade: "websocket",
          [INLINE_EDIT_VERSION_HEADER]: "1",
          [INLINE_EDIT_USER_HEADER]: JSON.stringify({
            userId: "u-a",
            displayName: "Alice",
            initials: "AL",
          }),
        },
      }),
      "u:u-a",
      "u-a",
      nowMs,
      true,
    );
    const sock = wrapSocket(
      (res as Response & { webSocket: WebSocket }).webSocket,
    );
    const hello = await sock.waitFor("hello");
    const serverWs = accepted[0]?.ws as WebSocket;

    // 1. Queue 6 blocks (~168 KiB > 128 KiB -> 2 chunks: p0..p3 in chunk 0, p4..p5 in chunk 1).
    for (let i = 0; i < BLOCK_COUNT; i++) {
      await room.handleMessage(
        serverWs,
        JSON.stringify({
          type: "patch",
          leafId: `oa_id:p${i}:0`,
          locator: { kind: "oa_id", oaId: `p${i}` },
          beforeText: initTexts[i],
          afterText: editedTexts[i],
          clientSeq: i + 1,
        }),
      );
    }

    // 2. Start flush; pauses on chunk 0 (p0..p3).
    const flushPromise = room.handleMessage(
      serverWs,
      JSON.stringify({ type: "flush", requestId: "fl-multi" }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(persistCalls).toHaveLength(1);
    expect(persistCalls[0]?.patches.map((p) => p.oaId)).toEqual([
      "p0",
      "p1",
      "p2",
      "p3",
    ]);

    // 3. WHILE chunk 0 is flushing, user reverts p5 (which lives in chunk 1!) back to A5!
    await room.handleMessage(
      serverWs,
      JSON.stringify({
        type: "patch",
        leafId: "oa_id:p5:0",
        locator: { kind: "oa_id", oaId: "p5" },
        beforeText: editedTexts[5],
        afterText: initTexts[5],
        clientSeq: 7,
      }),
    );

    // p5 MUST remain in ie:leaves (NOT deleted!) because chunk 1 is already snapshotted!
    const midLeaves = kv.get("ie:leaves") as Record<string, { text: string }>;
    expect(midLeaves?.["oa_id:p5:0"]?.text).toBe(initTexts[5]);

    // 4. Release chunk 0 -> chunk 0 and chunk 1 complete; chunk 1 reconciles p5 as
    //    baseText=B5, text=A5 and arms follow-up flush!
    chunk0GateResolve();
    await flushPromise;
    const saved1 = await sock.waitFor("saved");
    const saved2 = await sock.waitFor("saved");
    expect(persistCalls).toHaveLength(2);
    expect(persistCalls[1]?.patches.map((p) => p.oaId)).toEqual(["p4", "p5"]);
    expect(storedText.get("p5")).toBe(editedTexts[5]);
    expect(armedDue).not.toBeNull();

    // 5. Alarm fires -> follow-up flush reverts p5 from B5 back to A5 and acks seq 7!
    nowMs = (armedDue ?? nowMs) + 1;
    await room.onAlarm(nowMs);
    const saved3 = await sock.waitFor("saved");
    expect(persistCalls).toHaveLength(3);
    expect(persistCalls[2]).toEqual({
      expectedVersion: 3,
      patches: [
        {
          oaId: "p5",
          beforeText: editedTexts[5],
          afterText: initTexts[5],
        },
      ],
    });
    expect(storedText.get("p5")).toBe(initTexts[5]);
    expect(storedText.get("p4")).toBe(editedTexts[4]);
    expect(kv.get("ie:leaves")).toBeUndefined();

    const ackedSeqs = [saved1, saved2, saved3]
      .flatMap((f) => f.ackedSeqs?.[hello.editorKey] ?? [])
      .sort((a, b) => a - b);
    expect(ackedSeqs).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(saved1.hasMoreDirty).toBe(true);
    expect(saved2.hasMoreDirty).toBe(true);
    expect(saved3.hasMoreDirty).toBeUndefined();

    sock.close();
  });

  it("deterministically sorts multi-way legacy KV collisions by updatedAt ascending before merging (t1, t3, t2 => A->D) (Codex v4 #1)", async () => {
    const kv = new Map<string, unknown>();
    const accepted: Array<{ ws: WebSocket; tags: string[] }> = [];
    const nowMs = 60_000;
    const persistCalls: Array<{
      patches: Array<{
        locator: InlineEditLocator;
        beforeText: string;
        afterText: string;
      }>;
    }> = [];

    const host: InlineEditRoomHost = {
      ctx: {
        acceptWebSocket(ws: WebSocket, tags: string[] = []) {
          ws.accept();
          accepted.push({ ws, tags });
        },
        getWebSockets(tag?: string) {
          return accepted
            .filter((entry) => !tag || entry.tags.includes(tag))
            .map((entry) => entry.ws);
        },
        storage: {
          kv: {
            get: <T>(k: string) => kv.get(k) as T | undefined,
            put: (k: string, v: unknown) => {
              kv.set(k, v);
            },
            delete: (k: string) => kv.delete(k),
          },
        },
      } as unknown as DurableObjectState,
      artifactId: () => "art-collision-sort-v4",
      now: () => nowMs,
      socketTtlMs: 600_000,
      armAt: async () => {},
      accessChangedAt: () => null,
      touchPresence: async () => true,
      reportToIndex: async () => {},
      persist: async (_userId, input) => {
        persistCalls.push({
          patches: input.patches.map((p) => ({
            locator: p.locator,
            beforeText: p.beforeText,
            afterText: p.afterText,
          })),
        });
        return {
          id: "art-collision-sort-v4",
          version: 2,
          previousVersion: input.expectedVersion,
          coalesced: false,
          editSessionId: input.editSessionId,
          contentHash: "e".repeat(64),
          appliedPatches: input.patches.length,
          url: "/a/art-collision-sort-v4",
        };
      },
    };

    // Pre-populate KV with 3 colliding legacy keys in out-of-order timestamp iteration:
    // t1 (A->B), t3 (C->D), t2 (B->C). Sorting by updatedAt ascending before merging
    // MUST preserve earliest baseText/locator (A, occurrence: 1) and latest text (D)!
    kv.set("ie:room", {
      baseVersion: 1,
      editSessionId: "ie-legacy-sort",
      sessionUserId: "u-a",
      lastEditorUserId: "u-a",
      flushDueAt: null,
      conflictVersion: null,
      hasEditedInRoom: true,
    });
    kv.set("ie:leaves", {
      "markdown_block:5:table_cell:1": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 1,
        },
        baseText: "A",
        text: "B",
        updatedBy: "ed-1",
        updatedByUserId: "u-a",
        updatedAt: 1_000,
        clientSeqs: { "ed-1": 1 },
      },
      "markdown_block:5:table_cell:2": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 2,
        },
        baseText: "C",
        text: "D",
        updatedBy: "ed-3",
        updatedByUserId: "u-c",
        updatedAt: 3_000,
        clientSeqs: { "ed-3": 3 },
      },
      "markdown_block:5:table_cell:0": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 0,
        },
        baseText: "B",
        text: "C",
        updatedBy: "ed-2",
        updatedByUserId: "u-b",
        updatedAt: 2_000,
        clientSeqs: { "ed-2": 2 },
      },
    });

    const room = new InlineEditRoom(host);
    const res = await room.handleFetch(
      new Request("https://runtime.invalid/inline-edit", {
        headers: {
          Upgrade: "websocket",
          [INLINE_EDIT_VERSION_HEADER]: "1",
          [INLINE_EDIT_USER_HEADER]: JSON.stringify({
            userId: "u-a",
            displayName: "Alice",
            initials: "AL",
          }),
        },
      }),
      "u:u-a",
      "u-a",
      nowMs,
      true,
    );
    const sock = wrapSocket(
      (res as Response & { webSocket: WebSocket }).webSocket,
    );
    const hello = await sock.waitFor("hello");
    const serverWs = accepted[0]?.ws as WebSocket;

    const canonicalKey =
      "markdown_block:5:table_cell:markdown_block:5:table_cell:c1";
    const afterLoad = kv.get("ie:leaves") as Record<
      string,
      {
        baseText: string;
        text: string;
        locator: InlineEditLocator;
        updatedBy: string;
        updatedAt?: number;
        clientSeqs?: Record<string, number>;
      }
    >;
    expect(Object.keys(afterLoad)).toEqual([canonicalKey]);
    expect(afterLoad[canonicalKey]).toMatchObject({
      baseText: "A",
      text: "D",
      locator: {
        kind: "markdown_block",
        line: 5,
        blockKind: "table_cell",
        occurrence: 1,
      },
      updatedBy: "ed-3",
      updatedAt: 3_000,
      clientSeqs: { "ed-1": 1, "ed-2": 2, "ed-3": 3 },
    });
    expect(hello.liveLeaves).toHaveLength(1);
    expect(hello.liveLeaves[0]?.baseText).toBe("A");
    expect(hello.liveLeaves[0]?.text).toBe("D");

    await room.handleMessage(
      serverWs,
      JSON.stringify({ type: "flush", requestId: "fl-sort-v4" }),
    );
    const flushed = await sock.waitFor("flushed");
    expect(flushed).toMatchObject({ ok: true, version: 2 });
    expect(persistCalls).toEqual([
      {
        patches: [
          {
            locator: {
              kind: "markdown_block",
              line: 5,
              blockKind: "table_cell",
              occurrence: 1,
            },
            beforeText: "A",
            afterText: "D",
          },
        ],
      },
    ]);

    sock.close();
  });

  it("topologically chains equal-timestamp KV collisions ([C->D, A->B, B->C] => A->D) (Codex v5 #1)", async () => {
    const kv = new Map<string, unknown>();
    const accepted: Array<{ ws: WebSocket; tags: string[] }> = [];
    const nowMs = 60_000;
    const persistCalls: Array<{
      patches: Array<{
        locator: InlineEditLocator;
        beforeText: string;
        afterText: string;
      }>;
    }> = [];

    const host: InlineEditRoomHost = {
      ctx: {
        acceptWebSocket(ws: WebSocket, tags: string[] = []) {
          ws.accept();
          accepted.push({ ws, tags });
        },
        getWebSockets(tag?: string) {
          return accepted
            .filter((entry) => !tag || entry.tags.includes(tag))
            .map((entry) => entry.ws);
        },
        storage: {
          kv: {
            get: <T>(k: string) => kv.get(k) as T | undefined,
            put: (k: string, v: unknown) => {
              kv.set(k, v);
            },
            delete: (k: string) => kv.delete(k),
          },
        },
      } as unknown as DurableObjectState,
      artifactId: () => "art-collision-equal-ts-v5",
      now: () => nowMs,
      socketTtlMs: 600_000,
      armAt: async () => {},
      accessChangedAt: () => null,
      touchPresence: async () => true,
      reportToIndex: async () => {},
      persist: async (_userId, input) => {
        persistCalls.push({
          patches: input.patches.map((p) => ({
            locator: p.locator,
            beforeText: p.beforeText,
            afterText: p.afterText,
          })),
        });
        return {
          id: "art-collision-equal-ts-v5",
          version: 2,
          previousVersion: input.expectedVersion,
          coalesced: false,
          editSessionId: input.editSessionId,
          contentHash: "f".repeat(64),
          appliedPatches: input.patches.length,
          url: "/a/art-collision-equal-ts-v5",
        };
      },
    };

    // Pre-populate KV with 3 colliding legacy keys sharing the exact same
    // updatedAt in non-transitive order [C->D, A->B, B->C]. Topological
    // chaining MUST fold A->B -> B->C -> C->D => baseText "A", text "D"!
    kv.set("ie:room", {
      baseVersion: 1,
      editSessionId: "ie-legacy-equal-ts",
      sessionUserId: "u-a",
      lastEditorUserId: "u-a",
      flushDueAt: null,
      conflictVersion: null,
      hasEditedInRoom: true,
    });
    kv.set("ie:leaves", {
      "markdown_block:5:table_cell:2": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 2,
        },
        baseText: "C",
        text: "D",
        updatedBy: "ed-3",
        updatedByUserId: "u-c",
        updatedAt: 1_000,
        clientSeqs: { "ed-3": 3 },
      },
      "markdown_block:5:table_cell:1": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 1,
        },
        baseText: "A",
        text: "B",
        updatedBy: "ed-1",
        updatedByUserId: "u-a",
        updatedAt: 1_000,
        clientSeqs: { "ed-1": 1 },
      },
      "markdown_block:5:table_cell:0": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 0,
        },
        baseText: "B",
        text: "C",
        updatedBy: "ed-2",
        updatedByUserId: "u-b",
        updatedAt: 1_000,
        clientSeqs: { "ed-2": 2 },
      },
    });

    const room = new InlineEditRoom(host);
    const res = await room.handleFetch(
      new Request("https://runtime.invalid/inline-edit", {
        headers: {
          Upgrade: "websocket",
          [INLINE_EDIT_VERSION_HEADER]: "1",
          [INLINE_EDIT_USER_HEADER]: JSON.stringify({
            userId: "u-a",
            displayName: "Alice",
            initials: "AL",
          }),
        },
      }),
      "u:u-a",
      "u-a",
      nowMs,
      true,
    );
    const sock = wrapSocket(
      (res as Response & { webSocket: WebSocket }).webSocket,
    );
    const hello = await sock.waitFor("hello");
    const serverWs = accepted[0]?.ws as WebSocket;

    const canonicalKey =
      "markdown_block:5:table_cell:markdown_block:5:table_cell:c1";
    const afterLoad = kv.get("ie:leaves") as Record<
      string,
      {
        baseText: string;
        text: string;
        locator: InlineEditLocator;
        updatedBy: string;
        updatedAt?: number;
        clientSeqs?: Record<string, number>;
      }
    >;
    expect(Object.keys(afterLoad)).toEqual([canonicalKey]);
    expect(afterLoad[canonicalKey]).toMatchObject({
      baseText: "A",
      text: "D",
      locator: {
        kind: "markdown_block",
        line: 5,
        blockKind: "table_cell",
        occurrence: 1,
      },
      updatedBy: "ed-3",
      updatedAt: 1_000,
      clientSeqs: { "ed-1": 1, "ed-2": 2, "ed-3": 3 },
    });
    expect(hello.liveLeaves).toHaveLength(1);
    expect(hello.liveLeaves[0]?.baseText).toBe("A");
    expect(hello.liveLeaves[0]?.text).toBe("D");

    await room.handleMessage(
      serverWs,
      JSON.stringify({ type: "flush", requestId: "fl-equal-ts-v5" }),
    );
    const flushed = await sock.waitFor("flushed");
    expect(flushed).toMatchObject({ ok: true, version: 2 });
    expect(persistCalls).toEqual([
      {
        patches: [
          {
            locator: {
              kind: "markdown_block",
              line: 5,
              blockKind: "table_cell",
              occurrence: 1,
            },
            beforeText: "A",
            afterText: "D",
          },
        ],
      },
    ]);

    sock.close();
  });

  it("orders equal-timestamp KV collisions with interleaved cycles via Eulerian trail ([A->B, B->C, C->D, B->E, E->B] => A->D) (Codex v6 #1)", async () => {
    const kv = new Map<string, unknown>();
    const accepted: Array<{ ws: WebSocket; tags: string[] }> = [];
    const nowMs = 60_000;
    const persistCalls: Array<{
      patches: Array<{
        locator: InlineEditLocator;
        beforeText: string;
        afterText: string;
      }>;
    }> = [];

    const host: InlineEditRoomHost = {
      ctx: {
        acceptWebSocket(ws: WebSocket, tags: string[] = []) {
          ws.accept();
          accepted.push({ ws, tags });
        },
        getWebSockets(tag?: string) {
          return accepted
            .filter((entry) => !tag || entry.tags.includes(tag))
            .map((entry) => entry.ws);
        },
        storage: {
          kv: {
            get: <T>(k: string) => kv.get(k) as T | undefined,
            put: (k: string, v: unknown) => {
              kv.set(k, v);
            },
            delete: (k: string) => kv.delete(k),
          },
        },
      } as unknown as DurableObjectState,
      artifactId: () => "art-collision-euler-v6",
      now: () => nowMs,
      socketTtlMs: 600_000,
      armAt: async () => {},
      accessChangedAt: () => null,
      touchPresence: async () => true,
      reportToIndex: async () => {},
      persist: async (_userId, input) => {
        persistCalls.push({
          patches: input.patches.map((p) => ({
            locator: p.locator,
            beforeText: p.beforeText,
            afterText: p.afterText,
          })),
        });
        return {
          id: "art-collision-euler-v6",
          version: 2,
          previousVersion: input.expectedVersion,
          coalesced: false,
          editSessionId: input.editSessionId,
          contentHash: "a".repeat(64),
          appliedPatches: input.patches.length,
          url: "/a/art-collision-euler-v6",
        };
      },
    };

    // Pre-populate KV with 5 colliding legacy keys sharing the exact same
    // updatedAt in order [A->B, B->C, C->D, B->E, E->B]. Hierholzer's Eulerian
    // trail MUST walk A->B -> B->E -> E->B -> B->C -> C->D => baseText "A",
    // text "D" (never stranding B->E->B after C->D).
    kv.set("ie:room", {
      baseVersion: 1,
      editSessionId: "ie-legacy-euler-v6",
      sessionUserId: "u-a",
      lastEditorUserId: "u-a",
      flushDueAt: null,
      conflictVersion: null,
      hasEditedInRoom: true,
    });
    kv.set("ie:leaves", {
      "markdown_block:5:table_cell:0": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 1,
        },
        baseText: "A",
        text: "B",
        updatedBy: "ed-1",
        updatedByUserId: "u-a",
        updatedAt: 1_000,
        clientSeqs: { "ed-1": 1 },
      },
      "markdown_block:5:table_cell:1": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 2,
        },
        baseText: "B",
        text: "C",
        updatedBy: "ed-4",
        updatedByUserId: "u-d",
        updatedAt: 1_000,
        clientSeqs: { "ed-4": 4 },
      },
      "markdown_block:5:table_cell:2": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 3,
        },
        baseText: "C",
        text: "D",
        updatedBy: "ed-5",
        updatedByUserId: "u-e",
        updatedAt: 1_000,
        clientSeqs: { "ed-5": 5 },
      },
      "markdown_block:5:table_cell:3": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 4,
        },
        baseText: "B",
        text: "E",
        updatedBy: "ed-2",
        updatedByUserId: "u-b",
        updatedAt: 1_000,
        clientSeqs: { "ed-2": 2 },
      },
      "markdown_block:5:table_cell:4": {
        leafId: "markdown_block:5:table_cell:c1",
        locator: {
          kind: "markdown_block",
          line: 5,
          blockKind: "table_cell",
          occurrence: 5,
        },
        baseText: "E",
        text: "B",
        updatedBy: "ed-3",
        updatedByUserId: "u-c",
        updatedAt: 1_000,
        clientSeqs: { "ed-3": 3 },
      },
    });

    const room = new InlineEditRoom(host);
    const res = await room.handleFetch(
      new Request("https://runtime.invalid/inline-edit", {
        headers: {
          Upgrade: "websocket",
          [INLINE_EDIT_VERSION_HEADER]: "1",
          [INLINE_EDIT_USER_HEADER]: JSON.stringify({
            userId: "u-a",
            displayName: "Alice",
            initials: "AL",
          }),
        },
      }),
      "u:u-a",
      "u-a",
      nowMs,
      true,
    );
    const sock = wrapSocket(
      (res as Response & { webSocket: WebSocket }).webSocket,
    );
    const hello = await sock.waitFor("hello");
    const serverWs = accepted[0]?.ws as WebSocket;

    const canonicalKey =
      "markdown_block:5:table_cell:markdown_block:5:table_cell:c1";
    const afterLoad = kv.get("ie:leaves") as Record<
      string,
      {
        baseText: string;
        text: string;
        locator: InlineEditLocator;
        updatedBy: string;
        updatedAt?: number;
        clientSeqs?: Record<string, number>;
      }
    >;
    expect(Object.keys(afterLoad)).toEqual([canonicalKey]);
    expect(afterLoad[canonicalKey]).toMatchObject({
      baseText: "A",
      text: "D",
      locator: {
        kind: "markdown_block",
        line: 5,
        blockKind: "table_cell",
        occurrence: 1,
      },
      updatedBy: "ed-5",
      updatedAt: 1_000,
      clientSeqs: {
        "ed-1": 1,
        "ed-2": 2,
        "ed-3": 3,
        "ed-4": 4,
        "ed-5": 5,
      },
    });
    expect(hello.liveLeaves).toHaveLength(1);
    expect(hello.liveLeaves[0]?.baseText).toBe("A");
    expect(hello.liveLeaves[0]?.text).toBe("D");

    await room.handleMessage(
      serverWs,
      JSON.stringify({ type: "flush", requestId: "fl-euler-v6" }),
    );
    const flushed = await sock.waitFor("flushed");
    expect(flushed).toMatchObject({ ok: true, version: 2 });
    expect(persistCalls).toEqual([
      {
        patches: [
          {
            locator: {
              kind: "markdown_block",
              line: 5,
              blockKind: "table_cell",
              occurrence: 1,
            },
            beforeText: "A",
            afterText: "D",
          },
        ],
      },
    ]);

    sock.close();
  });

  it("notifies open InlineEditRoom editors on same-version coalesced source saves and resets cleanly on hash-upgraded reconnect", async () => {
    const kv = new Map<string, unknown>();
    const accepted: Array<{ ws: WebSocket; tags: string[] }> = [];
    const nowMs = 5_000_000;

    const mockCtx = {
      acceptWebSocket(ws: WebSocket, tags: string[] = []) {
        let attachment: unknown = null;
        Object.defineProperty(ws, "serializeAttachment", {
          configurable: true,
          value: (v: unknown) => {
            attachment = v;
          },
        });
        Object.defineProperty(ws, "deserializeAttachment", {
          configurable: true,
          value: () => attachment,
        });
        ws.accept();
        accepted.push({ ws, tags });
      },
      getWebSockets(tag?: string) {
        return accepted
          .filter((entry) => !tag || entry.tags.includes(tag))
          .map((entry) => entry.ws);
      },
      storage: {
        kv: {
          get: <T>(k: string) => kv.get(k) as T | undefined,
          put: (k: string, v: unknown) => {
            kv.set(k, v);
          },
          delete: (k: string) => kv.delete(k),
        },
      },
    } as unknown as DurableObjectState;

    const host: InlineEditRoomHost = {
      ctx: mockCtx,
      artifactId: () => "art-same-ver-coalesce",
      now: () => nowMs,
      socketTtlMs: 600_000,
      armAt: async () => {},
      accessChangedAt: () => null,
      touchPresence: async () => true,
      reportToIndex: async () => {},
      persist: async () => {
        throw new Error("persist not expected");
      },
    };

    const room = new InlineEditRoom(host);
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);

    // 1. Visual editor connects to InlineEditRoom at v2 with contentHash = hashA
    const resA = await room.handleFetch(
      new Request("https://runtime.invalid/inline-edit", {
        headers: {
          Upgrade: "websocket",
          [INLINE_EDIT_VERSION_HEADER]: "2",
          [INLINE_EDIT_CONTENT_HASH_HEADER]: hashA,
          [INLINE_EDIT_USER_HEADER]: JSON.stringify({
            userId: "u-vis",
            displayName: "Visual Editor",
            initials: "VE",
          }),
        },
      }),
      "u:u-vis",
      "u-vis",
      nowMs,
      true,
    );
    expect(resA.status).toBe(101);
    const sockA = wrapSocket(
      (resA as Response & { webSocket: WebSocket }).webSocket,
    );
    const helloA = await sockA.waitFor("hello");
    expect(helloA.baseVersion).toBe(2);

    // 2. Room's own internal flush notification (fromInlineEditRoom: true) MUST NOT trigger conflict
    room.onExternalVersion(2, {
      contentHash: hashA,
      coalesced: true,
      fromInlineEditRoom: true,
    });
    expect(sockA.frames.filter((f) => f.type === "conflict")).toHaveLength(0);

    // 3. External same-version coalesced source save changes v2 contentHash to hashB -> MUST broadcast conflict!
    room.onExternalVersion(2, {
      contentHash: hashB,
      coalesced: true,
    });
    const conflict = await sockA.waitFor("conflict");
    expect(conflict.currentVersion).toBe(2);
    expect(conflict.message).toMatch(/v2/i);

    // 4. Reloaded visual editor reconnects at v2 with the new contentHash = hashB ->
    //    conflicted room cleanly resets so the reloaded editor starts without stale conflict!
    const resB = await room.handleFetch(
      new Request("https://runtime.invalid/inline-edit", {
        headers: {
          Upgrade: "websocket",
          [INLINE_EDIT_VERSION_HEADER]: "2",
          [INLINE_EDIT_CONTENT_HASH_HEADER]: hashB,
          [INLINE_EDIT_USER_HEADER]: JSON.stringify({
            userId: "u-vis2",
            displayName: "Reloaded Editor",
            initials: "RE",
          }),
        },
      }),
      "u:u-vis2",
      "u-vis2",
      nowMs,
      true,
    );
    expect(resB.status).toBe(101);
    const sockB = wrapSocket(
      (resB as Response & { webSocket: WebSocket }).webSocket,
    );
    const helloB = await sockB.waitFor("hello");
    expect(helloB.baseVersion).toBe(2);
    expect(sockB.frames.filter((f) => f.type === "conflict")).toHaveLength(0);
    const resetA = await sockA.waitFor("reset");
    expect(resetA.baseVersion).toBe(2);

    sockA.close();
    sockB.close();
  });

  it("buffers external source-save notifications arriving during an in-flight visual flush and triggers conflict once flush settles (Codex v2 #1)", async () => {
    for (const flushOutcome of ["succeed", "transient_error"] as const) {
      const kv = new Map<string, unknown>();
      const accepted: Array<{ ws: WebSocket; tags: string[] }> = [];
      const nowMs = 6_000_000;

      let persistStarted!: () => void;
      let finishPersist!: (
        outcome:
          | {
              ok: true;
              version: number;
              contentHash: string;
              roomStateHash: string;
            }
          | { ok: false; err: Error },
      ) => void;
      const persistSeen = new Promise<void>((r) => {
        persistStarted = r;
      });
      const persistGate = new Promise<
        | {
            ok: true;
            version: number;
            contentHash: string;
            roomStateHash: string;
          }
        | { ok: false; err: Error }
      >((r) => {
        finishPersist = r;
      });

      const mockCtx = {
        acceptWebSocket(ws: WebSocket, tags: string[] = []) {
          let attachment: unknown = null;
          Object.defineProperty(ws, "serializeAttachment", {
            configurable: true,
            value: (v: unknown) => {
              attachment = v;
            },
          });
          Object.defineProperty(ws, "deserializeAttachment", {
            configurable: true,
            value: () => attachment,
          });
          ws.accept();
          accepted.push({ ws, tags });
        },
        getWebSockets(tag?: string) {
          return accepted
            .filter((entry) => !tag || entry.tags.includes(tag))
            .map((entry) => entry.ws);
        },
        storage: {
          kv: {
            get: <T>(k: string) => kv.get(k) as T | undefined,
            put: (k: string, v: unknown) => {
              kv.set(k, v);
            },
            delete: (k: string) => kv.delete(k),
          },
        },
      } as unknown as DurableObjectState;

      const host: InlineEditRoomHost = {
        ctx: mockCtx,
        artifactId: () => `art-inflight-ext-${flushOutcome}`,
        now: () => nowMs,
        socketTtlMs: 600_000,
        armAt: async () => {},
        accessChangedAt: () => null,
        touchPresence: async () => true,
        reportToIndex: async () => {},
        persist: async (_userId, input) => {
          persistStarted();
          const res = await persistGate;
          if (!res.ok) throw res.err;
          return {
            id: `art-inflight-ext-${flushOutcome}`,
            version: res.version,
            previousVersion: input.expectedVersion,
            coalesced: res.version === input.expectedVersion,
            editSessionId: input.editSessionId,
            contentHash: res.contentHash,
            roomStateHash: res.roomStateHash,
            appliedPatches: input.patches.length,
            url: `/a/art-inflight-ext-${flushOutcome}`,
          };
        },
      };

      const room = new InlineEditRoom(host);
      const hashInitial = "1".repeat(64);
      const hashVisual = "2".repeat(64);
      const hashExternalSource = "3".repeat(64);

      const resA = await room.handleFetch(
        new Request("https://runtime.invalid/inline-edit", {
          headers: {
            Upgrade: "websocket",
            [INLINE_EDIT_VERSION_HEADER]: "2",
            [INLINE_EDIT_CONTENT_HASH_HEADER]: hashInitial,
            [INLINE_EDIT_USER_HEADER]: JSON.stringify({
              userId: "u-vis",
              displayName: "Visual Editor",
              initials: "VE",
            }),
          },
        }),
        "u:u-vis",
        "u-vis",
        nowMs,
        true,
      );
      expect(resA.status).toBe(101);
      const sockA = wrapSocket(
        (resA as Response & { webSocket: WebSocket }).webSocket,
      );
      await sockA.waitFor("hello");
      const serverWsA = accepted[0]?.ws as WebSocket;

      // Queue a visual edit and start flushing (persist pauses in flight).
      await room.handleMessage(
        serverWsA,
        JSON.stringify({
          type: "patch",
          leafId: "oa_id:h1:0",
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "Before",
          afterText: "Visual Draft",
          clientSeq: 1,
        }),
      );
      const flushPromise = room.handleMessage(
        serverWsA,
        JSON.stringify({ type: "flush", requestId: `req-${flushOutcome}` }),
      );
      await persistSeen;

      // While visual flush is STILL in flight, an external same-version coalesced source save arrives!
      room.onExternalVersion(2, {
        contentHash: hashExternalSource,
        coalesced: true,
      });

      // Settle the in-flight visual flush (either succeeds or fails transiently).
      if (flushOutcome === "succeed") {
        finishPersist({
          ok: true,
          version: 2,
          contentHash: hashVisual,
          roomStateHash: hashVisual,
        });
      } else {
        finishPersist({
          ok: false,
          err: new Error("transient D1 timeout"),
        });
      }
      await flushPromise;

      // Connected editor MUST receive the buffered conflict once the flush finishes (never dropped!).
      const conflict = await sockA.waitFor("conflict");
      expect(conflict.currentVersion).toBe(2);
      expect(conflict.message).toMatch(/v2/i);

      sockA.close();
    }
  });

  it("clears CSS-only coalesced source-save conflict on reload even while another editor stays connected (Codex v2 #4)", async () => {
    const html =
      '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1 data-oa-id="h1">Bundle Title</h1></body></html>';
    const cssV1 = "h1 { color: navy; }";
    const cssV2a = "h1 { color: teal; }";
    const cssV2b = "h1 { color: crimson; }";

    // Publish multi-file HTML bundle v1
    const ownerMember = await getUser(env, owner.userId);
    if (!ownerMember) throw new Error("missing owner");
    const pub = await publish(
      env,
      ownerMember as never,
      {
        title: `CSS Coalesce Reload ${tag}`,
        format: "html",
        entry: "index.html",
        files: {
          "index.html": html,
          "styles.css": cssV1,
        },
      } as never,
      null,
      undefined,
      "create",
    );
    const id = pub.id;
    await shareAllRoles(id);

    await withFlagOn(async () => {
      // 1. Source save #1 allocates v2 editing ONLY styles.css (editSessionId = srcSess)
      const srcSess = `ies-css-room-${tag}`;
      const src1 = await sendReq(env, R.inlineEditSource(id), owner.cookie, {
        method: "POST",
        body: {
          editSessionId: srcSess,
          expectedVersion: 1,
          files: [{ path: "styles.css", content: cssV2a }],
        },
      });
      expect(src1.status).toBe(201);

      // 2. Visual editors A and B both connect to InlineEditRoom on v2
      const sockA = await openRoom(id, owner.cookie);
      const helloA = await sockA.waitFor("hello");
      expect(helloA.baseVersion).toBe(2);

      const sockB = await openRoom(id, editor.cookie);
      const helloB = await sockB.waitFor("hello");
      expect(helloB.baseVersion).toBe(2);
      await sockA.waitFor("presence");

      // 3. CSS-only coalesced source save updates styles.css on v2 (HTML entry bytes unchanged!)
      const src2 = await sendReq(env, R.inlineEditSource(id), owner.cookie, {
        method: "POST",
        body: {
          editSessionId: srcSess,
          expectedVersion: 2,
          files: [{ path: "styles.css", content: cssV2b }],
        },
      });
      expect(src2.status).toBe(200);
      const src2Body = (await src2.json()) as {
        version: number;
        coalesced: boolean;
      };
      expect(src2Body.version).toBe(2);
      expect(src2Body.coalesced).toBe(true);

      // Both connected editors immediately receive conflict for v2
      const conflictA = await sockA.waitFor("conflict");
      const conflictB = await sockB.waitFor("conflict");
      expect(conflictA.currentVersion).toBe(2);
      expect(conflictB.currentVersion).toBe(2);

      // 4. Editor A reloads while Editor B REMAINS connected -> conflict MUST clear cleanly!
      sockA.close();
      await sockA.closed;

      const sockA2 = await openRoom(id, owner.cookie);
      const helloA2 = await sockA2.waitFor("hello");
      expect(helloA2.baseVersion).toBe(2);
      // Editor B (still connected on pre-CSS state) receives reset
      const resetB = await sockB.waitFor("reset");
      expect(resetB.baseVersion).toBe(2);
      // Verify Editor A2 received NO stale conflict frame (check via ping/pong round-trip)
      sockA2.send({ type: "ping" });
      await sockA2.waitFor("pong");
      expect(sockA2.frames.filter((f) => f.type === "conflict")).toHaveLength(
        0,
      );

      sockA2.close();
      sockB.close();
      await Promise.all([sockA2.closed, sockB.closed]);
      await cleanupAlarm(id);
    });
  });

  it("clears conflict cleanly when reloading onto a newer coalesced hash (H2) before its delayed notification arrives while another editor stays connected (Codex v3 P2)", async () => {
    const kv = new Map<string, unknown>();
    const accepted: Array<{ ws: WebSocket; tags: string[] }> = [];
    const nowMs = 7_000_000;
    const h0 = "0".repeat(64);
    const h1 = "1".repeat(64);
    const h2 = "2".repeat(64);
    const h3 = "3".repeat(64);

    const mockCtx = {
      acceptWebSocket(ws: WebSocket, tags: string[] = []) {
        let attachment: unknown = null;
        Object.defineProperty(ws, "serializeAttachment", {
          configurable: true,
          value: (v: unknown) => {
            attachment = v;
          },
        });
        Object.defineProperty(ws, "deserializeAttachment", {
          configurable: true,
          value: () => attachment,
        });
        ws.accept();
        accepted.push({ ws, tags });
      },
      getWebSockets(tag?: string) {
        return accepted
          .filter((entry) => !tag || entry.tags.includes(tag))
          .map((entry) => entry.ws);
      },
      storage: {
        kv: {
          get: <T>(k: string) => kv.get(k) as T | undefined,
          put: (k: string, v: unknown) => {
            kv.set(k, v);
          },
          delete: (k: string) => kv.delete(k),
        },
      },
    } as unknown as DurableObjectState;

    const host: InlineEditRoomHost = {
      ctx: mockCtx,
      artifactId: () => "art-codex-v3-h2-reload",
      now: () => nowMs,
      socketTtlMs: 600_000,
      armAt: async () => {},
      accessChangedAt: () => null,
      touchPresence: async () => true,
      reportToIndex: async () => {},
      persist: async (_userId, input) => ({
        id: "art-codex-v3-h2-reload",
        version: 3,
        previousVersion: input.expectedVersion,
        coalesced: false,
        editSessionId: input.editSessionId,
        contentHash: h3,
        roomStateHash: h3,
        appliedPatches: input.patches.length,
        url: "/a/art-codex-v3-h2-reload",
      }),
    };

    const room = new InlineEditRoom(host);

    const connectEditor = async (
      userId: string,
      displayName: string,
      initials: string,
      contentHash: string,
    ) => {
      const res = await room.handleFetch(
        new Request("https://runtime.invalid/inline-edit", {
          headers: {
            Upgrade: "websocket",
            [INLINE_EDIT_VERSION_HEADER]: "2",
            [INLINE_EDIT_CONTENT_HASH_HEADER]: contentHash,
            [INLINE_EDIT_USER_HEADER]: JSON.stringify({
              userId,
              displayName,
              initials,
            }),
          },
        }),
        `u:${userId}`,
        userId,
        nowMs,
        true,
      );
      expect(res.status).toBe(101);
      const serverWs = accepted[accepted.length - 1]?.ws as WebSocket;
      const sock = wrapSocket(
        (res as Response & { webSocket: WebSocket }).webSocket,
      );
      return { sock, serverWs };
    };

    // 1. Editors A and B both connect on v2 with initial hash H0.
    const { sock: sockA, serverWs: serverWsA } = await connectEditor(
      "u-a",
      "Editor A",
      "EA",
      h0,
    );
    expect((await sockA.waitFor("hello")).baseVersion).toBe(2);

    const { sock: sockB } = await connectEditor("u-b", "Editor B", "EB", h0);
    expect((await sockB.waitFor("hello")).baseVersion).toBe(2);
    await sockA.waitFor("presence");

    // 2. CSS save #1 commits H1 and notifies the room -> room becomes conflicted
    //    with baseContentHash = H0 and conflictContentHash = H1.
    room.onExternalVersion(2, { contentHash: h1, coalesced: true });
    expect((await sockA.waitFor("conflict")).currentVersion).toBe(2);
    expect((await sockB.waitFor("conflict")).currentVersion).toBe(2);
    expect(kv.get("ie:room")).toMatchObject({
      baseVersion: 2,
      baseContentHash: h0,
      conflictVersion: 2,
      conflictContentHash: h1,
    });

    // 3. CSS save #2 commits H2 to storage BEFORE its onExternalVersion(2, H2)
    //    notification arrives. Editor A reloads from storage at H2 while Editor B
    //    remains connected on stale H0.
    await room.handleClose(serverWsA, 1000);
    sockA.close();
    await sockB.waitFor("presence");

    const { sock: sockA2, serverWs: serverWsA2 } = await connectEditor(
      "u-a",
      "Editor A",
      "EA",
      h2,
    );
    const helloA2 = await sockA2.waitFor("hello");
    expect(helloA2.baseVersion).toBe(2);

    // Pre-reset Editor B receives reset, and room advances cleanly to H2 with
    // conflict cleared (NOT preserving stale conflictContentHash = H1).
    const resetB = await sockB.waitFor("reset");
    expect(resetB.baseVersion).toBe(2);
    expect(kv.get("ie:room")).toMatchObject({
      baseVersion: 2,
      baseContentHash: h2,
      conflictVersion: null,
      conflictContentHash: null,
    });

    // 4. Delayed notification for CSS save #2 (H2) now arrives -> matches
    //    baseContentHash (H2) and is ignored; room MUST remain clean!
    room.onExternalVersion(2, { contentHash: h2, coalesced: true });
    expect(kv.get("ie:room")).toMatchObject({
      baseVersion: 2,
      baseContentHash: h2,
      conflictVersion: null,
      conflictContentHash: null,
    });

    // Round-trip ping/pong to confirm Editor A2 received zero conflict frames.
    await room.handleMessage(serverWsA2, JSON.stringify({ type: "ping" }));
    await sockA2.waitFor("pong");
    expect(sockA2.frames.filter((f) => f.type === "conflict")).toHaveLength(0);

    // 5. Editor A2 can edit and flush cleanly without hitting a stuck conflict.
    await room.handleMessage(
      serverWsA2,
      JSON.stringify({
        type: "patch",
        leafId: "oa_id:h1:0",
        locator: { kind: "oa_id", oaId: "h1" },
        beforeText: "Before",
        afterText: "After H2 Reload",
        clientSeq: 1,
      }),
    );
    await room.handleMessage(
      serverWsA2,
      JSON.stringify({ type: "flush", requestId: "fl-codex-v3-h2" }),
    );
    const flushed = await sockA2.waitFor("flushed");
    expect(flushed).toMatchObject({
      type: "flushed",
      requestId: "fl-codex-v3-h2",
      ok: true,
      version: 3,
    });

    sockA2.close();
    sockB.close();
  });
});
