import { env } from "cloudflare:workers";
import { type ListensList, type Member, newId, R } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { deleteShare, putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { insertFolder, strayOnSealed } from "./folder-fixtures.js";
import { api, login } from "./helpers.js";

// #3892: the "listens to" list shows a page's current title only while the
// entry's owner can read the page, and a space's name only while they hold a
// role in it. Otherwise null, and the entry stays; access back, both return.

const E = env as unknown as Env;
const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
type U = { userId: string; member: Member; email: string; cookie: string };
const mk = async (prefix: string): Promise<U> => {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email);
  return {
    userId: l.userId,
    member: (await getUser(E, l.userId)) as Member,
    email,
    cookie: l.cookie,
  };
};
let author: U;
let listener: U;
let mate: U;
let pageId: string;
let spaceId: string;

const entries = async () => {
  const r = await api(app, R.agentListens, listener.cookie);
  expect(r.status).toBe(200);
  return ((await r.json()) as ListensList).entries;
};
const add = (body: Record<string, unknown>) =>
  api(app, R.agentListens, listener.cookie, {
    method: "POST",
    body: { memberId: mate.userId, until: 30, via: "settings", ...body },
  });
const setRole = (on: boolean) =>
  on
    ? E.DB.prepare(
        "insert or replace into space_members (space_id, user_id, role, source, created_at) values (?1, ?2, 'editor', 'manual', ?3)",
      )
        .bind(spaceId, listener.userId, Date.now())
        .run()
    : E.DB.prepare(
        "delete from space_members where space_id = ?1 and user_id = ?2",
      )
        .bind(spaceId, listener.userId)
        .run();

beforeAll(async () => {
  author = await mk("lx-author");
  listener = await mk("lx-listener");
  mate = await mk("lx-mate");
  pageId = (
    await publish(
      E,
      author.member,
      { title: "Secret roadmap", format: "html", content: "<p>x</p>" } as never,
      null,
      undefined,
      "create",
    )
  ).id;
  for (const u of [listener, mate])
    await putShare(E, author.member, pageId, {
      email: u.email,
      role: "editor",
    });
  spaceId = newId();
  await E.DB.prepare(
    "insert into spaces (id, kind, name, all_members_role, public_links, created_at) values (?1, 'shared', 'Hidden space', null, 0, ?2)",
  )
    .bind(spaceId, Date.now())
    .run();
  await setRole(true);
  await E.DB.prepare(
    "insert into space_members (space_id, user_id, role, source, created_at) values (?1, ?2, 'editor', 'manual', ?3)",
  )
    .bind(spaceId, mate.userId, Date.now())
    .run();
});

describe("listens list names follow the owner's access now", () => {
  it("the page title: shown, then null after losing the share, then back", async () => {
    expect((await add({ scope: "page", artifactId: pageId })).status).toBe(200);
    const find = async () => (await entries()).find((e) => e.scope === "page");
    expect((await find())?.artifact).toEqual({
      id: pageId,
      title: "Secret roadmap",
    });
    await deleteShare(E, author.member, pageId, listener.email);
    const lost = await find();
    expect(lost).toBeDefined();
    expect(lost?.artifact).toBeNull();
    expect(JSON.stringify(lost)).not.toContain("Secret roadmap");
    // A rename while they have no access stays hidden too, and comes back with access.
    await E.DB.prepare("update artifacts set title = ?1 where id = ?2")
      .bind("Renamed roadmap", pageId)
      .run();
    expect((await find())?.artifact).toBeNull();
    await putShare(E, author.member, pageId, {
      email: listener.email,
      role: "viewer",
    });
    expect((await find())?.artifact).toEqual({
      id: pageId,
      title: "Renamed roadmap",
    });
  });

  it("a commenter-only page: the title shows, then null after the share is revoked", async () => {
    const pg = (
      await publish(
        E,
        author.member,
        {
          title: "Comment-only page",
          format: "html",
          content: "<p>x</p>",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    await putShare(E, author.member, pg, {
      email: listener.email,
      role: "commenter",
    });
    await putShare(E, author.member, pg, {
      email: mate.email,
      role: "editor",
    });
    expect((await add({ scope: "page", artifactId: pg })).status).toBe(200);
    const entry = (await entries()).find((e) => e.artifact?.id === pg);
    const find = async () => (await entries()).find((e) => e.id === entry?.id);
    expect((await find())?.artifact).toEqual({
      id: pg,
      title: "Comment-only page",
    });
    await deleteShare(E, author.member, pg, listener.email);
    const lost = await find();
    expect(lost).toBeDefined();
    expect(lost?.artifact).toBeNull();
    expect(JSON.stringify(lost)).not.toContain("Comment-only page");
  });
  it("the space name: shown, then null after leaving the space, then back", async () => {
    expect((await add({ scope: "space", spaceId })).status).toBe(200);
    const find = async () => (await entries()).find((e) => e.scope === "space");
    expect((await find())?.space).toEqual({
      id: spaceId,
      name: "Hidden space",
    });
    await setRole(false);
    const lost = await find();
    expect(lost).toBeDefined();
    expect(lost?.space).toBeNull();
    await setRole(true);
    expect((await find())?.space?.name).toBe("Hidden space");
  });
  it("a page that is now in a sealed folder (Memory): its title is null for the listener, the entry stays", async () => {
    const memory = (
      await publish(
        E,
        author.member,
        { title: "Memory notes", format: "html", content: "<p>x</p>" } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    await putShare(E, author.member, memory, {
      email: listener.email,
      role: "editor",
    });
    await putShare(E, author.member, memory, {
      email: mate.email,
      role: "editor",
    });
    const added = await add({ scope: "page", artifactId: memory });
    expect(added.status).toBe(200);
    const find = async () =>
      (await entries()).find((e) => e.artifact?.id === memory);
    expect((await find())?.artifact?.title).toBe("Memory notes");
    const sealedId = await insertFolder({
      spaceId: author.userId,
      createdBy: author.userId,
      kind: "sealed",
    });
    await E.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(sealedId, memory)
      .run();
    await strayOnSealed({
      sealedId,
      pageId: memory,
      ownerId: author.userId,
      folderEditor: listener.email,
      folderViewer: mate.email,
      pageEditor: author.email,
    });
    const text = JSON.stringify(await entries());
    expect(text).not.toContain("Memory notes");
    // The entry itself stays: two page entries, one of them now untitled.
    const pages = (await entries()).filter((e) => e.scope === "page");
    expect(pages.some((e) => e.artifact === null)).toBe(true);
  });
});
