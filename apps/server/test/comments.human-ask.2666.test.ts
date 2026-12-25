import { env } from "cloudflare:workers";
import {
  ASK_HIGH_STAKES_REASON_MAX,
  type Comment,
  type CommentList,
  type Member,
  newId,
  R,
  type CommentThread as Thread,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { addThread } from "../src/services/comments.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";

// #2666 Slice 1: interactive owner/editor humans can post structured asks
// (including per-option highStakes + reason) via REST, with strict authz,
// validation, and approval/passkey/edit-lock invariants preserved.

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };
let owner: U;
let editor: U;
let editor2: U;
let viewer: U;
let commenter: U;
let guest: U;
let stranger: U;

const NOTE = { kind: "note" } as const;
const PLAIN_OPTS = [
  { id: "compact", label: "Compact layout", detail: "Fits one screen" },
  { id: "expanded", label: "Expanded layout" },
];
const HIGH_STAKES_OPTS = [
  {
    id: "send",
    label: "Send to all customers",
    highStakes: {
      reason: "Emails all 240 customers and cannot be undone.",
    },
  },
  { id: "hold", label: "Hold for review" },
];

async function mk(prefix: string, role: Member["role"] = "member"): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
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
  await share(viewer, "viewer");
  await share(commenter, "commenter");
  await share(guest, "commenter");
  return published.id;
}

