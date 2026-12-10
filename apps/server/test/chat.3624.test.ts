// #3624 slice 1A: a page's chat with its agent (storage, routes, access).
import { env } from "cloudflare:workers";
import { ChatSchema, newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { api, fetchAndWait, login } from "./helpers.js";
import { close, connect, tool } from "./mcp-helpers.js";
import { png } from "./picture-fixtures.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

const mk = (p: string, role: "member" | "guest" | "owner" = "member") =>
  login(`${p}-${tag}@x.com`, role);

async function mkPage(owner: Awaited<ReturnType<typeof login>>, over = {}) {
  const member = await getUser(E, owner.userId);
  const a = await publish(
    E,
    member as never,
    { title: "doc", format: "html", content: "<p>x</p>", ...over } as never,
    null,
    undefined,
    "create",
  );
  return a.id;
}

const chat = (id: string, cookie: string) =>
  api(app, R.chat(id), cookie, { method: "GET" });

const say = (id: string, cookie: string, body: unknown) =>
  api(app, R.chat(id), cookie, { method: "POST", body });

describe("a page's chat with its agent (#3624 slice 1A)", () => {
  it("reserves photos when chat is enabled independently of comments", async () => {
    const owner = await mk("photo");
    const id = await mkPage(owner);
    await E.DB.prepare(
      "update artifacts set comments = 0, chat = 1 where id = ?",
    )
      .bind(id)
      .run();
    const bytes = png();
    const res = await api(app, R.chatPictures(id), owner.cookie, {
      method: "POST",
      body: { type: "image/png", bytes: bytes.length },
    });
    expect(res.status).toBe(201);
    const { url, pictureId } = (await res.json()) as {
      url: string;
      pictureId: string;
    };
    const signed = new URL(url);
    const put = (query: string) =>
      fetchAndWait(
        app,
        new Request(`http://app.localhost${signed.pathname}${query}`, {
          method: "PUT",
          headers: { "content-length": String(bytes.length) },
          body: bytes as BodyInit,
        }),
      );
    expect((await put("")).status).toBe(404);
    expect((await put(signed.search)).status).toBe(200);
    const read = (cookie: string) =>
      api(app, R.chatPicture(id, pictureId), cookie);
    expect((await read(owner.cookie)).status).toBe(404);
    const pictures = [{ pictureId }];
    expect(
      (
        await say(id, owner.cookie, {
          text: "",
          pictures: [...pictures, ...pictures],
        })
      ).status,
    ).toBe(400);
    expect((await say(id, owner.cookie, { text: "", pictures })).status).toBe(
      201,
    );
    expect((await say(id, owner.cookie, { text: "", pictures })).status).toBe(
      400,
    );
    const list = ChatSchema.parse(await (await chat(id, owner.cookie)).json());
    expect(list.messages).toHaveLength(1);
    expect(list.messages[0]?.pictures?.[0]?.id).toBe(pictureId);
    const guest = await mk("photo-guest", "guest");
    expect((await read(guest.cookie)).status).toBe(404);
    await api(app, R.shares(id), owner.cookie, {
      method: "PUT",
      body: { email: `photo-guest-${tag}@x.com`, role: "viewer" },
    });
    expect((await read(guest.cookie)).status).toBe(404);
    await api(app, R.shares(id), owner.cookie, {
      method: "PUT",
      body: { email: `photo-guest-${tag}@x.com`, role: "commenter" },
    });
    expect((await read(guest.cookie)).status).toBe(200);
    expect(
      (
        await api(app, R.chatPictures(id), guest.cookie, {
          method: "POST",
          body: { type: "image/png", bytes: bytes.length },
        })
      ).status,
    ).toBe(404);
    const client = await connect(
      (await createPat(E, owner.userId, "chat picture")).token,
    );
    try {
      expect(
        (await tool(client, "get_chat_picture", { id, pictureId })).content,
      ).toMatchObject([{ type: "image", mimeType: "image/png" }]);
      await E.DB.prepare("update artifacts set chat = 0 where id = ?")
        .bind(id)
        .run();
      expect((await read(guest.cookie)).status).toBe(403);
      expect(
        (await tool(client, "get_chat_picture", { id, pictureId })).isError,
      ).toBe(true);
    } finally {
      await close(client);
    }
  });

  it("a message is kept with the page and listed oldest first, with its sender", async () => {
    const owner = await mk("own");
    const id = await mkPage(owner);
    const first = await say(id, owner.cookie, { text: "Hello coach" });
    expect(first.status).toBe(201);
    const one = (await first.json()) as {
      id: string;
      author: { kind: string; name: string };
      text: string;
      seq?: number;
      createdAt: string;
    };
    expect(one).toMatchObject({
      author: { kind: "user", id: owner.userId },
      text: "Hello coach",
      inReplyTo: null,
      done: false,
      suggestedByPage: false,
    });
    expect(one.createdAt).toMatch(/Z$/);
    const second = await say(id, owner.cookie, { text: "and again" });
    expect(second.status).toBe(201);

    const list = await chat(id, owner.cookie);
    expect(list.status).toBe(200);
    const c = ChatSchema.parse(await list.json());
    expect(c.messages.map((m) => m.text)).toEqual(["Hello coach", "and again"]);
    expect(c.agent).toBeNull();
  });

  it("anyone who can read comments reads the whole conversation; a private-page viewer cannot", async () => {
    const owner = await mk("own2");
    const other = await mk("oth2");
    const id = await mkPage(owner);
    await say(id, owner.cookie, { text: "first" });
    // Not shared yet: someone else cannot read it at all.
    expect((await chat(id, other.cookie)).status).toBe(404);
    await api(app, R.shares(id), owner.cookie, {
      method: "PUT",
      body: { email: `${"oth2"}-${tag}@x.com`, role: "viewer" },
    });
    expect((await chat(id, other.cookie)).status).toBe(404);
    await api(app, R.shares(id), owner.cookie, {
      method: "PUT",
      body: { email: `${"oth2"}-${tag}@x.com`, role: "commenter" },
    });
    const list = await chat(id, other.cookie);
    expect(list.status).toBe(200);
    const c = ChatSchema.parse(await list.json());
    expect(c.messages.map((m) => m.text)).toEqual(["first"]);
  });

  it("chat follows the page's comments setting, and its own setting wins", async () => {
    const owner = await mk("own3");
    const off = await mkPage(owner);
    await E.DB.prepare("update artifacts set comments = 0 where id = ?")
      .bind(off)
      .run();
    expect((await say(off, owner.cookie, { text: "hi" })).status).toBe(403);
    // Reading a page with chat off is a refusal too, so the shell has one answer.
    const refused = await chat(off, owner.cookie);
    expect(refused.status).toBe(403);
    expect(
      ((await refused.json()) as { error: { code: string } }).error.code,
    ).toBe("chat_off");

    // Its own chat setting on, comments off: chat works.
    await E.DB.prepare("update artifacts set chat = 1 where id = ?")
      .bind(off)
      .run();
    expect((await say(off, owner.cookie, { text: "hi" })).status).toBe(201);

    // Its own chat off, comments on: chat is off.
    const on = await mkPage(owner);
    await E.DB.prepare("update artifacts set chat = 0 where id = ?")
      .bind(on)
      .run();
    expect((await say(on, owner.cookie, { text: "hi" })).status).toBe(403);
  });

  it("a guest commenter reads the chat but never writes in it; a guest viewer cannot read it", async () => {
    const owner = await mk("own4");
    const guest = await mk("gst4", "guest");
    const id = await mkPage(owner);
    await say(id, owner.cookie, { text: "public words" });
    await api(app, R.shares(id), owner.cookie, {
      method: "PUT",
      body: { email: `${"gst4"}-${tag}@x.com`, role: "viewer" },
    });
    expect((await chat(id, guest.cookie)).status).toBe(404);
    await api(app, R.shares(id), owner.cookie, {
      method: "PUT",
      body: { email: `${"gst4"}-${tag}@x.com`, role: "commenter" },
    });
    const list = await chat(id, guest.cookie);
    expect(list.status).toBe(200);
    expect((ChatSchema.parse(await list.json()).messages ?? []).length).toBe(1);
    const write = await say(id, guest.cookie, { text: "let me in" });
    // A guest has no write access: the access check answers like any other
    // page they cannot write to (404, never 403).
    expect(write.status).toBe(404);
    expect(
      ((await write.json()) as { error: { code: string } }).error.code,
    ).toBe("not_found");
  });

  it("a message is at most 8 KB, and an empty one is refused", async () => {
    const owner = await mk("own5");
    const id = await mkPage(owner);
    const big = "a".repeat(8193);
    const r = await say(id, owner.cookie, { text: big });
    expect(r.status).toBe(400);
    expect((await say(id, owner.cookie, { text: "   " })).status).toBe(400);
    // 8 KB exactly is allowed.
    expect(
      (await say(id, owner.cookie, { text: "a".repeat(8192) })).status,
    ).toBe(201);
  });

  it("text the page suggested and the person sent unchanged is flagged", async () => {
    const owner = await mk("own6");
    const id = await mkPage(owner);
    const same = await say(id, owner.cookie, {
      text: "Had the usual bar",
      suggested: "Had the usual bar",
    });
    expect(
      ((await same.json()) as { suggestedByPage: boolean }).suggestedByPage,
    ).toBe(true);
    const edited = await say(id, owner.cookie, {
      text: "Had the usual bar and a coffee",
      suggested: "Had the usual bar",
    });
    expect(
      ((await edited.json()) as { suggestedByPage: boolean }).suggestedByPage,
    ).toBe(false);
  });

  it("only a person in a browser writes: a token's words are never the person's (#3624)", async () => {
    const owner = await mk("own8");
    const id = await mkPage(owner);
    const pat = (await createPat(E, owner.userId, "chat")).token;
    // A token is refused like a page it cannot write: 404, and nothing stored.
    const r = await say(id, pat, { text: "written by an agent" });
    expect(r.status).toBe(404);
    expect((await r.json()) as { error: { code: string } }).toMatchObject({
      error: { code: "not_found" },
    });
    const list = await chat(id, owner.cookie);
    expect(list.status).toBe(200);
    expect((ChatSchema.parse(await list.json()).messages ?? []).length).toBe(0);
  });

  it("the conversation follows the page: a deleted page has none", async () => {
    const owner = await mk("own7");
    const id = await mkPage(owner);
    await say(id, owner.cookie, { text: "gone soon" });
    await api(app, R.artifact(id), owner.cookie, { method: "DELETE" });
    expect((await chat(id, owner.cookie)).status).toBe(404);
    expect((await say(id, owner.cookie, { text: "after" })).status).toBe(404);
  });
});
