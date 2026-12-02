// #3565 Slice 2: invited-member mention email + single combined
// share-and-mention email (Leo's 2026-11-30 picks on hwbiSQ2DhtXijYLc v3).
import { env } from "cloudflare:workers";
import {
  type Member,
  newId,
  R,
  TEST_HOOKS,
  TestCommentEmailLatestResultSchema,
} from "@oa/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  COMMENT_UNSUB_PATH,
  commentEmail,
  excerptOf,
  signUnsubToken,
} from "../src/email/comment-email.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { inviteMember } from "../src/services/members.js";
import { getUser, upsertOnLogin } from "../src/services/users.js";
import { api, login } from "./helpers.js";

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

function mailer(extra: Partial<Env> = {}) {
  const sent: Sent[] = [];
  const e = {
    ...E,
    EMAIL_FROM: FROM,
    EMAIL: {
      async send(m: Sent) {
        sent.push(m);
        return { messageId: `m${sent.length}` };
      },
    } as unknown as SendEmail,
    ...extra,
  } as Env;
  return { sent, e };
}

type U = { cookie: string; userId: string; member: Member; email: string };
async function mkOwner(prefix: string): Promise<U> {
  const email = `${prefix}-${newId().slice(0, 6).toLowerCase()}-${tag}@team.test`;
  const l = await login(email, "owner");
  await E.DB.prepare("update users set name = ?, display_name = ? where id = ?")
    .bind("Leo Urbina", "Leo Urbina", l.userId)
    .run();
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no owner");
  return { ...l, member: m, email };
}

async function mkInvitee(
  owner: U,
  email: string,
  name?: string,
): Promise<{ id: string; email: string }> {
  // Invite without mailer so we isolate comment/share emails under test.
  const res = await inviteMember(E, owner.member, {
    email,
    role: "member",
    ...(name ? { name } : {}),
  });
  return { id: res.id, email: res.email };
}

async function mkPage(
  owner: U,
  title: string,
  visibility: "private" | "team",
): Promise<string> {
  const { id } = await publish(
    E,
    owner.member,
    {
      title,
      format: "html",
      content: "<p>Numbers</p>",
      visibility,
    } as never,
    null,
    undefined,
    "create",
  );
  return id;
}

const lum = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return (
    0.2126 * (r as number) + 0.7152 * (g as number) + 0.0722 * (b as number)
  );
};
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return ((x as number) + 0.05) / ((y as number) + 0.05);
};

beforeEach(async () => {
  await E.DB.prepare("delete from counters where key like 'email:%'").run();
});

