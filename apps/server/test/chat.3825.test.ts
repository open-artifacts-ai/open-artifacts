// #3825: who may write in a page's chat, and how the page says so (can.chat).
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

const mk = (p: string, role: "member" | "guest" | "owner" = "member") =>
  login(`${p}-${tag}@x.com`, role);

async function mkPage(owner: Awaited<ReturnType<typeof login>>) {
  const member = await getUser(E, owner.userId);
  const a = await publish(
    E,
    member as never,
    { title: "doc", format: "html", content: "<p>x</p>" } as never,
    null,
    undefined,
    "create",
  );
  return a.id;
}

const share = (
  id: string,
  owner: { cookie: string },
  email: string,
  role: "viewer" | "commenter",
) =>
  api(app, R.shares(id), owner.cookie, {
    method: "PUT",
    body: { email, role },
  });

const can = async (id: string, cookie: string) =>
  (
    (await (await api(app, R.artifact(id), cookie)).json()) as {
      can?: { chat?: boolean; comment?: boolean; readComments?: boolean };
    }
  ).can;

describe("can.chat (#3825)", () => {
  it("a member with only a viewer share (private page) cannot read or send chat, and is told so (#4201)", async () => {
    const owner = await mk("own");
    const id = await mkPage(owner);
    const viewer = await mk("view");
    expect((await share(id, owner, `view-${tag}@x.com`, "viewer")).status).toBe(
      200,
    );
    expect((await api(app, R.chat(id), viewer.cookie)).status).toBe(404);
    expect(
      (
        await api(app, R.chat(id), viewer.cookie, {
          method: "POST",
          body: { text: "hello" },
        })
      ).status,
    ).toBe(404);
    const c = await can(id, viewer.cookie);
    expect(c?.readComments).toBe(false);
    expect(c?.chat).toBe(false);
    expect(c?.comment).toBe(false);
  });

  it("a restricted member with a commenter share reads chat but cannot send (can.readComments=true, can.chat=false, POST 404) (#3825, #4201)", async () => {
    const owner = await mk("own-ro");
    const id = await mkPage(owner);
    const restricted = await mk("ro");
    await E.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(restricted.userId)
      .run();
    expect(
      (await share(id, owner, `ro-${tag}@x.com`, "commenter")).status,
    ).toBe(200);
    expect((await api(app, R.chat(id), restricted.cookie)).status).toBe(200);
    expect(
      (
        await api(app, R.chat(id), restricted.cookie, {
          method: "POST",
          body: { text: "hello" },
        })
      ).status,
    ).toBe(404);
    const c = await can(id, restricted.cookie);
    expect(c?.readComments).toBe(true);
    expect(c?.chat).toBe(false);
    expect(c?.comment).toBe(false);
  });

  it("a viewer share on a team-visible page: can.chat and POST agree (inherited team access)", async () => {
    const owner = await mk("own6");
    const id = await mkPage(owner);
    const viewer = await mk("tview");
    await share(id, owner, `tview-${tag}@x.com`, "viewer");
    await api(app, R.artifact(id), owner.cookie, {
      method: "PATCH",
      body: { visibility: "team" },
    });
    const c = await can(id, viewer.cookie);
    expect(c?.chat).toBe(true);
    expect(c?.comment).toBe(true);
    expect(
      (
        await api(app, R.chat(id), viewer.cookie, {
          method: "POST",
          body: { text: "hello" },
        })
      ).status,
    ).toBe(201);
  });

  it("a viewer share on a private page in a space where the caller has a role: can.chat and POST agree (inherited space access)", async () => {
    const owner = await mk("own7");
    const id = await mkPage(owner);
    const viewer = await mk("sview");
    await share(id, owner, `sview-${tag}@x.com`, "viewer");
    // Denied control first: private page, viewer share, no space role.
    expect((await can(id, viewer.cookie))?.chat).toBe(false);
    const spaceId = `sp_${newId().slice(0, 10)}`;
    await E.DB.prepare(
      "insert into spaces (id, kind, name, created_at) values (?, 'shared', ?, ?)",
    )
      .bind(spaceId, `Chat ${tag}`, Date.now())
      .run();
    await E.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'viewer', 'manual', ?)",
    )
      .bind(spaceId, viewer.userId, Date.now())
      .run();
    await E.DB.prepare("update artifacts set space_id = ? where id = ?")
      .bind(spaceId, id)
      .run();
    const c = await can(id, viewer.cookie);
    expect(c?.chat).toBe(true);
    expect(c?.comment).toBe(true);
    expect(
      (
        await api(app, R.chat(id), viewer.cookie, {
          method: "POST",
          body: { text: "hello" },
        })
      ).status,
    ).toBe(201);
  });

  it("a commenter share can write in the chat", async () => {
    const owner = await mk("own2");
    const id = await mkPage(owner);
    const commenter = await mk("comm");
    await share(id, owner, `comm-${tag}@x.com`, "commenter");
    expect((await can(id, commenter.cookie))?.chat).toBe(true);
    expect(
      (
        await api(app, R.chat(id), commenter.cookie, {
          method: "POST",
          body: { text: "hello" },
        })
      ).status,
    ).toBe(201);
  });

  it("with comments off and chat on, the owner can write in the chat but not comment", async () => {
    const owner = await mk("own3");
    const id = await mkPage(owner);
    await E.DB.prepare(
      "update artifacts set comments = 0, chat = 1 where id = ?",
    )
      .bind(id)
      .run();
    const c = await can(id, owner.cookie);
    expect(c?.chat).toBe(true);
    expect(c?.comment).toBe(false);
  });

  it("a guest never can.chat, even with a commenter share", async () => {
    const owner = await mk("own4");
    const id = await mkPage(owner);
    const guest = await mk("gst", "guest");
    await share(id, owner, `gst-${tag}@x.com`, "commenter");
    expect((await can(id, guest.cookie))?.chat).toBe(false);
  });

  it("a signed-out visitor never can.chat", async () => {
    const owner = await mk("own5");
    const id = await mkPage(owner);
    await api(app, R.artifact(id), owner.cookie, {
      method: "PATCH",
      body: { visibility: "public" },
    });
    const res = await api(app, R.artifact(id), "");
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { can?: { chat?: boolean } }).can?.chat ?? false,
    ).toBe(false);
  });
});
