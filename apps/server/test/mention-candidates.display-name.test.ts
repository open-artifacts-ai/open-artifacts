// #3219: a person is found by the display name every comment shows, not only by the IdP name or address.
import { env } from "cloudflare:workers";
import {
  type CommentThread,
  type Member,
  type MentionCandidates,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import { getUser, upsertOnLogin } from "../src/services/users.js";
import { direct } from "./auth-helpers.js";
import { api, login } from "./helpers.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };
// Like a real member: the address says nothing of the name people know them by.
async function mk(prefix: string, displayName: string, domain = "x.com") {
  const email = `${prefix}-${tag}@${domain}`;
  const l = await login(email, "member");
  await E.DB.prepare("update users set display_name = ? where id = ?")
    .bind(displayName, l.userId)
    .run();
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email } as U;
}
let owner: U;
let editor: U;
let target: U;
beforeAll(async () => {
  owner = await mk("dn-owner", "Olive Owner");
  editor = await mk("dn-editor", "Eddie Editor");
  target = await mk("jx7731", "Jordan Xavier");
});

async function page(share: U[], role: "viewer" | "editor" = "editor") {
  const a = await publish(
    E,
    owner.member,
    { title: "P", format: "html", content: "<p>x</p>" } as never,
    null,
    undefined,
    "create",
  );
  for (const u of share)
    await api(app, R.shares(a.id), owner.cookie, {
      method: "PUT",
      body: { email: u.email, role },
    });
  return a.id;
}
const find = async (id: string, u: U, q: string) => {
  const r = await api(app, R.artifactMentionCandidates(id), u.cookie, {
    method: "POST",
    body: { q },
  });
  return r.status === 200
    ? ((await r.json()) as MentionCandidates).items.map((i) => i.id)
    : [`status ${r.status}`];
};

