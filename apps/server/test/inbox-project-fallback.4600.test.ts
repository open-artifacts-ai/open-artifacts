import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  InboxFacetsResponseSchema,
  InboxSearchResponseSchema,
  newId,
  R,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { addThread, type CommentWho } from "../src/services/comments.js";
import { hubOf, machine } from "./bus/helpers.js";
import { api, login } from "./helpers.js";

const app = createApp();
const E = {
  ...env,
  PLAN: "paid",
  DOCS_PREVIEW: "1",
  FLAG_OVERRIDES: "docs.enabled,inbox.search_v2=true",
} as Env;
const oa = "github.com/open-artifacts-ai/open-artifacts";
const billing = "github.com/acme/billing_service";

async function humanDoc() {
  const { cookie, userId } = await login(`project-${newId()}@x.com`, "member");
  const res = await api(
    app,
    R.artifacts,
    cookie,
    {
      method: "POST",
      body: {
        title: "Notes",
        format: "doc",
        content: "# Notes",
        comments: true,
        visibility: "private",
      },
    },
    E,
  );
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: string };
  const page = { id, format: "doc" as const, currentVersion: 1 };
  const view = { userId, short: null, owner: true, moderator: true };
  const agent = (namespace: string, identityId = newId()): CommentWho => ({
    kind: "user",
    id: userId,
    agent: {
      name: "Scout",
      version: null,
      identity: { identityId, namespace, name: "Scout", kind: "codex" },
    },
  });
  async function ask(who: CommentWho, to = userId) {
    const thread = await addThread(
      E,
      page,
      who,
      view,
      {
        anchor: { kind: "note" },
        body: "Review this",
        ask: {
          question: "Proceed?",
          options: [
            { id: "yes", label: "Ship" },
            { id: "no", label: "Hold" },
          ],
          to: [{ key: to }],
        },
      },
      { moderator: true },
    );
    const commentId = thread.comments[0]?.id;
    if (!commentId) throw new Error("Missing ask");
    return { threadId: thread.id, commentId, id: `ask:${commentId}` };
  }
  return { cookie, userId, page, view, ask, agent };
}

async function search(cookie: string, scope: string, q = "") {
  const res = await api(
    app,
    `${R.inboxSearch}?${new URLSearchParams({ scope, q })}`,
    cookie,
    {},
    E,
  );
  expect(res.status).toBe(200);
  return InboxSearchResponseSchema.parse(await res.json()).items;
}

async function projects(cookie: string, scope: string, q = "") {
  const res = await api(
    app,
    `${R.inboxFacets}?${new URLSearchParams({ kind: "project", scope, q })}`,
    cookie,
    {},
    E,
  );
  expect(res.status).toBe(200);
  return InboxFacetsResponseSchema.parse(await res.json()).facets;
}

