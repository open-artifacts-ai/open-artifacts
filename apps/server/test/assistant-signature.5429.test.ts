import { env } from "cloudflare:workers";
import {
  type CommentList,
  HOSTED_AI_DEFAULT_MODEL,
  newId,
  R,
  SystemAskSchema,
} from "@oa/shared";
import { describe, expect, it, vi } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import { callRegisteredTool } from "../src/ai/mcp-handler.js";
import { proposeSignature } from "../src/ai/signature.js";
import { signaturePreview } from "../src/ai/signature-preview.js";
import { turnCatalog } from "../src/ai/tool-routing.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { createApp } from "../src/app.js";
import { canReviewSignatureWithdrawal } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import {
  computeVersionContentHash,
  createSignatureRequest,
  listSignatureRequests,
  withdrawSignatureRequest,
} from "../src/esigning/service.js";
import { runtimeFlags } from "../src/flags/index.js";
import { createServer } from "../src/mcp/server.js";
import { mintHostedAiJobCaller } from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import { registerBegin, registerFinish } from "../src/services/passkeys.js";
import { putShare } from "../src/services/shares.js";
import {
  standaloneSources,
  systemInboxItems,
} from "../src/services/system-ask-inbox.js";
import { getUser } from "../src/services/users.js";
import { api, login, NO_CHARGE } from "./helpers.js";
import { FakeAuthenticator } from "./passkey-helper.js";

const flags =
  "agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,ai.workspace_reads=true,asks.system=true,artifacts.esigning=true";
const markup =
  '<p data-oa-sign data-sign-name="Alex &amp; Pat" data-sign-email="Alex@example.com"></p><p data-oa-sign data-sign-name="Bob" data-sign-email="bob@example.com" data-sign-role="witness" data-sign-org="Group"></p>';
