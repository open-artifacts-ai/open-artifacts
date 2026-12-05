// #3828: a settings-only publish_artifact forwards chat, and creation with
// comments off and chat unset starts with chat off.
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { api, login } from "./helpers.js";
import { connect, textOf, tool } from "./mcp-helpers.js";

const app = createApp();
let client: Client;
let cookie: string;

beforeAll(async () => {
  const u = await login(`mcp-chat-${newId().slice(0, 6).toLowerCase()}@x.com`);
  cookie = u.cookie;
  client = await connect((await createPat(env, u.userId, "chat")).token);
});
afterAll(async () => {
  await client.close();
});

const make = async (over: Record<string, unknown> = {}) => {
  const r = await tool(client, "publish_artifact", {
    title: "p",
    format: "html",
    content: "<p>x</p>",
    ...over,
  });
  expect(r.isError, textOf(r)).toBeFalsy();
  return (r.structuredContent as { id: string }).id;
};
const summary = async (id: string) =>
  (await (await api(app, R.artifact(id), cookie)).json()) as {
    chat?: boolean;
    comments?: boolean;
    currentVersion: number;
  };
const say = (id: string) =>
  api(app, R.chat(id), cookie, { method: "POST", body: { text: "hi" } });

describe("publish_artifact chat setting (#3828)", () => {
  it("settings-only { id, chat: true } turns chat on with no new version", async () => {
    const id = await make({ comments: false, chat: false });
    expect((await say(id)).status).toBe(403);
    const r = await tool(client, "publish_artifact", { id, chat: true });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(textOf(r)).toContain("still v1, no new version");
    expect(r.structuredContent).toMatchObject({ id, version: 1 });
    const s = await summary(id);
    expect(s).toMatchObject({ chat: true, comments: false, currentVersion: 1 });
    expect((await say(id)).status).toBe(201);
  });

  it("settings-only { id, comments: false, chat: false } turns chat off on a page with chat on", async () => {
    const id = await make();
    expect((await say(id)).status).toBe(201);
    const r = await tool(client, "publish_artifact", {
      id,
      comments: false,
      chat: false,
    });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ id, version: 1 });
    const s = await summary(id);
    expect(s).toMatchObject({
      chat: false,
      comments: false,
      currentVersion: 1,
    });
    const res = await say(id);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "chat_off",
    );
  });

  it("creating with comments off and chat omitted starts with chat off", async () => {
    const id = await make({ comments: false });
    expect(await summary(id)).toMatchObject({ chat: false, comments: false });
    const res = await say(id);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "chat_off",
    );
  });

  it("a settings-only repeated comments-off update keeps chat following comments", async () => {
    const control = await make({ comments: false });
    const again = await make({ comments: false });
    const r = await tool(client, "publish_artifact", {
      id: again,
      comments: false,
    });
    expect(r.isError, textOf(r)).toBeFalsy();
    for (const id of [control, again]) {
      const on = await tool(client, "publish_artifact", { id, comments: true });
      expect(on.isError, textOf(on)).toBeFalsy();
    }
    for (const id of [control, again]) {
      expect(await summary(id)).toMatchObject({ comments: true, chat: true });
      expect((await say(id)).status).toBe(201);
    }
  });
});
