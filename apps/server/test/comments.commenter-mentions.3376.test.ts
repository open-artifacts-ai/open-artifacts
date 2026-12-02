// #3376: commenters can @-mention the page's readers (owner included) and their
// own agents; other people's agents stay owner/editor only; off-domain admins
// count as inside; guests and non-admin off-domain members stay outside.
import { env } from "cloudflare:workers";
import {
  type ArtifactAgent,
  type MentionCandidates,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { agentKey } from "../src/services/comment-agents.js";
import { isOutsideMember } from "../src/services/mention-guards.js";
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
let editor: U;
let commenter: U;
let offAdmin: U;
let offMember: U;
let guest: U;

beforeAll(async () => {
  owner = await mk("gerardo", "member", "team.test");
  await setProfile(owner, "Gerardo Owner", `ger-${tag}`);
  editor = await mk("ed", "member", "team.test");
  await setProfile(editor, "Ed Editor", `ed-${tag}`);
  commenter = await mk("leo", "member", "team.test");
  await setProfile(commenter, "Leo Commenter", `leo-${tag}`);
  offAdmin = await mk("admin-ext", "admin", "outside.test");
  await setProfile(offAdmin, "External Admin", `extadmin-${tag}`);
  offMember = await mk("mem-ext", "member", "outside.test");
  await setProfile(offMember, "External Member", `extmem-${tag}`);
  guest = await mk("gus", "guest", "outside.test");
  await setProfile(guest, "Gus Guest", `gus-${tag}`);
});

async function mkPage(
  shares: { user: U; role: "commenter" | "editor" }[] = [
    { user: editor, role: "editor" },
    { user: commenter, role: "commenter" },
    { user: offAdmin, role: "commenter" },
    { user: offMember, role: "commenter" },
    { user: guest, role: "commenter" },
  ],
): Promise<string> {
  const m = await getUser(E, owner.userId);
  if (!m) throw new Error("no owner");
  const { id } = await publish(
    E,
    m,
    {
      title: "Shared spec",
      format: "html",
      content: "<p>hi</p>",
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

async function addFollow(
  artifactId: string,
  userId: string,
  namespace: string,
  name: string,
): Promise<string> {
  await E.DB.prepare(
    "insert into follows (artifact_id, user_id, namespace, agent_name, created_at) values (?, ?, ?, ?, ?)",
  )
    .bind(artifactId, userId, namespace, name, Date.now())
    .run();
  return agentKey(artifactId, userId, { namespace, name });
}

describe("#3376: commenter mentions and off-domain admins", () => {
  it("commenter lists and mentions the page owner by name/handle without exposing email", async () => {
    const id = await mkPage();
    const res = await api(
      app,
      R.artifactMentionCandidates(id),
      commenter.cookie,
      { method: "POST", body: { q: "ger" } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as MentionCandidates;
    expect(body.items.map((i) => i.id)).toContain(owner.userId);
    expect(JSON.stringify(body)).not.toContain(owner.email);

    const post = await api(app, R.comments(id), commenter.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: `@ger-${tag} please check`,
        people: [owner.userId],
      },
    });
    expect(post.status).toBe(201);
  });

  it("commenter sees and mentions only their own agents; other people's agents are hidden and 403", async () => {
    const id = await mkPage();
    const ownerKey = await addFollow(id, owner.userId, "ns", "OwnerBot");
    const myKey = await addFollow(id, commenter.userId, "ns", "MyBot");

    // Commenter's GET /agents returns only MyBot, not OwnerBot
    const listRes = await api(app, R.artifactAgents(id), commenter.cookie);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as ArtifactAgent[];
    expect(list.map((a) => a.key)).toEqual([myKey]);

    // Editor still sees both agents
    const edRes = await api(app, R.artifactAgents(id), editor.cookie);
    expect(edRes.status).toBe(200);
    const edList = (await edRes.json()) as ArtifactAgent[];
    expect(edList.map((a) => a.key).sort()).toEqual([myKey, ownerKey].sort());

    // Commenter can mention their own agent
    const ownPost = await api(app, R.comments(id), commenter.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: "@MyBot take a look",
        mentions: [{ key: myKey }],
      },
    });
    expect(ownPost.status).toBe(201);

    // Commenter crafting a mention of the owner's agent is refused (403)
    const otherPost = await api(app, R.comments(id), commenter.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: "@OwnerBot wake up",
        mentions: [{ key: ownerKey }],
      },
    });
    expect(otherPost.status).toBe(403);
  });

  it("off-domain admin counts as inside when AUTH_DOMAINS is set; non-admin off-domain member stays outside", async () => {
    const envWithDomains: Env = { ...E, AUTH_DOMAINS: "team.test" };
    expect(await isOutsideMember(envWithDomains, offAdmin.userId)).toBe(false);
    expect(await isOutsideMember(envWithDomains, offMember.userId)).toBe(true);
    expect(await isOutsideMember(envWithDomains, guest.userId)).toBe(true);
    expect(await isOutsideMember(envWithDomains, commenter.userId)).toBe(false);

    const id = await mkPage();
    const adminBot = await addFollow(id, offAdmin.userId, "ns", "AdminBot");
    const memBot = await addFollow(id, offMember.userId, "ns", "MemBot");

    // Invoke app with AUTH_DOMAINS = "team.test"
    const req = (path: string, cookie: string, body?: unknown) =>
      api(
        app,
        path,
        cookie,
        body === undefined ? {} : { method: "POST", body },
        envWithDomains,
      );

    // Off-domain admin commenter gets reader candidates and own agents, and can post mention
    const adminCand = (await (
      await req(R.artifactMentionCandidates(id), offAdmin.cookie, { q: "ger" })
    ).json()) as MentionCandidates;
    expect(adminCand.items.map((i) => i.id)).toContain(owner.userId);
    const adminAgents = (await (
      await req(R.artifactAgents(id), offAdmin.cookie)
    ).json()) as ArtifactAgent[];
    expect(adminAgents.map((a) => a.key)).toEqual([adminBot]);
    const adminPost = await req(R.comments(id), offAdmin.cookie, {
      anchor: { kind: "note" },
      body: "@ger hi",
      people: [owner.userId],
    });
    expect(adminPost.status).toBe(201);

    // Non-admin off-domain member gets no candidates, no agents, and 403 on mention
    const memCand = (await (
      await req(R.artifactMentionCandidates(id), offMember.cookie, { q: "ger" })
    ).json()) as MentionCandidates;
    expect(memCand.items).toEqual([]);
    const memAgents = (await (
      await req(R.artifactAgents(id), offMember.cookie)
    ).json()) as ArtifactAgent[];
    expect(memAgents).toEqual([]);
    const memPost = await req(R.comments(id), offMember.cookie, {
      anchor: { kind: "note" },
      body: "@ger hi",
      people: [owner.userId],
    });
    expect(memPost.status).toBe(403);
    const memAgentPost = await req(R.comments(id), offMember.cookie, {
      anchor: { kind: "note" },
      body: "@MemBot hi",
      mentions: [{ key: memBot }],
    });
    expect(memAgentPost.status).toBe(403);
  });
});