describe("Inbox item projects on human-created Docs (#4600)", () => {
  it("keeps projects per ask in every open scope, even with identical agent names and no live hub", async () => {
    const { userId, cookie, agent, ask } = await humanDoc();
    const first = await ask(agent(oa));
    const second = await ask(agent(billing));
    const human = await ask({ kind: "user", id: userId, typed: true });
    const unlinked = await ask({
      kind: "user",
      id: userId,
      agent: { name: "Scout", version: null },
    });
    for (const scope of ["needs_you", "decisions", "all"]) {
      const hits = await search(cookie, scope, 'project:"Open Artifacts"');
      expect(hits.map((item) => item.id)).toEqual([first.id]);
      expect(hits[0]?.project).toEqual({
        namespace: oa,
        label: "open-artifacts",
      });
      expect(await projects(cookie, scope, "Open Artifacts")).toMatchObject([
        { id: oa, label: "open-artifacts", count: 1 },
      ]);
    }
    const others = await search(cookie, "needs_you", "-project:open-artifacts");
    expect(
      others.find((item) => item.id === second.id)?.project?.namespace,
    ).toBe(billing);
    expect(
      others
        .filter((item) => item.project === null)
        .map((item) => item.id)
        .sort(),
    ).toEqual([human.id, unlinked.id].sort());
  });

  it("keeps the original project after the human answers", async () => {
    const { page, cookie, agent, ask } = await humanDoc();
    const { threadId, commentId } = await ask(agent(oa));
    const answer = await api(
      app,
      R.commentAnswer(page.id, threadId, commentId),
      cookie,
      { method: "POST", body: { optionId: "yes" } },
      E,
    );
    expect(answer.status).toBe(200);
    expect(
      await search(cookie, "decisions", "project:open-artifacts"),
    ).toMatchObject([
      {
        actor: { kind: "user" },
        decision: { status: "decided" },
        project: { namespace: oa },
      },
    ]);
    expect(await projects(cookie, "decisions")).toMatchObject([
      { id: oa, count: 1 },
    ]);
  });

  it("resolves a personal mention from the stored comment author and lets page identities win", async () => {
    const { page, view, cookie, userId, agent, ask } = await humanDoc();
    await ask(agent(oa));
    await addThread(
      E,
      page,
      agent(oa),
      view,
      {
        anchor: { kind: "note" },
        body: "Please review",
        people: [userId],
      },
      { moderator: true, after: { version: 1 } },
    );
    expect(
      await search(cookie, "updates", "project:open_artifacts"),
    ).toMatchObject([{ kind: "mention", project: { namespace: oa } }]);
    expect(await projects(cookie, "all")).toMatchObject([{ id: oa, count: 2 }]);
    await E.DB.prepare(
      "update versions set agent_identity = ? where artifact_id = ?",
    )
      .bind(JSON.stringify({ namespace: billing }), page.id)
      .run();
    expect(await projects(cookie, "all")).toMatchObject([
      { id: billing, count: 2 },
    ]);
    await E.DB.prepare(
      "update artifacts set linked_agent_identity = ? where id = ?",
    )
      .bind(JSON.stringify({ namespace: "override" }), page.id)
      .run();
    expect(await projects(cookie, "all")).toMatchObject([
      { id: "override", count: 2 },
    ]);
  });

  it("resolves an older ask by the caller's exact identity, without replacing a stamped namespace", async () => {
    const { userId, agent, ask, cookie } = await humanDoc();
    const id = newId();
    const old = await ask(agent(oa, id));
    const stamped = await ask(agent(oa, id));
    await E.DB.prepare(
      "update artifact_asks set asker=json_remove(asker,'$.agent.identity.namespace') where comment_id = ?",
    )
      .bind(old.commentId)
      .run();
    const m = await machine("Laptop", userId);
    await E.DB.prepare("update bus_machines set last_used_at = ? where id = ?")
      .bind(Date.now(), m.id)
      .run();
    await runInDurableObject(await hubOf(userId), (_, state) => {
      state.storage.sql.exec(
        "insert into agents (id,org_id,namespace,name,kind,machine_id,native_ref,live,updated_at,identity_id) values (?, 'owner', ?, 'Renamed', 'codex', ?, 'native', 0, ?, ?)",
        newId(),
        billing,
        m.id,
        Date.now(),
        id,
      );
    });
    const items = await search(cookie, "needs_you");
    expect(items.find((item) => item.id === old.id)?.project?.namespace).toBe(
      billing,
    );
    expect(
      items.find((item) => item.id === stamped.id)?.project?.namespace,
    ).toBe(oa);
  });

  it("does not reveal a teammate's private session namespace through items, search or facets", async () => {
    const { cookie, page, agent, ask } = await humanDoc();
    const email = `recipient-${newId()}@x.com`;
    const recipient = await login(email, "member");
    const share = await api(
      app,
      R.shares(page.id),
      cookie,
      { method: "PUT", body: { email, role: "commenter" } },
      E,
    );
    expect(share.ok).toBe(true);
    const question = await ask(agent(oa), recipient.userId);
    const rows = await search(recipient.cookie, "needs_you");
    expect(rows.find((item) => item.id === question.id)?.project).toBeNull();
    expect(JSON.stringify(rows)).not.toContain(oa);
    expect(
      await search(recipient.cookie, "all", "project:open-artifacts"),
    ).toEqual([]);
    expect(await projects(recipient.cookie, "all")).toEqual([]);
  });
});
