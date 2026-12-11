// #4354: once an always-on memory item moves to a new version (save_memory
// with or without alwaysOn, restore, forget), D1 rejects its pending
// proposals and can never confirm them; their Ask cards must not stay open in
// the Comments DO. A new proposal's card names itself as the replacement.
import { env } from "cloudflare:workers";
import { type CommentList, type Member, newId, R } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { runtimeStub } from "../src/runtime/do.js";
import { restoreVersion } from "../src/services/artifacts.js";
import {
  forgetMemory,
  MEMORY_ALWAYS_ON_CONFIRM_PREFIX,
  saveMemory,
} from "../src/services/memory.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import { MEMORY_ENV } from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const memEnv = () => MEMORY_ENV({ PLAN: "paid", FEATURES: "spaces" }) as Env;

type Saved = Awaited<ReturnType<typeof saveMemory>>;
type Card = NonNullable<Saved["alwaysOnProposal"]>;

let owner: { cookie: string; userId: string; member: Member };

beforeAll(async () => {
  const u = await login(`m4354-${tag}@x.com`);
  owner = { ...u, member: (await getUser(env, u.userId)) as Member };
});

const propose = async (title: string): Promise<Card> => {
  const saved = await saveMemory(
    memEnv(),
    owner.member,
    {
      title,
      summary: `${title} summary`,
      body: `${title} body.`,
      alwaysOn: true,
      confirmNew: true,
    },
    null,
  );
  expect(saved.alwaysOnProposal, "always-on proposal").toBeDefined();
  return saved.alwaysOnProposal as Card;
};

const askOf = async (c: Card) => {
  const r = await api(app, R.comments(c.artifactId), owner.cookie);
  expect(r.status).toBe(200);
  const list = (await r.json()) as CommentList;
  return list.threads
    .find((t) => t.id === c.threadId)
    ?.comments.find((x) => x.id === c.commentId)?.ask;
};

const statusOf = async (c: Card) =>
  (
    await env.DB.prepare(
      "select status from memory_always_on_proposals where id = ?",
    )
      .bind(c.proposalId)
      .first<{ status: string }>()
  )?.status;

const confirm = (c: Card) =>
  api(
    app,
    R.commentAnswer(c.artifactId, c.threadId, c.commentId),
    owner.cookie,
    {
      method: "POST",
      body: { optionId: `${MEMORY_ALWAYS_ON_CONFIRM_PREFIX}${c.proposalId}` },
    },
    memEnv(),
  );

