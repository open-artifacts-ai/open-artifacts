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
});
