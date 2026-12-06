// #3999 Slice 2A: emoji reactions on comments (DO storage, REST toggle, live WS
// broadcast, MCP react_to_comment, allowlist validation, authz & memory guard).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  COMMENT_REACTION_EMOJIS,
  type Comment,
  type CommentList,
  type Member,
  newId,
  R,
  type CommentThread as Thread,
  type ToggleReactionResult,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { memoryTargets } from "../src/mcp/memory-guard.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
type U = { cookie: string; userId: string; member: Member; email: string };
let owner: U;
let teammate: U;
let stranger: U;
let guest: U;

async function mk(prefix: string, role: Member["role"] = "member"): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

const pub = async (extra: Record<string, unknown> = {}) =>
  (
    await publish(
      env,
      owner.member,
      {
        title: "reactions doc",
        format: "html",
        content: "<p>Hello reactions</p>",
        visibility: "team",
        comments: "everyone",
        ...extra,
      } as never,
      null,
      undefined,
      "create",
    )
  ).id;

const postComment = async (id: string, u: U, body: string): Promise<Thread> => {
  const res = await api(app, R.comments(id), u.cookie, {
    method: "POST",
    body: { anchor: { kind: "note" }, body },
  });
  expect(res.status).toBe(201);
  return res.json() as Promise<Thread>;
};

const listComments = async (id: string, u: U | null): Promise<CommentList> => {
  const res = await api(app, R.comments(id), u?.cookie ?? null);
  expect(res.status).toBe(200);
  return res.json() as Promise<CommentList>;
};

const toggleReaction = (
  id: string,
  threadId: string,
  commentId: string,
  u: U | null,
  body: unknown,
) =>
  api(app, R.commentReactions(id, threadId, commentId), u?.cookie ?? null, {
    method: "POST",
    body,
  });

const inDo = <T>(id: string, fn: (i: ArtifactRuntime) => T | Promise<T>) =>
  runInDurableObject(
    runtimeStub(env, id) as unknown as DurableObjectStub<ArtifactRuntime>,
    fn,
  );

beforeAll(async () => {
  owner = await mk("own");
  teammate = await mk("mate");
  stranger = await mk("stranger");
  guest = await mk("guest", "guest");
});

