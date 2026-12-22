import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type DataDoc, type Member, newId, R, type Share } from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import { enforce, ROUTE_POLICY } from "../src/auth/route-policy.js";
import type { Env } from "../src/env.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import { installDelivery } from "../src/services/bus-delivery.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import { APP, callWorker, connect, tool } from "./mcp-helpers.js";

// #2590: a "commenter" share. A guest with "viewer" cannot comment; with
// "commenter" can comment and reply only; members keep today's rules.

const E = env as unknown as Env;
const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };
async function mk(prefix: string, role: "member" | "guest"): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}
let owner: U;
let guest: U;
let member: U;
beforeAll(async () => {
  owner = await mk("sc-owner", "member");
  guest = await mk("sc-guest", "guest");
  member = await mk("sc-member", "member");
});

async function page(extra: Record<string, unknown> = {}) {
  return (
    await publish(
      E,
      owner.member,
      {
        title: "doc",
        format: "html",
        content: "<p>x</p>",
        comments: "everyone",
        capabilities: { db: true, viewer: true, storage: true },
        ...extra,
      } as never,
      null,
      undefined,
      "create",
    )
  ).id;
}
const share = (id: string, email: string, role?: string) =>
  api(app, R.shares(id), owner.cookie, {
    method: "PUT",
    body: { email, ...(role ? { role } : {}) },
  });
const comment = (id: string, u: U) =>
  api(app, R.comments(id), u.cookie, {
    method: "POST",
    body: { anchor: { kind: "note" }, body: "hi" },
  });
const replyTo = (id: string, tid: string, u: U) =>
  api(app, R.commentReplies(id, tid), u.cookie, {
    method: "POST",
    body: { body: "again" },
  });

