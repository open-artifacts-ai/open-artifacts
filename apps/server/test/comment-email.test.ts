import { env } from "cloudflare:workers";
import {
  type CommentThread,
  type Member,
  newId,
  R,
  TEST_HOOKS,
  TestCommentEmailLatestResultSchema,
} from "@oa/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  COMMENT_UNSUB_PATH,
  signUnsubToken,
  verifyUnsubToken,
} from "../src/email/comment-email.js";
import {
  commentEmailDailyCap,
  MAX_COMMENT_EMAILS_PER_RECIPIENT_PER_DAY,
  MAX_EMAILS_PER_RECIPIENT_PER_DAY,
  sendEmail,
} from "../src/email/send.js";
import type { Env } from "../src/env.js";
import { runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import {
  COMMENT_EMAIL_WINDOW_MS,
  emailCommentRecipients,
} from "../src/services/comment-email.js";
import {
  addReply,
  addThread,
  type CommentWho,
} from "../src/services/comments.js";
import { getUser } from "../src/services/users.js";
import { sha256Hex } from "../src/util/crypto.js";
import { api, login } from "./helpers.js";

// #1467: comment emails. Who gets one, the throttle, the cap bucket, the
// opt-out and the unsubscribe token.

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();
const FROM = "noreply@mail.example.com";

type Sent = {
  to: string;
  subject: string;
  text: string;
  html: string;
  headers?: Record<string, string>;
};
function mailer(fail = false) {
  const sent: Sent[] = [];
  const e = {
    ...E,
    EMAIL_FROM: FROM,
    EMAIL: {
      async send(m: Sent) {
        if (fail) throw new Error("E_SEND_FAILED");
        sent.push(m);
        return { messageId: `m${sent.length}` };
      },
    } as unknown as SendEmail,
  } as Env;
  return { sent, e };
}

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(prefix: string): Promise<U> {
  const email = `${prefix}-${newId().slice(0, 6).toLowerCase()}-${tag}@x.com`;
  const l = await login(email, "member");
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}
const view = (u: U) => ({ userId: u.userId, short: null, moderator: true });
const person = (u: U): CommentWho => ({ kind: "user", id: u.userId });
const agentOf = (u: U): CommentWho => ({
  kind: "user",
  id: u.userId,
  agent: { name: "Claude Code", version: null },
});
const AFTER = { version: 1 };

async function setup() {
  const owner = await mk("owner");
  const editor = await mk("editor");
  const other = await mk("other");
  const a = await publish(
    E,
    owner.member,
    {
      title: "Doc",
      format: "html",
      content: "<p>The quick brown fox</p>",
    } as never,
    null,
    undefined,
    "create",
  );
  for (const u of [editor, other])
    await api(app, R.shares(a.id), owner.cookie, {
      method: "PUT",
      body: { email: u.email, role: "editor" },
    });
  return { owner, editor, other, id: a.id };
}

const art = (id: string) =>
  ({ id, format: "html", currentVersion: 1 }) as never;
async function thread(
  e: Env,
  id: string,
  who: CommentWho,
  u: U,
  body = "hello",
  after = AFTER,
) {
  return addThread(
    e,
    art(id),
    who,
    view(u),
    { anchor: { kind: "note" }, body },
    { after },
  );
}
const reply = (
  e: Env,
  id: string,
  threadId: string,
  who: CommentWho,
  u: U,
  body = "re",
  after = AFTER,
) => addReply(e, id, threadId, who, view(u), body, {}, { after });

beforeEach(async () => {
  await E.DB.prepare("delete from counters where key like 'email:%'").run();
});

describe("who is emailed", () => {
  it("a new thread emails the owner, not the author; the mail names the app and unsubscribes", async () => {
    const s = await setup();
    const m = mailer();
    await thread(m.e, s.id, person(s.editor), s.editor);
    expect(m.sent.map((x) => x.to)).toEqual([s.owner.email]);
    const mail = m.sent[0] as Sent;
    expect(mail.text).toContain(`/a/${s.id}`);
    expect(mail.text).toContain(COMMENT_UNSUB_PATH);
    expect(mail.headers?.["List-Unsubscribe-Post"]).toBe(
      "List-Unsubscribe=One-Click",
    );
    expect(mail.headers?.["List-Unsubscribe"]).toMatch(
      new RegExp(`^<https?://[^>]+${COMMENT_UNSUB_PATH}\\?t=`),
    );
  });

  it("the author is never emailed, nor the person whose agent wrote it", async () => {
    const s = await setup();
    const m = mailer();
    await thread(m.e, s.id, person(s.owner), s.owner);
    await thread(m.e, s.id, agentOf(s.owner), s.owner);
    expect(m.sent).toEqual([]);
  });

  it("a reply emails earlier commenters, not the author, not people who never commented", async () => {
    const s = await setup();
    const t = await thread(E, s.id, person(s.editor), s.editor);
    await reply(E, s.id, t.id, person(s.other), s.other);
    const m = mailer();
    await reply(m.e, s.id, t.id, person(s.owner), s.owner);
    expect(m.sent.map((x) => x.to).sort()).toEqual(
      [s.editor.email, s.other.email].sort(),
    );
  });

  it("an agent's earlier comment does not make its person a recipient; own agent's reply never mails its person", async () => {
    const s = await setup();
    const t = await thread(E, s.id, agentOf(s.editor), s.editor);
    const m = mailer();
    await reply(m.e, s.id, t.id, person(s.owner), s.owner);
    expect(m.sent).toEqual([]);
    await reply(E, s.id, t.id, person(s.other), s.other);
    await reply(m.e, s.id, t.id, agentOf(s.other), s.other);
    // Only the owner (a person who commented) hears it: not the agent's person, not the editor whose agent wrote the root.
    expect(m.sent.map((x) => x.to)).toEqual([s.owner.email]);
  });

  it("a guest who commented earlier has no address to email", async () => {
    const s = await setup();
    const t = await addThread(
      E,
      art(s.id),
      { kind: "guest", short: "g1", rate: "ip:1", name: "Guest" },
      { userId: null, short: "g1", moderator: false },
      { anchor: { kind: "note" }, body: "hi" },
      {},
    );
    const m = mailer();
    await reply(m.e, s.id, t.id, person(s.owner), s.owner);
    expect(m.sent).toEqual([]);
    // A guest's own thread still tells the owner.
    await addThread(
      m.e,
      art(s.id),
      { kind: "guest", short: "g1", rate: "ip:1", name: "Guest" },
      { userId: null, short: "g1", moderator: false },
      { anchor: { kind: "note" }, body: "again" },
      { after: AFTER },
    );
    expect(m.sent.map((x) => x.to)).toEqual([s.owner.email]);
  });

  it("someone who lost access is not emailed", async () => {
    const s = await setup();
    const t = await thread(E, s.id, person(s.editor), s.editor);
    await E.DB.prepare("delete from shares where artifact_id = ?")
      .bind(s.id)
      .run();
    const m = mailer();
    await reply(m.e, s.id, t.id, person(s.owner), s.owner);
    expect(m.sent).toEqual([]);
  });

  it("someone who turned comment emails off is not emailed; Me shows the flag", async () => {
    const s = await setup();
    const r = await api(app, R.me, s.owner.cookie, {
      method: "PATCH",
      body: { commentEmail: false },
    });
    expect(((await r.json()) as { commentEmail: boolean }).commentEmail).toBe(
      false,
    );
    const m = mailer();
    await thread(m.e, s.id, person(s.editor), s.editor);
    expect(m.sent).toEqual([]);
    const me = (await (await api(app, R.me, s.editor.cookie)).json()) as {
      commentEmail: boolean;
    };
    expect(me.commentEmail).toBe(true);
  });

  it("no mailer configured: the comment is written and nothing is sent", async () => {
    const s = await setup();
    const t = await thread(E, s.id, person(s.editor), s.editor);
    expect(t.id).toBeTruthy();
  });
});

describe("person @mentions (#3564)", () => {
  it("emails a mentioned Commenter with the mention reason and populates Inbox + bell; never emails or notifies a private-page Viewer (#4201)", async () => {
    const s = await setup();
    const viewer = await mk("viewer");
    const commenter = await mk("commenter");
    await api(app, R.shares(s.id), s.owner.cookie, {
      method: "PUT",
      body: { email: viewer.email, role: "viewer" },
    });
    await api(app, R.shares(s.id), s.owner.cookie, {
      method: "PUT",
      body: { email: commenter.email, role: "commenter" },
    });
    // Clear the share updates so we check only the mentions.
    await E.DB.prepare("delete from inbox_items where artifact_id = ?")
      .bind(s.id)
      .run();
    const m = mailer();
    const res = await api(
      app,
      R.comments(s.id),
      s.owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Hey commenter and viewer, please check this",
          people: [commenter.userId, viewer.userId],
        },
      },
      m.e,
    );
    expect(res.status).toBe(201);
    // Email sent ONLY to the Commenter, never to the private-page Viewer (#4201).
    expect(m.sent.map((x) => x.to)).toEqual([commenter.email]);
    const mail = m.sent[0] as Sent;
    expect(mail.subject).toMatch(/mentioned you on Doc$/);
    expect(mail.text).toContain("mentioned you on Doc:");
    expect(mail.text).toContain(
      "You're getting this because you were mentioned.",
    );
    // Viewer receives zero mention inbox items or needsYou count.
    const viewerMe = (await (await api(app, R.me, viewer.cookie)).json()) as {
      inbox?: { needsYou: number };
    };
    expect(viewerMe.inbox?.needsYou).toBe(0);
    // Commenter Inbox (Needs you) and bell badge (/api/v1/me) both reflect the mention before opening.
    const me = (await (await api(app, R.me, commenter.cookie)).json()) as {
      inbox?: { needsYou: number };
    };
    expect(me.inbox?.needsYou).toBe(1);
    const inbox = (await (
      await api(app, R.meInbox, commenter.cookie)
    ).json()) as {
      needsYou: { kind: string; artifact: { id: string } | null }[];
      counts: { needsYou: number };
    };
    expect(inbox.counts.needsYou).toBe(1);
    expect(
      inbox.needsYou.filter(
        (i) => i.kind === "mention" && i.artifact?.id === s.id,
      ),
    ).toHaveLength(1);
  });

  it.each(["open", "resolved", "deleted"] as const)(
    "a later Commenter share delivers only an open mention once (%s, #3567)",
    async (status) => {
      const s = await setup();
      const viewer = await mk("deferred");
      const m = mailer();
      const posted = await api(
        app,
        R.comments(s.id),
        s.owner.cookie,
        {
          method: "POST",
          body: {
            anchor: { kind: "note" },
            body: "Review this paragraph",
            people: [viewer.userId],
          },
        },
        m.e,
      );
      expect(posted.status).toBe(201);
      const thread = (await posted.json()) as CommentThread;
      const comment = thread.comments[0];
      if (!comment) throw new Error("Missing mention");
      const items = () =>
        E.DB.prepare(
          "select level, actor, created_at from inbox_items where user_id = ? and key = ?",
        )
          .bind(viewer.userId, `person:${comment.id}`)
          .all<{ level: string; actor: string; created_at: number }>();
      expect((await items()).results).toEqual([]);
      expect(m.sent).toEqual([]);
      if (status === "resolved") {
        expect(
          (
            await api(app, R.commentThread(s.id, thread.id), s.owner.cookie, {
              method: "PATCH",
              body: { status: "resolved" },
            })
          ).status,
        ).toBe(200);
      } else if (status === "deleted") {
        expect(
          (
            await api(
              app,
              R.comment(s.id, thread.id, comment.id),
              s.owner.cookie,
              { method: "DELETE" },
            )
          ).ok,
        ).toBe(true);
      }
      const share = () =>
        api(
          app,
          R.shares(s.id),
          s.owner.cookie,
          { method: "PUT", body: { email: viewer.email, role: "commenter" } },
          m.e,
        );
      expect((await share()).ok).toBe(true);
      // A repeat share after the throttle expires must still send no second email.
      const clock = vi
        .spyOn(Date, "now")
        .mockReturnValue(Date.now() + COMMENT_EMAIL_WINDOW_MS + 1);
      try {
        expect((await share()).ok).toBe(true);
      } finally {
        clock.mockRestore();
      }
      const rows = (await items()).results;
      expect(rows).toHaveLength(status === "open" ? 1 : 0);
      if (status === "open") {
        expect(rows[0]?.level).toBe("needs_you");
        expect(rows[0]?.created_at).toBe(Date.parse(comment.createdAt));
        expect(JSON.parse(rows[0]?.actor ?? "{}").ref).toBe(s.owner.userId);
      }
      expect(
        m.sent.filter(
          (mail) =>
            mail.to === viewer.email && mail.subject.includes("mentioned you"),
        ),
      ).toHaveLength(status === "open" ? 1 : 0);
    },
  );

  it("enforces precedence: ask > mention > reply > thread", async () => {
    const s = await setup();
    const viewer = await mk("prec-viewer");
    await api(app, R.shares(s.id), s.owner.cookie, {
      method: "PUT",
      body: { email: viewer.email, role: "commenter" },
    });
    // Start a thread by editor so editor & other are in the thread for a reply check.
    const t = await thread(E, s.id, person(s.editor), s.editor);
    await reply(E, s.id, t.id, person(s.other), s.other);
    const root = (await runtimeStub(E, s.id).commentsGet(t.id))
      .comments[0] as never as Record<string, unknown>;

    // On a new thread:
    // - other is both asked and mentioned -> ask wins
    // - owner is both mentioned and page owner -> mention wins over thread
    // - viewer is mentioned only -> mention
    const m1 = mailer();
    const n1 = await emailCommentRecipients(m1.e, {
      artifactId: s.id,
      threadId: t.id,
      comment: {
        ...root,
        author: { kind: "user", ref: s.editor.userId },
        ask: { to: [{ kind: "user", key: s.other.userId }] },
        people: [s.other.userId, s.owner.userId, viewer.userId],
      } as never,
      reply: false,
    });
    expect(n1).toBe(3);
    const toOther = m1.sent.find((x) => x.to === s.other.email) as Sent;
    const toOwner = m1.sent.find((x) => x.to === s.owner.email) as Sent;
    const toViewer = m1.sent.find((x) => x.to === viewer.email) as Sent;
    expect(toOther.subject).toMatch(/asked you a question on Doc$/);
    expect(toOwner.subject).toMatch(/mentioned you on Doc$/);
    expect(toViewer.subject).toMatch(/mentioned you on Doc$/);

    // On a reply in a fresh thread (avoids 15-min throttle):
    // - editor is in the thread AND mentioned -> mention wins over reply
    // - other is in the thread only -> reply
    const t2 = await thread(E, s.id, person(s.editor), s.editor);
    await reply(E, s.id, t2.id, person(s.other), s.other);
    const root2 = (await runtimeStub(E, s.id).commentsGet(t2.id))
      .comments[0] as never as Record<string, unknown>;
    const m2 = mailer();
    const n2 = await emailCommentRecipients(m2.e, {
      artifactId: s.id,
      threadId: t2.id,
      comment: {
        ...root2,
        author: { kind: "user", ref: s.owner.userId },
        people: [s.editor.userId],
      } as never,
      reply: true,
    });
    expect(n2).toBe(2);
    const repEditor = m2.sent.find((x) => x.to === s.editor.email) as Sent;
    const repOther = m2.sent.find((x) => x.to === s.other.email) as Sent;
    expect(repEditor.subject).toMatch(/mentioned you on Doc$/);
    expect(repOther.subject).toMatch(/replied on Doc$/);
  });

  it("skips self-mention, guest author mentions, non-readers, unsubscribed recipients, and agent-only mentions", async () => {
    const s = await setup();
    const outsider = await mk("outsider");
    const unsub = await mk("unsub-mention");
    await api(app, R.shares(s.id), s.owner.cookie, {
      method: "PUT",
      body: { email: unsub.email, role: "viewer" },
    });
    await api(app, R.me, unsub.cookie, {
      method: "PATCH",
      body: { commentEmail: false },
    });
    const t = await thread(E, s.id, person(s.owner), s.owner);
    const root = (await runtimeStub(E, s.id).commentsGet(t.id))
      .comments[0] as never as Record<string, unknown>;

    // Self-mention, non-reader, unsubscribed -> 0 emails.
    const m1 = mailer();
    expect(
      await emailCommentRecipients(m1.e, {
        artifactId: s.id,
        threadId: t.id,
        comment: {
          ...root,
          author: { kind: "user", ref: s.owner.userId },
          people: [s.owner.userId, outsider.userId, unsub.userId],
        } as never,
        reply: false,
      }),
    ).toBe(0);
    expect(m1.sent).toEqual([]);

    // Guest author carrying c.people -> owner still gets thread notice, not mention; other gets nothing.
    const m2 = mailer();
    expect(
      await emailCommentRecipients(m2.e, {
        artifactId: s.id,
        threadId: t.id,
        comment: {
          ...root,
          author: { kind: "guest", ref: "g1", name: "Guest" },
          people: [s.other.userId, s.owner.userId],
        } as never,
        reply: false,
      }),
    ).toBe(1);
    expect(m2.sent.map((x) => x.to)).toEqual([s.owner.email]);
    expect(m2.sent[0]?.subject).toMatch(/commented on Doc$/);

    // Agent-only mention (c.mentions without c.people) -> 0 emails on a reply with no human thread participants.
    const t2 = await thread(E, s.id, agentOf(s.editor), s.editor);
    const root2 = (await runtimeStub(E, s.id).commentsGet(t2.id))
      .comments[0] as never as Record<string, unknown>;
    const m3 = mailer();
    expect(
      await emailCommentRecipients(m3.e, {
        artifactId: s.id,
        threadId: t2.id,
        comment: {
          ...root2,
          author: { kind: "user", ref: s.owner.userId },
          mentions: [
            { key: "k", name: "n", state: "delivered", owner: s.other.userId },
          ],
        } as never,
        reply: true,
      }),
    ).toBe(0);
    expect(m3.sent).toEqual([]);
  });

  it("records the last comment email for /__test/comment-email/latest when test hooks are on (TEST_DOMAIN only)", async () => {
    const s = await setup();
    const td = "p5.test";
    const key = "k".repeat(32);
    const passRl = {
      limit: async () => ({ success: true }),
    } as unknown as RateLimit;
    const viewerEmail = `viewer-hook-${newId().slice(0, 6).toLowerCase()}@${td}`;
    const vLogin = await login(viewerEmail, "member");
    await api(app, R.shares(s.id), s.owner.cookie, {
      method: "PUT",
      body: { email: viewerEmail, role: "commenter" },
    });
    const m = mailer();
    const hookEnv = {
      ...m.e,
      TEST_HOOKS: "1",
      TEST_HOOK_KEY: key,
      TEST_DOMAIN: td,
      RL_ANON: passRl,
      RL_HOOKS: passRl,
    } as Env;
    const callHook = (
      e: Env,
      body: unknown,
      auth: string | null = `Bearer ${key}`,
    ) =>
      app.fetch(
        new Request(`http://app.localhost${TEST_HOOKS.commentEmailLatest}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(auth ? { authorization: auth } : {}),
          },
          body: JSON.stringify(body),
        }),
        e as never,
        { waitUntil() {}, passThroughOnException() {} } as never,
      );

    // Hooks off -> 404; bad key -> 404; outside TEST_DOMAIN -> 404; before send -> 404 no_email.
    expect((await callHook(m.e, { email: viewerEmail })).status).toBe(404);
    expect(
      (
        await callHook(
          hookEnv,
          { email: viewerEmail },
          `Bearer ${"x".repeat(32)}`,
        )
      ).status,
    ).toBe(404);
    expect((await callHook(hookEnv, { email: s.owner.email })).status).toBe(
      404,
    );
    const before = await callHook(hookEnv, { email: viewerEmail });
    expect(before.status).toBe(404);
    expect(
      ((await before.json()) as { error?: { details?: { reason?: string } } })
        .error?.details?.reason,
    ).toBe("no_email");

    // Mention the TEST_DOMAIN Viewer -> email sent and recorded for /__test/comment-email/latest.
    const res = await api(
      app,
      R.comments(s.id),
      s.owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Please review this",
          people: [vLogin.userId],
        },
      },
      hookEnv,
    );
    expect(res.status).toBe(201);
    const threadObj = (await res.json()) as { id: string };
    const after = await callHook(hookEnv, { email: viewerEmail });
    expect(after.status).toBe(200);
    const parsed = TestCommentEmailLatestResultSchema.parse(await after.json());
    expect(parsed).toMatchObject({
      email: viewerEmail,
      reason: "mention",
      artifactId: s.id,
      threadId: threadObj.id,
    });
  });
});

describe("the write survives a failing mailer", () => {
  it("the comment is stored and the throttle slot is given back", async () => {
    const s = await setup();
    const bad = mailer(true);
    const t = await thread(bad.e, s.id, person(s.editor), s.editor);
    expect(t.comments).toHaveLength(1);
    const root = t.comments[0];
    if (!root) throw new Error("no root");
    const good = mailer();
    const n = await emailCommentRecipients(good.e, {
      artifactId: s.id,
      threadId: t.id,
      comment: {
        ...root,
        author: { kind: "user", ref: s.editor.userId },
      } as never,
      reply: false,
    });
    expect(n).toBe(1);
  });
});

describe("the throttle", () => {
  it("one email per (thread, person) per 15 minutes", async () => {
    const s = await setup();
    const t = await thread(E, s.id, person(s.editor), s.editor);
    const root = (await runtimeStub(E, s.id).commentsGet(t.id))
      .comments[0] as never;
    const m = mailer();
    const job = (now: number) => ({
      artifactId: s.id,
      threadId: t.id,
      comment: root,
      reply: false,
      now,
    });
    const t0 = Date.now();
    expect(await emailCommentRecipients(m.e, job(t0))).toBe(1);
    expect(await emailCommentRecipients(m.e, job(t0 + 60_000))).toBe(0);
    expect(
      await emailCommentRecipients(m.e, job(t0 + COMMENT_EMAIL_WINDOW_MS - 1)),
    ).toBe(0);
    expect(
      await emailCommentRecipients(m.e, job(t0 + COMMENT_EMAIL_WINDOW_MS + 1)),
    ).toBe(1);
    expect(m.sent).toHaveLength(2);
    // Another thread is its own throttle.
    const t2 = await thread(E, s.id, person(s.editor), s.editor);
    expect(
      await emailCommentRecipients(m.e, {
        artifactId: s.id,
        threadId: t2.id,
        comment: (await runtimeStub(E, s.id).commentsGet(t2.id))
          .comments[0] as never,
        reply: false,
        now: t0 + 1000,
      }),
    ).toBe(1);
  });
});

describe("the cap bucket", () => {
  const to = `cap-${tag}@x.com`;
  it("comment notices have their own daily limit; invites and codes keep theirs", async () => {
    const m = mailer();
    const render = () => ({ subject: "s", text: "t", html: "<p>t</p>" });
    const comment = () =>
      sendEmail(m.e, null, to, render, { kind: "comment", instance: "x" });
    for (let i = 0; i < MAX_COMMENT_EMAILS_PER_RECIPIENT_PER_DAY; i++)
      expect(await comment()).toBe(true);
    expect(await comment()).toBe(false);
    // The invite/share bucket for the same address is untouched.
    for (let i = 0; i < MAX_EMAILS_PER_RECIPIENT_PER_DAY; i++)
      expect(
        await sendEmail(m.e, `u${i}`, to, render, {
          kind: "invite",
          instance: "x",
        }),
      ).toBe(true);
    // Comment mail never touched sign-in-code counters.
    const codes = await E.DB.prepare(
      "select count(*) as n from counters where key like 'code:%' and key like ?",
    )
      .bind(`%${tag}%`)
      .first<{ n: number }>();
    expect(codes?.n).toBe(0);
  });
});

describe("the unsubscribe token", () => {
  it("verifies, and a tampered, foreign, re-versioned or malformed token does not", async () => {
    const a = await signUnsubToken(E, "user_a");
    const b = await signUnsubToken(E, "user_b");
    expect(await verifyUnsubToken(E, a)).toBe("user_a");
    const [v, , sigA] = a.split(".") as [string, string, string];
    expect(await verifyUnsubToken(E, `${v}.user_b.${sigA}`)).toBeNull();
    expect(
      await verifyUnsubToken(
        E,
        `${a.slice(0, -1)}${a.endsWith("A") ? "B" : "A"}`,
      ),
    ).toBeNull();
    expect(await verifyUnsubToken(E, a.replace(/^v1/, "v2"))).toBeNull();
    expect(await verifyUnsubToken(E, `${b}.x`)).toBeNull();
    expect(await verifyUnsubToken(E, "")).toBeNull();
  });

  const hit = (method: string, path: string, body?: string) =>
    app.fetch(
      new Request(`http://app.localhost${path}`, {
        method,
        headers: body
          ? { "content-type": "application/x-www-form-urlencoded" }
          : {},
        body,
      }),
      E as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
  const flag = async (id: string) =>
    (
      await E.DB.prepare("select comment_email as v from users where id = ?")
        .bind(id)
        .first<{ v: number }>()
    )?.v;

  it("GET changes nothing and shows a button; POST turns it off, again and again", async () => {
    const u = await mk("unsub");
    const w = await mk("unsub2");
    const v = await mk("bystander");
    const t = encodeURIComponent(await signUnsubToken(E, u.userId));
    const g = await hit("GET", `${COMMENT_UNSUB_PATH}?t=${t}`);
    expect(g.status).toBe(200);
    const csp = g.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    const gt = await g.text();
    expect(gt).toContain("Turn off comment emails");
    expect(gt).toContain("Stop comment emails from ");
    expect(gt).toContain("<button");
    expect(await flag(u.userId)).toBe(1);
    const p0 = await hit("POST", COMMENT_UNSUB_PATH, `t=${t}`);
    expect(p0.status).toBe(200);
    expect(await p0.text()).toContain("Comment emails are off.");
    expect(await flag(u.userId)).toBe(0);
    // One-click: the token rides the URL, the body is the RFC 8058 line.
    const tw = encodeURIComponent(await signUnsubToken(E, w.userId));
    const p1 = await hit(
      "POST",
      `${COMMENT_UNSUB_PATH}?t=${tw}`,
      "List-Unsubscribe=One-Click",
    );
    expect(p1.status).toBe(200);
    expect(await flag(w.userId)).toBe(0);
    expect((await hit("POST", COMMENT_UNSUB_PATH, `t=${t}`)).status).toBe(200);
    expect(await flag(u.userId)).toBe(0);
    expect(await flag(v.userId)).toBe(1);
  });

  it("a bad token changes nothing", async () => {
    const u = await mk("bad");
    const t = await signUnsubToken(E, u.userId);
    expect((await hit("GET", `${COMMENT_UNSUB_PATH}?t=${t}x`)).status).toBe(
      400,
    );
    expect(
      (await hit("POST", `${COMMENT_UNSUB_PATH}?t=${t}x`, "")).status,
    ).toBe(400);
    expect(await flag(u.userId)).toBe(1);
  });
});

describe("Product's spec: reasons, copy, off pages, left-out count", () => {
  const stored = async (s: Awaited<ReturnType<typeof setup>>, id: string) =>
    (await runtimeStub(E, s.id).commentsGet(id)).comments[0] as never as {
      author: unknown;
      body: string;
    };

  it("ask beats mention beats reply; one email per person per comment, verbatim copy", async () => {
    const s = await setup();
    const t = await thread(
      E,
      s.id,
      person(s.editor),
      s.editor,
      "see https://evil.example/x and www.evil.example",
    );
    const root = (await runtimeStub(E, s.id).commentsGet(t.id))
      .comments[0] as never as Record<string, unknown>;
    const m = mailer();
    const n = await emailCommentRecipients(m.e, {
      artifactId: s.id,
      threadId: t.id,
      comment: {
        ...root,
        author: { kind: "user", ref: s.editor.userId },
        ask: { to: [{ kind: "user", key: s.other.userId }] },
        // A mention names an agent: nobody is emailed for it.
        mentions: [
          { key: "k", name: "n", state: "delivered", owner: s.other.userId },
          { key: "k2", name: "n2", state: "delivered", owner: s.owner.userId },
        ],
      } as never,
      reply: false,
    });
    // The ask tells its person; the owner (new thread) has the thread reason.
    expect(n).toBe(2);
    const toOther = m.sent.find((x) => x.to === s.other.email) as Sent;
    const toOwner = m.sent.find((x) => x.to === s.owner.email) as Sent;
    expect(toOther.subject).toMatch(/asked you a question on Doc$/);
    expect(toOther.text).toContain("Pick an answer on the artifact:");
    expect(toOther.text).toContain(
      "You're getting this because the question is for you.",
    );
    expect(toOwner.subject).toMatch(/commented on Doc$/);
    expect(toOwner.text).toContain(
      "You're getting this because you own this artifact.",
    );
    expect(toOther.text).toContain(
      "New replies in this thread for the next 15 minutes stay on the artifact, with no email.",
    );
    expect(toOther.text).toContain("Change this in Settings: ");
    // The comment's links are not clickable; ours are.
    expect(toOther.text).toContain("https[:]//evil[.]example/x");
    expect(toOther.text).toContain("www[.]evil[.]example");
    expect(toOther.html).not.toContain("https://evil");
    void stored;
  });

  it("the person whose agent wrote it is emailed only when asked (an agent's mention emails no one)", async () => {
    const s = await setup();
    const t = await thread(E, s.id, agentOf(s.editor), s.editor);
    const root = (await runtimeStub(E, s.id).commentsGet(t.id))
      .comments[0] as never as Record<string, unknown>;
    const job = (extra: object) => ({
      artifactId: s.id,
      threadId: t.id,
      comment: { ...root, ...extra } as never,
      reply: true,
    });
    const m = mailer();
    expect(await emailCommentRecipients(m.e, job({}))).toBe(0);
    expect(
      await emailCommentRecipients(
        m.e,
        job({
          mentions: [
            { key: "k", name: "n", state: "delivered", owner: s.editor.userId },
          ],
        }),
      ),
    ).toBe(0);
    expect(
      await emailCommentRecipients(
        m.e,
        job({ ask: { to: [{ kind: "user", key: s.editor.userId }] } }),
      ),
    ).toBe(1);
    const mail = m.sent[0] as Sent;
    expect(mail.subject).toContain("Claude Code (");
    expect(mail.subject).toContain("'s agent) asked you a question on Doc");
  });

  it("nothing is sent on a page with comments turned off; the title is cut to 60", async () => {
    const s = await setup();
    await E.DB.prepare("update artifacts set title = ? where id = ?")
      .bind("T".repeat(100), s.id)
      .run();
    const m = mailer();
    await thread(m.e, s.id, person(s.editor), s.editor);
    expect((m.sent[0] as Sent).subject).toContain(`${"T".repeat(59)}…`);
    await E.DB.prepare("update artifacts set comments = 0 where id = ?")
      .bind(s.id)
      .run();
    const m2 = mailer();
    await thread(m2.e, s.id, person(s.editor), s.editor);
    expect(m2.sent).toEqual([]);
  });

  it("excerpt is 300 characters", async () => {
    const s = await setup();
    const m = mailer();
    await thread(m.e, s.id, person(s.editor), s.editor, "x".repeat(500));
    const q = (m.sent[0] as Sent).text.match(/"(x+…?)"/)?.[1] ?? "";
    expect(Array.from(q)).toHaveLength(300);
  });

  it("comments the daily cap left out are counted and named in the next email", async () => {
    const s = await setup();
    const day = new Date().toISOString().slice(0, 10);
    const key = `email:c:to:${await sha256Hex(s.owner.email.toLowerCase())}`;
    await E.DB.prepare(
      "insert into counters (key, n, day) values (?, ?, ?) on conflict (key) do update set n = excluded.n, day = excluded.day",
    )
      .bind(key, MAX_COMMENT_EMAILS_PER_RECIPIENT_PER_DAY, day)
      .run();
    const m = mailer();
    await thread(m.e, s.id, person(s.editor), s.editor);
    await thread(m.e, s.id, person(s.editor), s.editor);
    expect(m.sent).toEqual([]);
    await E.DB.prepare("delete from counters where key = ?").bind(key).run();
    await thread(m.e, s.id, person(s.editor), s.editor);
    expect((m.sent[0] as Sent).text).toContain(
      "2 more comments weren't emailed. They're all on the artifact.",
    );
    await thread(m.e, s.id, person(s.editor), s.editor);
    expect((m.sent[1] as Sent).text).not.toContain("more comment");
  });

  it("one left-out comment reads in the singular", async () => {
    const s = await setup();
    const day = new Date().toISOString().slice(0, 10);
    const key = `email:c:to:${await sha256Hex(s.owner.email.toLowerCase())}`;
    await E.DB.prepare(
      "insert into counters (key, n, day) values (?, ?, ?) on conflict (key) do update set n = excluded.n, day = excluded.day",
    )
      .bind(key, MAX_COMMENT_EMAILS_PER_RECIPIENT_PER_DAY, day)
      .run();
    const m = mailer();
    await thread(m.e, s.id, person(s.editor), s.editor);
    await E.DB.prepare("delete from counters where key = ?").bind(key).run();
    await thread(m.e, s.id, person(s.editor), s.editor);
    expect((m.sent[0] as Sent).text).toContain(
      "1 more comment wasn't emailed. It's on the artifact.",
    );
  });

  it("bare domains and addresses are broken in text and HTML; ordinary text is not", async () => {
    const s = await setup();
    const m = mailer();
    await thread(
      m.e,
      s.id,
      person(s.editor),
      s.editor,
      "go to paypal.com.evil.io/login or mail a@b.co, e.g. 1.5 times",
    );
    const mail = m.sent[0] as Sent;
    for (const part of [mail.text, mail.html]) {
      expect(part).toContain("paypal[.]com[.]evil[.]io/login");
      expect(part).toContain("a[at]b[.]co");
      expect(part).toContain("e.g. 1.5 times");
      expect(part).not.toContain("paypal.com");
      expect(part).not.toContain("a@b.co");
    }
  });

  it("lookalike dots and @, underscored labels; a leading @name stays", async () => {
    const s = await setup();
    const m = mailer();
    await thread(
      m.e,
      s.id,
      person(s.editor),
      s.editor,
      "@OA Product see evil\u3002com and evil\uFF0Eio and evil\uFF61org, my_site.example/x, a\uFF20b.co",
    );
    const mail = m.sent[0] as Sent;
    for (const part of [mail.text, mail.html]) {
      expect(part).toContain("@OA Product");
      expect(part).toContain("evil[.]com");
      expect(part).toContain("evil[.]io");
      expect(part).toContain("evil[.]org");
      expect(part).toContain("my_site[.]example/x");
      expect(part).toContain("a[at]b[.]co");
    }
  });

  it("a guest-role account is never emailed", async () => {
    const s = await setup();
    const g = await login(
      `guest-${tag}-${newId().slice(0, 4).toLowerCase()}@x.com`,
      "guest",
    );
    await api(app, R.shares(s.id), s.owner.cookie, {
      method: "PUT",
      body: { email: (await getUser(E, g.userId))?.email, role: "editor" },
    });
    const gm = (await getUser(E, g.userId)) as Member;
    const t = await thread(E, s.id, person(s.editor), s.editor);
    await reply(
      E,
      s.id,
      t.id,
      { kind: "user", id: g.userId },
      {
        ...g,
        member: gm,
        email: gm.email,
      },
    );
    const m = mailer();
    await reply(m.e, s.id, t.id, person(s.owner), s.owner);
    expect(m.sent.map((x) => x.to)).toEqual([s.editor.email]);
  });

  for (const col of ["restricted_manual", "restricted_sync"])
    it(`a restricted member (${col}) is never emailed, even with a share`, async () => {
      const s = await setup();
      const t = await thread(E, s.id, person(s.editor), s.editor);
      await E.DB.prepare(`update users set ${col} = 1 where id = ?`)
        .bind(s.editor.userId)
        .run();
      const m = mailer();
      await reply(m.e, s.id, t.id, person(s.owner), s.owner);
      expect(m.sent).toEqual([]);
    });

  it("a guest author shows as '{name} (guest)'", async () => {
    const s = await setup();
    const m = mailer();
    await addThread(
      m.e,
      art(s.id),
      { kind: "guest", short: "g1", rate: "ip:1", name: "Pat" },
      { userId: null, short: "g1", moderator: false },
      { anchor: { kind: "note" }, body: "hi" },
      { after: AFTER },
    );
    const mail = m.sent[0] as Sent;
    expect(mail.subject).toBe("Pat (guest) commented on Doc");
    expect(mail.text).toContain("Pat (guest) commented on Doc:");
  });

  it("the left-out count is put back when the send fails", async () => {
    const s = await setup();
    await E.DB.prepare(
      "insert into counters (key, n, day) values (?, 3, '2026-01-01') on conflict (key) do update set n = 3",
    )
      .bind(`cleft:${s.owner.userId}`)
      .run();
    const bad = mailer(true);
    await thread(bad.e, s.id, person(s.editor), s.editor);
    const row = await E.DB.prepare("select n from counters where key = ?")
      .bind(`cleft:${s.owner.userId}`)
      .first<{ n: number }>();
    expect(row?.n).toBe(3);
    const ok = mailer();
    await thread(ok.e, s.id, person(s.editor), s.editor);
    expect((ok.sent[0] as Sent).text).toContain(
      "3 more comments weren't emailed.",
    );
  });
});

describe("comment emails have their own instance-wide bucket", () => {
  it("its cap defaults to EMAIL_DAILY_CAP, unless COMMENT_EMAIL_DAILY_CAP is set", () => {
    expect(commentEmailDailyCap({ EMAIL_DAILY_CAP: "7" })).toBe(7);
    expect(commentEmailDailyCap({})).toBe(100);
    expect(
      commentEmailDailyCap({
        EMAIL_DAILY_CAP: "7",
        COMMENT_EMAIL_DAILY_CAP: "3",
      }),
    ).toBe(3);
    expect(
      commentEmailDailyCap({
        EMAIL_DAILY_CAP: "7",
        COMMENT_EMAIL_DAILY_CAP: "x",
      }),
    ).toBe(7);
  });

  it("a full comment bucket stops comment mail only; invites and shares still send", async () => {
    const m = mailer();
    const e = { ...m.e, COMMENT_EMAIL_DAILY_CAP: "2" } as Env;
    const render = () => ({ subject: "s", text: "t", html: "<p>t</p>" });
    const to = (i: number) => `bucket-${i}-${tag}@x.com`;
    expect(
      await sendEmail(e, null, to(1), render, {
        kind: "comment",
        instance: "x",
      }),
    ).toBe(true);
    expect(
      await sendEmail(e, null, to(2), render, {
        kind: "comment",
        instance: "x",
      }),
    ).toBe(true);
    expect(
      await sendEmail(e, null, to(3), render, {
        kind: "comment",
        instance: "x",
      }),
    ).toBe(false);
    expect(
      await sendEmail(e, "u1", to(4), render, {
        kind: "invite",
        instance: "x",
      }),
    ).toBe(true);
    expect(
      await sendEmail(e, "u1", to(5), render, { kind: "share", instance: "x" }),
    ).toBe(true);
    // And invites do not use the comment bucket's slots.
    const all = await E.DB.prepare(
      "select n from counters where key = 'email:*'",
    ).first<{ n: number }>();
    const c = await E.DB.prepare(
      "select n from counters where key = 'email:c:*'",
    ).first<{ n: number }>();
    expect(c?.n).toBe(2);
    expect(all?.n).toBe(2);
  });
});
