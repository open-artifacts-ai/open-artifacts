// #2921: mute one of your own agents from a thread's agents list, and one of
// your own connections from Settings. The server resolves both: no identity id
// reaches a page reader, and nobody can mute through another member's grant.
import { env } from "cloudflare:workers";
import {
  type ArtifactAgent,
  type CommentThread,
  type InboxMute,
  type InboxMutes,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { follow } from "../src/services/follows.js";
import { agentMuteKeys } from "../src/services/push.js";
import { getUser } from "../src/services/users.js";
import { connectBusAgents } from "./bus/helpers.js";
import { listenEachOther } from "./held-listens.js";
import { api, login } from "./helpers.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();
const IDN = `id-mute-${tag}`;

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(prefix: string): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, "member");
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}
const mute = (u: U, body: unknown) =>
  api(app, R.meInboxMutes, u.cookie, { method: "POST", body });
const mutes = async (u: U) =>
  (await (await api(app, R.meInboxMutes, u.cookie)).json()) as InboxMutes;

let owner: U;
let editor: U;
let outsider: U;
beforeAll(async () => {
  owner = await mk("m-owner");
  editor = await mk("m-editor");
  outsider = await mk("m-out");
  await listenEachOther(E, [owner.userId, editor.userId]);
  await connectBusAgents(owner.userId, [
    { identityId: IDN, namespace: "ns-owner", name: "Claude" },
  ]);
});

/** A page the editor can also edit, the owner's Claude in a thread on it. */
async function thread() {
  const a = await publish(
    E,
    owner.member,
    {
      title: "doc",
      format: "html",
      content: "<p>x</p>",
      comments: "everyone",
    } as never,
    null,
    undefined,
    "create",
  );
  await api(app, R.shares(a.id), owner.cookie, {
    method: "PUT",
    body: { email: editor.email, role: "editor" },
  });
  await follow(
    E,
    owner.userId,
    { namespace: "ns-owner", name: "Claude" },
    a.id,
  );
  const roster = (await (
    await api(app, R.artifactAgents(a.id), owner.cookie)
  ).json()) as ArtifactAgent[];
  const key = roster.find((x) => x.name.startsWith("Claude"))?.key;
  if (!key) throw new Error("no Claude");
  const t = (await (
    await api(app, R.comments(a.id), owner.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "hi", mentions: [{ key }] },
    })
  ).json()) as CommentThread;
  return {
    key,
    body: { kind: "agent", artifactId: a.id, threadId: t.id, agentKey: key },
    artifactId: a.id,
  };
}
const agentsAs = async (u: U, artifactId: string) =>
  (
    (await (await api(app, R.comments(artifactId), u.cookie)).json()) as {
      threads: CommentThread[];
    }
  ).threads[0]?.agents ?? [];