describe("#3565 Slice 2: invited mention email (already can open the page)", () => {
  it("sends the invited mention email with sign-in line, Sign in and reply CTA, unsubscribe, and records /__test/comment-email/latest", async () => {
    const owner = await mkOwner("inv1");
    const td = "p5.test";
    const key = "k".repeat(32);
    const passRl = {
      limit: async () => ({ success: true }),
    } as unknown as RateLimit;
    const invEmail = `pablo-${newId().slice(0, 6).toLowerCase()}@${td}`;
    const inv = await mkInvitee(owner, invEmail);
    const pageId = await mkPage(owner, "Q3 numbers", "team");
    await E.DB.prepare(
      "insert into settings (key, value) values ('name', 'MIT AI') on conflict (key) do update set value = 'MIT AI'",
    ).run();

    const m = mailer({
      TEST_HOOKS: "1",
      TEST_HOOK_KEY: key,
      TEST_DOMAIN: td,
      RL_ANON: passRl,
      RL_HOOKS: passRl,
    });
    const res = await api(
      app,
      R.comments(pageId),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: `Can you check the numbers, @${invEmail}? See https://evil.example/x`,
          people: [inv.id],
        },
      },
      m.e,
    );
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string };

    expect(m.sent).toHaveLength(1);
    const mail = m.sent[0] as Sent;
    expect(mail.to).toBe(invEmail);
    expect(mail.subject).toBe("Leo Urbina mentioned you on “Q3 numbers”");
    const decoded = (s: string) => s.replace(/&#39;/g, "'");
    for (const part of [mail.text, decoded(mail.html)]) {
      expect(part).toContain("Leo Urbina mentioned you on “Q3 numbers”");
      expect(part).toContain("Leo Urbina · comment");
      expect(part).toContain("Can you check the numbers");
      // Phishing links in excerpt stay defanged.
      expect(part).not.toContain("https://evil.example");
      expect(part).toContain("https[:]//evil[.]example/x");
      expect(part).toContain(
        "You were invited to MIT AI but haven't signed in yet. Sign in with ",
      );
      expect(part).toContain(invEmail);
      expect(part).toContain("to read the thread and reply.");
      expect(part).toContain("Sign in and reply");
      expect(part).toContain(`/a/${pageId}?thread=${created.id}`);
      expect(part).toContain(
        "You're getting this because Leo Urbina mentioned you.",
      );
      expect(part).toContain("Stop comment emails");
      expect(part).toContain("Sent by Open Artifacts, self-hosted at ");
      expect(part).not.toContain("\u2014");
    }
    expect(mail.html).toContain(`<strong>${invEmail}</strong>`);
    expect(mail.headers?.["List-Unsubscribe-Post"]).toBe(
      "List-Unsubscribe=One-Click",
    );
    expect(mail.headers?.["List-Unsubscribe"]).toContain(COMMENT_UNSUB_PATH);

    // /__test/comment-email/latest records reason: "mention" for staging proof.
    const hookRes = await app.fetch(
      new Request(`http://app.localhost${TEST_HOOKS.commentEmailLatest}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({ email: invEmail }),
      }),
      m.e as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    expect(hookRes.status).toBe(200);
    expect(
      TestCommentEmailLatestResultSchema.parse(await hookRes.json()),
    ).toMatchObject({
      email: invEmail,
      reason: "mention",
      artifactId: pageId,
      threadId: created.id,
    });
  });

  it("uses Sign in to open without promising reply when an invitee only has Viewer access on a private page", async () => {
    const owner = await mkOwner("invv");
    const invEmail = `viewer-inv-${newId().slice(0, 6).toLowerCase()}@team.test`;
    const inv = await mkInvitee(owner, invEmail);
    const pageId = await mkPage(owner, "Private notes", "private");
    await api(app, R.shares(pageId), owner.cookie, {
      method: "PUT",
      body: { email: invEmail, role: "viewer" },
    });

    const m = mailer();
    const res = await api(
      app,
      R.comments(pageId),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "FYI take a look",
          people: [inv.id],
        },
      },
      m.e,
    );
    expect(res.status).toBe(201);
    expect(m.sent).toHaveLength(1);
    const mail = m.sent[0] as Sent;
    expect(mail.text).toContain("Sign in to open");
    expect(mail.text).not.toContain("Sign in and reply");
    expect(mail.text).toContain("to read the thread.");
    expect(mail.text).not.toContain("to read the thread and reply.");
  });

  it("reverts to the standard mention email after the invitee signs in, and respects pre-signin unsubscribe", async () => {
    const owner = await mkOwner("inv2");
    const invEmail = `signed-${newId().slice(0, 6).toLowerCase()}@team.test`;
    const inv = await mkInvitee(owner, invEmail, "Pablo Reyes");
    const pageId = await mkPage(owner, "Launch plan", "team");

    // 1. Before sign-in, invitee clicks Stop comment emails -> no email sent.
    const unsubRes = await app.fetch(
      new Request(
        `http://app.localhost${COMMENT_UNSUB_PATH}?t=${encodeURIComponent(
          await signUnsubToken(E, inv.id),
        )}`,
        { method: "POST" },
      ),
      E as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    expect(unsubRes.status).toBe(200);
    const mOff = mailer();
    await api(
      app,
      R.comments(pageId),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Ping while unsubscribed",
          people: [inv.id],
        },
      },
      mOff.e,
    );
    expect(mOff.sent).toEqual([]);

    // 2. Re-enable emails and sign in -> standard signed-in comment email (no "haven't signed in").
    await E.DB.prepare("update users set comment_email = 1 where id = ?")
      .bind(inv.id)
      .run();
    const signedIn = await upsertOnLogin(E, invEmail, "Pablo Reyes");
    expect(signedIn?.lastSeenAt).toBeTruthy();
    const mOn = mailer();
    await api(
      app,
      R.comments(pageId),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Welcome aboard",
          people: [inv.id],
        },
      },
      mOn.e,
    );
    expect(mOn.sent).toHaveLength(1);
    expect(mOn.sent[0]?.text).not.toContain("haven't signed in");
    expect(mOn.sent[0]?.text).toContain("Open the comment");
  });
});

describe("#3565 Slice 2: single combined share-and-mention email from composer", () => {
  it("sends ONE combined share-and-mention email (no separate share email) when sharing as commenter on a new thread", async () => {
    const owner = await mkOwner("sm1");
    const td = "p5.test";
    const key = "k".repeat(32);
    const passRl = {
      limit: async () => ({ success: true }),
    } as unknown as RateLimit;
    const invEmail = `sam-inv-${newId().slice(0, 6).toLowerCase()}@${td}`;
    const inv = await mkInvitee(owner, invEmail);
    const pageId = await mkPage(owner, "Q3 numbers", "private");
    await E.DB.prepare(
      "insert into settings (key, value) values ('name', 'MIT AI') on conflict (key) do update set value = 'MIT AI'",
    ).run();

    const m = mailer({
      TEST_HOOKS: "1",
      TEST_HOOK_KEY: key,
      TEST_DOMAIN: td,
      RL_ANON: passRl,
      RL_HOOKS: passRl,
    });
    const res = await api(
      app,
      R.comments(pageId),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: `Can you check the numbers, @${invEmail}?`,
          people: [inv.id],
          sharePeople: "commenter",
        },
      },
      m.e,
    );
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string };

    // Strictly ONE email (never a share email plus a separate mention email).
    expect(m.sent).toHaveLength(1);
    const mail = m.sent[0] as Sent;
    expect(mail.to).toBe(invEmail);
    expect(mail.subject).toBe(
      "Leo Urbina shared “Q3 numbers” and mentioned you",
    );
    const decoded = (s: string) => s.replace(/&#39;/g, "'");
    for (const part of [mail.text, decoded(mail.html)]) {
      expect(part).toContain(
        "Leo Urbina shared “Q3 numbers” with you and mentioned you",
      );
      expect(part).toContain("Leo Urbina · comment");
      expect(part).toContain("Can you check the numbers");
      expect(part).toContain("Page");
      expect(part).toContain("Q3 numbers");
      expect(part).toContain("Your role");
      expect(part).toContain("Commenter");
      expect(part).toContain(
        "It lives on MIT AI, where any AI agent publishes pages, docs, code and PDFs for your team. You haven't signed in yet: use ",
      );
      expect(part).toContain(invEmail);
      expect(part).toContain("Sign in and reply");
      expect(part).toContain(`/a/${pageId}?thread=${created.id}`);
      expect(part).toContain(
        `You got this because Leo Urbina shared a page with ${invEmail} on MIT AI. If you weren't expecting it, you can ignore this email.`,
      );
      expect(part).toContain("Stop comment emails");
      expect(part).toContain("Sent by Open Artifacts, self-hosted at ");
      expect(part).not.toContain("\u2014");
    }
    expect(mail.html).toContain(`<strong>${invEmail}</strong>`);
    expect(mail.headers?.["List-Unsubscribe-Post"]).toBe(
      "List-Unsubscribe=One-Click",
    );

    // /__test/comment-email/latest also records the combined email as reason: "mention".
    const hookRes = await app.fetch(
      new Request(`http://app.localhost${TEST_HOOKS.commentEmailLatest}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({ email: invEmail }),
      }),
      m.e as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    expect(hookRes.status).toBe(200);
    expect(
      TestCommentEmailLatestResultSchema.parse(await hookRes.json()),
    ).toMatchObject({
      email: invEmail,
      reason: "mention",
      artifactId: pageId,
      threadId: created.id,
    });
  });

  it("sends ONE combined share-and-mention email with Viewer role and Sign in to open CTA on a reply", async () => {
    const owner = await mkOwner("sm2");
    const invEmail = `reply-inv-${newId().slice(0, 6).toLowerCase()}@team.test`;
    const inv = await mkInvitee(owner, invEmail, "Sam Ortiz");
    const pageId = await mkPage(owner, "Roadmap", "private");

    // Create thread first without mentioning inv.
    const tRes = await api(app, R.comments(pageId), owner.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "Starting thread" },
    });
    expect(tRes.status).toBe(201);
    const thread = (await tRes.json()) as { id: string };

    // Reply sharing as viewer.
    const m = mailer();
    const rRes = await api(
      app,
      R.commentReplies(pageId, thread.id),
      owner.cookie,
      {
        method: "POST",
        body: {
          body: "Looping in @Sam Ortiz for visibility",
          people: [inv.id],
          sharePeople: "viewer",
        },
      },
      m.e,
    );
    expect(rRes.status).toBe(201);

    expect(m.sent).toHaveLength(1);
    const mail = m.sent[0] as Sent;
    expect(mail.to).toBe(invEmail);
    expect(mail.subject).toBe("Leo Urbina shared “Roadmap” and mentioned you");
    expect(mail.text).toContain("Your role: Viewer");
    expect(mail.text).toContain("Sign in to open");
    expect(mail.text).not.toContain("Sign in and reply");
  });

  it("sends 0 emails when mentioning an unreadable invitee without sharing, and sends the right variant per recipient in a mixed comment", async () => {
    const owner = await mkOwner("sm3");
    const unreadable = await mkInvitee(
      owner,
      `unshared-${newId().slice(0, 6).toLowerCase()}@team.test`,
    );
    const alreadyReader = await mkInvitee(
      owner,
      `reader-inv-${newId().slice(0, 6).toLowerCase()}@team.test`,
    );
    const newlyShared = await mkInvitee(
      owner,
      `new-inv-${newId().slice(0, 6).toLowerCase()}@team.test`,
    );
    const signedInEmail = `active-${newId().slice(0, 6).toLowerCase()}@team.test`;
    const signedIn = await login(signedInEmail, "member");
    const pageId = await mkPage(owner, "Mixed doc", "private");

    // Pre-share with alreadyReader only.
    await api(app, R.shares(pageId), owner.cookie, {
      method: "PUT",
      body: { email: alreadyReader.email, role: "commenter" },
    });

    // Mention without sharing -> 0 emails.
    const mNone = mailer();
    const resNone = await api(
      app,
      R.comments(pageId),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Not sharing yet",
          people: [unreadable.id],
        },
      },
      mNone.e,
    );
    expect(resNone.status).toBe(201);
    expect(mNone.sent).toEqual([]);

    // Mixed mention with sharePeople: "commenter":
    // - alreadyReader (already had access) -> Email #1 (invited mention)
    // - newlyShared (just shared) -> Email #2 (combined share+mention)
    // - signedIn (just shared, already signed in) -> standard comment mention
    const mMix = mailer();
    const resMix = await api(
      app,
      R.comments(pageId),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Checking with everyone",
          people: [alreadyReader.id, newlyShared.id, signedIn.userId],
          sharePeople: "commenter",
        },
      },
      mMix.e,
    );
    expect(resMix.status).toBe(201);
    expect(mMix.sent).toHaveLength(3);

    const toReader = mMix.sent.find(
      (x) => x.to === alreadyReader.email,
    ) as Sent;
    const toNew = mMix.sent.find((x) => x.to === newlyShared.email) as Sent;
    const toSigned = mMix.sent.find((x) => x.to === signedInEmail) as Sent;

    expect(toReader.subject).toBe("Leo Urbina mentioned you on “Mixed doc”");
    expect(toReader.text).toContain("You were invited to ");
    expect(toReader.text).not.toContain("Your role:");

    expect(toNew.subject).toBe(
      "Leo Urbina shared “Mixed doc” and mentioned you",
    );
    expect(toNew.text).toContain("Your role: Commenter");

    expect(toSigned.subject).toBe("Leo Urbina mentioned you on Mixed doc");
    expect(toSigned.text).toContain("Open the comment");
    expect(toSigned.text).not.toContain("haven't signed in");
  });

  it("signed-in member with comment emails off shared from composer still gets share + mention inbox items (and no email, matching PUT /shares)", async () => {
    const owner = await mkOwner("sm4");
    const memberEmail = `off-member-${newId().slice(0, 6).toLowerCase()}@team.test`;
    const member = await login(memberEmail, "member");
    await api(app, R.me, member.cookie, {
      method: "PATCH",
      body: { commentEmail: false },
    });
    const pageId = await mkPage(owner, "Inbox check", "private");

    const m = mailer();
    const res = await api(
      app,
      R.comments(pageId),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Sharing with you here",
          people: [member.userId],
          sharePeople: "commenter",
        },
      },
      m.e,
    );
    expect(res.status).toBe(201);
    // Existing members never receive standalone share emails (invite-email.test.ts)
    // and comment emails are turned off, while Inbox records both share and mention.
    expect(m.sent).toEqual([]);
    const { results } = await E.DB.prepare(
      "select kind from inbox_items where user_id = ? and artifact_id = ?",
    )
      .bind(member.userId, pageId)
      .all<{ kind: string }>();
    expect(results.map((r) => r.kind).sort()).toEqual(["mention", "share"]);
  });
});

describe("#3565 Slice 2: template safety & light/dark contrast", () => {
  it("escapes hostile HTML/CRLF inputs and preserves WCAG contrast in light and dark modes", () => {
    const evil = '"><script>alert(1)</script>\r\nBcc: evil@x.com';
    const base = {
      author: `Leo${evil}`,
      title: `Plan${evil}`,
      reason: "mention" as const,
      excerpt: excerptOf(`Check https://evil.example/x and <b>${evil}</b>`),
      url: "https://mit-ai.open-artifacts.app/a/abc123?thread=t1",
      unsubUrl:
        "https://mit-ai.open-artifacts.app/auth/unsubscribe/comments?t=tok",
      settingsUrl: "https://mit-ai.open-artifacts.app/settings/profile",
      leftOut: 0,
    };

    const emails = [
      commentEmail({
        ...base,
        invited: {
          instance: `MIT AI${evil}`,
          email: "pablo.reyes@mit.edu",
          appHost: "mit-ai.open-artifacts.app",
          logoUrl: "https://mit-ai.open-artifacts.app/email/logo@2x.png",
          canReply: true,
        },
      }),
      commentEmail({
        ...base,
        invited: {
          instance: `MIT AI${evil}`,
          email: "pablo.reyes@mit.edu",
          appHost: "mit-ai.open-artifacts.app",
          logoUrl: "https://mit-ai.open-artifacts.app/email/logo@2x.png",
          canReply: true,
          sharedRole: "commenter",
        },
      }),
    ];

    for (const m of emails) {
      expect(m.subject).not.toMatch(/[\r\n]/);
      expect(m.subject.length).toBeLessThanOrEqual(150);
      for (const part of [m.subject, m.text, m.html]) {
        expect(part).not.toContain("\r");
        expect(part).not.toMatch(/\nBcc:/);
      }
      expect(m.html).not.toContain("<script>");
      expect(m.html).toContain("&lt;script&gt;");
      expect(m.html).not.toContain("https://evil.example");
      expect(m.html).toContain(
        'src="https://mit-ai.open-artifacts.app/email/logo@2x.png"',
      );
      expect(m.html).toContain("@media (prefers-color-scheme: dark)");
      // Studio light & dark palette contrast (same tokens as design/emails/share.html)
      expect(contrast("#15181C", "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
      expect(contrast("#FFFFFF", "#15181C")).toBeGreaterThanOrEqual(4.5);
      expect(contrast("#5F6670", "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
      expect(contrast("#E9EBEE", "#1C1F23")).toBeGreaterThanOrEqual(4.5);
      expect(contrast("#131518", "#E9EBEE")).toBeGreaterThanOrEqual(4.5);
      expect(contrast("#9097A1", "#1C1F23")).toBeGreaterThanOrEqual(4.5);
    }
  });
});
