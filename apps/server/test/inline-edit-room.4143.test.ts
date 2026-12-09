// #4143 Slice 3: Real-Time Multi-Editor Sync Durable Object & Live Presence
// behind Quonfig `artifacts.inline_edit`. Zero sleeps.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  INLINE_EDIT_FLAG,
  INLINE_EDIT_LIMITS,
  INLINE_EDIT_ROOM_LIMITS,
  type InlineEditClientMessage,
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

      // Guest (even with editor share) -> 403/404 rejected
      const guestRes = await sendReq(
        env,
        R.inlineEditWs(htmlId),
        guest.cookie,
        { upgrade: true },
      );
      expect([403, 404]).toContain(guestRes.status);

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
});