describe("#2921 mute from a thread's agents", () => {
  it("canMute on the viewer's own agent only; no comment payload carries an identity id", async () => {
    const t = await thread();
    const flags = async (u: U) =>
      (await agentsAs(u, t.artifactId)).map((a) => [a.canMute, a.muted]);
    expect(await flags(owner)).toEqual([[true, undefined]]);
    expect(await flags(editor)).toEqual([[undefined, undefined]]);
    for (const u of [owner, editor]) {
      const body = await (
        await api(app, R.comments(t.artifactId), u.cookie)
      ).text();
      expect(body).not.toContain(IDN);
    }
  });

  it("the owner mutes their agent by thread and key; the thread then says muted; unmute by id or by the same body", async () => {
    const t = await thread();
    const r = await mute(owner, t.body);
    expect(r.status).toBe(200);
    const m = (await r.json()) as InboxMute;
    expect(m).toEqual({ kind: "agent", id: IDN, name: "Claude" });
    expect((await mutes(owner)).items).toContainEqual(m);
    // Reloading the thread shows it muted (state from the server, not the tab).
    expect((await agentsAs(owner, t.artifactId))[0]?.muted).toBe(true);
    expect((await agentsAs(editor, t.artifactId))[0]?.muted).toBeUndefined();
    // Again: a no-op with the same answer.
    expect(await (await mute(owner, t.body)).json()).toEqual(m);
    expect(
      (
        await api(app, R.meInboxMute("agent", m.id), owner.cookie, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect((await mutes(owner)).items).not.toContainEqual(m);
    // By the body: the page never needs the id.
    await mute(owner, t.body);
    const del = (u: U, body: unknown) =>
      api(app, R.meInboxMutes, u.cookie, { method: "DELETE", body });
    expect((await del(editor, t.body)).status).toBe(404);
    expect((await mutes(owner)).items).toContainEqual(m);
    expect((await del(owner, t.body)).status).toBe(204);
    expect((await mutes(owner)).items).not.toContainEqual(m);
    expect((await agentsAs(owner, t.artifactId))[0]?.muted).toBeUndefined();
  });

  it("another member's agent, an unknown key, a wrong thread or a page they can't read are all 404", async () => {
    const t = await thread();
    const { body } = t;
    // The editor reads the page and sees the chip, but it isn't theirs.
    expect((await mute(editor, body)).status).toBe(404);
    expect((await mute(outsider, body)).status).toBe(404);
    expect(
      (await mute(owner, { ...body, agentKey: "agent:nope" })).status,
    ).toBe(404);
    expect((await mute(owner, { ...body, threadId: "nope" })).status).toBe(404);
    expect(
      (
        await mute(owner, {
          ...body,
          agentKey: `role:${"a".repeat(16)}:${"0".repeat(32)}`,
        })
      ).status,
    ).toBe(404);
    for (const u of [editor, outsider])
      expect(JSON.stringify(await mutes(u))).not.toContain(IDN);
  });
});

describe("#2921 mute a connection", () => {
  async function grantOf(u: U, clientName: string) {
    const grantId = `gr${newId().replace(/[^A-Za-z0-9]/g, "")}`;
    await env.OAUTH_KV.put(
      `grant:${u.userId}:${grantId}`,
      JSON.stringify({
        id: grantId,
        clientId: `client-${grantId}`,
        userId: u.userId,
        scope: [],
        metadata: { clientName },
        createdAt: Math.floor(Date.now() / 1000),
      }),
    );
    return grantId;
  }

  it("their own grant: stored as g:<grantId> with the app's name", async () => {
    const grantId = await grantOf(owner, "Claude Desktop");
    const r = await mute(owner, { kind: "agent", grantId });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      kind: "agent",
      id: `g:${grantId}`,
      name: "Claude Desktop",
    });
  });

  it("another member's grant, an unknown one or a bad id are refused", async () => {
    const grantId = await grantOf(owner, "Theirs");
    expect((await mute(editor, { kind: "agent", grantId })).status).toBe(404);
    expect((await mute(owner, { kind: "agent", grantId: "nope" })).status).toBe(
      404,
    );
    expect(
      (await mute(owner, { kind: "agent", grantId: `${grantId}:x` })).status,
    ).toBe(400);
    expect((await mute(owner, { kind: "page", grantId })).status).toBe(400);
    expect(JSON.stringify(await mutes(editor))).not.toContain(grantId);
  });
});

describe("agentMuteKeys", () => {
  it("the identity and a grant connection; never a token; null for a person", () => {
    const agent = (via: string | null, identityId?: string) => ({
      kind: "user" as const,
      ref: "u",
      agent: {
        name: "A",
        via,
        ...(identityId
          ? { identity: { identityId, name: "A", kind: "claude" } }
          : {}),
      },
    });
    expect(agentMuteKeys(agent("g:abc", "idn"))).toBe("idn g:abc");
    expect(agentMuteKeys(agent("g:abc"))).toBe("g:abc");
    expect(agentMuteKeys(agent("t:tok", "idn"))).toBe("idn");
    expect(agentMuteKeys(agent("t:tok"))).toBeNull();
    expect(agentMuteKeys({ kind: "user", ref: "u" })).toBeNull();
    expect(agentMuteKeys(null)).toBeNull();
  });
});