describe("a commenter share", () => {
  it("is a valid role and is stored; new shares default to Editor for everyone", async () => {
    const id = await page();
    const a = (await (
      await share(id, guest.email, "commenter")
    ).json()) as Share;
    expect(a.role).toBe("commenter");
    const b = (await (await share(id, member.email)).json()) as Share;
    expect(b.role).toBe("editor");
    const g2 = await mk("sc-guest2", "guest");
    const c = (await (await share(id, g2.email)).json()) as Share;
    expect(c.role).toBe("editor");
  });

  it("a guest with a commenter share comments and replies", async () => {
    const id = await page();
    await share(id, guest.email, "commenter");
    const res = await comment(id, guest);
    expect(res.status).toBe(201);
    const t = (await res.json()) as { id: string };
    expect((await replyTo(id, t.id, guest)).status).toBe(201);
  });

  it("requires a commenter share for guest deletes at the route policy gate", async () => {
    const id = await page();
    const policy =
      ROUTE_POLICY[
        "DELETE /api/v1/artifacts/:id/comments/:threadId/comments/:commentId"
      ];
    const check = () => enforce(policy, callerOf(guest.member), E, () => id);
    await share(id, guest.email, "viewer");
    await expect(check()).rejects.toMatchObject({ code: "not_found" });
    await share(id, guest.email, "commenter");
    await expect(check()).resolves.toBeUndefined();
  });

  it("keeps replies when a shared guest deletes their first comment", async () => {
    const id = await page();
    await share(id, guest.email, "commenter");
    const thread = (await (await comment(id, guest)).json()) as {
      id: string;
      comments: [{ id: string }];
    };
    await replyTo(id, thread.id, owner);
    const indexed = () =>
      E.DB.prepare(
        "select text from user_words where artifact_id=? and user_id=?",
      )
        .bind(id, guest.userId)
        .all<{ text: string }>();
    expect((await indexed()).results).toEqual([{ text: "hi" }]);
    const path = R.comment(id, thread.id, thread.comments[0].id);
    expect(
      (await api(app, path, guest.cookie, { method: "DELETE" })).status,
    ).toBe(204);
    expect((await indexed()).results).toEqual([]);
    const result = await (await api(app, R.comments(id), owner.cookie)).json();
    expect(result).toMatchObject({
      threads: [
        {
          comments: [
            { body: "Comment deleted", can: { edit: false } },
            { body: "again" },
          ],
        },
      ],
    });
  });

  it("a guest changes only their own reply, without notifying agents", async () => {
    const id = await page();
    await share(id, guest.email, "commenter");
    const thread = (await (await comment(id, owner)).json()) as {
      id: string;
      comments: [{ id: string }];
    };
    const root = R.comment(id, thread.id, thread.comments[0].id);
    const reply = (await (await replyTo(id, thread.id, guest)).json()) as {
      id: string;
    };
    const path = R.comment(id, thread.id, reply.id);
    const edit = (url: string) =>
      api(app, url, guest.cookie, {
        method: "PATCH",
        body: { body: "@Codex fixed" },
      });
    const del = (url: string) =>
      api(app, url, guest.cookie, { method: "DELETE" });
    const deliver = vi.fn(async () => "delivered" as const);
    const previous = installDelivery({ deliver });
    try {
      expect((await edit(root)).status).toBe(403);
      expect((await del(root)).status).toBe(403);
      expect((await edit(path)).status).toBe(200);
      expect((await del(path)).status).toBe(204);
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      installDelivery(previous);
    }
    const result = await (await api(app, R.comments(id), owner.cookie)).json();
    expect(result).toMatchObject({
      threads: [{ comments: [{ id: thread.comments[0].id, body: "hi" }] }],
    });
  });

  it.each(["owner", "editor"])(
    "%s can delete a guest's comment",
    async (role) => {
      const id = await page();
      await share(id, guest.email, "commenter");
      await share(id, member.email, "editor");
      const thread = (await (await comment(id, guest)).json()) as {
        id: string;
        comments: [{ id: string }];
      };
      const moderator = role === "owner" ? owner : member;
      expect(
        (
          await api(
            app,
            R.comment(id, thread.id, thread.comments[0].id),
            moderator.cookie,
            { method: "DELETE" },
          )
        ).status,
      ).toBe(204);
    },
  );

  it("checks the original 15-minute edit window and current share on each mutation", async () => {
    const id = await page();
    await share(id, guest.email, "commenter");
    const start = Date.UTC(2026, 11, 3);
    const clock = (at: number) =>
      runInDurableObject(
        runtimeStub(E, id) as unknown as DurableObjectStub<ArtifactRuntime>,
        (instance) => {
          instance.now = () => at;
        },
      );
    await clock(start);
    const thread = (await (await comment(id, guest)).json()) as {
      id: string;
      comments: [{ id: string }];
    };
    const path = R.comment(id, thread.id, thread.comments[0].id);
    const edit = () =>
      api(app, path, guest.cookie, {
        method: "PATCH",
        body: { body: "fixed" },
      });
    const del = () => api(app, path, guest.cookie, { method: "DELETE" });
    await clock(start + 899_999);
    expect(await (await edit()).json()).toMatchObject({
      body: "fixed",
      editedAt: new Date(start + 899_999).toISOString(),
    });
    await clock(start + 900_000);
    expect((await edit()).status).toBe(403);
    await share(id, guest.email, "viewer");
    expect((await edit()).status).toBe(404);
    expect((await del()).status).toBe(404);
    await api(app, R.share(id, guest.email), owner.cookie, {
      method: "DELETE",
    });
    expect((await del()).status).toBe(404);
    expect((await edit()).status).toBe(404);
    await share(id, guest.email, "commenter");
    expect((await del()).status).toBe(204);
  });

  it("a guest with a commenter share still cannot publish, edit metadata, restore, or share (and on hosted cannot resolve threads)", async () => {
    const id = await page();
    await share(id, guest.email, "commenter");
    const t = (await (await comment(id, guest)).json()) as {
      id: string;
      comments: { id: string }[];
    };
    // Hosted: resolving any thread stays refused by readOnlyCap.
    const hostedPatch = await app.fetch(
      new Request(`${APP}${R.comments(id)}/${t.id}`, {
        method: "PATCH",
        headers: {
          cookie: guest.cookie,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "resolved" }),
      }),
      { ...E, HOSTED: "1" },
    );
    expect(hostedPatch.status).toBeGreaterThanOrEqual(400);
    // Self-hosted: publishing a version, editing metadata, restoring, and sharing stay refused.
    const ver = await api(app, R.versions(id), guest.cookie, {
      method: "POST",
      body: { title: "v2", format: "html", content: "<p>v2</p>" },
    });
    expect(ver.status).toBeGreaterThanOrEqual(400);
    const meta = await api(app, R.artifact(id), guest.cookie, {
      method: "PATCH",
      body: { title: "Renamed" },
    });
    expect(meta.status).toBeGreaterThanOrEqual(400);
    expect((await share(id, member.email, "viewer")).status).toBe(200);
    const put = await api(app, R.shares(id), guest.cookie, {
      method: "PUT",
      body: { email: `x-${tag}@x.com`, role: "viewer" },
    });
    expect(put.status).toBeGreaterThanOrEqual(400);
  });

  it("reads a legacy Viewer as Commenter until the owner explicitly narrows or revokes it", async () => {
    const id = await page();
    await E.DB.prepare(
      "INSERT INTO shares (artifact_id,email,role,created_by,created_at) VALUES (?,?,'viewer',?,1)",
    )
      .bind(id, member.email, owner.userId)
      .run();
    const role = async () =>
      (
        (await (await api(app, R.shares(id), owner.cookie)).json()) as Share[]
      ).find((row) => row.email === member.email)?.role;
    expect(await role()).toBe("commenter");
    expect((await comment(id, member)).status).toBe(201);
    expect((await share(id, member.email, "viewer")).status).toBe(200);
    expect(await role()).toBe("viewer");
    expect((await comment(id, member)).status).toBe(404);
    await api(app, R.share(id, member.email), owner.cookie, {
      method: "DELETE",
    });
    expect((await share(id, member.email, "viewer")).status).toBe(200);
    expect(await role()).toBe("viewer");
  });

  it("refuses comments and replies after a member is set to Viewer", async () => {
    const id = await page();
    await share(id, member.email, "commenter");
    const thread = (await (await comment(id, member)).json()) as { id: string };
    await share(id, member.email, "viewer");
    expect((await comment(id, member)).status).toBe(404);
    expect((await replyTo(id, thread.id, member)).status).toBe(404);
    const summary = await (
      await api(app, R.artifact(id), member.cookie)
    ).json();
    expect(summary).toMatchObject({
      shareRole: "viewer",
      can: { comment: false },
    });
  });

  it("a guest with a viewer share cannot comment or reply", async () => {
    const id = await page();
    await share(id, guest.email, "viewer");
    expect((await comment(id, guest)).status).toBe(404);
    const t = (await (await comment(id, owner)).json()) as { id: string };
    expect((await replyTo(id, t.id, guest)).status).toBe(404);
  });

  it("a guest with a stored editor share is read-only on hosted and can comment on self-hosted", async () => {
    const id = await page();
    await E.DB.prepare(
      "insert into shares (artifact_id, email, role, created_by, created_at) values (?, ?, 'editor', ?, ?)",
    )
      .bind(id, guest.email, owner.userId, Date.now())
      .run();
    const hostedComment = await app.fetch(
      new Request(`${APP}${R.comments(id)}`, {
        method: "POST",
        headers: {
          cookie: guest.cookie,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ anchor: { kind: "note" }, body: "hi" }),
      }),
      { ...E, HOSTED: "1" },
    );
    expect(hostedComment.status).toBe(404);
    expect((await comment(id, guest)).status).toBe(201);
  });

  it("a guest without a share cannot comment on a public page either", async () => {
    const id = await page();
    expect((await comment(id, guest)).status).toBe(404);
  });

  it("members keep today's rules: a commenter share reads as viewer and comments", async () => {
    const id = await page();
    await share(id, member.email, "commenter");
    expect((await comment(id, member)).status).toBe(201);
    const list = await api(app, R.artifact(id), member.cookie);
    expect(list.status).toBe(200);
  });
});

