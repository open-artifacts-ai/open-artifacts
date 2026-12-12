import { env } from "cloudflare:workers";
import {
  type InboxSearchResponse,
  type Me,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { writeInboxItems } from "../src/services/inbox-items.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

// #4550: `/me`'s inbox.unreadUpdates (the Updates tab badge) is the same
// number as the Updates tab's default search total, so the badge never jumps
// when the tab is opened.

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
beforeAll(async () => {
  owner = await mk("c-owner");
});

async function page(reader: U): Promise<string> {
  const a = await publish(
    E,
    owner.member,
    { title: "doc", format: "html", content: "<p>x</p>" } as never,
    null,
    undefined,
    "create",
  );
  await api(app, R.shares(a.id), owner.cookie, {
    method: "PUT",
    body: { email: reader.email, role: "commenter" },
  });
  await E.DB.prepare("delete from inbox_items where artifact_id = ?")
    .bind(a.id)
    .run();
  return a.id;
}

async function updates(reader: U, artifactId: string, n: number, at: number) {
  await writeInboxItems(
    E,
    Array.from({ length: n }, (_, i) => ({
      userId: reader.userId,
      kind: "comment" as const,
      key: `c:${artifactId}:${at}:${i}`,
      artifactId,
      actor: { kind: "user" as const, ref: owner.userId },
      excerpt: `n${i}`,
      at: at + i,
    })),
  );
}

const markRead = (reader: U, where = "1 = 1") =>
  E.DB.prepare(
    `update inbox_items set read_at = ? where user_id = ? and ${where}`,
  )
    .bind(Date.now(), reader.userId)
    .run();

async function both(reader: U) {
  const me = (await (await api(app, R.me, reader.cookie)).json()) as Me;
  const r = await api(
    app,
    `${R.inboxSearch}?scope=updates&page=1&limit=25`,
    reader.cookie,
  );
  expect(r.status).toBe(200);
  const search = (await r.json()) as InboxSearchResponse;
  return { badge: me.inbox?.unreadUpdates, tab: search.total };
}

describe("/me unreadUpdates equals the Updates tab's search total (#4550)", () => {
  it("counts the same rows: unread only, readable pages with comments on", async () => {
    const reader = await mk("c-reader");
    const open = await page(reader);
    const quiet = await page(reader);
    const gone = await page(reader);
    const base = Date.now();
    await updates(reader, open, 6, base);
    await updates(reader, quiet, 3, base + 100);
    await updates(reader, gone, 2, base + 200);
    await markRead(
      reader,
      `artifact_id = '${open}' and excerpt in ('n0','n1')`,
    );
    // Comments switched off on one page, the share revoked on another.
    await E.DB.prepare("update artifacts set comments = 0 where id = ?")
      .bind(quiet)
      .run();
    await E.DB.prepare("delete from shares where artifact_id = ?")
      .bind(gone)
      .run();

    const { badge, tab } = await both(reader);
    expect(tab).toBe(4);
    expect(badge).toBe(tab);
  });

  it("finds unread updates older than the newest 500 rows", async () => {
    const reader = await mk("c-many");
    const id = await page(reader);
    const base = Date.now();
    // 20 old unread rows under 500 newer read ones. The Updates search used
    // to load the newest 500 rows of any state and show 0 while /me said 20.
    await updates(reader, id, 20, base);
    await updates(reader, id, 500, base + 1_000);
    await markRead(
      reader,
      `artifact_id = '${id}' and created_at >= ${base + 1_000}`,
    );
    const { badge, tab } = await both(reader);
    expect(tab).toBe(20);
    expect(badge).toBe(tab);
  });
});
