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
        t === "~ev:cmt" ? [{ send: (m: string) => void sent.push(m) }] : [];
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

  it("never leaks human emails on public artifacts, stores empty actor_name in DO, and reflects live D1 renames/erasure", async () => {
    const emailOnly = await mk("emailonly");
    // Ensure user has email-only name (no display_name, name = email)
    await env.DB.prepare(
      "update users set name = ?, display_name = null where id = ?",
    )
      .bind(emailOnly.email, emailOnly.userId)
      .run();

    const publicId = await pub({ visibility: "public" });
    const thread = await postComment(publicId, owner, "Public PII check");
    const commentId = (thread.comments[0] as Comment).id;

    const add = await toggleReaction(
      publicId,
      thread.id,
      commentId,
      emailOnly,
      { emoji: "👍" },
    );
    expect(add.status).toBe(200);

    // Verify DO SQLite stores actor_name = "" for human u: rows (never snapshots PII).
    const storedNames = await inDo(publicId, (i) => {
      const sql = (i as unknown as { sql: SqlStorage }).sql;
      return sql
        .exec<{ actor_key: string; actor_name: string }>(
          "select actor_key, actor_name from comment_reactions where comment_id = ?",
          commentId,
        )
        .toArray();
    });
    expect(storedNames).toEqual([
      { actor_key: `u:${emailOnly.userId}`, actor_name: "" },
    ]);

    // Anonymous viewer on public artifact MUST NOT see email or raw userId.
    const anonList = await listComments(publicId, null);
    const anonActor =
      anonList.threads[0]?.comments[0]?.reactions?.[0]?.actors?.[0];
    expect(anonActor).toBeDefined();
    expect(anonActor?.name).toBe("Member");
    expect(anonActor?.name).not.toContain("@");
    expect(anonActor?.name).not.toContain(emailOnly.email);
    expect(anonActor?.id).not.toContain(emailOnly.userId);
    expect(anonActor?.id).toMatch(/^u:[0-9a-f]{12}$/);

    // Signed-in teammate also sees "Member" (never email).
    const mateList = await listComments(publicId, teammate);
    const mateActor =
      mateList.threads[0]?.comments[0]?.reactions?.[0]?.actors?.[0];
    expect(mateActor?.name).toBe("Member");
    expect(mateActor?.id).toBe(emailOnly.userId);

    // Live rename in D1 immediately reflects in reaction actor name.
    await env.DB.prepare("update users set display_name = ? where id = ?")
      .bind("Renamed Alice", emailOnly.userId)
      .run();
    const renamedList = await listComments(publicId, null);
    expect(
      renamedList.threads[0]?.comments[0]?.reactions?.[0]?.actors?.[0]?.name,
    ).toBe("Renamed Alice");

    // GDPR erasure (empty name, null display_name, placeholder email) immediately erases name.
    await env.DB.prepare(
      "update users set email = ?, name = '', display_name = null, erased_at = ? where id = ?",
    )
      .bind(
        `erased-${emailOnly.userId}@erased.invalid`,
        Date.now(),
        emailOnly.userId,
      )
      .run();
    const erasedList = await listComments(publicId, teammate);
    expect(
      erasedList.threads[0]?.comments[0]?.reactions?.[0]?.actors?.[0]?.name,
    ).toBe("Member");
  });

  it("never leaks private PAT labels, raw actorKeys, or token IDs to teammates, guests, or anonymous viewers", async () => {
    await env.DB.prepare("update users set display_name = ? where id = ?")
      .bind("Owner Name", owner.userId)
      .run();
    const publicId = await pub({ visibility: "public" });
    const thread = await postComment(publicId, owner, "Agent privacy check");
    const commentId = (thread.comments[0] as Comment).id;

    // Long private PAT label (> 80 chars) to also verify bounded actorKey <= 64 chars.
    const secretLabel = `Secret Private PAT ${"x".repeat(90)}`;
    const pat = await createPat(env, owner.userId, secretLabel);
    const c = await connect(pat.token);
    try {
      const added = await tool(c, "react_to_comment", {
        id: publicId,
        threadId: thread.id,
        commentId,
        emoji: "🎉",
      });
      expect(added.isError).toBeFalsy();

      // Verify DO actor_key is bounded <= 64 chars and never embeds the raw PAT label or token id.
      const stored = await inDo(publicId, (i) => {
        const sql = (i as unknown as { sql: SqlStorage }).sql;
        return sql
          .exec<{ actor_key: string }>(
            "select actor_key from comment_reactions where comment_id = ?",
            commentId,
          )
          .toArray();
      });
      expect(stored).toHaveLength(1);
      const key = stored[0]?.actor_key ?? "";
      expect(key.length).toBeLessThanOrEqual(64);
      expect(key).not.toContain("Secret Private PAT");
      expect(key).not.toContain(pat.id);

      // Owner sees their own (truncated/cleaned) PAT label, with opaque agent:<hash> id.
      const ownerList = await listComments(publicId, owner);
      const ownerActor =
        ownerList.threads[0]?.comments[0]?.reactions?.[0]?.actors?.[0];
      expect(ownerActor?.name).toContain("Secret Private PAT");
      expect(ownerActor?.id).toMatch(/^agent:[0-9a-f]{12}$/);
      expect(ownerActor?.id).not.toContain(owner.userId);
      expect(ownerActor?.id).not.toContain(pat.id);
      expect(ownerActor?.id).not.toContain("Secret");

      // Another signed-in teammate sees "<owner>'s agent", NEVER the private PAT label or token/owner IDs.
      const mateList = await listComments(publicId, teammate);
      const mateActor =
        mateList.threads[0]?.comments[0]?.reactions?.[0]?.actors?.[0];
      expect(mateActor?.name).toBe("Owner Name's agent");
      expect(mateActor?.name).not.toContain("Secret");
      expect(mateActor?.id).toMatch(/^agent:[0-9a-f]{12}$/);
      expect(mateActor?.id).not.toContain(owner.userId);
      expect(mateActor?.id).not.toContain(pat.id);

      // Guest viewer sees "Agent", NEVER private PAT label or IDs.
      const guestList = await listComments(publicId, guest);
      const guestActor =
        guestList.threads[0]?.comments[0]?.reactions?.[0]?.actors?.[0];
      expect(guestActor?.name).toBe("Agent");
      expect(guestActor?.id).toMatch(/^agent:[0-9a-f]{12}$/);
      expect(guestActor?.id).not.toContain(owner.userId);
      expect(guestActor?.id).not.toContain(pat.id);

      // Anonymous viewer sees "Agent", NEVER private PAT label or IDs.
      const anonList = await listComments(publicId, null);
      const anonActor =
        anonList.threads[0]?.comments[0]?.reactions?.[0]?.actors?.[0];
      expect(anonActor?.name).toBe("Agent");
      expect(anonActor?.id).toMatch(/^agent:[0-9a-f]{12}$/);
      expect(anonActor?.id).not.toContain(owner.userId);
      expect(anonActor?.id).not.toContain(pat.id);

      // Removing via MCP still matches the bounded key cleanly.
      const removed = await tool(c, "react_to_comment", {
        id: publicId,
        threadId: thread.id,
        commentId,
        emoji: "🎉",
        remove: true,
      });
      expect(removed.isError).toBeFalsy();
      const after = await listComments(publicId, owner);
      expect(after.threads[0]?.comments[0]).not.toHaveProperty("reactions");
    } finally {
      await close(c);
    }
  });

  it("classifies REST route and MCP tool as thread writes in memory-guard (#4333)", () => {
    const artId = newId();
    // A reaction writes the page's comment thread, not its content: the
    // memory guard names nothing, so the owner's agents may react on memory.
    expect(
      memoryTargets(
        "route",
        "POST /api/v1/artifacts/:id/comments/:threadId/:commentId/reactions",
        { params: { id: artId } },
      ),
    ).toEqual([]);
    expect(
      memoryTargets("tool", "react_to_comment", { input: { id: artId } }),
    ).toEqual([]);
  });

  it("creates zero Inbox unread items when reacting to an answered Ask (#5264)", async () => {
    const id = await pub({ visibility: "private" });
    const pat = await createPat(env, owner.userId, "AskReactionAgent");
    const c = await connect(pat.token);
    try {
      const asked = await tool(c, "add_comment", {
        id,
        body: "Pick an option",
        ask: {
          question: "Ship now?",
          options: [
            { id: "yes", label: "Ship" },
            { id: "no", label: "Hold" },
          ],
          to: [{ key: "me" }],
        },
      });
      expect(asked.isError).toBeFalsy();
      const ids = asked.structuredContent as {
        threadId: string;
        commentId: string;
      };
      // Answer the Ask as the owner, then resolve the thread.
      const picked = await api(
        app,
        R.commentAnswer(id, ids.threadId, ids.commentId),
        owner.cookie,
        {
          method: "POST",
          body: { optionId: "yes" },
        },
      );
      expect(picked.status).toBe(200);
      // 1. Answered-but-open Ask: react and confirm reaction was stored with zero Inbox noise.
      const unreadBeforeOpen = await env.DB.prepare(
        "select count(*) as n from inbox_items where user_id = ? and read_at is null",
      )
        .bind(owner.userId)
        .first<{ n: number }>();

      const reactedOpen = await tool(c, "react_to_comment", {
        id,
        threadId: ids.threadId,
        commentId: ids.commentId,
        emoji: "👍",
      });
      expect(reactedOpen.isError).toBeFalsy();
      expect(
        (reactedOpen.structuredContent as { reacted?: boolean })?.reacted,
      ).toBe(true);

      const unreadAfterOpen = await env.DB.prepare(
        "select count(*) as n from inbox_items where user_id = ? and read_at is null",
      )
        .bind(owner.userId)
        .first<{ n: number }>();
      expect(unreadAfterOpen?.n ?? 0).toBe(unreadBeforeOpen?.n ?? 0);
      const totalAfterOpen = await env.DB.prepare(
        "select count(*) as n from inbox_items where user_id = ? and artifact_id = ?",
      )
        .bind(owner.userId, id)
        .first<{ n: number }>();
      expect(totalAfterOpen?.n ?? 0).toBe(0);

      // 2. Resolved Ask: react again and confirm reaction was stored with zero Inbox noise.
      const resolved = await tool(c, "resolve_comment", {
        id,
        threadId: ids.threadId,
        resolved: true,
      });
      expect(resolved.isError).toBeFalsy();

      const unreadBefore = await env.DB.prepare(
        "select count(*) as n from inbox_items where user_id = ? and read_at is null",
      )
        .bind(owner.userId)
        .first<{ n: number }>();

      const reacted = await tool(c, "react_to_comment", {
        id,
        threadId: ids.threadId,
        commentId: ids.commentId,
        emoji: "👀",
      });
      expect(reacted.isError).toBeFalsy();
      expect(
        (reacted.structuredContent as { reacted?: boolean })?.reacted,
      ).toBe(true);

      const unreadAfter = await env.DB.prepare(
        "select count(*) as n from inbox_items where user_id = ? and read_at is null",
      )
        .bind(owner.userId)
        .first<{ n: number }>();
      expect(unreadAfter?.n ?? 0).toBe(unreadBefore?.n ?? 0);
      const totalAfter = await env.DB.prepare(
        "select count(*) as n from inbox_items where user_id = ? and artifact_id = ?",
      )
        .bind(owner.userId, id)
        .first<{ n: number }>();
      expect(totalAfter?.n ?? 0).toBe(0);
    } finally {
      await close(c);
    }
  });
});