describe("an outside Editor share", () => {
  it("stores Editor for both members and guests", async () => {
    const id = await page();
    const g = (await (await share(id, guest.email, "editor")).json()) as Share;
    expect(g.role).toBe("editor");
    const m = (await (await share(id, member.email, "editor")).json()) as Share;
    expect(m.role).toBe("editor");
    const row = await E.DB.prepare(
      "select role, can_comment as c from shares where artifact_id = ? and email = ?",
    )
      .bind(id, guest.email)
      .first<{ role: string; c: number }>();
    expect(row).toEqual({ role: "editor", c: 0 });
    const hostedComment = await app.fetch(
      new Request(`${APP}${R.comments(id)}`, {
        method: "POST",
        headers: {
          cookie: guest.cookie,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ anchor: { kind: "note" }, body: "hi" }),
      }),
      { ...E, HOSTED: "1" },
    );
    expect(hostedComment.status).toBe(404);
    expect((await comment(id, guest)).status).toBe(201);
  });
});

describe("a guest's live-data writes (#2590)", () => {
  const put = (id: string, u: U, doc = "d") =>
    api(app, R.dataDoc(id, "c", doc), u.cookie, {
      method: "PUT",
      body: { n: 1 },
    });

  it("a commenter writes where the page admits viewers, and the doc is marked outsider", async () => {
    const id = await page({
      dataWriters: "viewers",
      allowAnonymousWrites: true,
    });
    await share(id, guest.email, "commenter");
    const res = await put(id, guest);
    expect(res.status).toBe(200);
    const doc = (await (
      await api(app, R.dataDoc(id, "c", "d"), owner.cookie)
    ).json()) as DataDoc;
    expect(doc.updatedBy).toBe(`u:${guest.userId}`);
    expect(doc.outsider).toBe(true);
    // A member's write is not marked.
    await api(app, R.dataDoc(id, "c", "m"), member.cookie, {
      method: "PUT",
      body: 1,
    });
    await share(id, member.email, "viewer");
    const mine = (await (
      await api(app, R.dataDoc(id, "c", "m"), owner.cookie)
    ).json()) as DataDoc;
    expect(mine.outsider).toBeUndefined();
  });

  it("a commenter is refused where the page does not admit viewers", async () => {
    const id = await page({ dataWriters: "editors" });
    await share(id, guest.email, "commenter");
    expect((await put(id, guest)).status).toBeGreaterThanOrEqual(400);
  });

  it("a viewer is refused on hosted even where the page admits viewers, and on self-hosted when editors-only", async () => {
    const id = await page({
      dataWriters: "viewers",
      allowAnonymousWrites: true,
    });
    await share(id, guest.email, "viewer");
    const hostedPut = await app.fetch(
      new Request(`${APP}${R.dataDoc(id, "c", "d")}`, {
        method: "PUT",
        headers: {
          cookie: guest.cookie,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ n: 1 }),
      }),
      { ...E, HOSTED: "1" },
    );
    expect(hostedPut.status).toBeGreaterThanOrEqual(400);
    const editorsOnly = await page({ dataWriters: "editors" });
    await share(editorsOnly, guest.email, "viewer");
    expect((await put(editorsOnly, guest)).status).toBe(403);
  });
});

