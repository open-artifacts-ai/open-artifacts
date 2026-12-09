// #3376 part 2: Google Docs-style @-mentions across all inside members:
// - mention-candidates lists all matching inside members (readers first, non-readers marked canRead: false)
// - guests and outside members are never listed; no email is shown
// - owner/sharer can share on mention (commenter or viewer) or mention without sharing (no notice)
// - commenter can mention a non-reader with a note, no access granted and no notice sent
// - agents/tokens are unchanged: non-readers are refused and sharePeople is rejected
import { env } from "cloudflare:workers";
import {
  type CommentThread,
  type MentionCandidates,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { addThread } from "../src/services/comments.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; email: string };
async function mk(
  prefix: string,
  role: "owner" | "admin" | "member" | "guest" = "member",
  domain = "team.test",
): Promise<U> {
  const email = `${prefix}-${tag}@${domain}`;
  const l = await login(email, role);
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { cookie: l.cookie, userId: l.userId, email };
}

async function setProfile(u: U, name: string, handle: string): Promise<void> {
  await E.DB.prepare(
    "update users set name = ?, display_name = ?, handle = ? where id = ?",
  )
    .bind(name, name, handle, u.userId)
    .run();
}

let owner: U;
let reader: U;
let nonReaderA: U;
let nonReaderB: U;
let nonReaderC: U;
let commenter: U;
let offMember: U;
let guest: U;

beforeAll(async () => {
  owner = await mk("own2", "member", "team.test");
  await setProfile(owner, "Owner Two", `own2-${tag}`);
  reader = await mk("ana-r", "member", "team.test");
  await setProfile(reader, `ZoeReader-${tag}`, `zoer-${tag}`);
  nonReaderA = await mk("ana-a", "member", "team.test");
  await setProfile(nonReaderA, `ZoeAlpha-${tag}`, `zoea-${tag}`);
  nonReaderB = await mk("ana-b", "member", "team.test");
  await setProfile(nonReaderB, `ZoeBeta-${tag}`, `zoeb-${tag}`);
  nonReaderC = await mk("ana-c", "member", "team.test");
  await setProfile(nonReaderC, `ZoeGamma-${tag}`, `zoeg-${tag}`);
  commenter = await mk("com2", "member", "team.test");
  await setProfile(commenter, "Commenter Two", `com2-${tag}`);
  offMember = await mk("zoe-ext", "member", "outside.test");
  await setProfile(offMember, `ZoeOutside-${tag}`, `zoeout-${tag}`);
  guest = await mk("zoe-gst", "guest", "outside.test");
  await setProfile(guest, `ZoeGuest-${tag}`, `zoegst-${tag}`);
});

async function mkPrivatePage(
  shares: { user: U; role: "commenter" | "viewer" | "editor" }[] = [],
): Promise<string> {
  const m = await getUser(E, owner.userId);
  if (!m) throw new Error("no owner");
  const { id } = await publish(
    E,
    m,
    {
      title: "Private doc",
      format: "html",
      content: "<p>secret</p>",
      visibility: "private",
    },
    null,
  );
  for (const s of shares) {
    const res = await api(app, R.shares(id), owner.cookie, {
      method: "PUT",
      body: { email: s.user.email, role: s.role },
    });
    expect(res.status).toBe(200);
  }
  return id;
}

const inboxMentions = async (artifactId: string, u: U) => {
  const { results } = await E.DB.prepare(
    "select id, kind from inbox_items where user_id = ? and artifact_id = ? and kind = 'mention'",
  )
    .bind(u.userId, artifactId)
    .all<{ id: string; kind: string }>();
  return results;
};

describe("#3376 part 2: Google Docs-style mentions and share-on-mention", () => {
  it("lists all matching inside members (readers first, non-readers marked canRead: false), never guests or outside members, no emails", async () => {
    const id = await mkPrivatePage([{ user: reader, role: "viewer" }]);
    const envWithDomains = { ...E, AUTH_DOMAINS: "team.test" } as Env;
    const res = await api(
      app,
      R.artifactMentionCandidates(id),
      owner.cookie,
      { method: "POST", body: { q: "Zoe" } },
      envWithDomains,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as MentionCandidates;
    expect(JSON.stringify(body)).not.toContain("@");
    const ids = body.items.map((i) => i.id);
    // Reader comes first, then non-reader inside members.
    expect(ids[0]).toBe(reader.userId);
    expect(body.items[0]?.canRead).toBe(true);
    expect(ids).toContain(nonReaderA.userId);
    expect(body.items.find((i) => i.id === nonReaderA.userId)?.canRead).toBe(
      false,
    );
    // Guests and outside members are never listed.
    expect(ids).not.toContain(guest.userId);
    expect(ids).not.toContain(offMember.userId);
  });

  it("owner sharing on mention grants commenter or viewer role, posts, notifies, and grants page access", async () => {
    const id = await mkPrivatePage();
    // Before sharing, nonReaderA cannot open the page.
    expect((await api(app, R.artifact(id), nonReaderA.cookie)).status).toBe(
      404,
    );

    // Share as commenter on mention.
    const resA = await api(app, R.comments(id), owner.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: `@zoea-${tag} please take a look`,
        people: [nonReaderA.userId],
        sharePeople: "commenter",
      },
    });
    expect(resA.status).toBe(201);
    const threadA = (await resA.json()) as CommentThread;
    expect(threadA.comments[0]?.people?.map((p) => p.id)).toEqual([
      nonReaderA.userId,
    ]);
    expect(threadA.comments[0]?.notice).toBeUndefined();
    // nonReaderA can now open the page AND comment, and was notified.
    expect((await api(app, R.artifact(id), nonReaderA.cookie)).status).toBe(
      200,
    );
    const replyA = await api(
      app,
      R.commentReplies(id, threadA.id),
      nonReaderA.cookie,
      { method: "POST", body: { body: "on it" } },
    );
    expect(replyA.status).toBe(201);
    expect((await inboxMentions(id, nonReaderA)).length).toBe(1);

    // Share as viewer on mention.
    const resB = await api(app, R.comments(id), owner.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: `@zoeb-${tag} FYI`,
        people: [nonReaderB.userId],
        sharePeople: "viewer",
      },
    });
    expect(resB.status).toBe(201);
    expect((await api(app, R.artifact(id), nonReaderB.cookie)).status).toBe(
      200,
    );
    // Viewer cannot read or post comments on a private page (#4201), and receives no comment mention in inbox.
    const blockedRead = await api(app, R.comments(id), nonReaderB.cookie);
    expect(blockedRead.status).toBe(404);
    const blockedComment = await api(app, R.comments(id), nonReaderB.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "trying to comment" },
    });
    expect(blockedComment.status).toBe(404);
    expect((await inboxMentions(id, nonReaderB)).length).toBe(0);
  });

  it("mention without sharing posts without notifying or granting access", async () => {
    const id = await mkPrivatePage();
    const res = await api(app, R.comments(id), owner.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: `Looping in @zoeg-${tag} later`,
        people: [nonReaderC.userId],
      },
    });
    expect(res.status).toBe(201);
    const thread = (await res.json()) as CommentThread;
    expect(thread.comments[0]?.people?.map((p) => p.id)).toEqual([
      nonReaderC.userId,
    ]);
    // Owner explicitly chose not to share: no "Ask the owner" note, no access, no notice.
    expect(thread.comments[0]?.notice).toBeUndefined();
    expect((await api(app, R.artifact(id), nonReaderC.cookie)).status).toBe(
      404,
    );
    expect(await inboxMentions(id, nonReaderC)).toEqual([]);
  });

  it("commenter mentioning a non-reader posts with a note, grants no access, sends no notice, and cannot craft sharePeople", async () => {
    const id = await mkPrivatePage([{ user: commenter, role: "commenter" }]);
    // Crafting sharePeople as a commenter is refused (same 404 as PUT /shares).
    const crafted = await api(app, R.comments(id), commenter.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: `@zoea-${tag} hi`,
        people: [nonReaderA.userId],
        sharePeople: "commenter",
      },
    });
    expect(crafted.status).toBe(404);
    expect((await api(app, R.artifact(id), nonReaderA.cookie)).status).toBe(
      404,
    );

    // Mentioning without sharing succeeds with the note and zero leak.
    const res = await api(app, R.comments(id), commenter.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: `@zoea-${tag} thoughts?`,
        people: [nonReaderA.userId],
      },
    });
    expect(res.status).toBe(201);
    const thread = (await res.json()) as CommentThread;
    expect(thread.comments[0]?.notice).toBe(
      `ZoeAlpha-${tag} can't see this page. Ask the owner to share it.`,
    );
    expect((await api(app, R.artifact(id), nonReaderA.cookie)).status).toBe(
      404,
    );
    expect(await inboxMentions(id, nonReaderA)).toEqual([]);
  });

  it("agents and tokens are unchanged: non-readers are refused and sharePeople is rejected", async () => {
    const id = await mkPrivatePage();
    const { token } = await createPat(E, owner.userId, "ci-bot");
    // Token with sharePeople is 400.
    const tokRes = await app.fetch(
      new Request(`http://app.localhost${R.comments(id)}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          anchor: { kind: "note" },
          body: `@zoea-${tag} hi`,
          people: [nonReaderA.userId],
          sharePeople: "commenter",
        }),
      }),
      E,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    expect(tokRes.status).toBe(400);
    expect((await api(app, R.artifact(id), nonReaderA.cookie)).status).toBe(
      404,
    );

    // Service-level agent call (allowUnsharedPeople not set) refuses non-reader.
    await expect(
      addThread(
        E,
        { id, currentVersion: 1, format: "html" },
        {
          kind: "user",
          id: owner.userId,
          agent: { name: "bot", version: null },
        },
        { userId: owner.userId, short: null, guest: false, moderator: true },
        {
          anchor: { kind: "note" },
          body: `@zoea-${tag} hi`,
          people: [nonReaderA.userId],
        },
        { moderator: true },
      ),
    ).rejects.toThrow();
  });

  it("#3432: bare @ (q: '') returns thread people first, then owner and shared people, then other inside members (up to 8)", async () => {
    const id = await mkPrivatePage([
      { user: commenter, role: "commenter" },
      { user: reader, role: "commenter" },
    ]);
    // commenter starts a thread mentioning nonReaderC (without sharing) so both
    // commenter and nonReaderC are in this thread; owner is the page owner;
    // reader is shared on the page; nonReaderA/B are other inside members.
    const postRes = await api(app, R.comments(id), commenter.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: `Thread starter mentioning @zoeg-${tag}`,
        people: [nonReaderC.userId],
      },
    });
    expect(postRes.status).toBe(201);
    const thread = (await postRes.json()) as CommentThread;

    const envWithDomains = { ...E, AUTH_DOMAINS: "team.test" } as Env;
    // From reader's perspective in that thread:
    // 1. thread participants: commenter (canRead: true), nonReaderC (canRead: false)
    // 2. page owner & shared: owner (reader is self, excluded)
    // 3. other inside members: nonReaderA/B (marked canRead: false)
    const inThread = await api(
      app,
      R.artifactMentionCandidates(id),
      reader.cookie,
      { method: "POST", body: { q: "", threadId: thread.id } },
      envWithDomains,
    );
    expect(inThread.status).toBe(200);
    const body = (await inThread.json()) as MentionCandidates;
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.length).toBeLessThanOrEqual(8);
    const ids = body.items.map((x) => x.id);
    // Self, guest, and outside member never appear
    expect(ids).not.toContain(reader.userId);
    expect(ids).not.toContain(guest.userId);
    expect(ids).not.toContain(offMember.userId);
    // Thread participants first (with authoritative canRead), then page owner
    expect(ids[0]).toBe(commenter.userId);
    expect(ids[1]).toBe(nonReaderC.userId);
    expect(ids[2]).toBe(owner.userId);
    expect(body.items[0]?.canRead).toBe(true);
    expect(body.items[1]?.canRead).toBe(false);
    expect(body.items[2]?.canRead).toBe(true);
    // Any non-reader in the list is marked canRead: false and comes after owner/shared
    for (const item of body.items.slice(3)) {
      if (item.id === nonReaderA.userId || item.id === nonReaderB.userId) {
        expect(item.canRead).toBe(false);
      }
    }

    // Without threadId (whole-page composer) as commenter: owner and reader (shared) come first
    const wholePage = await api(
      app,
      R.artifactMentionCandidates(id),
      commenter.cookie,
      { method: "POST", body: { q: "" } },
      envWithDomains,
    );
    expect(wholePage.status).toBe(200);
    const pageBody = (await wholePage.json()) as MentionCandidates;
    const pageIds = pageBody.items.map((x) => x.id);
    expect(pageIds.slice(0, 2)).toEqual([owner.userId, reader.userId]);
    expect(pageIds).not.toContain(commenter.userId);
    expect(pageIds).not.toContain(guest.userId);
    expect(pageIds).not.toContain(offMember.userId);
  });
});