describe("comment reactions (#3999 Slice 2A)", () => {
  it("toggles reactions on/off via REST and omits reactions when empty", async () => {
    const id = await pub();
    const thread = await postComment(id, owner, "Great point!");
    const commentId = (thread.comments[0] as Comment).id;

    // Newly created comment omits reactions property for snapshot backward compat.
    const initial = await listComments(id, owner);
    expect(initial.threads[0]?.comments[0]).not.toHaveProperty("reactions");

    // Owner adds 👍
    const r1 = await toggleReaction(id, thread.id, commentId, owner, {
      emoji: "👍",
    });
    expect(r1.status).toBe(200);
    const c1 = (await r1.json()) as ToggleReactionResult;
    expect(c1.reacted).toBe(true);
    expect(c1.reactions).toHaveLength(1);
    expect(c1.reactions?.[0]).toMatchObject({
      emoji: "👍",
      count: 1,
      reactedByMe: true,
    });
    expect(c1.reactions?.[0]?.actors).toHaveLength(1);

    // Teammate sees reactedByMe: false, then adds 👍 -> count: 2
    const seenByMate = await listComments(id, teammate);
    expect(seenByMate.threads[0]?.comments[0]?.reactions?.[0]).toMatchObject({
      emoji: "👍",
      count: 1,
      reactedByMe: false,
    });

    const r2 = await toggleReaction(id, thread.id, commentId, teammate, {
      emoji: "👍",
    });
    expect(r2.status).toBe(200);
    const c2 = (await r2.json()) as ToggleReactionResult;
    expect(c2.reacted).toBe(true);
    expect(c2.reactions?.[0]).toMatchObject({
      emoji: "👍",
      count: 2,
      reactedByMe: true,
    });
    expect(c2.reactions?.[0]?.actors).toHaveLength(2);

    // Owner toggles 👍 off -> count: 1, reactedByMe: false
    const r3 = await toggleReaction(id, thread.id, commentId, owner, {
      emoji: "👍",
    });
    expect(r3.status).toBe(200);
    const c3 = (await r3.json()) as ToggleReactionResult;
    expect(c3.reacted).toBe(false);
    expect(c3.reactions?.[0]).toMatchObject({
      emoji: "👍",
      count: 1,
      reactedByMe: false,
    });

    // Teammate toggles 👍 off -> reactions omitted again
    const r4 = await toggleReaction(id, thread.id, commentId, teammate, {
      emoji: "👍",
    });
    expect(r4.status).toBe(200);
    const c4 = (await r4.json()) as ToggleReactionResult;
    expect(c4.reacted).toBe(false);
    expect(c4).not.toHaveProperty("reactions");
  });

  it("broadcasts live comment WS event when reactions change", async () => {
    const id = await pub();
    const sent: string[] = [];
    await inDo(id, (i) => {
      const ctx = (
        i as unknown as { ctx: { getWebSockets: (t?: string) => unknown[] } }
      ).ctx;
      ctx.getWebSockets = (t?: string) =>
        t === "~ev" ? [{ send: (m: string) => void sent.push(m) }] : [];
    });

    const thread = await postComment(id, owner, "Live broadcast check");
    const commentId = (thread.comments[0] as Comment).id;
    sent.length = 0;

    const add = await toggleReaction(id, thread.id, commentId, owner, {
      emoji: "👀",
    });
    expect(add.status).toBe(200);

    const remove = await toggleReaction(id, thread.id, commentId, owner, {
      emoji: "👀",
    });
    expect(remove.status).toBe(200);

    expect(sent.map((m) => JSON.parse(m))).toEqual([
      { type: "comments", open: 1 },
      { type: "comments", open: 1 },
    ]);
  });

  it("supports MCP react_to_comment (idempotent add and remove)", async () => {
    const id = await pub();
    const thread = await postComment(id, owner, "Agent ack target");
    const commentId = (thread.comments[0] as Comment).id;

    const pat = await createPat(env, owner.userId, "Review Agent");
    const c = await connect(pat.token);
    try {
      // Idempotent add
      const first = await tool(c, "react_to_comment", {
        id,
        threadId: thread.id,
        commentId,
        emoji: "✅",
      });
      expect(first.isError).toBeFalsy();
      expect(textOf(first)).toContain("✅");

      const second = await tool(c, "react_to_comment", {
        id,
        threadId: thread.id,
        commentId,
        emoji: "✅",
      });
      expect(second.isError).toBeFalsy();

      // Count should remain 1 (idempotent!)
      const listed = await listComments(id, owner);
      expect(listed.threads[0]?.comments[0]?.reactions).toEqual([
        {
          emoji: "✅",
          count: 1,
          reactedByMe: false, // Agent actor is distinct from human owner
          actors: [expect.objectContaining({ name: "Review Agent" })],
        },
      ]);

      // Remove via remove: true
      const removed = await tool(c, "react_to_comment", {
        id,
        threadId: thread.id,
        commentId,
        emoji: "✅",
        remove: true,
      });
      expect(removed.isError).toBeFalsy();

      const afterRemove = await listComments(id, owner);
      expect(afterRemove.threads[0]?.comments[0]).not.toHaveProperty(
        "reactions",
      );
    } finally {
      await close(c);
    }
  });

  it("rejects invalid, XSS, bidi, or unlisted emojis with 400", async () => {
    const id = await pub();
    const thread = await postComment(id, owner, "Validation check");
    const commentId = (thread.comments[0] as Comment).id;

    for (const badEmoji of [
      "",
      "<script>alert(1)</script>",
      "🔥",
      "\u202e👍",
      "a".repeat(200),
      123,
    ]) {
      const res = await toggleReaction(id, thread.id, commentId, owner, {
        emoji: badEmoji,
      });
      expect(res.status).toBe(400);
    }

    // All allowlisted emojis succeed
    for (const emoji of COMMENT_REACTION_EMOJIS) {
      const res = await toggleReaction(id, thread.id, commentId, owner, {
        emoji,
      });
      expect(res.status).toBe(200);
    }
  });

  it("refuses anonymous, guest, read-only/unauthorized callers, and returns 404 for missing comments", async () => {
    const publicId = await pub({ visibility: "public" });
    const pubThread = await postComment(publicId, owner, "Public comment");
    const pubCommentId = (pubThread.comments[0] as Comment).id;

    // Anonymous caller on public artifact -> 401
    const anonRes = await toggleReaction(
      publicId,
      pubThread.id,
      pubCommentId,
      null,
      { emoji: "👍" },
    );
    expect(anonRes.status).toBe(401);

    // Guest-role user -> 403/404 (not allowed to react)
    const guestRes = await toggleReaction(
      publicId,
      pubThread.id,
      pubCommentId,
      guest,
      { emoji: "👍" },
    );
    expect([403, 404]).toContain(guestRes.status);

    // Private artifact: stranger -> 404
    const privateId = await pub({ visibility: "private" });
    const privThread = await postComment(privateId, owner, "Private comment");
    const privCommentId = (privThread.comments[0] as Comment).id;
    const strangerRes = await toggleReaction(
      privateId,
      privThread.id,
      privCommentId,
      stranger,
      { emoji: "👍" },
    );
    expect(strangerRes.status).toBe(404);

    // Non-existent thread/comment -> 404
    const missingComment = await toggleReaction(
      privateId,
      privThread.id,
      newId(),
      owner,
      { emoji: "👍" },
    );
    expect(missingComment.status).toBe(404);

    const missingThread = await toggleReaction(
      privateId,
      newId(),
      privCommentId,
      owner,
      { emoji: "👍" },
    );
    expect(missingThread.status).toBe(404);
  });

  it("classifies REST route and MCP tool as artifact write targets in memory-guard", () => {
    const artId = newId();
    expect(
      memoryTargets(
        "route",
        "POST /api/v1/artifacts/:id/comments/:threadId/:commentId/reactions",
        { params: { id: artId } },
      ),
    ).toEqual([artId]);
    expect(
      memoryTargets("tool", "react_to_comment", { input: { id: artId } }),
    ).toEqual([artId]);
  });
});
