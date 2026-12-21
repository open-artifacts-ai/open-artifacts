import { env } from "cloudflare:workers";
import { type CommentList, type Member, newId, R } from "@oa/shared";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { getDb } from "../src/db/client.js";
import { artifacts, shares } from "../src/db/schema.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { api, login } from "./helpers.js";

// #1499 slice 1: the comment list reads the access the request already made
// (commenterPath), not the merged highest word, so a guest who may post also
// sees their own comment editable.

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
type U = { cookie: string; userId: string; member: Member; email: string };
let owner: U;
let guest: U;

async function mk(prefix: string, role: Member["role"]): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

beforeAll(async () => {
  owner = await mk("fg-owner", "member");
  guest = await mk("fg-guest", "guest");
});

async function pageInFolder(): Promise<{ id: string; folder: string }> {
  const { id } = await publish(
    env,
    owner.member,
    {
      title: "doc",
      format: "html",
      content: "<p>hello</p>",
      comments: "everyone",
    } as never,
    null,
    undefined,
    "create",
  );
  const folder = await insertFolder({
    spaceId: owner.userId,
    createdBy: owner.userId,
  });
  await getDb(env)
    .update(artifacts)
    .set({ folderId: folder })
    .where(eq(artifacts.id, id));
  return { id, folder };
}

const call = (id: string, init: { method?: string; body?: unknown } = {}) =>
  api(app, R.comments(id), guest.cookie, init);

const mineEditable = async (id: string): Promise<boolean | undefined> => {
  const list = (await (await call(id)).json()) as CommentList;
  return list.threads[0]?.comments[0]?.can.edit;
};

describe("a guest's comment list through a page row and a folder row", () => {
  it("a page Commenter row plus a folder Editor row posts and can edit their own comment", async () => {
    const { id, folder } = await pageInFolder();
    await getDb(env).insert(shares).values({
      artifactId: id,
      email: guest.email,
      role: "viewer",
      canComment: 1,
      createdBy: owner.userId,
      createdAt: Date.now(),
    });
    await insertShareRow({
      resourceId: folder,
      granteeId: guest.email,
      role: "editor",
      createdBy: owner.userId,
    });
    const r = await call(id, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "mine" },
    });
    expect(r.status).toBe(201);
    expect(await mineEditable(id)).toBe(true);
  });

  it("a folder Editor row alone: self-hosted guest posts and edits own comment; HOSTED=1 stays read-only", async () => {
    const { id, folder } = await pageInFolder();
    await insertShareRow({
      resourceId: folder,
      granteeId: guest.email,
      role: "editor",
      createdBy: owner.userId,
    });
    const hosted = { ...env, HOSTED: "1" };
    // Hosted (HOSTED=1): capped read-only even with a folder Editor row.
    const rHosted = await api(
      app,
      R.comments(id),
      guest.cookie,
      { method: "POST", body: { anchor: { kind: "note" }, body: "no" } },
      hosted,
    );
    expect(rHosted.status).toBe(404);
    expect((await api(app, R.comments(id), guest.cookie, {}, hosted)).status).toBe(
      200,
    );
    // Self-hosted (#5619): folder Editor row allows commenting and editing own comment.
    const r = await call(id, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "yes" },
    });
    expect(r.status).toBe(201);
    expect(await mineEditable(id)).toBe(true);
  });
});