describe("person @mention candidates", () => {
  it("an editor finds a reader by display name, first or later word, any case", async () => {
    const id = await page([editor, target]);
    expect(await find(id, editor, "jordan")).toEqual([target.userId]);
    expect(await find(id, owner, "XAV")).toEqual([target.userId]);
    expect(await find(id, owner, "jordan x")).toEqual([target.userId]);
    expect(await find(id, owner, "ordan")).toEqual([]);
  });

  it("matches a handle prefix for readers (canRead: true) and non-readers (canRead: false) (#3376 part 2)", async () => {
    const who = await mk("handle-reader", "Ana Ruiz");
    await api(app, R.me, who.cookie, {
      method: "PATCH",
      body: { handle: "ana-r_21" },
    });
    const sharedRes = await api(
      app,
      R.artifactMentionCandidates(await page([who])),
      owner.cookie,
      { method: "POST", body: { q: "ANA-R_" } },
    );
    expect(((await sharedRes.json()) as MentionCandidates).items).toEqual([
      expect.objectContaining({ id: who.userId, canRead: true }),
    ]);
    const privateRes = await api(
      app,
      R.artifactMentionCandidates(await page([])),
      owner.cookie,
      { method: "POST", body: { q: "ana-r_" } },
    );
    expect(((await privateRes.json()) as MentionCandidates).items).toEqual([
      expect.objectContaining({ id: who.userId, canRead: false }),
    ]);
  });

  it("a reader is still found by the IdP name", async () => {
    const who = await mk("kq9912", "Kay Q");
    await E.DB.prepare("update users set name = 'Kim Quinn' where id = ?")
      .bind(who.userId)
      .run();
    const id = await page([who]);
    expect(await find(id, owner, "quinn")).toEqual([who.userId]);
  });

  it("finds real pending invites by supplied name or private local-part prefix", async () => {
    const manager = await login(`inviter-${tag}@x.com`, "admin");
    const install = direct({ AUTH_PROVIDERS: "google" });
    async function invite(local: string, name?: string) {
      const email = `${local}@x.com`;
      const res = await api(
        app,
        R.members,
        manager.cookie,
        { method: "POST", body: { email, role: "member", name } },
        install,
      );
      expect(res.status).toBe(201);
      const user = (await res.json()) as Member;
      expect(user.lastSeenAt).toBeNull();
      return user;
    }
    const named = await invite(`ab4410-${tag}`, "Alex Brooks");
    const local = `invite_${tag}+line2`;
    const unnamed = await invite(local);
    const id = await page([]);
    const search = async (q: string) => {
      const res = await api(
        app,
        R.artifactMentionCandidates(id),
        owner.cookie,
        { method: "POST", body: { q } },
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as MentionCandidates).items;
    };
    expect(await search("broo")).toEqual([
      expect.objectContaining({
        id: named.id,
        name: "Alex Brooks",
        invited: true,
        canRead: false,
      }),
    ]);
    expect(await search(local)).toEqual([
      expect.objectContaining({
        id: unnamed.id,
        name: unnamed.email,
        invited: true,
        canRead: false,
      }),
    ]);
    await api(app, R.artifact(id), owner.cookie, {
      method: "PATCH",
      body: { visibility: "team" },
    });
    expect(await search("BROO")).toEqual([
      expect.objectContaining({
        id: named.id,
        name: "Alex Brooks",
        invited: true,
        canRead: true,
      }),
    ]);
    const faces = await search(local.slice(0, -1).toUpperCase());
    expect(faces).toEqual([
      expect.objectContaining({
        id: unnamed.id,
        name: unnamed.email,
        invited: true,
        canRead: true,
      }),
    ]);
    expect(await search(local.replace("_", "x"))).toEqual([]);
    expect(await search(`${local}@x`)).toEqual([]);
    expect(await search("invite%")).toEqual([]);
    expect(await search(unnamed.email)).toEqual(faces);

    // Posting a comment mentioning the unnamed invitee exposes address + invited to inside members,
    // but masks both from guests and anonymous viewers (#3565, #2770).
    const postRes = await api(app, R.comments(id), owner.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: `Can you check, @${unnamed.email}? Send to help@example.test.`,
        people: [unnamed.id],
      },
    });
    expect(postRes.status).toBe(201);
    const posted = (await postRes.json()) as CommentThread;
    const publicText = "Can you check, @Member? Send to help@example.test.";
    expect(posted.comments[0]?.body).toBe(publicText);
    expect(posted.comments[0]?.people).toEqual([
      expect.objectContaining({
        id: unnamed.id,
        name: unnamed.email,
        invited: true,
      }),
    ]);
    // Neither the old picker token nor a raw recipient id may reach the
    // stored comment, from which the server builds notifications.
    const reply = await api(
      app,
      R.commentReplies(id, posted.id),
      owner.cookie,
      {
        method: "POST",
        body: { body: `Thanks @${unnamed.id}.`, people: [unnamed.id] },
      },
    );
    expect(reply.status).toBe(201);
    const saved = await runtimeStub(E, id).commentsGet(posted.id);
    expect(saved.comments[0]?.personLabels?.[unnamed.id]).toBe("Member");
    expect(saved.comments.map((c) => c.body)).toEqual([
      publicText,
      "Thanks @Member.",
    ]);
    const guest = await login(`guest-view-${tag}@partner.test`, "guest");
    await api(app, R.shares(id), owner.cookie, {
      method: "PUT",
      body: { email: `guest-view-${tag}@partner.test`, role: "viewer" },
    });
    expect((await api(app, R.comments(id), guest.cookie)).status).toBe(404);
    await api(app, R.shares(id), owner.cookie, {
      method: "PUT",
      body: { email: `guest-view-${tag}@partner.test`, role: "commenter" },
    });
    const guestCommentsRes = await api(app, R.comments(id), guest.cookie);
    expect(guestCommentsRes.status).toBe(200);
    const guestComments = (await guestCommentsRes.json()) as {
      threads: {
        comments: {
          body: string;
          people?: { id: string; name: string; invited?: boolean }[];
        }[];
      }[];
    };
    const guestPerson = guestComments.threads[0]?.comments[0]?.people?.[0];
    expect(guestComments.threads[0]?.comments[0]?.body).toBe(publicText);
    expect(guestPerson).toMatchObject({ id: unnamed.id, name: "Member" });
    expect(guestPerson?.invited).toBeUndefined();
    expect(guestPerson?.name).not.toContain("@");

    // Simulate an old stored comment. Signing in makes the account active,
    // but must never bring the old public token (its email) back into view.
    const root = posted.comments[0];
    if (!root) throw new Error("Missing root comment");
    await runtimeStub(E, id).commentsEdit({
      threadId: posted.id,
      commentId: root.id,
      by: { kind: "user", ref: owner.userId },
      body: `Legacy @${unnamed.email}. Send to help@example.test.`,
    });
    await upsertOnLogin(E, unnamed.email, "Pia Ortiz");
    const active = await api(app, R.comments(id), guest.cookie);
    expect(active.status).toBe(200);
    const after = (await active.json()) as { threads: CommentThread[] };
    expect(after.threads[0]?.comments[0]?.body).toBe(
      "Legacy @Member. Send to help@example.test.",
    );

    // Signing in replaces the invitee's name and drops the invited flag.
    const signedIn = await upsertOnLogin(E, named.email, "Alex Rivera");
    expect(signedIn?.name).toBe("Alex Rivera");
    expect(await search("broo")).toEqual([]);
    const afterSignIn = await search("rivera");
    expect(afterSignIn).toEqual([
      expect.objectContaining({
        id: named.id,
        name: "Alex Rivera",
        canRead: true,
      }),
    ]);
    expect(afterSignIn[0]?.invited).toBeUndefined();
  });

  it("a display name marks someone who cannot read the page as canRead: false (#3376 part 2)", async () => {
    const id = await page([editor]);
    const res = await api(app, R.artifactMentionCandidates(id), owner.cookie, {
      method: "POST",
      body: { q: "jordan" },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as MentionCandidates).items).toEqual([
      expect.objectContaining({ id: target.userId, canRead: false }),
    ]);
  });

  it("a team-visible page offers a member with no share", async () => {
    const id = await page([]);
    await api(app, R.artifact(id), owner.cookie, {
      method: "PATCH",
      body: { visibility: "team" },
    });
    expect(await find(id, owner, "jordan")).toEqual([target.userId]);
  });

  it("empty AUTH_DOMAINS: an invited editor with any address is not silenced", async () => {
    const gm = await mk("inv-editor2", "Gale Mail", "gmail.test");
    const id = await page([gm, target]);
    expect(await find(id, gm, "jordan")).toEqual([target.userId]);
  });

  it.todo("AUTH_DOMAINS outsider editors: separate call (#2559)");
});
