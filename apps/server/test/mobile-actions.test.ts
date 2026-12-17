import { env } from "cloudflare:workers";
import { type CommentList, type CommentThread, newId, R } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { publish } from "../src/services/artifacts.js";
import { addThread } from "../src/services/comments.js";
import { writeInboxItems } from "../src/services/inbox-items.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const app = createApp();
const on = {
  ...env,
  FLAG_OVERRIDES: "mobile.native_actions=true,mobile.native_comments=true",
};
const off = { ...env, FLAG_OVERRIDES: "mobile.native_actions=false" };
let user: Awaited<ReturnType<typeof login>>;
let page: string;
const note = { anchor: { kind: "note" }, body: "Response was lost." };
const send = (
  path: string,
  body: unknown,
  id: string,
  auth = user.cookie,
  flags = on,
) =>
  api(
    app,
    path,
    auth,
    {
      method: "POST",
      body,
      headers: { "X-OA-Mobile-Request": id },
    },
    flags,
  );

beforeAll(async () => {
  user = await login(`reader-${newId()}@example.com`);
  const member = await getUser(env, user.userId);
  if (!member) throw new Error("Missing test user");
  page = (
    await publish(
      env,
      member,
      {
        title: "Offline",
        format: "html",
        content: "<p>Use this version</p>",
        comments: "signed-in",
      },
      null,
      undefined,
      "create",
    )
  ).id;
});

async function decision(action = false) {
  const thread = await addThread(
    env,
    { id: page, currentVersion: 1, format: "html" },
    { kind: "user", id: user.userId, typed: true },
    { userId: user.userId, short: null, moderator: true },
    {
      anchor: note.anchor,
      body: "Choose one",
      ask: {
        question: "Which layout?",
        options: [
          {
            id: "wide",
            label: "Wide",
            ...(action ? { action: "share" as const } : {}),
          },
          { id: "compact", label: "Compact" },
        ],
        to: [{ key: user.userId }],
      },
    },
    { moderator: true },
  );
  const first = thread.comments[0];
  if (!first) throw new Error("Missing ask");
  return R.commentAnswer(page, thread.id, first.id);
}

