// #3472: agent @handle mentions in add_comment follow the web commenter rule (#3377):
// - a commenter's agent (member or admin on someone else's page) can @handle-mention readers
// - non-readers are never mentioned, notified, or granted access (and never cause an oracle error)
// - same limits as the web: MENTIONS_MAX, daily person-mention cap, outside members, guests, capped callers.
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import {
  type Comment,
  type CommentList,
  type CommentThread,
  type Inbox,
  MENTIONS_MAX,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { PERSON_MENTIONS_PER_DAY } from "../src/services/inbox-items.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import {
  close,
  connect,
  E as envWith,
  settle,
  textOf,
  tool,
} from "./mcp-helpers.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

type U = {
  cookie: string;
  userId: string;
  member: Member;
  email: string;
  handle: string;
  token: string;
  client: Client;
};

const clients: Client[] = [];
afterAll(async () => {
  await Promise.all(clients.map((c) => close(c)));
});

async function mk(
  prefix: string,
  role: "owner" | "admin" | "member" | "guest" = "member",
  domain = "team.test",
  connectOpts: { env?: unknown; skipConnect?: boolean } = {},
): Promise<Omit<U, "client"> & { client?: Client }> {
  const email = `${prefix}-${tag}@${domain}`;
  const l = await login(email, role);
  const handle = `${prefix}-${tag}`.toLowerCase();
  await E.DB.prepare(
    "update users set name = ?, display_name = ?, handle = ? where id = ?",
  )
    .bind(`Name ${prefix}`, `Name ${prefix}`, handle, l.userId)
    .run();
  const member = (await getUser(E, l.userId)) as Member;
  const { token } = await createPat(E, l.userId, prefix);
  let client: Client | undefined;
  if (!connectOpts.skipConnect) {
    client = await connect(token, { env: connectOpts.env });
    clients.push(client);
  }
  return { ...l, member, email, handle, token, client };
}

const sc = <T>(r: Awaited<ReturnType<typeof tool>>) => {
  expect(r.isError, textOf(r)).toBeFalsy();
  return r.structuredContent as T;
};

const inboxMentionRows = async (artifactId: string, userId: string) => {
  const { results } = await E.DB.prepare(
    "select id, kind, level, comment_id from inbox_items where artifact_id = ? and user_id = ? and kind = 'mention'",
  )
    .bind(artifactId, userId)
    .all<{ id: string; kind: string; level: string; comment_id: string }>();
  return results;
};

const needsYouMentions = async (cookie: string, artifactId: string) => {
  const res = await api(app, R.meInbox, cookie);
  expect(res.status).toBe(200);
  const inbox = (await res.json()) as Inbox;
  return inbox.needsYou.filter(
    (item) => item.kind === "mention" && item.artifact?.id === artifactId,
  );
};

let pageOwner: U;
let commenter: U;
let adminCommenter: U;
let viewer: U;
let nonReader: U;

beforeAll(async () => {
  pageOwner = (await mk("ger", "member", "team.test")) as U;
  commenter = (await mk("com", "member", "team.test")) as U;
  adminCommenter = (await mk("adm", "admin", "team.test")) as U;
  viewer = (await mk("vwr", "member", "team.test")) as U;
  nonReader = (await mk("str", "member", "team.test")) as U;
});

async function mkPrivatePage(
  shares: {
    user: { email: string };
    role: "viewer" | "commenter" | "editor";
  }[],
): Promise<string> {
  const { id } = await publish(
    E,
    pageOwner.member,
    {
      title: "Gerardo's doc",
      format: "html",
      content: "<p>hello</p>",
      visibility: "private",
      comments: "everyone",
    },
    null,
    undefined,
    "create",
  );
  for (const s of shares) {
    await putShare(E, pageOwner.member, id, {
      email: s.user.email,
      role: s.role,
    });
  }
  return id;
}

