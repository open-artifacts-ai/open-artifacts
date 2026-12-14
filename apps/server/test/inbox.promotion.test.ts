import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import {
  type Inbox,
  type Me,
  type Member,
  type NotificationPrefs,
  newId,
  R,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { DEFAULT_PREFS } from "../src/services/notification-prefs.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import { close, connect, tool } from "./mcp-helpers.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(prefix: string): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, "member");
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

let owner: U;
let me: U;
let other: U;
beforeAll(async () => {
  owner = await mk("p-owner");
  me = await mk("p-me");
  other = await mk("p-other");
});

async function mkArtifact(readers: U[] = [me, other]) {
  const a = await publish(
    E,
    owner.member,
    { title: "doc", format: "html", content: "<p>x</p>" } as never,
    null,
    undefined,
    "create",
  );
  for (const u of readers)
    await api(app, R.shares(a.id), owner.cookie, {
      method: "PUT",
      body: { email: u.email, role: "commenter" },
    });
  return a.id;
}

const savePrefs = (u: U, over: Partial<NotificationPrefs>) =>
  api(app, R.meNotificationPrefs, u.cookie, {
    method: "PUT",
    body: { ...DEFAULT_PREFS, ...over },
  });

const inbox = async (u: U) => {
  const r = await api(app, R.meInbox, u.cookie);
  expect(r.status).toBe(200);
  return (await r.json()) as Inbox;
};

const meApi = async (u: U) => {
  const r = await api(app, R.me, u.cookie);
  expect(r.status).toBe(200);
  return (await r.json()) as Me;
};

async function insertItem(
  forUser: U,
  artId: string,
  kind: "reply" | "share",
  byUserId: string,
) {
  const id = newId();
  await E.DB.prepare(
    `insert into inbox_items (id, user_id, kind, level, key, artifact_id, actor, excerpt, created_at, read_at)
     values (?, ?, ?, 'update', ?, ?, ?, 'test item', ?, null)`,
  )
    .bind(
      id,
      forUser.userId,
      kind,
      `${kind}:${id}`,
      artId,
      JSON.stringify({ kind: "user", ref: byUserId, name: "test" }),
      Date.now(),
    )
    .run();
  return id;
}

describe("#4676: interrupt settings do not route inbox items", () => {
  let artId: string;

  beforeAll(async () => {
    artId = await mkArtifact();
    await insertItem(me, artId, "reply", other.userId);
    await insertItem(me, artId, "share", owner.userId);
  });

  it.each(["mentions", "everything", "none"] as const)(
    "keeps replies and shares in Updates for %s",
    async (interrupt) => {
      await savePrefs(me, { interrupt });
      for (const suffix of ["", "?unread=1"]) {
        const r = await api(app, R.meInbox + suffix, me.cookie);
        expect(r.status).toBe(200);
        const data = (await r.json()) as Inbox;
        expect(data.needsYou).toEqual([]);
        const items = data.updates.filter((i) => i.artifact?.id === artId);
        expect(items.map((i) => i.kind)).toEqual(
          expect.arrayContaining(["reply", "share"]),
        );
        expect(items.every((i) => i.level === "update")).toBe(true);
        expect(data.counts).toEqual({
          needsYou: 0,
          unreadUpdates: items.length,
        });
        expect((await meApi(me)).inbox).toMatchObject(data.counts);
      }
    },
  );

  it("viewer-only share is counted in /me unreadUpdates when interrupt=everything", async () => {
    const viewerOnly = await mk("p-viewer");
    const vArt = await publish(
      E,
      owner.member,
      { title: "view-only doc", format: "html", content: "<p>v</p>" } as never,
      null,
      undefined,
      "create",
    );
    await api(app, R.shares(vArt.id), owner.cookie, {
      method: "PUT",
      body: { email: viewerOnly.email, role: "viewer" },
    });
    await savePrefs(viewerOnly, { interrupt: "everything" });
    await insertItem(viewerOnly, vArt.id, "share", owner.userId);
    const data = await inbox(viewerOnly);
    const meData = await meApi(viewerOnly);
    expect(
      data.updates.some(
        (i) => i.kind === "share" && i.artifact?.id === vArt.id,
      ),
    ).toBe(true);
    expect(meData.inbox?.needsYou).toBe(0);
    expect(meData.inbox?.unreadUpdates).toBeGreaterThanOrEqual(1);
  });

  it("read all includes replies and shares at Everything", async () => {
    const u = await mk("p-read");
    const a = await mkArtifact([u]);
    await insertItem(u, a, "reply", owner.userId);
    await insertItem(u, a, "share", owner.userId);
    await savePrefs(u, { interrupt: "everything" });
    expect((await meApi(u)).inbox?.unreadUpdates).toBeGreaterThanOrEqual(2);
    expect(
      (await api(app, R.meInboxReadAll, u.cookie, { method: "POST" })).status,
    ).toBe(200);
    expect((await inbox(u)).counts).toEqual({ needsYou: 0, unreadUpdates: 0 });
    expect((await inbox(u)).updates.every((i) => i.readAt !== null)).toBe(true);
  });
});

describe("#4378: agent MCP add_comment with @handle lands in Updates", () => {
  const clients: Client[] = [];
  afterAll(async () => {
    await Promise.all(clients.map((c) => close(c)));
  });

  it("creates a person: mention in Updates and increments bell count under mentions, everything, and none", async () => {
    const recipient = await mk("p-mcp-human");
    const handle = `h${tag}`;
    const setHandle = await api(app, R.me, recipient.cookie, {
      method: "PATCH",
      body: { handle },
    });
    expect(setHandle.status).toBe(200);

    const a = await publish(
      E,
      recipient.member,
      {
        title: "mcp mention doc",
        format: "html",
        content: "<p>m</p>",
      } as never,
      null,
      undefined,
      "create",
    );
    const { token } = await createPat(env, recipient.userId, "mcp-agent");
    const client = await connect(token);
    clients.push(client);

    const res = await tool(client, "add_comment", {
      id: a.id,
      body: `Hey @${handle} please take a look when you can.`,
    });
    expect(res.isError).not.toBe(true);

    for (const mode of ["mentions", "everything", "none"] as const) {
      await savePrefs(recipient, { interrupt: mode });
      const data = await inbox(recipient);
      const meData = await meApi(recipient);
      expect(
        data.updates.some(
          (i) => i.kind === "mention" && i.artifact?.id === a.id,
        ),
      ).toBe(true);
      expect(meData.inbox?.needsYou).toBe(0);
      expect(meData.inbox?.unreadUpdates).toBeGreaterThanOrEqual(1);
    }
  });
});