describe("#4354: a superseded always-on confirmation card is withdrawn", () => {
  it("an edit without alwaysOn rejects the proposal and withdraws its card", async () => {
    const old = await propose("Edit plain");
    expect((await askOf(old))?.withdrawn).toBeFalsy();

    const edited = await saveMemory(
      memEnv(),
      owner.member,
      {
        id: old.artifactId,
        expectedVersion: 1,
        title: "Edit plain",
        summary: "v2 summary",
        body: "v2 body.",
        alwaysOn: false,
      },
      null,
    );
    expect(edited.version).toBe(2);
    expect(edited.alwaysOnProposal).toBeUndefined();
    expect(await statusOf(old)).toBe("rejected");
    const ask = await askOf(old);
    expect(ask?.withdrawn).toBeTruthy();
    expect(ask?.withdrawn?.replacedBy).toBeUndefined();

    // The stale card takes no pick.
    const r = await confirm(old);
    expect(r.status, await r.clone().text()).toBe(409);
    expect(await statusOf(old)).toBe("rejected");
  });

  it("an edit with alwaysOn leaves only the new version's card open, naming it as the replacement", async () => {
    const old = await propose("Edit always");
    const edited = await saveMemory(
      memEnv(),
      owner.member,
      {
        id: old.artifactId,
        expectedVersion: 1,
        title: "Edit always",
        summary: "v2 summary",
        body: "v2 body.",
        alwaysOn: true,
      },
      null,
    );
    const fresh = edited.alwaysOnProposal as Card;
    expect(fresh).toBeDefined();
    expect(fresh.commentId).not.toBe(old.commentId);

    expect(await statusOf(old)).toBe("rejected");
    expect(await statusOf(fresh)).toBe("pending");
    const oldAsk = await askOf(old);
    expect(oldAsk?.withdrawn).toBeTruthy();
    expect(oldAsk?.withdrawn?.replacedBy).toMatchObject({
      artifactId: fresh.artifactId,
      threadId: fresh.threadId,
      commentId: fresh.commentId,
    });
    expect((await askOf(fresh))?.withdrawn).toBeFalsy();

    // The latest card still confirms.
    const r = await confirm(fresh);
    expect(r.status, await r.clone().text()).toBe(200);
    expect(await statusOf(fresh)).toBe("confirmed");
  });

  it("an edit of an already-active rule (alwaysOn omitted) withdraws the earlier pending card", async () => {
    const first = await propose("Active rule");
    expect((await confirm(first)).status).toBe(200);
    // A pending re-confirmation for v2, then another edit to v3.
    const v2 = await saveMemory(
      memEnv(),
      owner.member,
      {
        id: first.artifactId,
        expectedVersion: 1,
        title: "Active rule",
        summary: "v2",
        body: "v2 body.",
      },
      null,
    );
    const p2 = v2.alwaysOnProposal as Card;
    expect(p2).toBeDefined();
    const v3 = await saveMemory(
      memEnv(),
      owner.member,
      {
        id: first.artifactId,
        expectedVersion: 2,
        title: "Active rule",
        summary: "v3",
        body: "v3 body.",
        alwaysOn: false,
      },
      null,
    );
    expect(v3.alwaysOnProposal).toBeUndefined();
    expect(await statusOf(p2)).toBe("rejected");
    expect((await askOf(p2))?.withdrawn).toBeTruthy();
    // The confirmed card keeps its answer; it is never withdrawn.
    const firstAsk = await askOf(first);
    expect(firstAsk?.withdrawn).toBeFalsy();
    expect(firstAsk?.answer).toBeTruthy();
  });

  it("a restore of a memory item withdraws its pending card", async () => {
    const base = await saveMemory(
      memEnv(),
      owner.member,
      {
        title: "Restore me",
        summary: "v1",
        body: "v1 body.",
        confirmNew: true,
      },
      null,
    );
    const v2 = await saveMemory(
      memEnv(),
      owner.member,
      {
        id: base.id,
        expectedVersion: 1,
        title: "Restore me",
        summary: "v2",
        body: "v2 body.",
        alwaysOn: true,
      },
      null,
    );
    const p = v2.alwaysOnProposal as Card;
    expect((await askOf(p))?.withdrawn).toBeFalsy();
    const restored = await restoreVersion(
      memEnv(),
      mintRequestCaller(callerOf(owner.member)),
      base.id,
      1,
      null,
    );
    expect(restored.version).toBe(3);
    expect(await statusOf(p)).toBe("rejected");
    expect((await askOf(p))?.withdrawn).toBeTruthy();
  });

  it("forget withdraws the pending card", async () => {
    const p = await propose("Forget me");
    const out = await forgetMemory(memEnv(), owner.member, {
      id: p.artifactId,
      expectedVersion: 1,
    });
    expect(out.deleted).toBe(true);
    expect(await statusOf(p)).toBe("rejected");
    // The page is trashed, so read the card from its store directly.
    const thread = await runtimeStub(memEnv(), p.artifactId).commentsGet(
      p.threadId,
    );
    const ask = thread.comments.find((x) => x.id === p.commentId)?.ask;
    expect(ask?.withdrawn).toBeTruthy();
    const indexed = await env.DB.prepare(
      "select count(*) as n from artifact_asks where artifact_id = ? and comment_id = ?",
    )
      .bind(p.artifactId, p.commentId)
      .first<{ n: number }>();
    expect(indexed?.n).toBe(0);
  });
});