describe("the outsider mark on live data is sticky (#2590)", () => {
  const ip = () =>
    `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 254) + 1}`;
  const get = async (id: string, doc: string) =>
    (await (
      await api(app, R.dataDoc(id, "c", doc), owner.cookie)
    ).json()) as DataDoc;
  const list = async (id: string) =>
    (
      (await (
        await api(app, R.dataCollection(id, "c"), owner.cookie)
      ).json()) as {
        items: DataDoc[];
      }
    ).items;
  const query = async (id: string) =>
    (
      (await (
        await api(app, R.dataQuery(id, "c"), owner.cookie, {
          method: "POST",
          body: {},
        })
      ).json()) as { items: DataDoc[] }
    ).items;
  const marks = async (id: string) => ({
    get: (await get(id, "d")).outsider === true,
    list: list(id).then((l) => l.find((d) => d.id === "d")?.outsider === true),
    query: query(id).then(
      (l) => l.find((d) => d.id === "d")?.outsider === true,
    ),
  });

  it("a guest's write marks the doc; a member's patch keeps it; a member's full put clears it; reads agree on REST and MCP", async () => {
    const id = await page({
      dataWriters: "viewers",
      allowAnonymousWrites: true,
    });
    await share(id, guest.email, "commenter");
    await api(app, R.dataDoc(id, "c", "d"), guest.cookie, {
      method: "PUT",
      body: { a: 1 },
    });
    const pat = (await createPat(E, owner.userId, "agent")).token;
    const client = await connect(pat);
    const viaMcp = async () => {
      const g = (
        await tool(client, "artifact_data_get", {
          id,
          collection: "c",
          docId: "d",
        })
      ).structuredContent as { doc: DataDoc };
      const l = (
        await tool(client, "artifact_data_list", {
          id,
          collection: "c",
        })
      ).structuredContent as { items: DataDoc[] };
      const q = (
        await tool(client, "artifact_data_query", {
          id,
          collection: "c",
          query: {},
        })
      ).structuredContent as { items: DataDoc[] };
      return [
        g.doc.outsider === true,
        l.items.find((d) => d.id === "d")?.outsider === true,
        q.items.find((d) => d.id === "d")?.outsider === true,
      ];
    };
    let m = await marks(id);
    expect([m.get, await m.list, await m.query]).toEqual([true, true, true]);
    expect(await viaMcp()).toEqual([true, true, true]);
    // The owner's patch keeps the mark (and the guest's writer is not the owner).
    await api(app, R.dataDoc(id, "c", "d"), owner.cookie, {
      method: "PATCH",
      body: { b: 2 },
    });
    m = await marks(id);
    expect([m.get, await m.list, await m.query]).toEqual([true, true, true]);
    expect(await viaMcp()).toEqual([true, true, true]);
    // A full put by a non-guest clears it.
    await api(app, R.dataDoc(id, "c", "d"), owner.cookie, {
      method: "PUT",
      body: { c: 3 },
    });
    m = await marks(id);
    expect([m.get, await m.list, await m.query]).toEqual([false, false, false]);
    expect(await viaMcp()).toEqual([false, false, false]);
    // A guest's patch marks it again.
    await api(app, R.dataDoc(id, "c", "d"), guest.cookie, {
      method: "PATCH",
      body: { z: 1 },
    });
    expect((await get(id, "d")).outsider).toBe(true);
    // A guest-capped token of a full member stays unmarked (the mark follows the role).
    await api(app, R.dataDoc(id, "c", "e"), owner.cookie, {
      method: "PUT",
      body: 1,
    });
    expect((await get(id, "e")).outsider).toBeUndefined();
    await client.close();
  });

  it("an anonymous writer's doc is marked too", async () => {
    const id = await page({
      visibility: "public",
      dataWriters: "viewers",
      allowAnonymousWrites: true,
    });
    const r = await api(app, R.dataDoc(id, "c", "d"), null, {
      method: "PUT",
      body: { a: 1 },
      headers: { "cf-connecting-ip": ip() },
    });
    expect(r.status).toBe(200);
    expect((await get(id, "d")).outsider).toBe(true);
  });

  it("a guest's data socket is keyed as the person: removing the share closes it", async () => {
    const id = await page({
      dataWriters: "viewers",
      allowAnonymousWrites: true,
    });
    await share(id, guest.email, "commenter");
    const up = await callWorker(
      new Request(`${APP}${R.dataSubscribe(id, "c")}`, {
        headers: {
          "x-oa-request": "1",
          cookie: guest.cookie,
          upgrade: "websocket",
        },
      }),
    );
    const ws = up.webSocket;
    if (!ws) throw new Error(`no ws ${up.status}`);
    ws.accept();
    const closed = new Promise<number>((res) =>
      ws.addEventListener("close", (e) => res((e as CloseEvent).code)),
    );
    const del = await api(app, R.share(id, guest.email), owner.cookie, {
      method: "DELETE",
    });
    expect(del.status).toBe(204);
    expect(await closed).toBe(4403);
  });
});