const postThread = (
  id: string,
  auth: string | null,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  api(app, R.comments(id), auth, {
    method: "POST",
    body,
    headers: {
      ...(auth ? {} : { "cf-connecting-ip": "198.51.100.42" }),
      ...headers,
    },
  });

const postReply = (
  id: string,
  threadId: string,
  auth: string | null,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  api(app, R.commentReplies(id, threadId), auth, {
    method: "POST",
    body,
    headers: {
      ...(auth ? {} : { "cf-connecting-ip": "198.51.100.43" }),
      ...headers,
    },
  });

const answer = (
  id: string,
  threadId: string,
  commentId: string,
  auth: string | null,
  body: Record<string, unknown>,
) =>
  api(app, R.commentAnswer(id, threadId, commentId), auth, {
    method: "POST",
    body,
  });

beforeAll(async () => {
  owner = await mk("ha-owner", "owner");
  editor = await mk("ha-editor");
  editor2 = await mk("ha-editor2");
  viewer = await mk("ha-viewer");
  commenter = await mk("ha-commenter");
  guest = await mk("ha-guest", "guest");
  stranger = await mk("ha-stranger");
});

describe("human asks over REST (#2666 Slice 1)", () => {
  it("owner and editor can post structured asks on new threads and replies, and teammates can weigh in & decide", async () => {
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

    // Non-decider addressee (editor2) can weigh in on a plain ask.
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
    const patList = await api(app, R.comments(id), ownerPat.token);
    expect(patList.status).toBe(200);
    const patComment = ((await patList.json()) as CommentList).threads
      .flatMap((t) => t.comments)
      .find((c) => c.id === root.id);
    expect(patComment?.ask?.answer?.yes).toBe(false);
    expect(patComment?.ask?.answer?.workChoice).toBeUndefined();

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

  it("supports per-option highStakes + reason and enforces edit lock, no weigh-ins, no pass, no retract, and audit without reason text", async () => {
    const id = await setup();

    const createRes = await postThread(id, owner.cookie, {
      anchor: NOTE,
      body: "Ready to email the launch list?",
      ask: {
        question: "Send the launch email?",
        options: HIGH_STAKES_OPTS,
        to: [{ key: editor.userId }],
        decider: { key: editor.userId, reason: "Owns customer comms." },
      },
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as Thread;
    const root = created.comments[0] as Comment;
    expect(root.ask?.options[0]?.highStakes).toEqual({
      reason: "Emails all 240 customers and cannot be undone.",
    });
    expect(root.ask?.options[1]?.highStakes).toBeUndefined();
    expect(root.ask?.confirm).toBeUndefined();
    expect(root.can.edit).toBe(false);

    // Edit lock (#2623): high-stakes ask cannot be edited.
    const editRes = await api(
      app,
      R.comment(id, created.id, root.id),
      owner.cookie,
      { method: "PATCH", body: { body: "Changed body" } },
    );
    expect(editRes.status).toBe(409);
    expect((await errOf(editRes)).code).toBe("conflict");

    // Non-decider (owner and editor2) cannot pick on a high-stakes ask.
    const ownerPick = await answer(id, created.id, root.id, owner.cookie, {
      optionId: "send",
    });
    expect(ownerPick.status).toBe(403);
    const otherPick = await answer(id, created.id, root.id, editor2.cookie, {
      optionId: "hold",
    });
    expect(otherPick.status).toBe(403);

    // Decider sees role: "decide" and cannot pass a high-stakes ask.
    const editorList = (await (
      await api(app, R.comments(id), editor.cookie)
    ).json()) as CommentList;
    const asEditor = editorList.threads[0]?.comments[0];
    expect(asEditor?.ask?.role).toBe("decide");
    expect(asEditor?.ask?.canPass).toBeUndefined();
    const passRes = await api(
      app,
      R.commentAskDecider(id, created.id, root.id),
      editor.cookie,
      {
        method: "POST",
        body: { passTo: editor2.userId, expectedMoves: 0 },
      },
    );
    expect(passRes.status).toBe(403);

    // #2864 invariant: passkey challenge stays off for asks.
    const chRes = await api(
      app,
      R.commentAnswerChallenge(id, created.id, root.id),
      editor.cookie,
      { method: "POST", body: { optionId: "send" } },
    );
    expect(chRes.status).toBe(400);

    // Decider answers the high-stakes option.
    const pickRes = await answer(id, created.id, root.id, editor.cookie, {
      optionId: "send",
    });
    expect(pickRes.status).toBe(200);
    const picked = (await pickRes.json()) as Comment;
    expect(picked.ask?.answer?.optionId).toBe("send");
    expect(picked.ask?.answer?.typed).toBe(true);

    // High-stakes ask cannot be silently retracted.
    const retractRes = await api(
      app,
      R.commentAnswer(id, created.id, root.id),
      editor.cookie,
      { method: "DELETE" },
    );
    expect(retractRes.status).toBe(409);

    // ask.approve audit row records highStakes flag without leaking reason text.
    const auditRow = await E.DB.prepare(
      "select detail from audit_events where action = 'ask.approve' and target_id = ?",
    )
      .bind(root.id)
      .first<{ detail: string }>();
    expect(auditRow).not.toBeNull();
    const rawDetail = auditRow?.detail ?? "";
    const detail = JSON.parse(rawDetail) as Record<string, unknown>;
    expect(detail.highStakes).toBe(true);
    expect(detail.optionId).toBe("send");
    expect(detail.askerIsAgent).toBe(false);
    expect(rawDetail).not.toContain("240 customers");
  });

  it("blocks guests, anonymous visitors, viewers, commenters, read-only tokens, and write tokens from posting REST asks", async () => {
    const id = await setup({ visibility: "public" });
    const plain = (await (
      await postThread(id, owner.cookie, { anchor: NOTE, body: "Seed thread" })
    ).json()) as Thread;

    const readPat = await createPat(E, owner.userId, "ro-tok", "read");
    const writePat = await createPat(E, owner.userId, "rw-tok", "full");

    // Sanity check: the PATs genuinely authenticate (readPat can read; writePat can post plain comments).
    expect((await api(app, R.comments(id), readPat.token)).status).toBe(200);
    expect(
      (
        await postReply(id, plain.id, writePat.token, {
          body: "Plain reply from write PAT",
        })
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
      ["viewer-share", viewer.cookie],
      ["commenter-share", commenter.cookie],
      ["read-only PAT", readPat.token],
      ["write PAT (non-interactive)", writePat.token],
    ];

    for (const [label, auth] of blockedCallers) {
      const rThread = await postThread(id, auth, {
        anchor: NOTE,
        body: `Attempt by ${label}`,
        ask: validAsk,
      });
      expect(rThread.status, `thread ask for ${label}`).toBe(403);

      const rReply = await postReply(id, plain.id, auth, {
        body: `Reply attempt by ${label}`,
        ask: validAsk,
      });
      expect(rReply.status, `reply ask for ${label}`).toBe(403);
    }

    // Only the seed comment + plain write-PAT reply exist; no ask was created.
    const list = (await (
      await api(app, R.comments(id), owner.cookie)
    ).json()) as CommentList;
    expect(list.threads).toHaveLength(1);
    expect(list.threads[0]?.comments).toHaveLength(2);
    expect(list.threads[0]?.comments.every((c) => c.ask === undefined)).toBe(
      true,
    );
  });

  it("enforces strict validation, caps, and safety invariants on REST asks and agent highStakes", async () => {
    const id = await setup();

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
        "server-only confirm field",
        {
          question: "Q?",
          options: PLAIN_OPTS,
          to: [{ key: "me" }],
          confirm: "passkey",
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
        "blank highStakes reason",
        {
          question: "Q?",
          options: [
            { id: "a", label: "A", highStakes: { reason: "   " } },
            { id: "b", label: "B" },
          ],
          to: [{ key: "me" }],
        },
      ],
      [
        "overlong highStakes reason",
        {
          question: "Q?",
          options: [
            {
              id: "a",
              label: "A",
              highStakes: {
                reason: "x".repeat(ASK_HIGH_STAKES_REASON_MAX + 1),
              },
            },
            { id: "b", label: "B" },
          ],
          to: [{ key: "me" }],
        },
      ],
      [
        "multiline highStakes reason",
        {
          question: "Q?",
          options: [
            { id: "a", label: "A", highStakes: { reason: "line1\nline2" } },
            { id: "b", label: "B" },
          ],
          to: [{ key: "me" }],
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
        "highStakes ask asking another person without naming decider",
        {
          question: "Send?",
          options: HIGH_STAKES_OPTS,
          to: [{ key: editor.userId }],
        },
      ],
      [
        "highStakes ask with third-party weigh-in",
        {
          question: "Send?",
          options: HIGH_STAKES_OPTS,
          to: [{ key: editor.userId }, { key: editor2.userId }],
          decider: { key: editor.userId },
        },
      ],
      [
        "viewer named as decider",
        {
          question: "Q?",
          options: HIGH_STAKES_OPTS,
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

    // An agent (non-typed) still cannot delegate a highStakes ask to another decider.
    await expect(
      addThread(
        E,
        { id, format: "html", currentVersion: 1 },
        {
          kind: "user",
          id: owner.userId,
          agent: { name: "bot", version: null },
        },
        { userId: owner.userId, short: null, moderator: true },
        {
          anchor: NOTE,
          body: "Agent trying to delegate high-stakes",
          ask: {
            question: "Send?",
            options: HIGH_STAKES_OPTS,
            to: [{ key: editor.userId }],
            decider: { key: editor.userId },
          },
        },
        { moderator: true },
      ),
    ).rejects.toMatchObject({ code: "bad_request" });
  });
});