describe("#3472: agent @handle mentions as a commenter", () => {
  it("commenter's agent (member and admin) mentions a reader by @handle on thread and reply; owner sees it in Needs you", async () => {
    const id = await mkPrivatePage([
      { user: commenter, role: "commenter" },
      { user: adminCommenter, role: "commenter" },
      { user: viewer, role: "commenter" },
    ]);

    // 1. Member commenter's agent mentions page owner on a new thread.
    const started = sc<{
      threadId: string;
      commentId: string;
      mentions?: { id: string; handle?: string; mentionedAs?: string }[];
    }>(
      await tool(commenter.client, "add_comment", {
        id,
        body: `Hey @${pageOwner.handle}, please review this section.`,
      }),
    );
    expect(started.mentions).toMatchObject([
      {
        id: pageOwner.userId,
        handle: pageOwner.handle,
        mentionedAs: pageOwner.handle,
      },
    ]);
    await settle(commenter.client);

    // Owner gets a Needs-you mention item (both DB row and GET /api/v1/inbox).
    expect(await inboxMentionRows(id, pageOwner.userId)).toMatchObject([
      {
        kind: "mention",
        level: "needs_you",
        comment_id: started.commentId,
      },
    ]);
    const ownerNeeds = await needsYouMentions(pageOwner.cookie, id);
    expect(ownerNeeds.length).toBeGreaterThanOrEqual(1);

    // Web GET /comments sees the person mention, matching the web app.
    const webComments = (await (
      await api(app, R.comments(id), pageOwner.cookie)
    ).json()) as CommentList;
    expect(webComments.threads[0]?.comments[0]?.people).toMatchObject([
      {
        id: pageOwner.userId,
        handle: pageOwner.handle,
        mentionedAs: pageOwner.handle,
      },
    ]);

    // 2. Admin who is only a commenter on a member's page (Leo's mit-ai case)
    // replies mentioning both the owner and a shared viewer.
    const replied = sc<{
      threadId: string;
      comment: Comment;
    }>(
      await tool(adminCommenter.client, "add_comment", {
        id,
        threadId: started.threadId,
        body: `cc @${pageOwner.handle} and @${viewer.handle}`,
        verbose: true,
      }),
    );
    expect(replied.comment.mentions).toMatchObject([
      { id: pageOwner.userId, handle: pageOwner.handle },
      { id: viewer.userId, handle: viewer.handle },
    ]);
    await settle(adminCommenter.client);

    expect(await inboxMentionRows(id, viewer.userId)).toMatchObject([
      { kind: "mention", level: "needs_you", comment_id: replied.comment.id },
    ]);
    expect(await needsYouMentions(viewer.cookie, id)).toHaveLength(1);

    // list_comments also surfaces the mentions.
    const listed = sc<CommentList>(
      await tool(adminCommenter.client, "list_comments", { id }),
    );
    expect(listed.threads[0]?.comments[0]?.mentions).toMatchObject([
      { id: pageOwner.userId, handle: pageOwner.handle },
    ]);

    // Commenter's agent still cannot place an ask (owner/editor only).
    const askRefused = await tool(commenter.client, "add_comment", {
      id,
      body: "Ship?",
      ask: {
        question: "Ship?",
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
        to: [{ key: pageOwner.userId }],
      },
    });
    expect(askRefused.isError).toBe(true);
    expect(textOf(askRefused)).toMatch(/^forbidden:/);
  });

  it("commenter's agent mentioning a non-reader posts plain text without mentioning, notifying, or granting access", async () => {
    const id = await mkPrivatePage([{ user: commenter, role: "commenter" }]);

    // Mentioning only a non-reader: succeeds cleanly with no mentions and no leak.
    const onlyNonReader = sc<{
      threadId: string;
      commentId: string;
      mentions?: unknown[];
    }>(
      await tool(commenter.client, "add_comment", {
        id,
        body: `Looping in @${nonReader.handle} for later.`,
      }),
    );
    expect(onlyNonReader.mentions).toBeUndefined();
    await settle(commenter.client);
    expect(await inboxMentionRows(id, nonReader.userId)).toEqual([]);
    expect((await api(app, R.artifact(id), nonReader.cookie)).status).toBe(404);

    // Mixing a reader and a non-reader: only the reader is mentioned & notified.
    const mixed = sc<{
      thread: CommentThread;
    }>(
      await tool(commenter.client, "add_comment", {
        id,
        body: `Check with @${pageOwner.handle} and @${nonReader.handle}`,
        verbose: true,
      }),
    );
    expect(mixed.thread.comments[0]?.mentions).toMatchObject([
      { id: pageOwner.userId, handle: pageOwner.handle },
    ]);
    expect(mixed.thread.comments[0]?.mentions).toHaveLength(1);
    await settle(commenter.client);
    expect(await inboxMentionRows(id, pageOwner.userId)).toHaveLength(1);
    expect(await inboxMentionRows(id, nonReader.userId)).toEqual([]);
    expect((await api(app, R.artifact(id), nonReader.cookie)).status).toBe(404);
  });

  it("enforces web limits: MENTIONS_MAX, daily person-mention cap, outside members, and guest/capped callers", async () => {
    // 1. Off-domain admin counts as inside when AUTH_DOMAINS is set;
    //    off-domain non-admin member counts as outside (no error, no mention, no notice).
    const domainEnv = envWith({ AUTH_DOMAINS: "team.test" });
    const offAdmin = (await mk("extadm", "admin", "outside.test", {
      env: domainEnv,
    })) as U;
    const offMember = (await mk("extmem", "member", "outside.test", {
      env: domainEnv,
    })) as U;

    const id = await mkPrivatePage([
      { user: commenter, role: "commenter" },
      { user: offAdmin, role: "commenter" },
      { user: offMember, role: "commenter" },
    ]);

    const adminMention = sc<{
      commentId: string;
      mentions?: { id: string }[];
    }>(
      await tool(offAdmin.client, "add_comment", {
        id,
        body: `@${pageOwner.handle} admin check`,
      }),
    );
    expect(adminMention.mentions).toMatchObject([{ id: pageOwner.userId }]);
    await settle(offAdmin.client);
    expect(await inboxMentionRows(id, pageOwner.userId)).toMatchObject([
      { kind: "mention", comment_id: adminMention.commentId },
    ]);

    // Outside non-admin member: plain comment stands (no 403), zero mentions/notices.
    const outsidePost = sc<{
      commentId: string;
      mentions?: unknown[];
    }>(
      await tool(offMember.client, "add_comment", {
        id,
        body: `@${pageOwner.handle} external note`,
      }),
    );
    expect(outsidePost.mentions).toBeUndefined();
    await settle(offMember.client);
    const ownerRows = await inboxMentionRows(id, pageOwner.userId);
    expect(ownerRows.some((r) => r.comment_id === outsidePost.commentId)).toBe(
      false,
    );

    // 2. MENTIONS_MAX (10) enforced for commenter's agent.
    const crowd = await Promise.all(
      Array.from({ length: MENTIONS_MAX + 1 }, (_, idx) =>
        mk(`m${idx}`, "member", "team.test", { skipConnect: true }),
      ),
    );
    const teamPageId = (
      await publish(
        E,
        pageOwner.member,
        {
          title: "Team doc",
          format: "html",
          content: "<p>team</p>",
          visibility: "team",
          comments: "everyone",
        },
        null,
        undefined,
        "create",
      )
    ).id;
    const tooMany = await tool(commenter.client, "add_comment", {
      id: teamPageId,
      body: crowd.map((u) => `@${u.handle}`).join(" "),
    });
    expect(tooMany.isError).toBe(true);
    expect(textOf(tooMany)).toMatch(/^bad_request: .*at most 10/);

    // 3. Daily person-mention cap (PERSON_MENTIONS_PER_DAY): comment posts, no inbox item.
    const day = new Date().toISOString().slice(0, 10);
    await E.DB.prepare(
      "insert into counters (key, n, day) values (?, ?, ?) on conflict (key) do update set n = excluded.n, day = excluded.day",
    )
      .bind(`prefs:pm:${commenter.userId}`, PERSON_MENTIONS_PER_DAY, day)
      .run();
    try {
      const cappedMention = sc<{
        commentId: string;
        mentions?: { id: string }[];
      }>(
        await tool(commenter.client, "add_comment", {
          id: teamPageId,
          body: `@${pageOwner.handle} over daily cap`,
        }),
      );
      expect(cappedMention.mentions).toMatchObject([{ id: pageOwner.userId }]);
      await settle(commenter.client);
      expect(await inboxMentionRows(teamPageId, pageOwner.userId)).toEqual([]);
    } finally {
      await E.DB.prepare("delete from counters where key = ?")
        .bind(`prefs:pm:${commenter.userId}`)
        .run();
    }

    // 4. Guest and capped (restricted) callers get nothing (MCP refuses connection/calls).
    const guest = await mk("gst", "guest", "outside.test", {
      skipConnect: true,
    });
    await expect(connect(guest.token)).rejects.toThrow(
      /Only members can connect agents/,
    );

    await E.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(commenter.userId)
      .run();
    try {
      await expect(
        tool(commenter.client, "add_comment", {
          id,
          body: `@${pageOwner.handle} while capped`,
        }),
      ).rejects.toThrow(/Only members can connect agents/);
    } finally {
      await E.DB.prepare("update users set restricted_manual = 0 where id = ?")
        .bind(commenter.userId)
        .run();
    }
  });
});
