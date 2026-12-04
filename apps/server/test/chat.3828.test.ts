// #3828: chat has its own on/off setting; turning comments off keeps chat and its history.
import { env } from "cloudflare:workers";
import { ChatSchema, newId, R } from "@oa/shared";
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

async function pub(
  owner: Awaited<ReturnType<typeof login>>,
  over: Record<string, unknown> = {},
) {
  const member = await getUser(E, owner.userId);
  return publish(
    E,
    member as never,
    { title: "doc", format: "html", content: "<p>x</p>", ...over } as never,
    null,
    undefined,
    over.id ? "version" : "create",
  );
}
const summary = async (id: string, cookie: string) =>
  (await (await api(app, R.artifact(id), cookie)).json()) as {
    chat?: boolean;
    comments?: boolean;
  };
const say = (id: string, cookie: string, text: string) =>
  api(app, R.chat(id), cookie, { method: "POST", body: { text } });
const list = async (id: string, cookie: string) =>
  ChatSchema.parse(await (await api(app, R.chat(id), cookie)).json());

describe("chat's own setting (#3828)", () => {
  it("publishes with comments off and chat on: chat works", async () => {
    const owner = await mk("a");
    const { id } = await pub(owner, { comments: false, chat: true });
    const s = await summary(id, owner.cookie);
    expect(s.comments).toBe(false);
    expect(s.chat).toBe(true);
    expect((await say(id, owner.cookie, "hi")).status).toBe(201);
    expect((await list(id, owner.cookie)).messages).toHaveLength(1);
  });

  it("publishes with chat off and comments on: 403 chat_off", async () => {
    const owner = await mk("b");
    const { id } = await pub(owner, { comments: true, chat: false });
    expect((await summary(id, owner.cookie)).chat).toBe(false);
    const res = await say(id, owner.cookie, "hi");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "chat_off",
    );
  });

  it("a page that sets nothing still follows its comments setting", async () => {
    const owner = await mk("c");
    const on = await pub(owner);
    expect((await summary(on.id, owner.cookie)).chat).toBe(true);
    const off = await pub(owner, { comments: false });
    expect((await summary(off.id, owner.cookie)).chat).toBe(false);
  });

  it("PATCH comments off with chat unset keeps chat on and the history listed", async () => {
    const owner = await mk("d");
    const { id } = await pub(owner);
    expect((await say(id, owner.cookie, "before")).status).toBe(201);
    const res = await api(app, R.artifact(id), owner.cookie, {
      method: "PATCH",
      body: { comments: false },
    });
    expect(res.status).toBe(200);
    const s = await summary(id, owner.cookie);
    expect(s.comments).toBe(false);
    expect(s.chat).toBe(true);
    expect((await list(id, owner.cookie)).messages).toHaveLength(1);
    expect((await say(id, owner.cookie, "after")).status).toBe(201);
    expect((await list(id, owner.cookie)).messages).toHaveLength(2);
  });

  it("publish_artifact turning comments off on an existing page keeps chat on", async () => {
    const owner = await mk("e");
    const { id } = await pub(owner);
    await say(id, owner.cookie, "before");
    await pub(owner, { id, comments: false });
    expect((await summary(id, owner.cookie)).chat).toBe(true);
    expect((await list(id, owner.cookie)).messages).toHaveLength(1);
  });

  it("an explicit chat off survives turning comments off", async () => {
    const owner = await mk("f");
    const { id } = await pub(owner, { chat: false });
    await api(app, R.artifact(id), owner.cookie, {
      method: "PATCH",
      body: { comments: false },
    });
    expect((await summary(id, owner.cookie)).chat).toBe(false);
  });

  it("only the owner sets chat: an editor is refused", async () => {
    const owner = await mk("g");
    const editor = await mk("h");
    const { id } = await pub(owner);
    await api(app, R.shares(id), owner.cookie, {
      method: "PUT",
      body: { email: `h-${tag}@x.com`, role: "editor" },
    });
    const res = await api(app, R.artifact(id), editor.cookie, {
      method: "PATCH",
      body: { chat: false },
    });
    expect(res.status).toBe(400);
    const member = await getUser(E, editor.userId);
    await expect(
      publish(
        E,
        member as never,
        { id, chat: false, format: "html", content: "<p>y</p>" } as never,
        null,
        undefined,
        "version",
      ),
    ).rejects.toThrow(/only the owner can change sharing/);
    expect((await summary(id, owner.cookie)).chat).toBe(true);
  });

  // The reviewer's sequence: two pages created with comments off and chat
  // omitted; one gets a redundant comments-off update; both then turn comments
  // on. Neither ever set chat, so both must follow comments.
  for (const via of ["patch", "publish"] as const) {
    it(`a repeated comments-off update keeps chat following comments (${via})`, async () => {
      const owner = await mk(`r-${via}`);
      const control = await pub(owner, { comments: false });
      const again = await pub(owner, { comments: false });
      if (via === "patch")
        await api(app, R.artifact(again.id), owner.cookie, {
          method: "PATCH",
          body: { comments: false },
        });
      else
        await pub(owner, {
          id: again.id,
          comments: false,
          content: "<p>y</p>",
        });
      for (const { id } of [control, again])
        await api(app, R.artifact(id), owner.cookie, {
          method: "PATCH",
          body: { comments: true },
        });
      for (const { id } of [control, again]) {
        expect(await summary(id, owner.cookie)).toMatchObject({
          comments: true,
          chat: true,
        });
        expect((await say(id, owner.cookie, "hi")).status).toBe(201);
      }
    });
  }

  it("stays gated off when FEATURES omits page_chat, even with chat: true (#3913)", async () => {
    const owner = await mk("gated");
    const { id } = await pub(owner, { comments: false, chat: true });
    const off: Env = { ...E, FEATURES: undefined };
    const got = (await (
      await api(app, R.artifact(id), owner.cookie, {}, off)
    ).json()) as { chat?: boolean; can?: { chat?: boolean } };
    expect(got).toMatchObject({ chat: false, can: { chat: false } });
    const patched = (await (
      await api(
        app,
        R.artifact(id),
        owner.cookie,
        { method: "PATCH", body: { chat: true } },
        off,
      )
    ).json()) as { chat?: boolean };
    expect(patched.chat).toBe(false);
    const res = await api(
      app,
      R.chat(id),
      owner.cookie,
      { method: "POST", body: { text: "hi" } },
      off,
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "chat_off",
    );
  });
});