describe("#4650 iPhone replay", () => {
  it("fails closed outside interactive flagged sessions and preserves ordinary writes", async () => {
    const path = R.comments(page);
    const id = crypto.randomUUID();
    const pat = await createPat(env, user.userId, "mobile-test");
    expect((await send(path, note, id, user.cookie, off)).status).toBe(404);
    expect(
      (
        await send(path, note, id, user.cookie, {
          ...env,
          FLAG_OVERRIDES:
            "mobile.native_actions=true,mobile.native_comments=false",
        })
      ).status,
    ).toBe(404);
    expect((await send(path, note, id, pat.token)).status).toBe(404);
    expect((await send(path, note, "bad")).status).toBe(400);
    expect(
      (await api(app, path, user.cookie, { method: "POST", body: note }, off))
        .status,
    ).toBe(201);
    for (const [flags, enabled] of [
      [on, true],
      [off, false],
    ] as const) {
      expect(
        await (await api(app, R.me, user.cookie, {}, flags)).json(),
      ).toMatchObject({
        flags: { "mobile.native_actions": enabled },
      });
    }
  });

  it("deduplicates racing posts and replies, binding IDs to target and payload", async () => {
    const path = R.comments(page);
    const id = crypto.randomUUID();
    const probe = (flags = on) =>
      api(
        app,
        path,
        user.cookie,
        { headers: { "X-OA-Mobile-Request": id } },
        flags,
      );
    expect((await probe(off)).status).toBe(404);
    expect((await probe()).headers.get("X-OA-Mobile-Received")).toBe("0");
    const posts = await Promise.all([
      send(path, note, id),
      send(path, note, id),
    ]);
    const [thread, repeated] = await Promise.all(
      posts.map((r) => r.json<CommentThread>()),
    );
    expect(posts.map((r) => r.status)).toEqual([201, 201]);
    expect(thread?.id).toBeTruthy();
    expect(repeated).toEqual(thread);
    expect((await probe()).headers.get("X-OA-Mobile-Received")).toBe("1");
    expect(
      (await api(app, path, user.cookie)).headers.get("X-OA-Mobile-Received"),
    ).toBeNull();
    if (!thread) throw new Error("Missing thread");
    expect((await send(path, { ...note, body: "different" }, id)).status).toBe(
      409,
    );
    const replies = R.commentReplies(page, thread.id);
    const body = { body: "Ready for review" };
    expect((await send(replies, body, id)).status).toBe(409);
    const second = crypto.randomUUID();
    const first = await send(replies, body, second);
    expect(first.status).toBe(201);
    expect(await (await send(replies, body, second)).json()).toEqual(
      await first.json(),
    );
    const all = await (await api(app, path, user.cookie)).json<CommentList>();
    expect(all.threads.find((t) => t.id === thread.id)?.comments).toHaveLength(
      2,
    );
    await api(app, R.commentThread(page, thread.id), user.cookie, {
      method: "PATCH",
      body: { status: "resolved" },
    });
    expect((await send(replies, body, crypto.randomUUID())).status).toBe(409);
  });

  it("rechecks the target directly without relying on the paged list", async () => {
    const path = R.comments(page);
    const id = crypto.randomUUID();
    const thread = await (await send(path, note, id)).json<CommentThread>();
    await send(path, { ...note, body: "Newer thread" }, crypto.randomUUID());
    const url = `${path}?status=all&mobileThread=${thread.id}`;
    const auth = { headers: { "X-OA-Mobile-Request": crypto.randomUUID() } };
    expect((await api(app, url, user.cookie, auth, off)).status).toBe(404);
    expect((await api(app, url, user.cookie, {}, on)).status).toBe(404);
    const check = await api(app, url, user.cookie, auth, on);
    expect(check.headers.get("X-OA-Mobile-Received")).toBe("0");
    const list = await check.json<CommentList>();
    expect(list.threads.map((row) => row.id)).toEqual([thread.id]);
    const missing = `${path}?status=all&mobileThread=${newId()}`;
    expect((await api(app, missing, user.cookie, auth, on)).status).toBe(404);
    const accepted = await api(
      app,
      missing,
      user.cookie,
      { headers: { "X-OA-Mobile-Request": id } },
      on,
    );
    expect(accepted.headers.get("X-OA-Mobile-Received")).toBe("1");
    expect((await accepted.json<CommentList>()).threads).toEqual([]);
  });

  it("isolates receipts by account and leaves later replies unread on replay", async () => {
    const path = R.comments(page);
    const id = crypto.randomUUID();
    const thread = await (await send(path, note, id)).json<CommentThread>();
    const email = `peer-${newId()}@example.com`;
    const peer = await login(email);
    const check = () =>
      api(
        app,
        path,
        peer.cookie,
        {
          headers: { "X-OA-Mobile-Request": id },
        },
        on,
      );
    const denied = await check();
    expect(denied.status).toBe(404);
    expect(denied.headers.get("X-OA-Mobile-Received")).toBeNull();
    const member = await getUser(env, user.userId);
    if (!member) throw new Error("Missing test user");
    await putShare(env, member, page, { email, role: "editor" });
    expect((await check()).headers.get("X-OA-Mobile-Received")).toBe("0");
    const other = await (
      await send(path, note, id, peer.cookie)
    ).json<CommentThread>();
    expect(other.id).toBeTruthy();
    expect(other.id).not.toBe(thread.id);
    expect((await check()).headers.get("X-OA-Mobile-Received")).toBe("1");

    const url = R.commentReplies(page, thread.id);
    const request = crypto.randomUUID();
    const reply = () => send(url, { body: "Thanks!" }, request);
    expect((await reply()).status).toBe(201);
    const commentId = newId();
    await writeInboxItems(env, [
      {
        userId: user.userId,
        kind: "reply",
        key: `reply:${commentId}`,
        artifactId: page,
        threadId: thread.id,
        commentId,
        at: Date.now(),
        actor: { kind: "user", ref: peer.userId, name: "Peer" },
        excerpt: "Another reply",
      },
    ]);
    expect((await reply()).status).toBe(201);
    const row = await env.DB.prepare(
      "select read_at from inbox_items where user_id = ? and comment_id = ?",
    )
      .bind(user.userId, commentId)
      .first<{ read_at: number | null }>();
    expect(row?.read_at).toBeNull();
  });

  it("doesn't turn a later token pick into a person's answer on a delayed repeat", async () => {
    const path = await decision();
    const id = crypto.randomUUID();
    const pick = { optionId: "compact" };
    expect((await send(path, pick, id)).status).toBe(200);
    const pat = await createPat(env, user.userId, "another-client");
    const updated = await api(app, path, pat.token, {
      method: "POST",
      body: pick,
    });
    expect(updated.status).toBe(200);
    expect((await send(path, pick, id)).status).toBe(409);
  });

  it("retries its own answer once but never overwrites an answer or replays an action", async () => {
    const path = await decision();
    const first = crypto.randomUUID();
    const pick = { optionId: "compact" };
    expect((await send(path, pick, first, user.cookie, off)).status).toBe(404);
    expect((await send(path, pick, first)).status).toBe(200);
    expect((await send(path, pick, first)).status).toBe(200);
    expect((await send(path, { optionId: "wide" }, first)).status).toBe(409);
    expect(
      (await send(path, { optionId: "wide" }, crypto.randomUUID())).status,
    ).toBe(409);
    expect(
      (await send(await decision(true), pick, crypto.randomUUID())).status,
    ).toBe(409);
  });
});