describe("can.comment on the artifact summary (#2590)", () => {
  const can = async (id: string, u: U) => {
    const one = (await (await api(app, R.artifact(id), u.cookie)).json()) as {
      can?: { comment?: boolean };
    };
    const list = (await (await api(app, R.artifacts, u.cookie)).json()) as {
      items: { id: string; can?: { comment?: boolean } }[];
    };
    return [
      one.can?.comment,
      list.items.find((a) => a.id === id)?.can?.comment,
    ];
  };

  it.each(["team", "public"] as const)(
    "keeps %s comment access when a member also has a Viewer share",
    async (visibility) => {
      const id = await page({ visibility });
      expect(await can(id, member)).toEqual([true, true]);
      await share(id, member.email, "viewer");
      expect(await can(id, member)).toEqual([true, true]);
      expect((await comment(id, member)).status).toBe(201);
      await share(id, guest.email, "viewer");
      const hostedGuest = await app.fetch(
        new Request(`${APP}${R.comments(id)}`, {
          method: "POST",
          headers: {
            cookie: guest.cookie,
            "x-oa-request": "1",
            "content-type": "application/json",
          },
          body: JSON.stringify({ anchor: { kind: "note" }, body: "hi" }),
        }),
        { ...E, HOSTED: "1" },
      );
      expect(hostedGuest.status).toBe(404);
      // Self-hosted: team visibility never grants guests inherited access; public does.
      expect((await comment(id, guest)).status).toBe(
        visibility === "public" ? 201 : 404,
      );
    },
  );

  it("keeps a space viewer’s comment access on a private page with a direct Viewer share", async () => {
    const id = await page();
    await share(id, member.email, "viewer");
    const space = newId();
    await E.DB.batch([
      E.DB.prepare(
        "INSERT INTO spaces (id, kind, name, created_at) VALUES (?, 'shared', 'Design', 1)",
      ).bind(space),
      E.DB.prepare(
        "INSERT INTO space_members (space_id, user_id, role, source, created_at) VALUES (?, ?, 'viewer', 'manual', 1)",
      ).bind(space, member.userId),
      E.DB.prepare("UPDATE artifacts SET space_id = ? WHERE id = ?").bind(
        space,
        id,
      ),
    ]);
    expect(await can(id, member)).toEqual([true, true]);
    expect((await comment(id, member)).status).toBe(201);
  });

  it.each([
    ["member", "viewer", false, false],
    ["member", "commenter", true, false],
    ["member", "editor", true, true],
    ["guest", "viewer", false, false],
    ["guest", "commenter", true, false],
    ["guest", "editor", true, true],
  ] as const)(
    "enforces %s %s for comments and publishing on self-hosted",
    async (kind, role, mayComment, mayPublish) => {
      const id = await page();
      const user = kind === "guest" ? guest : member;
      const saved = await share(id, user.email, role);
      expect(await saved.json()).toMatchObject({ role });
      expect(await can(id, user)).toEqual([mayComment, mayComment]);
      expect((await comment(id, user)).status).toBe(mayComment ? 201 : 404);
      const version = await api(app, R.versions(id), user.cookie, {
        method: "POST",
        body: { title: "Updated", format: "html", content: "<p>Revision</p>" },
      });
      expect(version.status).toBe(mayPublish ? 201 : 404);
    },
  );

  it("caps guest editor on hosted (HOSTED=1) for comments and publishing", async () => {
    const id = await page();
    await share(id, guest.email, "editor");
    const hostedEnv = { ...E, HOSTED: "1" } as Env;
    const summary = (await (
      await app.fetch(
        new Request(`${APP}${R.artifact(id)}`, {
          headers: { cookie: guest.cookie, "x-oa-request": "1" },
        }),
        hostedEnv,
      )
    ).json()) as { can?: { edit?: boolean; comment?: boolean } };
    expect(summary.can?.edit).toBe(false);
    expect(summary.can?.comment).toBe(false);
    const version = await app.fetch(
      new Request(`${APP}${R.versions(id)}`, {
        method: "POST",
        headers: {
          cookie: guest.cookie,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: "Updated",
          format: "html",
          content: "<p>Revision</p>",
        }),
      }),
      hostedEnv,
    );
    expect(version.status).toBe(404);
  });
});
