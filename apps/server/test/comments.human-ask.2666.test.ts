import { env } from "cloudflare:workers";
import {
  type Comment,
  type CommentList,
  HUMAN_ASK_CREATE_FLAG,
  type Member,
  MOBILE_NATIVE_ACTIONS_FLAG,
  MOBILE_NATIVE_COMMENTS_FLAG,
  newId,
  R,
  type CommentThread as Thread,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

// #2666 Slice 1: interactive owner/editor humans can post structured choice asks
// over REST when `asks.human_create` is enabled, failing closed (404) when off.
// Per Leo's Dec 2 decision on #2666, human asks ship without `highStakes`.

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

const envWithFlags = (overrides: string, extra: Partial<Env> = {}): Env => ({
  ...E,
  FLAG_OVERRIDES: overrides,
  ...extra,
});

const FLAG_ON = envWithFlags(`${HUMAN_ASK_CREATE_FLAG}=true`);
const FLAG_OFF = envWithFlags(`${HUMAN_ASK_CREATE_FLAG}=false`);

type U = { cookie: string; userId: string; member: Member; email: string };
let owner: U;
let editor: U;
let editor2: U;
let viewer: U;
let commenter: U;
let guest: U;
let outsideEditor: U;
let stranger: U;

const NOTE = { kind: "note" } as const;
const PLAIN_OPTS = [
  { id: "compact", label: "Compact layout", detail: "Fits one screen" },
  { id: "expanded", label: "Expanded layout" },
];

async function mk(
  prefix: string,
  role: Member["role"] = "member",
  domain = "team.example",
): Promise<U> {
  const email = `${prefix}-${tag}@${domain}`;
  const l = await login(email, role);
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

async function setup(extra: Record<string, unknown> = {}) {
  const published = await publish(
    E,
    owner.member,
    {
      title: "Human ask test page",
      format: "html",
      content: "<p>Decision doc for testing human asks.</p>",
      comments: "everyone",
      ...extra,
    } as never,
    null,
    undefined,
    "create",
  );
  const share = (u: U, role: "editor" | "commenter" | "viewer") =>
    api(app, R.shares(published.id), owner.cookie, {
      method: "PUT",
      body: { email: u.email, role },
    });
  await share(editor, "editor");
  await share(editor2, "editor");
  await share(outsideEditor, "editor");
  await share(viewer, "viewer");
  await share(commenter, "commenter");
  await share(guest, "commenter");
  return published.id;
}

const postThread = (
  id: string,
  auth: string | null,
  body: Record<string, unknown>,
  targetEnv: Env = FLAG_ON,
  headers: Record<string, string> = {},
) =>
  api(
    app,
    R.comments(id),
    auth,
    {
      method: "POST",
      body,
      headers: {
        ...(auth ? {} : { "cf-connecting-ip": "198.51.100.42" }),
        ...headers,
      },
    },
    targetEnv,
  );

const postReply = (
  id: string,
  threadId: string,
  auth: string | null,
  body: Record<string, unknown>,
  targetEnv: Env = FLAG_ON,
  headers: Record<string, string> = {},
) =>
  api(
    app,
    R.commentReplies(id, threadId),
    auth,
    {
      method: "POST",
      body,
      headers: {
        ...(auth ? {} : { "cf-connecting-ip": "198.51.100.43" }),
        ...headers,
      },
    },
    targetEnv,
  );

const answer = (
  id: string,
  threadId: string,
  commentId: string,
  auth: string | null,
  body: Record<string, unknown>,
  targetEnv: Env = FLAG_ON,
) =>
  api(
    app,
    R.commentAnswer(id, threadId, commentId),
    auth,
    { method: "POST", body },
    targetEnv,
  );

beforeAll(async () => {
  owner = await mk("ha-owner", "owner");
  editor = await mk("ha-editor");
  editor2 = await mk("ha-editor2");
  outsideEditor = await mk("ha-outside", "member", "external.example");
  viewer = await mk("ha-viewer");
  commenter = await mk("ha-commenter");
  guest = await mk("ha-guest", "guest");
  stranger = await mk("ha-stranger");
});

describe("human asks over REST (#2666 Slice 1)", () => {
  it("fails closed with 404 and zero DB writes when asks.human_create is off (default)", async () => {
    const id = await setup({ visibility: "public" });
    const seedRes = await postThread(
      id,
      owner.cookie,
      { anchor: NOTE, body: "Plain thread works while flag is off" },
      FLAG_OFF,
    );
    expect(seedRes.status).toBe(201);
    const seed = (await seedRes.json()) as Thread;

    const validAsk = {
      question: "Which layout should we ship?",
      options: PLAIN_OPTS,
      to: [{ key: editor.userId }],
      decider: { key: editor.userId },
    };

    for (const targetEnv of [E, FLAG_OFF]) {
      const threadRes = await postThread(
        id,
        owner.cookie,
        { anchor: NOTE, body: "Attempt while off", ask: validAsk },
        targetEnv,
      );
      expect(threadRes.status).toBe(404);

      const replyRes = await postReply(
        id,
        seed.id,
        editor.cookie,
        { body: "Reply attempt while off", ask: validAsk },
        targetEnv,
      );
      expect(replyRes.status).toBe(404);
    }

    // Zero extra threads, comments, or D1 artifact_asks rows were written.
    const list = (await (
      await api(app, R.comments(id), owner.cookie, {}, FLAG_OFF)
    ).json()) as CommentList;
    expect(list.threads).toHaveLength(1);
    expect(list.threads[0]?.comments).toHaveLength(1);
    const askRows = await E.DB.prepare(
      "select count(*) as n from artifact_asks where artifact_id = ?",
    )
      .bind(id)
      .first<{ n: number }>();
    expect(askRows?.n ?? 0).toBe(0);
  });

  it("owner and editor can post structured asks on new threads and replies when asks.human_create is on, and teammates can weigh in & decide", async () => {
    const id = await setup();

    const createRes = await postThread(id, owner.cookie, {
      anchor: NOTE,
      body: "Need a call on layout before Monday.",
      ask: {
        question: "Which layout should we ship?",
        options: PLAIN_OPTS,
        to: [{ key: editor.userId }, { key: editor2.userId }],
        decider: { key: editor.userId, reason: "Owns the layout surface." },
        recommended: { optionId: "compact", why: "Faster to scan." },
      },
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as Thread;
    const root = created.comments[0] as Comment;
    expect(root.typed).toBe(true);
    expect(root.author.kind).toBe("user");
    expect(root.author.id).toBe(owner.userId);
    expect(root.ask?.question).toBe("Which layout should we ship?");
    expect(root.ask?.options).toEqual(PLAIN_OPTS);
    expect(root.ask?.recommended).toEqual({
      optionId: "compact",
      why: "Faster to scan.",
    });
    expect(root.ask?.decider?.id).toBe(editor.userId);
    expect(root.ask?.chosenBy?.id).toBe(owner.userId);
    expect(root.ask?.chosenReason).toBe("Owns the layout surface.");
    expect(root.ask?.confirm).toBeUndefined();

    // Non-decider addressee (editor2) can weigh in.
    const weighRes = await answer(id, created.id, root.id, editor2.cookie, {
      optionId: "expanded",
    });
    expect(weighRes.status).toBe(200);
    const weighed = (await weighRes.json()) as Comment;
    expect(weighed.ask?.answer).toBeUndefined();
    expect(weighed.ask?.picks).toHaveLength(1);
    expect(weighed.ask?.picks?.[0]?.optionId).toBe("expanded");

    // Decider (editor) decides.
    const decideRes = await answer(id, created.id, root.id, editor.cookie, {
      optionId: "compact",
    });
    expect(decideRes.status).toBe(200);
    const decided = (await decideRes.json()) as Comment;
    expect(decided.ask?.answer?.optionId).toBe("compact");
    expect(decided.ask?.answer?.by.id).toBe(editor.userId);
    expect(decided.ask?.answer?.typed).toBe(true);

    // An agent reading via PAT must never see answer.yes or workChoice on a human ask.
    const ownerPat = await createPat(E, owner.userId, "read-agent", "read");
    const patList = await api(app, R.comments(id), ownerPat.token, {}, FLAG_ON);
    expect(patList.status).toBe(200);
    const patComment = ((await patList.json()) as CommentList).threads
      .flatMap((t) => t.comments)
      .find((c) => c.id === root.id);
    expect(patComment?.ask?.answer?.yes).toBe(false);
    expect(patComment?.ask?.answer?.workChoice).toBeUndefined();

    // #2864 invariant: passkey challenge stays off for asks.
    const chRes = await api(
      app,
      R.commentAnswerChallenge(id, created.id, root.id),
      editor.cookie,
      { method: "POST", body: { optionId: "compact" } },
      FLAG_ON,
    );
    expect(chRes.status).toBe(400);

    // Editor can also post an ask as a reply with empty body (defaults to ask.question).
    const replyRes = await postReply(id, created.id, editor.cookie, {
      body: "",
      ask: {
        question: "Ship the follow-up today?",
        options: [
          { id: "yes", label: "Yes, today" },
          { id: "tomorrow", label: "Tomorrow" },
        ],
        to: [{ key: "me" }],
      },
    });
    expect(replyRes.status).toBe(201);
    const reply = (await replyRes.json()) as Comment;
    expect(reply.body).toBe("Ship the follow-up today?");
    expect(reply.typed).toBe(true);
    expect(reply.ask?.question).toBe("Ship the follow-up today?");
    expect(reply.ask?.decider?.id).toBe(editor.userId);
  });

  it("blocks guests, anonymous visitors, outside editors, viewers, commenters, read-only tokens, and write tokens from posting REST asks", async () => {
    const id = await setup({ visibility: "public" });
    const domainEnv = envWithFlags(`${HUMAN_ASK_CREATE_FLAG}=true`, {
      AUTH_DOMAINS: "team.example",
    });
    const plain = (await (
      await postThread(
        id,
        owner.cookie,
        { anchor: NOTE, body: "Seed thread" },
        domainEnv,
      )
    ).json()) as Thread;

    const readPat = await createPat(E, owner.userId, "ro-tok", "read");
    const writePat = await createPat(E, owner.userId, "rw-tok", "full");

    // Sanity check: the PATs genuinely authenticate (readPat can read; writePat can post plain comments).
    expect(
      (await api(app, R.comments(id), readPat.token, {}, domainEnv)).status,
    ).toBe(200);
    expect(
      (
        await postReply(
          id,
          plain.id,
          writePat.token,
          { body: "Plain reply from write PAT" },
          domainEnv,
        )
      ).status,
    ).toBe(201);

    const validAsk = {
      question: "Approve?",
      options: PLAIN_OPTS,
      to: [{ key: owner.userId }],
    };

    const blockedCallers: [string, string | null][] = [
      ["anonymous", null],
      ["guest-role", guest.cookie],
      ["outside-domain editor", outsideEditor.cookie],
      ["viewer-share", viewer.cookie],
      ["commenter-share", commenter.cookie],
      ["read-only PAT", readPat.token],
      ["write PAT (non-interactive)", writePat.token],
    ];

    for (const [label, auth] of blockedCallers) {
      const rThread = await postThread(
        id,
        auth,
        { anchor: NOTE, body: `Attempt by ${label}`, ask: validAsk },
        domainEnv,
      );
      expect(rThread.status, `thread ask for ${label}`).toBe(403);

      const rReply = await postReply(
        id,
        plain.id,
        auth,
        { body: `Reply attempt by ${label}`, ask: validAsk },
        domainEnv,
      );
      expect(rReply.status, `reply ask for ${label}`).toBe(403);
    }

    // Only the seed comment + plain write-PAT reply exist; no ask was created.
    const list = (await (
      await api(app, R.comments(id), owner.cookie, {}, domainEnv)
    ).json()) as CommentList;
    expect(list.threads).toHaveLength(1);
    expect(list.threads[0]?.comments).toHaveLength(2);
    expect(list.threads[0]?.comments.every((c) => c.ask === undefined)).toBe(
      true,
    );
  });

  it("enforces strict validation, reserved ids, caps, sharePeople, and mobile retry refusals on REST asks", async () => {
    const id = await setup();
    const seed = (await (
      await postThread(id, owner.cookie, { anchor: NOTE, body: "Seed thread" })
    ).json()) as Thread;

    const invalidAsks: [string, Record<string, unknown>][] = [
      [
        "fewer than 2 options",
        {
          question: "Q?",
          options: [{ id: "a", label: "Only one" }],
          to: [{ key: "me" }],
        },
      ],
      [
        "more than 6 options",
        {
          question: "Q?",
          options: Array.from({ length: 7 }, (_, i) => ({
            id: `o${i}`,
            label: `Option ${i}`,
          })),
          to: [{ key: "me" }],
        },
      ],
      [
        "duplicate option ids",
        {
          question: "Q?",
          options: [
            { id: "dup", label: "One" },
            { id: "dup", label: "Two" },
          ],
          to: [{ key: "me" }],
        },
      ],
      [
        "reserved 'other' option id",
        {
          question: "Q?",
          options: [
            { id: "other", label: "Other" },
            { id: "ok", label: "OK" },
          ],
          to: [{ key: "me" }],
        },
      ],
      [
        "reserved '__own' dashboard sentinel option id",
        {
          question: "Q?",
          options: [
            { id: "__own", label: "Something else" },
            { id: "ok", label: "OK" },
          ],
          to: [{ key: "me" }],
        },
      ],
      [
        "reserved server-effect option id",
        {
          question: "Q?",
          options: [
            { id: "confirm_folder_move_abc", label: "Confirm" },
            { id: "cancel", label: "Cancel" },
          ],
          to: [{ key: "me" }],
        },
      ],
      [
        "agent-only action option",
        {
          question: "Merge?",
          options: [
            { id: "m", label: "Merge", action: "merge" },
            { id: "n", label: "No" },
          ],
          to: [{ key: "me" }],
        },
      ],
      [
        "highStakes option rejected per Dec 2 decision",
        {
          question: "Send?",
          options: [
            {
              id: "send",
              label: "Send",
              highStakes: { reason: "Emails customers" },
            },
            { id: "hold", label: "Hold" },
          ],
          to: [{ key: "me" }],
        },
      ],
      [
        "server-only confirm field",
        {
          question: "Q?",
          options: PLAIN_OPTS,
          to: [{ key: "me" }],
          confirm: "passkey",
        },
      ],
      [
        "server-only memoryProposal field",
        {
          question: "Q?",
          options: PLAIN_OPTS,
          to: [{ key: "me" }],
          memoryProposal: {
            kind: "always_on_memory",
            ruleText: "Always reply briefly.",
            ruleChars: 21,
            currentAlwaysOnChars: 0,
          },
        },
      ],
      [
        "server-only connectorApproval field",
        {
          question: "Q?",
          options: PLAIN_OPTS,
          to: [{ key: "me" }],
          connectorApproval: {
            kind: "connector_write",
            approvalId: "ap1",
            connectorId: "c1",
            connectorName: "Slack",
            toolName: "post_message",
            callCount: 1,
            argsSummary: {},
            options: { approveOnce: "approve_once", cancel: "cancel" },
          },
        },
      ],
      [
        "retired signoff shape",
        {
          question: "Q?",
          options: PLAIN_OPTS,
          to: [{ key: "me" }],
          shape: "signoff",
        },
      ],
      [
        "recommended option not in options",
        {
          question: "Q?",
          options: PLAIN_OPTS,
          to: [{ key: "me" }],
          recommended: { optionId: "missing", why: "Nope" },
        },
      ],
      [
        "viewer named as decider",
        {
          question: "Q?",
          options: PLAIN_OPTS,
          to: [{ key: viewer.userId }],
          decider: { key: viewer.userId },
        },
      ],
      [
        "stranger without read access in to",
        {
          question: "Q?",
          options: PLAIN_OPTS,
          to: [{ key: stranger.userId }],
        },
      ],
    ];

    for (const [name, badAsk] of invalidAsks) {
      const r = await postThread(id, owner.cookie, {
        anchor: NOTE,
        body: `Invalid: ${name}`,
        ask: badAsk,
      });
      expect(r.status, name).toBe(400);
    }

    // sharePeople cannot be combined with ask.
    const shareRes = await postThread(id, owner.cookie, {
      anchor: NOTE,
      body: "Ask with sharePeople",
      people: [editor.userId],
      sharePeople: "commenter",
      ask: {
        question: "Q?",
        options: PLAIN_OPTS,
        to: [{ key: "me" }],
      },
    });
    expect(shareRes.status).toBe(400);

    // Mobile retry header (X-OA-Mobile-Request) is refused with 400 on asks (thread and reply).
    const mobileEnv = envWithFlags(
      `${HUMAN_ASK_CREATE_FLAG}=true,${MOBILE_NATIVE_ACTIONS_FLAG}=true,${MOBILE_NATIVE_COMMENTS_FLAG}=true`,
    );
    const mobileHeaders = {
      "X-OA-Mobile-Request": "11111111-2222-4333-8444-555555555555",
    };
    const mobileThreadRes = await postThread(
      id,
      owner.cookie,
      {
        anchor: NOTE,
        body: "Mobile ask retry",
        ask: { question: "Q?", options: PLAIN_OPTS, to: [{ key: "me" }] },
      },
      mobileEnv,
      mobileHeaders,
    );
    expect(mobileThreadRes.status).toBe(400);

    const mobileReplyRes = await postReply(
      id,
      seed.id,
      owner.cookie,
      {
        body: "Mobile reply ask retry",
        ask: { question: "Q?", options: PLAIN_OPTS, to: [{ key: "me" }] },
      },
      mobileEnv,
      { "X-OA-Mobile-Request": "11111111-2222-4333-8444-555555555556" },
    );
    expect(mobileReplyRes.status).toBe(400);
  });
});