const party = { name: "Alex", email: "Alex@example.com", role: "signer" };
async function fixture(hosted = false, comments = true) {
  const send = vi.fn(async (_message: { to: string }) => ({
    messageId: "stub",
  }));
  const e = {
    ...env,
    FLAG_OVERRIDES: flags,
    HOSTED: hosted ? "1" : undefined,
    TIER: hosted ? "team" : undefined,
    PLAN: "paid",
    EMAIL_FROM: "sender@example.com",
    EMAIL: { send },
  } as Env;
  const session = await login(`sign-${newId()}@example.com`, "member");
  const actor = await mintHostedAiJobCaller(e, session.userId);
  if (!actor) throw Error();
  const { user, caller, sessionEpoch } = actor;
  const { id } = await publish(
    e,
    user,
    {
      title: "Private page",
      visibility: "private",
      format: "html",
      content: markup,
      comments,
    },
    null,
  );
  const scope = { owner: user.id, epoch: sessionEpoch, pageId: id };
  const review = (args: Record<string, unknown> = {}) =>
    signaturePreview(e, scope, "request_signatures", { id, ...args });
  const withdraw = (requestId: string) =>
    signaturePreview(e, scope, "withdraw_signature_request", { id, requestId });
  const codes: string[] = [];
  const unbound = async (name: string, args: Record<string, unknown> = {}) =>
    callRegisteredTool(
      createServer({
        env: e,
        user,
        agent: hostedAiAgentAttr(),
        sessionEpoch,
        flags: await runtimeFlags(e, user),
      }),
      name,
      { id, ...args },
      (code) => codes.push(code),
    );
  return {
    e,
    session,
    user,
    caller,
    send,
    id,
    scope,
    review,
    withdraw,
    unbound,
    codes,
  };
}
it.each([true, false])(
  "previews all recipients in order without creating a signing request (hosted=%s)",
  async (hosted) => {
    const f = await fixture(hosted);
    const preview = await f.review();
    expect(preview).toEqual({
      operation: { name: "request_signatures", inferred: true },
      page: {
        id: f.id,
        title: "Private page",
        version: 1,
        contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      title: null,
      message: null,
      parties: [
        {
          name: "Alex & Pat",
          email: "alex@example.com",
          role: "signer",
          org: null,
        },
        {
          name: "Bob",
          email: "bob@example.com",
          role: "witness",
          org: "Group",
        },
      ],
    });
    const parties = Array.from({ length: 25 }, (_, i) => ({
      ...party,
      email: `User${i}@example.com`,
    }));
    const explicit = await f.review({
      parties,
      title: "Contract",
      message: "Line one\nLine two",
    });
    expect(explicit?.parties.map((p) => p.email)).toEqual(
      parties.map((p) => p.email.toLowerCase()),
    );
    expect(explicit).toMatchObject({
      operation: { inferred: false },
      title: "Contract",
      message: "Line one\nLine two",
    });
    expect(await f.unbound("request_signatures")).toBeNull();
    expect(f.codes).toEqual(["not_found"]);
    expect(
      (await listSignatureRequests(f.e, f.caller, f.id, 1)).requests,
    ).toEqual([]);
    const comments = await f.unbound("list_comments");
    expect(comments?.structuredContent).toMatchObject({ threads: [] });
    expect(f.send).not.toHaveBeenCalled();
  },
);
it.each([true, false])(
  "binds only the owner's pending request, with no silent withdrawal (hosted=%s)",
  async (hosted) => {
    const f = await fixture(hosted);
    const request = await createSignatureRequest(f.e, f.user, f.id, {
      parties: [party],
      title: "Contract",
    });
    const preview = await f.withdraw(request.id);
    expect(preview).toMatchObject({
      page: { id: f.id, version: 1, contentHash: request.contentHash },
      title: "Contract",
      operation: { name: "withdraw_signature_request", requestId: request.id },
      parties: [
        { name: "Alex", email: "alex@example.com", role: "signer", org: null },
      ],
    });
    expect(
      await f.unbound("withdraw_signature_request", { requestId: request.id }),
    ).toBeNull();
    expect(f.codes).toEqual(["not_found"]);
    expect(
      canReviewSignatureWithdrawal(
        { kind: "user", user: f.user, cap: "plan" },
        request,
      ),
    ).toBe(false);
    expect(await f.withdraw(request.id)).toEqual(preview);
    expect(
      canReviewSignatureWithdrawal(f.caller, { ...request, ownerId: newId() }),
    ).toBe(false);
    await withdrawSignatureRequest(f.e, f.user, f.id, request.id);
    expect(await f.withdraw(request.id)).toBeUndefined();
    expect(f.send).not.toHaveBeenCalled();
  },
);
it("refuses other pages, stale epochs, versions, duplicate parties and hidden operations", async () => {
  const f = await fixture();
  expect(await f.review({ id: newId() })).toBeUndefined();
  expect(await f.review({ version: 2 })).toBeUndefined();
  expect(
    await f.review({
      parties: [party, { ...party, email: "alex@example.com" }],
    }),
  ).toBeUndefined();
  expect(await f.review({ supersedesRequestId: newId() })).toBeUndefined();
  expect(
    await f.review({ parties: [{ ...party, unreviewed: true }] }),
  ).toBeUndefined();
  expect(await f.withdraw(newId())).toBeUndefined();
  expect(
    await signaturePreview(f.e, f.scope, "withdraw_signature_request", {
      id: f.id,
    }),
  ).toBeUndefined();
  expect(
    await signaturePreview(
      f.e,
      { ...f.scope, epoch: f.scope.epoch + 1 },
      "request_signatures",
      { id: f.id },
    ),
  ).toBeUndefined();
  await putShare(f.e, f.user, f.id, {
    email: "viewer@example.com",
    role: "viewer",
  });
  expect(await f.review()).toBeUndefined();
});
it("requires every flag, comments and bounded file reads", async () => {
  const f = await fixture();
  for (const gate of flags.split(",")) {
    const off = {
      ...f.e,
      FLAG_OVERRIDES: flags.replace(gate, gate.replace("true", "false")),
    };
    expect(
      await signaturePreview(off, f.scope, "request_signatures", { id: f.id }),
      gate,
    ).toBeUndefined();
  }
  const disabled = await fixture(false, false);
  expect(await disabled.review()).toBeUndefined();
  for (const budget of [
    { files: 0, bytes: 1024 },
    { files: 1, bytes: 1 },
  ])
    await expect(
      computeVersionContentHash(f.e, f.caller, f.id, 1, budget),
    ).rejects.toThrow("too large");
});
const app = createApp();
async function decision(hosted = false) {
  const f = await fixture(hosted);
  const { e, session, user, caller, id } = f;
  const ctx: HostedAiToolContext = {
    user,
    env: e,
    caller,
    agent: hostedAiAgentAttr(),
    artifactId: id,
    images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
    effects: {
      postedComments: [],
      published: [],
      editedDocs: [],
      savedMemories: 0,
    },
  };
  const propose = (extra: object = {}) =>
    proposeSignature(
      ctx,
      "requestId" in extra
        ? "withdraw_signature_request"
        : "request_signatures",
      { id, ...extra },
    );
  async function stage(extra: object = {}) {
    const result = await propose(extra);
    expect(result).toMatchObject({
      ok: true,
      output: { status: "confirmation_required" },
    });
    expect(JSON.stringify(result)).not.toMatch(
      /Private page|example.com|Contract/,
    );
    const reviewId = await e.DB.prepare(
      "select id from ask_effects where kind='assistant_signature' and actor_id=? and status='pending'",
    )
      .bind(user.id)
      .first<string>("id");
    if (!reviewId) throw Error();
    const get = (cookie = session.cookie) =>
      api(app, R.systemAsk(reviewId), cookie, {}, e);
    const card = async () => SystemAskSchema.parse(await (await get()).json());
    const answer = (optionId = "approve_once", cookie = session.cookie) =>
      api(
        app,
        R.systemAskAnswer(reviewId),
        cookie,
        { method: "POST", body: { optionId } },
        e,
      );
    return { get, card, answer, reviewId };
  }
  const requests = async () =>
    (await listSignatureRequests(e, caller, id, 1)).requests;
  return { ...f, ctx, propose, stage, requests };
}
it.each([false, true])(
  "separates creation, sending and withdrawal with owner-only decisions (hosted=%s)",
  async (hosted) => {
    const f = await decision(hosted);
    const a = await f.stage();
    expect(f.ctx.effects.workspaceWrites).toBe(1);
    expect((await f.propose()).ok).toBe(false);
    expect(await f.requests()).toEqual([]);
    expect((await f.unbound("list_comments"))?.structuredContent).toMatchObject(
      { threads: [] },
    );
    expect(await standaloneSources(f.e, f.user, Date.now())).toEqual([]);
    const card = await a.card();
    expect(card.signatureReview).toMatchObject({
      state: "proposal",
      requestId: null,
      title: null,
      message: null,
      parties: [{ email: "alex@example.com" }, { email: "bob@example.com" }],
    });
    const other = await login(`${newId()}@example.com`, "member");
    expect((await a.get(other.cookie)).status).toBe(404);
    expect((await a.answer("approve_once", other.cookie)).status).toBe(404);
    const answers = await Promise.all([a.answer(), a.answer()]);
    expect(answers.some((r) => r.ok)).toBe(true);
    expect((await a.card()).signatureReview?.state).toBe("completed");
    const requests = await f.requests();
    expect(requests).toHaveLength(1);
    const r = requests[0];
    if (!r) throw Error();
    expect(r.status).toBe("pending");
    expect(a.reviewId).not.toContain(r.id);
    expect(r.parties.map((p) => p.email)).toEqual([
      "alex@example.com",
      "bob@example.com",
    ]);
    const posted = (await f.unbound("list_comments"))?.structuredContent;
    expect(posted).toMatchObject({
      threads: [
        {
          comments: [
            {
              body: expect.stringContaining(
                "alex@example.com\nbob@example.com",
              ),
              ask: {
                question: expect.stringContaining(r.contentHash),
                options: [
                  { label: "Send invitations" },
                  { label: "Keep unsent" },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(f.send).not.toHaveBeenCalled();
    const cancel = await f.stage({ requestId: r.id });
    expect((await cancel.answer("cancel")).ok).toBe(true);
    expect((await f.requests())[0]?.status).toBe("pending");
    const b = await f.stage({ requestId: r.id });
    expect((await b.card()).signatureReview?.requestId).toBe(r.id);
    expect((await b.answer()).ok).toBe(true);
    expect((await b.card()).signatureReview?.state).toBe("completed");
    expect((await f.requests())[0]?.status).toBe("withdrawn");
    expect((await a.answer()).ok).toBe(true);
    expect((await b.answer()).ok).toBe(true);
    expect(await f.requests()).toHaveLength(1);
    expect(f.send).not.toHaveBeenCalled();
  },
);
it("refuses stale content, epoch, foreign pages and unsafe proposals", async () => {
  const f = await decision();
  expect((await f.propose({ id: newId() })).ok).toBe(false);
  expect((await f.propose({ message: "token: secret" })).ok).toBe(false);
  const a = await f.stage({
    title: "Contract",
    message: "Line one\nLine two",
    parties: [party],
  });
  expect((await a.card()).signatureReview).toMatchObject({
    title: "Contract",
    message: "Line one\nLine two",
    parties: [{ email: "alex@example.com" }],
  });
  await f.e.DB.prepare("update artifacts set title='Changed' where id=?")
    .bind(f.id)
    .run();
  expect((await a.answer()).ok).toBe(true);
  expect((await a.card()).signatureReview?.state).toBe("changed");
  const b = await f.stage();
  await f.e.DB.prepare(
    "update users set session_epoch=session_epoch+1 where id=?",
  )
    .bind(f.user.id)
    .run();
  expect((await b.get()).ok).toBe(false);
  expect((await b.answer()).ok).toBe(false);
  expect(await f.requests()).toHaveLength(0);
});
it("requires a passkey when policy applies and refuses a stale confirmation policy", async () => {
  const f = await decision();
  const prior = await f.stage();
  const auth = await FakeAuthenticator.create();
  const origin = `http://${f.e.APP_HOST}`;
  const rpId = f.e.APP_HOST.split(":")[0] as string;
  const begin = await registerBegin(f.e, f.user, undefined);
  const key = await registerFinish(
    f.e,
    f.user,
    await auth.attest({
      challenge: begin.options.challenge as string,
      origin,
      rpId,
    }),
    "Test Key",
    undefined,
  );
  await f.e.DB.prepare("update passkeys set created_at=? where id=?")
    .bind(Date.now() - 48 * 3600000, key.id)
    .run();
  expect((await prior.answer()).ok).toBe(false);
  expect(await f.requests()).toHaveLength(0);
  expect((await prior.answer("cancel")).ok).toBe(true);
  const cancel = await f.stage();
  expect((await cancel.answer("cancel")).ok).toBe(true);
  const a = await f.stage();
  expect((await a.card()).ask.confirm).toBe("passkey");
  expect((await a.answer()).status).toBe(403);
  expect(await f.requests()).toHaveLength(0);
});
it.each(["title", "expiry", "party"])(
  "rejects a changed %s in the signature commit transaction",
  async (kind) => {
    const f = await decision();
    const request =
      kind === "party"
        ? await createSignatureRequest(f.e, f.user, f.id, { parties: [party] })
        : null;
    const a = await f.stage(request ? { requestId: request.id } : {});
    let committing = false,
      raced = false;
    f.e.DB = new Proxy(f.e.DB, {
      get(db, k) {
        if (k === "prepare")
          return (sql: string) => {
            if (
              sql.includes(
                request
                  ? "SET status = 'withdrawn'"
                  : "INSERT INTO signature_requests",
              )
            )
              committing = true;
            return db.prepare(sql);
          };
        if (k === "batch")
          return async (stmts: D1PreparedStatement[]) => {
            if (committing && !raced) {
              raced = true;
              if (request)
                await db
                  .prepare(
                    "update signature_parties set status='signed' where request_id=?",
                  )
                  .bind(request.id)
                  .run();
              else if (kind === "expiry")
                await db
                  .prepare("update ask_effects set expires_at=1 where id=?")
                  .bind(a.reviewId)
                  .run();
              else
                await db
                  .prepare("update artifacts set title='Renamed' where id=?")
                  .bind(f.id)
                  .run();
            }
            return db.batch(stmts);
          };
        const v = Reflect.get(db, k, db);
        return typeof v === "function" ? v.bind(db) : v;
      },
    });
    await a.answer();
    expect(raced).toBe(true);
    expect((await a.card()).signatureReview?.state).toBe("changed");
    if (request) expect((await f.requests())[0]?.status).toBe("pending");
    else expect(await f.requests()).toHaveLength(0);
    expect((await f.unbound("list_comments"))?.structuredContent).toMatchObject(
      { threads: [] },
    );
    expect(f.send).not.toHaveBeenCalled();
  },
);
it("sends no invitation until a separate pick on the original page Ask", async () => {
  const f = await decision();
  await f.e.DB.prepare("UPDATE users SET created_at=? WHERE id=?")
    .bind(Date.now() - 2 * 86400000, f.user.id)
    .run();
  const a = await f.stage({ parties: [party] });
  expect((await a.answer()).ok).toBe(true);
  expect((await a.card()).signatureReview?.state).toBe("completed");
  const result = await f.unbound("list_comments");
  if (!result?.structuredContent) throw Error();
  const t = (result.structuredContent as CommentList).threads[0];
  const c = t?.comments[0];
  const send = c?.ask?.options.find((o) => o.label === "Send invitations");
  if (!t || !c || !send) throw Error();
  const pick = (optionId: string) =>
    api(
      app,
      R.commentAnswer(f.id, t.id, c.id),
      f.session.cookie,
      { method: "POST", body: { optionId } },
      f.e,
    );
  expect((await pick("keep_unsent")).ok).toBe(true);
  expect(f.send).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) expect((await pick(send.id)).ok).toBe(true);
  expect(f.send.mock.calls.map(([m]) => m.to)).toEqual(["alex@example.com"]);
});
it("returns no preview on malformed manifests, over-budget snapshots or understated file sizes", async () => {
  const f = await fixture();
  const original = await f.e.DB.prepare(
    "select manifest from versions where artifact_id=?",
  )
    .bind(f.id)
    .first<string>("manifest");
  const [file] = JSON.parse(original ?? "[]");
  for (const value of [
    "[null]",
    JSON.stringify([{ ...file, size: 8388609 }]),
    JSON.stringify(Array(65).fill(file)),
  ]) {
    await f.e.DB.prepare("update versions set manifest=? where artifact_id=?")
      .bind(value, f.id)
      .run();
    expect(await f.review()).toBeUndefined();
  }
  await f.e.DB.prepare("update versions set manifest=? where artifact_id=?")
    .bind(JSON.stringify([{ ...file, size: 1 }]), f.id)
    .run();
  await expect(
    computeVersionContentHash(f.e, f.caller, f.id, 1, { bytes: 1, files: 1 }),
  ).rejects.toThrow("too large");
  expect(f.send).not.toHaveBeenCalled();
});
it("suppresses preview errors on another owner's page or after losing eligibility", async () => {
  const f = await fixture();
  const other = await fixture();
  expect(
    await signaturePreview(
      f.e,
      { ...other.scope, pageId: f.id },
      "request_signatures",
      { id: f.id },
    ),
  ).toBeUndefined();
  expect(
    await signaturePreview(
      { ...f.e, AUTH_DOMAINS: "unrelated.example" },
      f.scope,
      "request_signatures",
      { id: f.id },
    ),
  ).toBeUndefined();
  await f.e.DB.prepare("update users set restricted_manual=1 where id=?")
    .bind(f.user.id)
    .run();
  expect(await f.review()).toBeUndefined();
});
it("keeps a lost response after the signing transaction unknown without retrying", async () => {
  const f = await decision();
  const a = await f.stage({ parties: [party] });
  let committing = false,
    lost = false;
  f.e.DB = new Proxy(f.e.DB, {
    get(db, k) {
      if (k === "prepare")
        return (sql: string) => {
          if (sql.includes("INSERT INTO signature_requests")) committing = true;
          return db.prepare(sql);
        };
      if (k === "batch")
        return async (stmts: D1PreparedStatement[]) => {
          const out = await db.batch(stmts);
          if (committing && !lost) {
            lost = true;
            throw new Error("Lost response");
          }
          return out;
        };
      const v = Reflect.get(db, k, db);
      return typeof v === "function" ? v.bind(db) : v;
    },
  });
  await a.answer();
  expect(lost).toBe(true);
  expect((await a.card()).signatureReview?.state).toBe("unknown");
  await a.answer();
  expect((await a.card()).signatureReview?.state).toBe("unknown");
  expect(await f.requests()).toHaveLength(1);
  expect((await f.unbound("list_comments"))?.structuredContent).toMatchObject({
    threads: [],
  });
  expect(f.send).not.toHaveBeenCalled();
});

describe("signature routing (#5429)", () => {
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const)(
    "stages through search and shows the review only in the owner's interactive Inbox (hosted=%s, withdraw=%s)",
    async (hosted, withdraw) => {
      const f = await decision(hosted);
      const name = withdraw
        ? "withdraw_signature_request"
        : "request_signatures";
      const request = withdraw
        ? await createSignatureRequest(f.e, f.user, f.id, { parties: [party] })
        : null;
      const catalog = turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []);
      expect(catalog.allowed.has(name)).toBe(true);
      expect(catalog.inline.has(name)).toBe(false);
      const output: string[] = [];
      const calls = [
        { name: "search_tools", arguments: { query: name, source: "oa" } },
        {
          name: "call_tool",
          arguments: {
            name,
            source: "oa",
            args: { id: f.id, ...(request ? { requestId: request.id } : {}) },
          },
        },
      ];
      const AI = {
        async run(
          _model: string,
          input: { messages: Array<{ role: string; content: string }> },
        ) {
          const results = input.messages.filter((m) => m.role === "tool");
          if (results.length)
            output.push(results[results.length - 1]?.content ?? "");
          const call = calls.shift();
          if (!call)
            return { response: "Review the request in your private Inbox." };
          return {
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      id: newId(),
                      type: "function",
                      function: {
                        name: call.name,
                        arguments: JSON.stringify(call.arguments),
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      } as unknown as Ai;
      const turn = await runHostedAiTurn({
        user: f.user,
        caller: f.ctx.caller,
        env: { ...f.e, AI, ASSISTANT_AGENT: undefined },
        entryPoint: "doc_ask",
        artifactId: f.id,
        prompt: "Please request review of this change.",
        meter: {
          reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
          settleTurn: async () => NO_CHARGE,
          releaseTurn: async () => {},
        },
      });
      expect(turn.effects.workspaceWrites).toBe(1);
      expect(output[0]).toContain(name);
      expect(output[1]).toContain("confirmation_required");
      expect(output[1]).not.toMatch(/alex@example|Private page|Bob/);
      const inbox = (who = f.user) =>
        systemInboxItems(f.e, who, [], [], Date.now(), "details");
      const rows = await inbox();
      expect(rows).toHaveLength(1);
      const item = rows[0];
      expect(item?.systemAsk?.signatureReview?.page.id).toBe(f.id);
      expect(item?.artifact).toBeNull();
      expect(item?.systemAsk?.signatureReview?.requestId).toBe(
        request?.id ?? null,
      );
      expect(await standaloneSources(f.e, f.user, Date.now())).toEqual([]);
      const other = await login(`other-${newId()}@x.com`, "member");
      const stranger = await getUser(f.e, other.userId);
      if (!stranger) throw new Error("Missing member");
      expect(await inbox(stranger)).toEqual([]);
      expect(await f.requests()).toHaveLength(withdraw ? 1 : 0);
      if (request) expect((await f.requests())[0]?.status).toBe("pending");
      expect(f.send).not.toHaveBeenCalled();
      const flags = f.e.FLAG_OVERRIDES ?? "";
      for (const key of flags.split(",")) {
        f.e.FLAG_OVERRIDES = flags.replace(key, key.replace("true", "false"));
        expect(
          turnCatalog(f.ctx, await runtimeFlags(f.e, f.user), []).allowed.has(
            name,
          ),
        ).toBe(false);
        expect(await inbox()).toEqual([]);
      }
    },
  );
});
