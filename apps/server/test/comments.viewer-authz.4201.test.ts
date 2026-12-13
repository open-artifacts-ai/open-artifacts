import { env } from "cloudflare:workers";
import {
  type AccessChangePreview,
  type ArtifactEvent,
  ArtifactEventSchema,
  type ArtifactSummary,
  type AskSlot,
  COMMENT_BODY_MAX,
  type CommentList,
  type CommentThread,
  type HeldList,
  type Inbox,
  type InboxSearchResponse,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { type CanCtx, can } from "../src/auth/policy.js";
import { getDb } from "../src/db/client.js";
import { artifacts, users } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { moveArtifactFolder } from "../src/page-reads/index.js";
import { listHeld, recordHolds } from "../src/services/agent-requests.js";
import { publish } from "../src/services/artifacts.js";
import { installDelivery } from "../src/services/bus-delivery.js";
import { askerAgents } from "../src/services/comment-agents.js";
import { formatMovePreviewBody } from "../src/services/folder-move-confirm.js";
import {
  follow,
  notifyChanged,
  notifyCommented,
} from "../src/services/follows.js";
import { recordShareItem } from "../src/services/inbox-items.js";
import { deliverMemberPush, queuePush } from "../src/services/push.js";
import { getUser } from "../src/services/users.js";
import { vapidKeys } from "../src/services/web-push.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { api, login } from "./helpers.js";
import { close, connect, tool } from "./mcp-helpers.js";
import { png } from "./picture-fixtures.js";

// #4201: Viewers (direct or folder Viewer share without commenter/editor or
// inherited space/team/public comment access) must NOT read comments, asks,
// chat, pictures, agents, decisions, inbox items, or realtime comment events.

const app = createApp();
const E = env as unknown as Env;
const chatEnv: Env = {
  ...E,
  FEATURES: [E.FEATURES, "page_chat"].filter(Boolean).join(","),
};
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };
let owner: U;
let guestViewer: U;
let guestCommenter: U;
let guestEditor: U;
let memberViewer: U;
let memberCommenter: U;
let memberEditor: U;
let restrictedViewer: U;

const UP = { Upgrade: "websocket", Origin: "http://app.localhost" };
let ipSeq = 1;
const ip = () => `198.51.100.${(++ipSeq % 250) + 1}`;

type Sock = {
  ws: WebSocket;
  frames: ArtifactEvent[];
  next: () => Promise<ArtifactEvent>;
};

function wrapWs(ws: WebSocket): Sock {
  const frames: ArtifactEvent[] = [];
  const waiters: ((f: ArtifactEvent) => void)[] = [];
  let read = 0;
  ws.addEventListener("message", (e) => {
    const f = ArtifactEventSchema.parse(JSON.parse(String(e.data)));
    frames.push(f);
    waiters.shift()?.(f);
  });
  ws.accept();
  return {
    ws,
    frames,
    next: () => {
      const i = read++;
      const f = frames[i];
      if (f) return Promise.resolve(f);
      return new Promise((res) => waiters.push(res));
    },
  };
}

async function openEvents(id: string, u: U): Promise<Sock> {
  const r = await api(app, R.events(id), u.cookie, {
    headers: { ...UP, "cf-connecting-ip": ip() },
  });
  if (!r.webSocket) throw new Error(`expected websocket, got ${r.status}`);
  return wrapWs(r.webSocket);
}

async function mk(prefix: string, role: Member["role"]): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  const m = await getUser(E, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

async function pub(
  opts: {
    visibility?: "private" | "team" | "public";
    comments?: "everyone" | "signed-in" | "off";
    by?: U;
  } = {},
): Promise<string> {
  const by = opts.by ?? owner;
  const { id } = await publish(
    chatEnv,
    by.member,
    {
      title: `Page ${newId().slice(0, 6)}`,
      format: "html",
      content: "<p>hello</p>",
      visibility: opts.visibility ?? "private",
      comments: opts.comments ?? "everyone",
    } as never,
    null,
    undefined,
    "create",
  );
  return id;
}

const share = (
  id: string,
  email: string,
  role: "viewer" | "commenter" | "editor",
) =>
  api(app, R.shares(id), owner.cookie, {
    method: "PUT",
    body: { email, role },
  });

const postComment = (
  id: string,
  u: U,
  body = "Internal review comment",
  extra: Record<string, unknown> = {},
) =>
  api(app, R.comments(id), u.cookie, {
    method: "POST",
    body: { anchor: { kind: "note" }, body, ...extra },
  });

const PNG = png();

async function uploadPicture(
  id: string,
  u: U,
  kind: "comment" | "chat",
): Promise<string> {
  const path =
    kind === "chat"
      ? `/api/v1/artifacts/${id}/chat/pictures`
      : `/api/v1/artifacts/${id}/pictures`;
  const r = await api(
    app,
    path,
    u.cookie,
    {
      method: "POST",
      body: {
        type: "image/png",
        bytes: PNG.byteLength,
      },
    },
    chatEnv,
  );
  expect(r.status).toBe(201);
  const { pictureId, url } = (await r.json()) as {
    pictureId: string;
    url: string;
  };
  const u2 = new URL(url, "http://app.localhost");
  const put = await app.request(
    `http://app.localhost${u2.pathname}${u2.search}`,
    {
      method: "PUT",
      headers: {
        "content-type": "image/png",
        "content-length": String(PNG.byteLength),
      },
      body: new Uint8Array(PNG),
    },
    chatEnv,
  );
  expect(put.status).toBe(200);
  return pictureId;
}

const getWithChatEnv = (path: string, cookie: string | null) =>
  api(app, path, cookie, {}, chatEnv);

beforeAll(async () => {
  owner = await mk("v4201-owner", "member");
  guestViewer = await mk("v4201-gv", "guest");
  guestCommenter = await mk("v4201-gc", "guest");
  guestEditor = await mk("v4201-ge", "guest");
  memberViewer = await mk("v4201-mv", "member");
  memberCommenter = await mk("v4201-mc", "member");
  memberEditor = await mk("v4201-me", "member");
  restrictedViewer = await mk("v4201-rv", "member");
  await getDb(E)
    .update(users)
    .set({ restrictedManual: 1 })
    .where(eq(users.id, restrictedViewer.userId));
});

describe("policy.ts comments.read invariants (#4201)", () => {
  const ctx = (o: Partial<CanCtx>): CanCtx => ({
    cap: null,
    personal: true,
    ...o,
  });

  it("denies pure Viewer grants and fails closed on missing inputs", () => {
    expect(
      can(
        "viewer",
        "comments.read",
        ctx({ shareRole: "viewer", inheritedCommentAccess: false }),
      ),
    ).toBe(false);
    expect(
      can(
        "viewer",
        "comments.read",
        ctx({
          cap: "guest",
          shareRole: "viewer",
          commenterPath: false,
          inheritedCommentAccess: false,
        }),
      ),
    ).toBe(false);
    expect(
      can(
        "viewer",
        "comments.read",
        ctx({
          cap: "plan",
          shareRole: "viewer",
          inheritedCommentAccess: false,
        }),
      ),
    ).toBe(false);
    expect(can("viewer", "comments.read", ctx({}))).toBe(false);
    expect(
      can("viewer", "comments.read", ctx({ shareRole: "commenter" })),
    ).toBe(false);
    expect(
      can("viewer", "comments.read", ctx({ inheritedCommentAccess: true })),
    ).toBe(false);
  });

  it("allows Commenter, Editor, capped Guest Editor, plan-capped Owner, and inherited comment access", () => {
    expect(
      can(
        "viewer",
        "comments.read",
        ctx({
          cap: "guest",
          shareRole: "commenter",
          commenterPath: true,
          inheritedCommentAccess: false,
        }),
      ),
    ).toBe(true);
    expect(
      can(
        "viewer",
        "comments.read",
        ctx({
          cap: "guest",
          shareRole: "editor",
          commenterPath: false,
          inheritedCommentAccess: false,
        }),
      ),
    ).toBe(true);
    expect(
      can(
        "viewer",
        "comments.read",
        ctx({
          cap: "plan",
          shareRole: null,
          inheritedCommentAccess: false,
          plan: "readOnly",
        }),
      ),
    ).toBe(true);
    expect(
      can(
        "viewer",
        "comments.read",
        ctx({ shareRole: "viewer", inheritedCommentAccess: true }),
      ),
    ).toBe(true);
    expect(can("editor", "comments.read", ctx({}))).toBe(true);
  });
});

describe("Guest Viewer vs Commenter vs Editor on team & private artifacts (#4201)", () => {
  it("denies Guest Viewer across REST comments, pictures, ask-slots, chat, agents, and WS events (7gems repro)", async () => {
    const id = await pub({ visibility: "team", comments: "everyone" });
    const commentPicId = await uploadPicture(id, owner, "comment");
    const chatPicId = await uploadPicture(id, owner, "chat");
    const posted = await postComment(id, owner, "Confidential internal note", {
      pictures: [{ pictureId: commentPicId }],
    });
    expect(posted.status).toBe(201);
    const chatPost = await api(
      app,
      R.chat(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          text: "Private chat message",
          pictures: [{ pictureId: chatPicId }],
        },
      },
      chatEnv,
    );
    expect(chatPost.status).toBe(201);

    await share(id, guestViewer.email, "viewer");
    await share(id, guestCommenter.email, "commenter");
    await share(id, guestEditor.email, "editor");

    // 1. Artifact summary capability flags
    const gvSummary = (await (
      await getWithChatEnv(R.artifact(id), guestViewer.cookie)
    ).json()) as ArtifactSummary;
    expect(gvSummary.shareRole).toBe("viewer");
    expect(gvSummary.can?.readComments).toBe(false);
    expect(gvSummary.can?.comment).toBe(false);
    expect(gvSummary.can?.chat).toBe(false);

    const gcSummary = (await (
      await getWithChatEnv(R.artifact(id), guestCommenter.cookie)
    ).json()) as ArtifactSummary;
    expect(gcSummary.can?.readComments).toBe(true);
    expect(gcSummary.can?.comment).toBe(true);

    const geSummary = (await (
      await getWithChatEnv(R.artifact(id), guestEditor.cookie)
    ).json()) as ArtifactSummary;
    expect(geSummary.can?.readComments).toBe(true);
    expect(geSummary.can?.comment).toBe(false);

    // 2. Guest Viewer DENIED on every comment/chat/picture/ask-slot/agents endpoint
    expect(
      (await getWithChatEnv(R.comments(id), guestViewer.cookie)).status,
    ).toBe(404);
    expect(
      (
        await getWithChatEnv(
          `/api/v1/artifacts/${id}/pictures/${commentPicId}`,
          guestViewer.cookie,
        )
      ).status,
    ).toBe(404);
    expect(
      (await getWithChatEnv(R.askSlots(id), guestViewer.cookie)).status,
    ).toBe(404);
    expect((await getWithChatEnv(R.chat(id), guestViewer.cookie)).status).toBe(
      404,
    );
    expect(
      (
        await getWithChatEnv(
          `/api/v1/artifacts/${id}/chat/pictures/${chatPicId}`,
          guestViewer.cookie,
        )
      ).status,
    ).toBe(404);
    expect(
      (await getWithChatEnv(R.artifactAgents(id), guestViewer.cookie)).status,
    ).toBe(404);

    // 3. Guest Commenter ALLOWED on all read channels
    const gcListRes = await getWithChatEnv(
      R.comments(id),
      guestCommenter.cookie,
    );
    expect(gcListRes.status).toBe(200);
    expect(((await gcListRes.json()) as CommentList).threads).toHaveLength(1);
    expect(
      (
        await getWithChatEnv(
          `/api/v1/artifacts/${id}/pictures/${commentPicId}`,
          guestCommenter.cookie,
        )
      ).status,
    ).toBe(200);
    expect(
      (await getWithChatEnv(R.askSlots(id), guestCommenter.cookie)).status,
    ).toBe(200);
    expect(
      (await getWithChatEnv(R.chat(id), guestCommenter.cookie)).status,
    ).toBe(200);
    expect(
      (
        await getWithChatEnv(
          `/api/v1/artifacts/${id}/chat/pictures/${chatPicId}`,
          guestCommenter.cookie,
        )
      ).status,
    ).toBe(200);
    expect(
      (await getWithChatEnv(R.artifactAgents(id), guestCommenter.cookie))
        .status,
    ).toBe(200);

    // 4. Capped Guest Editor ALLOWED to read comments, denied write
    expect(
      (await getWithChatEnv(R.comments(id), guestEditor.cookie)).status,
    ).toBe(200);
    expect((await postComment(id, guestEditor, "cannot post")).status).toBe(
      404,
    );

    // 5. Realtime /events WebSocket: Guest Viewer NEVER receives comment count broadcasts
    const viewerSock = await openEvents(id, guestViewer);
    const commenterSock = await openEvents(id, guestCommenter);
    expect((await viewerSock.next()).type).toBe("hello");
    expect((await commenterSock.next()).type).toBe("hello");

    expect((await postComment(id, owner, "Second secret note")).status).toBe(
      201,
    );
    const commenterFrame = await commenterSock.next();
    expect(commenterFrame).toEqual({ type: "comments", open: 2 });

    // Publish a new version: both sockets receive "version". If Guest Viewer had
    // received "comments", it would have arrived BEFORE "version".
    const v2Res = await api(app, R.versions(id), owner.cookie, {
      method: "POST",
      body: {
        title: "Updated",
        format: "html",
        content: "<p>v2</p>",
      },
    });
    expect(v2Res.status).toBe(201);
    const nextViewerFrame = await viewerSock.next();
    expect(nextViewerFrame.type).toBe("version");
    expect(viewerSock.frames.some((f) => f.type === "comments")).toBe(false);

    viewerSock.ws.close();
    commenterSock.ws.close();
  });
});

describe("Folder-inherited Viewer vs Commenter vs Editor shares (#4201)", () => {
  async function pageInFolder(visibility: "private" | "team" = "private") {
    const id = await pub({ visibility, comments: "everyone" });
    await postComment(id, owner, "Folder page comment");
    const folder = await insertFolder({
      spaceId: owner.userId,
      createdBy: owner.userId,
    });
    await getDb(E)
      .update(artifacts)
      .set({ folderId: folder })
      .where(eq(artifacts.id, id));
    return { id, folder };
  }

  it("denies folder-inherited Viewer (guest and member) while allowing folder Commenter and Editor", async () => {
    const { id: privId, folder: privFolder } = await pageInFolder("private");
    await insertShareRow({
      resourceId: privFolder,
      granteeId: guestViewer.email,
      role: "viewer",
      createdBy: owner.userId,
    });
    await insertShareRow({
      resourceId: privFolder,
      granteeId: guestCommenter.email,
      role: "commenter",
      createdBy: owner.userId,
    });
    await insertShareRow({
      resourceId: privFolder,
      granteeId: guestEditor.email,
      role: "editor",
      createdBy: owner.userId,
    });
    await insertShareRow({
      resourceId: privFolder,
      granteeId: memberViewer.email,
      role: "viewer",
      createdBy: owner.userId,
    });
    await insertShareRow({
      resourceId: privFolder,
      granteeId: memberCommenter.email,
      role: "commenter",
      createdBy: owner.userId,
    });
    await insertShareRow({
      resourceId: privFolder,
      granteeId: memberEditor.email,
      role: "editor",
      createdBy: owner.userId,
    });

    // Folder Viewer (guest & member) -> DENIED
    expect(
      (await api(app, R.comments(privId), guestViewer.cookie)).status,
    ).toBe(404);
    expect(
      (await api(app, R.comments(privId), memberViewer.cookie)).status,
    ).toBe(404);
    const mvSummary = (await (
      await api(app, R.artifact(privId), memberViewer.cookie)
    ).json()) as ArtifactSummary;
    expect(mvSummary.shareRole).toBe("viewer");
    expect(mvSummary.can?.readComments).toBe(false);

    // Folder Commenter & Editor (guest & member) -> ALLOWED
    expect(
      (await api(app, R.comments(privId), guestCommenter.cookie)).status,
    ).toBe(200);
    expect(
      (await api(app, R.comments(privId), guestEditor.cookie)).status,
    ).toBe(200);
    expect(
      (await api(app, R.comments(privId), memberCommenter.cookie)).status,
    ).toBe(200);
    expect(
      (await api(app, R.comments(privId), memberEditor.cookie)).status,
    ).toBe(200);
  });
});

describe("Team member shared as Viewer on private vs team artifact, MCP, cross-page asks, inbox (#4201)", () => {
  it("denies member Viewer on REST, MCP, cross-page ask-slots, inbox, and decisions while preserving team access", async () => {
    const privId = await pub({ visibility: "private", comments: "everyone" });
    const teamId = await pub({ visibility: "team", comments: "everyone" });
    const hostId = await pub({ visibility: "private", comments: "everyone" });

    const picId = await uploadPicture(privId, owner, "comment");
    const chatPicId = await uploadPicture(privId, owner, "chat");
    await api(
      app,
      R.chat(privId),
      owner.cookie,
      {
        method: "POST",
        body: {
          text: "Private agent chat",
          pictures: [{ pictureId: chatPicId }],
        },
      },
      chatEnv,
    );

    // Start memberViewer as Commenter on privId so we can create an open ask &
    // answered decision for them, then downgrade to Viewer.
    await share(privId, memberViewer.email, "commenter");
    await share(teamId, memberViewer.email, "viewer");
    await share(hostId, memberViewer.email, "editor");

    // Attach picture to a comment on privId
    expect(
      (
        await postComment(privId, owner, "Comment with pic", {
          pictures: [{ pictureId: picId }],
        })
      ).status,
    ).toBe(201);

    // Create two asks via owner's MCP client (addressed to memberViewer):
    // one stays open (and placed onto hostId), one memberViewer answers.
    const ownerPat = await createPat(E, owner.userId, "Owner Agent");
    const ownerClient = await connect(ownerPat.token, { env: chatEnv });
    let openAskThreadId = "";
    let openAskCommentId = "";
    let decidedThreadId = "";
    let decidedCommentId = "";
    let decidedOptId = "";
    try {
      const openAskTool = await tool(ownerClient, "add_comment", {
        id: privId,
        body: "Need your call",
        ask: {
          question: "Ship option A?",
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
          to: [{ key: memberViewer.userId }],
        },
      });
      expect(openAskTool.isError).toBeFalsy();
      const openAsk = openAskTool.structuredContent as {
        threadId: string;
        commentId: string;
      };
      openAskThreadId = openAsk.threadId;
      openAskCommentId = openAsk.commentId;
      expect(openAskCommentId).toBeTruthy();

      const decidedAskTool = await tool(ownerClient, "add_comment", {
        id: privId,
        body: "Pick color",
        ask: {
          question: "Which color?",
          options: [
            { id: "blue", label: "Blue" },
            { id: "green", label: "Green" },
          ],
          to: [{ key: memberViewer.userId }],
        },
      });
      expect(decidedAskTool.isError).toBeFalsy();
      const decidedAsk = decidedAskTool.structuredContent as {
        threadId: string;
        commentId: string;
      };
      decidedThreadId = decidedAsk.threadId;
      decidedCommentId = decidedAsk.commentId;
      decidedOptId = "blue";
      expect(decidedCommentId).toBeTruthy();
    } finally {
      await close(ownerClient);
    }

    // Place the open ask from privId onto hostId
    const placeRes = await api(
      app,
      `${R.askSlots(hostId)}/slot-a`,
      owner.cookie,
      {
        method: "PUT",
        body: {
          homeArtifactId: privId,
          threadId: openAskThreadId,
          commentId: openAskCommentId,
        },
      },
    );
    expect(placeRes.status).toBe(200);

    // memberViewer answers the second ask while still a Commenter
    const ansRes = await api(
      app,
      `${R.comments(privId)}/${decidedThreadId}/comments/${decidedCommentId}/answer`,
      memberViewer.cookie,
      {
        method: "POST",
        body: { optionId: decidedOptId },
      },
    );
    expect(ansRes.status).toBe(200);

    // Post a comment on teamId too
    await postComment(teamId, owner, "Team comment");

    // Verify memberViewer sees ask-slot on hostId BEFORE downgrade
    const slotsBefore = (await (
      await api(app, R.askSlots(hostId), memberViewer.cookie)
    ).json()) as AskSlot[];
    expect(slotsBefore.some((s) => s.home.artifactId === privId)).toBe(true);

    // NOW downgrade memberViewer to Viewer on privId!
    expect((await share(privId, memberViewer.email, "viewer")).status).toBe(
      200,
    );

    // REST denials on privId
    expect(
      (await getWithChatEnv(R.comments(privId), memberViewer.cookie)).status,
    ).toBe(404);
    expect(
      (
        await getWithChatEnv(
          `/api/v1/artifacts/${privId}/pictures/${picId}`,
          memberViewer.cookie,
        )
      ).status,
    ).toBe(404);
    expect(
      (await getWithChatEnv(R.askSlots(privId), memberViewer.cookie)).status,
    ).toBe(404);
    expect(
      (await getWithChatEnv(R.chat(privId), memberViewer.cookie)).status,
    ).toBe(404);
    expect(
      (
        await getWithChatEnv(
          `/api/v1/artifacts/${privId}/chat/pictures/${chatPicId}`,
          memberViewer.cookie,
        )
      ).status,
    ).toBe(404);
    expect(
      (await getWithChatEnv(R.artifactAgents(privId), memberViewer.cookie))
        .status,
    ).toBe(404);

    // Cross-page placed ask on hostId (where memberViewer IS Editor) must NOT leak privId's ask!
    const slotsAfter = (await (
      await api(app, R.askSlots(hostId), memberViewer.cookie)
    ).json()) as AskSlot[];
    expect(slotsAfter.some((s) => s.home.artifactId === privId)).toBe(false);

    // Artifact list must NOT leak asksForYou or return privId under ?filter=needs_answer
    const listAll = (await (
      await api(app, `${R.artifacts}?scope=all`, memberViewer.cookie)
    ).json()) as { items: ArtifactSummary[] };
    const privRow = listAll.items.find((x) => x.id === privId);
    expect(privRow).toBeDefined();
    expect(privRow?.can?.readComments).toBe(false);
    expect(privRow?.asksForYou).toBeUndefined();

    const needsAnswer = (await (
      await api(
        app,
        `${R.artifacts}?scope=all&filter=needs_answer`,
        memberViewer.cookie,
      )
    ).json()) as { items: ArtifactSummary[] };
    expect(needsAnswer.items.some((x) => x.id === privId)).toBe(false);

    // Inbox must NOT include privId's open ask
    const inbox = (await (
      await api(app, R.meInbox, memberViewer.cookie)
    ).json()) as Inbox;
    expect(
      [...inbox.needsYou, ...inbox.later].some(
        (item) => item.artifact?.id === privId,
      ),
    ).toBe(false);

    // MCP tools: list_comments, get_comment_picture, list_chat, get_chat_picture DENIED;
    // list_user_decisions must NOT return privId's decision.
    const pat = await createPat(E, memberViewer.userId, "Viewer Agent");
    const client = await connect(pat.token, { env: chatEnv });
    try {
      expect(
        (await tool(client, "list_comments", { id: privId })).isError,
      ).toBe(true);
      expect(
        (
          await tool(client, "create_comment_picture", {
            id: privId,
            type: "image/png",
            bytes: 1,
          })
        ).isError,
      ).toBe(true);
      expect(
        (
          await tool(client, "get_comment_picture", {
            id: privId,
            pictureId: picId,
          })
        ).isError,
      ).toBe(true);
      expect((await tool(client, "list_chat", { id: privId })).isError).toBe(
        true,
      );
      expect(
        (
          await tool(client, "get_chat_picture", {
            id: privId,
            pictureId: chatPicId,
          })
        ).isError,
      ).toBe(true);
      const decs = await tool(client, "list_user_decisions", {
        artifactId: privId,
      });
      expect(decs.isError).toBeFalsy();
      const decData = decs.structuredContent as {
        entries: { artifactId: string }[];
      };
      expect(decData.entries.some((e) => e.artifactId === privId)).toBe(false);

      // Same member on teamId (visibility=team, even with explicit viewer share) -> ALLOWED
      expect(
        (await tool(client, "list_comments", { id: teamId })).isError,
      ).toBeFalsy();
    } finally {
      await close(client);
    }

    // REST check on teamId: team member still ALLOWED
    const teamRes = await api(app, R.comments(teamId), memberViewer.cookie);
    expect(teamRes.status).toBe(200);
    const teamSummary = (await (
      await api(app, R.artifact(teamId), memberViewer.cookie)
    ).json()) as ArtifactSummary;
    expect(teamSummary.can?.readComments).toBe(true);

    // Restricted member explicitly shared as Viewer on teamId -> DENIED (no team read inheritance)
    await share(teamId, restrictedViewer.email, "viewer");
    expect(
      (await api(app, R.comments(teamId), restrictedViewer.cookie)).status,
    ).toBe(404);
    const rvSummary = (await (
      await api(app, R.artifact(teamId), restrictedViewer.cookie)
    ).json()) as ArtifactSummary;
    expect(rvSummary.can?.readComments).toBe(false);
  });
});

describe("Public artifacts preserve commenters=everyone / signed-in / off (#4201)", () => {
  it("keeps anonymous reads on everyone & signed-in and blocks comments=off", async () => {
    const pubEveryone = await pub({
      visibility: "public",
      comments: "everyone",
    });
    const pubSignedIn = await pub({
      visibility: "public",
      comments: "signed-in",
    });
    const pubOff = await pub({ visibility: "public", comments: "off" });

    await postComment(pubEveryone, owner, "Public everyone note");
    await postComment(pubSignedIn, owner, "Public signed-in note");

    // Anonymous on commenters=everyone: read 200, post 201
    expect((await api(app, R.comments(pubEveryone), null)).status).toBe(200);
    expect(
      (
        await api(app, R.comments(pubEveryone), null, {
          method: "POST",
          headers: { "cf-connecting-ip": ip() },
          body: { anchor: { kind: "note" }, body: "Anon hi", name: "Visitor" },
        })
      ).status,
    ).toBe(201);

    // Anonymous on commenters=signed-in: read 200, post 403 comments_signed_in_only
    expect((await api(app, R.comments(pubSignedIn), null)).status).toBe(200);
    const signedInSummary = (await (
      await api(app, R.artifact(pubSignedIn), null)
    ).json()) as ArtifactSummary;
    expect(signedInSummary.can?.readComments).toBe(true);
    expect(signedInSummary.can?.comment).toBe(false);
    expect(
      (
        await api(app, R.comments(pubSignedIn), null, {
          method: "POST",
          headers: { "cf-connecting-ip": ip() },
          body: { anchor: { kind: "note" }, body: "Anon blocked" },
        })
      ).status,
    ).toBe(403);

    // Anonymous on comments=off: read 403 comments_off
    expect((await api(app, R.comments(pubOff), null)).status).toBe(403);

    // Guest with no share on public page can still read comments (same as anonymous)
    expect(
      (await api(app, R.comments(pubEveryone), guestViewer.cookie)).status,
    ).toBe(200);
  });
});

describe("Security hardening regressions (#4201)", () => {
  it("1. member Viewer copy copies page content with ZERO comments or comment pictures copied", async () => {
    const srcId = await pub({ visibility: "private", comments: "everyone" });
    await share(srcId, memberViewer.email, "viewer");
    await share(srcId, memberCommenter.email, "commenter");

    const picId = await uploadPicture(srcId, owner, "comment");
    const tRes = await postComment(srcId, owner, "Confidential open thread", {
      pictures: [{ pictureId: picId }],
    });
    expect(tRes.status).toBe(201);
    const openThread = (await tRes.json()) as CommentThread;

    // Also add a resolved thread.
    const rRes = await postComment(
      srcId,
      owner,
      "Confidential resolved thread",
    );
    expect(rRes.status).toBe(201);
    const resolvedThread = (await rRes.json()) as CommentThread;
    expect(
      (
        await api(
          app,
          R.commentThread(srcId, resolvedThread.id),
          owner.cookie,
          {
            method: "PATCH",
            body: { status: "resolved" },
          },
        )
      ).status,
    ).toBe(200);
    expect(openThread.id).toBeTruthy();

    // Uncapped member Viewer copies with copyComments: true -> page copies, ZERO comments/pictures copied!
    const vCopyRes = await api(
      app,
      R.copyArtifact(srcId),
      memberViewer.cookie,
      {
        method: "POST",
        body: { copyComments: true },
      },
    );
    expect(vCopyRes.status).toBe(201);
    const vCopy = (await vCopyRes.json()) as ArtifactSummary;
    expect(vCopy.id).not.toBe(srcId);

    // Owner of the copy checks comments & comment_pictures on the copy -> ZERO!
    const vCopyComments = (await (
      await api(app, R.comments(vCopy.id), memberViewer.cookie)
    ).json()) as CommentList;
    expect(vCopyComments.threads).toEqual([]);
    expect(vCopyComments.open).toBe(0);
    const vCopyPics = await E.DB.prepare(
      "select id from comment_pictures where artifact_id = ?",
    )
      .bind(vCopy.id)
      .all();
    expect(vCopyPics.results).toEqual([]);

    // Control: Commenter copying with copyComments: true DOES copy threads & pictures.
    const cCopyRes = await api(
      app,
      R.copyArtifact(srcId),
      memberCommenter.cookie,
      {
        method: "POST",
        body: { copyComments: true },
      },
    );
    expect(cCopyRes.status).toBe(201);
    const cCopy = (await cCopyRes.json()) as ArtifactSummary;
    const cCopyComments = (await (
      await api(app, R.comments(cCopy.id), memberCommenter.cookie)
    ).json()) as CommentList;
    expect(cCopyComments.threads).toHaveLength(2);
    const cCopyPics = await E.DB.prepare(
      "select id from comment_pictures where artifact_id = ?",
    )
      .bind(cCopy.id)
      .all();
    expect(cCopyPics.results).toHaveLength(1);
  });

  it("2. downgraded Viewer cannot read held agent requests or see them in inbox or inbox search", async () => {
    const id = await pub({ visibility: "private", comments: "everyone" });
    await share(id, memberCommenter.email, "commenter");

    // Post a comment with an ask via owner's agent and hold an agent request for memberCommenter.
    const ownerPat = await createPat(E, owner.userId, "Held Ask Agent");
    const ownerClient = await connect(ownerPat.token);
    let threadId = "";
    let commentId = "";
    try {
      const askRes = await tool(ownerClient, "add_comment", {
        id,
        body: "Secret held prompt body",
        ask: {
          question: "Secret held question?",
          options: [
            { id: "a", label: "Secret option A" },
            { id: "b", label: "Secret option B" },
          ],
          to: [{ key: memberCommenter.userId }],
        },
      });
      expect(askRes.isError).toBeFalsy();
      const sc = askRes.structuredContent as {
        threadId: string;
        commentId: string;
      };
      threadId = sc.threadId;
      commentId = sc.commentId;
    } finally {
      await close(ownerClient);
    }

    await recordHolds(E, owner.userId, id, threadId, commentId, [
      {
        agent: {
          key: `agent-${tag}`,
          name: "Helper",
          namespace: "ns",
          owner: memberCommenter.userId,
        },
        way: "ask",
      },
    ]);

    // Before downgrade: held request is visible in inbox and held list.
    const inboxBefore = (await (
      await api(app, R.meInbox, memberCommenter.cookie)
    ).json()) as Inbox;
    const heldItemBefore = inboxBefore.needsYou.find(
      (i) => i.kind === "request" && i.artifact?.id === id,
    );
    expect(heldItemBefore).toBeDefined();
    const heldId = heldItemBefore?.id.replace(/^request:/, "") as string;

    // Downgrade memberCommenter -> pure Viewer on the private page.
    const downRes = await share(id, memberCommenter.email, "viewer");
    expect(downRes.status).toBe(200);

    try {
      // 1) listHeld / GET /api/v1/agent-requests/held hides it completely.
      const heldAfter = await listHeld(E, memberCommenter.userId);
      expect(heldAfter.requests.some((r) => r.artifact.id === id)).toBe(false);
      const heldApiRes = await api(app, R.agentAskHeld, memberCommenter.cookie);
      expect(heldApiRes.status).toBe(200);
      const heldApi = (await heldApiRes.json()) as HeldList;
      expect(heldApi.requests.some((r) => r.artifact.id === id)).toBe(false);

      // 2) not-now and allow on the held request return 404.
      expect(
        (
          await api(
            app,
            `${R.agentAskHeld}/${heldId}/not-now`,
            memberCommenter.cookie,
            { method: "POST" },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await api(
            app,
            `${R.agentAskHeld}/${heldId}/allow`,
            memberCommenter.cookie,
            {
              method: "POST",
              body: {
                level: "once",
                items: [{ commentId, wordsHash: "0".repeat(64) }],
              },
            },
          )
        ).status,
      ).toBe(404);

      // 3) Inbox & inbox search hide the held request, sender, and count.
      const inboxAfter = (await (
        await api(app, R.meInbox, memberCommenter.cookie)
      ).json()) as Inbox;
      expect(
        [...inboxAfter.needsYou, ...inboxAfter.later].some(
          (i) => i.kind === "request" && i.artifact?.id === id,
        ),
      ).toBe(false);

      const searchEnv: Env = {
        ...E,
        FLAG_OVERRIDES: "inbox.search_v2=true",
      };
      const searchRes = await api(
        app,
        `${R.inboxSearch}?scope=needs_you`,
        memberCommenter.cookie,
        undefined,
        searchEnv,
      );
      expect(searchRes.status).toBe(200);
      const searchBody = (await searchRes.json()) as InboxSearchResponse;
      expect(
        searchBody.items.some(
          (i) => i.kind === "request" && i.artifact?.id === id,
        ),
      ).toBe(false);
    } finally {
      // Restore memberCommenter role for any subsequent tests.
      await share(id, memberCommenter.email, "commenter");
    }
  });

  it("3. live-downgrade WS test: already-connected Commenter downgraded to Viewer stops receiving broadcastComments immediately", async () => {
    const id = await pub({ visibility: "private", comments: "everyone" });
    const liveUser = await mk("ws-down", "member");
    await share(id, liveUser.email, "commenter");

    const sock = await openEvents(id, liveUser);
    const closed = new Promise<number>((resolve) => {
      sock.ws.addEventListener("close", (e) => resolve(e.code));
    });

    // Initial hello frame arrives.
    const hello = await sock.next();
    expect(hello.type).toBe("hello");

    // While Commenter: posting a comment broadcasts to this socket.
    expect((await postComment(id, owner, "Before downgrade")).status).toBe(201);
    const beforeFrame = await sock.next();
    expect(beforeFrame).toEqual({ type: "comments", open: 1 });

    // Downgrade directly to Viewer (must close socket synchronously before response returns).
    const downRes = await share(id, liveUser.email, "viewer");
    expect(downRes.status).toBe(200);

    // Socket closes with 4403 immediately (having received gone:changed, NEVER a new comments broadcast).
    expect(await closed).toBe(4403);

    // Post another comment after downgrade: socket must NOT receive any open: 2 comments frame.
    expect((await postComment(id, owner, "After downgrade")).status).toBe(201);
    const commentFrames = sock.frames.filter((f) => f.type === "comments");
    expect(commentFrames).toEqual([{ type: "comments", open: 1 }]);

    // Verify folder-share downgrade also closes an already-connected socket synchronously.
    const fEnv: Env = {
      ...E,
      FLAG_OVERRIDES: "folders.enabled=true",
    };
    const folderId = await insertFolder({
      spaceId: owner.userId,
      createdBy: owner.userId,
    });
    const fPageId = await pub({ visibility: "private", comments: "everyone" });
    await getDb(E)
      .update(artifacts)
      .set({ folderId })
      .where(eq(artifacts.id, fPageId));
    await insertShareRow({
      resourceId: folderId,
      granteeId: liveUser.email,
      role: "commenter",
      createdBy: owner.userId,
    });

    const fSock = await openEvents(fPageId, liveUser);
    const fClosed = new Promise<number>((resolve) => {
      fSock.ws.addEventListener("close", (e) => resolve(e.code));
    });
    expect((await fSock.next()).type).toBe("hello");
    expect((await postComment(fPageId, owner, "Folder before")).status).toBe(
      201,
    );
    expect(await fSock.next()).toEqual({ type: "comments", open: 1 });

    // Downgrade folder share commenter -> viewer via API.
    const fDown = await api(
      app,
      R.folderShares(folderId),
      owner.cookie,
      {
        method: "PUT",
        body: { email: liveUser.email, role: "viewer" },
      },
      fEnv,
    );
    expect(fDown.status).toBe(200);
    expect(await fClosed).toBe(4403);

    expect((await postComment(fPageId, owner, "Folder after")).status).toBe(
      201,
    );
    expect(fSock.frames.filter((f) => f.type === "comments")).toEqual([
      { type: "comments", open: 1 },
    ]);
  });

  it("4. pure Viewer agent gets no comment/ask-answer notices and inbox-mutes denies protected thread probing", async () => {
    const id = await pub({ visibility: "private", comments: "everyone" });
    const followerUser = await mk("flw-vwr", "member");
    await share(id, followerUser.email, "viewer");

    const delivered: {
      userId: string;
      kind: string;
      artifactId: string | undefined;
    }[] = [];
    const prev = installDelivery({
      deliver: async (_env, userId, notice) => {
        delivered.push({
          userId,
          kind: notice.kind,
          artifactId: notice.artifactId,
        });
        return "delivered";
      },
    });
    try {
      await follow(
        E,
        followerUser.userId,
        { namespace: "ns", name: "bot" },
        id,
      );

      // Pure Viewer follower gets NO `commented` notice, while keeping `changed` notices.
      await notifyCommented(E, id, 1, owner.userId);
      expect(
        delivered.some(
          (d) =>
            d.userId === followerUser.userId &&
            d.artifactId === id &&
            d.kind === "commented",
        ),
      ).toBe(false);

      await notifyChanged(E, id, 2, owner.userId);
      expect(
        delivered.some(
          (d) =>
            d.userId === followerUser.userId &&
            d.artifactId === id &&
            d.kind === "changed",
        ),
      ).toBe(true);

      // Asker agent whose owner is a pure Viewer gets NO ask-answer target.
      const targets = await askerAgents(E, id, followerUser.userId, {
        namespace: "ns",
        name: "bot",
      });
      expect(targets).toEqual([]);
    } finally {
      installDelivery(prev);
    }

    // inbox-mutes with agentKey on a protected thread returns 404 for pure Viewer.
    const tRes = await postComment(id, owner, "Protected thread");
    expect(tRes.status).toBe(201);
    const thread = (await tRes.json()) as CommentThread;
    const muteRes = await api(app, R.meInboxMutes, followerUser.cookie, {
      method: "POST",
      body: {
        kind: "agent",
        artifactId: id,
        threadId: thread.id,
        agentKey: "some-agent-key",
      },
    });
    expect(muteRes.status).toBe(404);
  });

  it("6. cross-page ask cards recheck intermediate homes on cache hits/misses, strip unreadable replacement links, and set private, no-store headers", async () => {
    const reader = await mk("xask-rdr", "member");
    const boardId = await pub({ visibility: "private", comments: "everyone" });
    const homeA = await pub({ visibility: "private", comments: "everyone" });
    const homeB = await pub({ visibility: "private", comments: "everyone" });

    await share(boardId, reader.email, "commenter");
    await share(homeA, reader.email, "commenter");
    await share(homeB, reader.email, "commenter");

    // Post ask A on homeA and ask B on homeB via owner's agent; withdraw ask A with replacedBy -> ask B.
    const ownerPat = await createPat(E, owner.userId, "Cross Ask Agent");
    const ownerClient = await connect(ownerPat.token);
    let tAId = "";
    let cA = "";
    let tBId = "";
    let cB = "";
    try {
      const askARes = await tool(ownerClient, "add_comment", {
        id: homeA,
        body: "Ask A",
        ask: {
          question: "Original question?",
          options: [
            { id: "y", label: "Yes" },
            { id: "n", label: "No" },
          ],
          to: [{ key: owner.userId }],
        },
      });
      expect(askARes.isError).toBeFalsy();
      const scA = askARes.structuredContent as {
        threadId: string;
        commentId: string;
      };
      tAId = scA.threadId;
      cA = scA.commentId;

      const askBRes = await tool(ownerClient, "add_comment", {
        id: homeB,
        body: "Ask B",
        ask: {
          question: "Replacement question?",
          options: [
            { id: "y", label: "Yes" },
            { id: "n", label: "No" },
          ],
          to: [{ key: owner.userId }],
        },
      });
      expect(askBRes.isError).toBeFalsy();
      const scB = askBRes.structuredContent as {
        threadId: string;
        commentId: string;
      };
      tBId = scB.threadId;
      cB = scB.commentId;
    } finally {
      await close(ownerClient);
    }

    // Place ask A (on homeA) into boardId's slot FIRST, then withdraw ask A with replacedBy -> ask B
    // so the slot resolves across intermediate homeA to homeB.
    expect(
      (
        await api(app, R.askSlot(boardId, "s1"), owner.cookie, {
          method: "PUT",
          body: { homeArtifactId: homeA, threadId: tAId, commentId: cA },
        })
      ).status,
    ).toBe(200);

    const withdrawRes = await api(
      app,
      R.commentWithdraw(homeA, tAId, cA),
      owner.cookie,
      {
        method: "POST",
        body: {
          replacedBy: { artifactId: homeB, threadId: tBId, commentId: cB },
        },
      },
    );
    expect(withdrawRes.status).toBe(200);

    // Prime cache while reader has commenter access on boardId, homeA, and homeB.
    const slotRes1 = await api(app, R.askSlots(boardId), reader.cookie);
    expect(slotRes1.status).toBe(200);
    expect(slotRes1.headers.get("cache-control")).toBe("private, no-store");
    const slots1 = (await slotRes1.json()) as AskSlot[];
    expect(slots1).toHaveLength(1);
    expect(slots1[0]?.home.artifactId).toBe(homeB);

    // Downgrade reader on INTERMEDIATE homeA to pure Viewer -> cached ask-slots MUST drop the card immediately!
    expect((await share(homeA, reader.email, "viewer")).status).toBe(200);
    const slotRes2 = await api(app, R.askSlots(boardId), reader.cookie);
    expect(slotRes2.status).toBe(200);
    expect(slotRes2.headers.get("cache-control")).toBe("private, no-store");
    expect((await slotRes2.json()) as AskSlot[]).toEqual([]);

    // Restore homeA to commenter and downgrade FINAL homeB to pure Viewer -> replacement link on homeA MUST be stripped!
    expect((await share(homeA, reader.email, "commenter")).status).toBe(200);
    expect((await share(homeB, reader.email, "viewer")).status).toBe(200);
    const homeAComments = (await (
      await api(app, R.comments(homeA), reader.cookie)
    ).json()) as CommentList;
    const withdrawnComment = homeAComments.threads
      .flatMap((t) => t.comments)
      .find((c) => c.id === cA);
    expect(withdrawnComment?.ask?.withdrawn).toBeDefined();
    expect(withdrawnComment?.ask?.withdrawn?.replacedBy).toBeUndefined();

    // Comment pictures ALWAYS serve Cache-Control: private, no-store (including
    // anonymous public reads) so a browser cannot reuse cached bytes after a page
    // goes private or comments turn off (#4201).
    const privPic = await uploadPicture(homeA, owner, "comment");
    expect(
      (
        await postComment(homeA, owner, "With pic", {
          pictures: [{ pictureId: privPic }],
        })
      ).status,
    ).toBe(201);
    const authedPicRes = await api(
      app,
      R.commentPicture(homeA, privPic),
      reader.cookie,
    );
    expect(authedPicRes.status).toBe(200);
    expect(authedPicRes.headers.get("cache-control")).toBe("private, no-store");

    const pubId = await pub({ visibility: "public", comments: "everyone" });
    const pubPic = await uploadPicture(pubId, owner, "comment");
    expect(
      (
        await postComment(pubId, owner, "Public pic", {
          pictures: [{ pictureId: pubPic }],
        })
      ).status,
    ).toBe(201);
    const anonPicRes = await api(app, R.commentPicture(pubId, pubPic), null);
    expect(anonPicRes.status).toBe(200);
    expect(anonPicRes.headers.get("cache-control")).toBe("private, no-store");
  });

  it("7. turning comments OFF hides prior comment excerpts in inbox/search and stops queued comment pushes", async () => {
    const id = await pub({ visibility: "private", comments: "everyone" });
    const user = await mk("cmt-off", "member");
    await share(id, user.email, "commenter");

    // Seed a share update and a real reply update for `user`, plus a queued comment push.
    const now = Date.now();
    await recordShareItem(E, {
      artifactId: id,
      title: "Toggle Page",
      email: user.email,
      sharer: owner.userId,
      sharerName: "Owner",
      createdAt: now - 1000,
    });
    const tRes = await postComment(id, user, "Question from user");
    expect(tRes.status).toBe(201);
    const thread = (await tRes.json()) as CommentThread;
    const replyRes = await api(
      app,
      R.commentReplies(id, thread.id),
      owner.cookie,
      {
        method: "POST",
        body: { body: "Visible before comments off" },
      },
    );
    expect(replyRes.status).toBe(201);
    const replyComment = (await replyRes.json()) as { id: string };
    const cid = replyComment.id;

    // Confirm reply excerpt is visible in inbox & inbox search while comments are ON.
    const inboxOn = (await (
      await api(app, R.meInbox, user.cookie)
    ).json()) as Inbox;
    expect(
      inboxOn.updates.some((u) => u.artifact?.id === id && u.kind === "reply"),
    ).toBe(true);

    // Queue a pending push for a reply on this page (with an enrolled device).
    const subId = newId();
    const devKeys = await vapidKeys(E);
    await E.DB.prepare(
      `insert into push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
       values (?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        subId,
        user.userId,
        `https://push.example.test/${subId}`,
        devKeys.publicKey,
        "AAAAAAAAAAAAAAAAAAAAAA",
        now,
      )
      .run();
    await E.DB.prepare(
      `insert or replace into notification_prefs (user_id, interrupt, needs_you_browser, browser_all_asks, updated_at)
       values (?, 'everything', 1, 1, ?)`,
    )
      .bind(user.userId, now)
      .run();
    await queuePush(
      E,
      [user.userId],
      {
        key: `reply:${cid}`,
        kind: "ask",
        artifactId: id,
        threadId: thread.id,
        askerName: "Owner",
        excerpt: "Visible before comments off",
      },
      now - 10_000,
    );
    await E.DB.prepare(
      "update push_pending set send_after = ? where user_id = ? and artifact_id = ?",
    )
      .bind(now - 5_000, user.userId, id)
      .run();

    // Turn comments OFF on the page.
    const patchRes = await api(app, R.artifact(id), owner.cookie, {
      method: "PATCH",
      body: { comments: false },
    });
    expect(patchRes.status).toBe(200);

    // Inbox and inbox search must HIDE the reply excerpt while KEEPING the share!
    // (#4378: with interrupt = 'everything', unread shares promote into Needs you.)
    const inboxOff = (await (
      await api(app, R.meInbox, user.cookie)
    ).json()) as Inbox;
    expect(
      [...inboxOff.needsYou, ...inboxOff.updates].some(
        (u) => u.artifact?.id === id && u.kind === "reply",
      ),
    ).toBe(false);
    expect(
      inboxOff.needsYou.some(
        (u) => u.artifact?.id === id && u.kind === "share",
      ),
    ).toBe(true);

    const searchEnv: Env = {
      ...E,
      FLAG_OVERRIDES: "inbox.search_v2=true",
    };
    const searchOff = (await (
      await api(
        app,
        `${R.inboxSearch}?scope=all`,
        user.cookie,
        undefined,
        searchEnv,
      )
    ).json()) as InboxSearchResponse;
    expect(
      searchOff.items.some((i) => i.artifact?.id === id && i.kind === "reply"),
    ).toBe(false);
    expect(
      searchOff.items.some((i) => i.artifact?.id === id && i.kind === "share"),
    ).toBe(true);

    // Queued push must be dropped (zero push sends) when comments are OFF.
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const res = await deliverMemberPush(E, user.userId, now);
      expect(res.sent).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("10. confirmation preview reports comments.read gain/loss when moving a private page between Viewer and Editor grants for a capped Guest", async () => {
    const fEnv: Env = {
      ...E,
      FLAG_OVERRIDES: "folders.enabled=true",
    };
    const cappedGuest = await mk("cap-gst", "guest");
    const viewerFolder = await insertFolder({
      spaceId: owner.userId,
      createdBy: owner.userId,
    });
    const editorFolder = await insertFolder({
      spaceId: owner.userId,
      createdBy: owner.userId,
    });
    await insertShareRow({
      resourceId: viewerFolder,
      granteeId: cappedGuest.email,
      role: "viewer",
      createdBy: owner.userId,
    });
    await insertShareRow({
      resourceId: editorFolder,
      granteeId: cappedGuest.email,
      role: "editor",
      createdBy: owner.userId,
    });

    const pageId = await pub({ visibility: "private", comments: "everyone" });
    await getDb(E)
      .update(artifacts)
      .set({ folderId: viewerFolder })
      .where(eq(artifacts.id, pageId));

    // Preview moving page from viewerFolder -> editorFolder:
    // Both sides display as Viewer for a capped Guest, yet comments.read is gained!
    const previewGain = (await moveArtifactFolder(
      fEnv,
      owner.member,
      pageId,
      { folderId: editorFolder },
      { interactive: true },
    )) as AccessChangePreview;
    expect(previewGain.preview).toBe(true);
    expect(previewGain.commentReadChanges).toEqual({
      gained: { people: 1, pages: 1 },
      lost: { people: 0, pages: 0 },
    });

    // Reverse move (editorFolder -> viewerFolder): reports comments.read loss!
    await getDb(E)
      .update(artifacts)
      .set({ folderId: editorFolder })
      .where(eq(artifacts.id, pageId));
    const previewLoss = (await moveArtifactFolder(
      fEnv,
      owner.member,
      pageId,
      { folderId: viewerFolder },
      { interactive: true },
    )) as AccessChangePreview;
    expect(previewLoss.preview).toBe(true);
    expect(previewLoss.commentReadChanges).toEqual({
      gained: { people: 0, pages: 0 },
      lost: { people: 1, pages: 1 },
    });
  });

  it("11. publish with comments off and PATCH comments:'off' both close runtime event sockets synchronously", async () => {
    // (a) Publishing a new version with comments: "off" closes existing event sockets.
    const idPub = await pub({ visibility: "private", comments: "everyone" });
    await share(idPub, memberCommenter.email, "commenter");
    const sockPub = await openEvents(idPub, memberCommenter);
    expect((await sockPub.next()).type).toBe("hello");
    const closedPub = new Promise<void>((resolve) =>
      sockPub.ws.addEventListener("close", () => resolve(), { once: true }),
    );
    await publish(
      E,
      owner.member,
      {
        id: idPub,
        format: "html",
        content: "<p>v2 with comments off</p>",
        comments: "off",
      } as never,
      null,
      undefined,
      "version",
    );
    await closedPub;

    // (b) PATCH with comments: "off" (string form) closes existing event sockets.
    const idPatch = await pub({ visibility: "private", comments: "everyone" });
    await share(idPatch, memberCommenter.email, "commenter");
    const sockPatch = await openEvents(idPatch, memberCommenter);
    expect((await sockPatch.next()).type).toBe("hello");
    const closedPatch = new Promise<void>((resolve) =>
      sockPatch.ws.addEventListener("close", () => resolve(), { once: true }),
    );
    const patchRes = await api(app, R.artifact(idPatch), owner.cookie, {
      method: "PATCH",
      body: { comments: "off" },
    });
    expect(patchRes.status).toBe(200);
    await closedPatch;
  });

  it("12. event socket reconnecting while comments are OFF is not subscribed to ~ev:cmt comment events", async () => {
    const id = await pub({ visibility: "private", comments: "off" });
    await share(id, memberCommenter.email, "commenter");

    const sock = await openEvents(id, memberCommenter);
    expect((await sock.next()).type).toBe("hello");

    // Turn comments back on (does not close existing sockets), post a comment
    // so broadcastComments() runs on ~ev:cmt sockets, then publish v2 so a
    // version event is sent to all ~ev sockets. `sock` must see version directly
    // and never any comments frame because it connected while comments were OFF.
    expect(
      (
        await api(app, R.artifact(id), owner.cookie, {
          method: "PATCH",
          body: { comments: "everyone" },
        })
      ).status,
    ).toBe(200);
    expect((await postComment(id, owner, "Comment after connect")).status).toBe(
      201,
    );
    expect(
      (
        await api(app, R.versions(id), owner.cookie, {
          method: "POST",
          body: { title: "v2", format: "html", content: "<p>v2</p>" },
        })
      ).status,
    ).toBe(201);
    const next = await sock.next();
    expect(next.type).toBe("version");
    expect(sock.frames.some((f) => f.type === "comments")).toBe(false);
    sock.ws.close();
  });

  it("13. inbox mute by identity ID refuses historical ask/inbox-item agent-name lookup after losing comments.read or comments off", async () => {
    const id = await pub({ visibility: "private", comments: "everyone" });
    const user = await mk("mute-leak", "member");
    await share(id, user.email, "commenter");

    const askIdentity = `idn-ask-${newId()}`;
    const itemIdentity = `idn-item-${newId()}`;
    const now = Date.now();
    await E.DB.prepare(
      `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at)
       values (?, ?, ?, ?, 1, 0, 'Proceed?', ?, ?)`,
    )
      .bind(
        id,
        `th-${newId()}`,
        `cm-${newId()}`,
        user.userId,
        JSON.stringify({
          kind: "user",
          ref: owner.userId,
          agent: {
            name: "SecretAskAgent",
            via: null,
            identity: {
              identityId: askIdentity,
              name: "SecretAskAgent",
              kind: "claude",
            },
          },
        }),
        new Date(now).toISOString(),
      )
      .run();
    await E.DB.prepare(
      `insert into inbox_items (id, user_id, kind, level, key, artifact_id, actor, excerpt, created_at)
       values (?, ?, 'comment', 'update', ?, ?, ?, 'hi', ?)`,
    )
      .bind(
        newId(),
        user.userId,
        `comment:${newId()}`,
        id,
        JSON.stringify({
          kind: "user",
          ref: owner.userId,
          agent: {
            name: "SecretInboxAgent",
            via: null,
            identity: {
              identityId: itemIdentity,
              name: "SecretInboxAgent",
              kind: "claude",
            },
          },
        }),
        now,
      )
      .run();

    // Downgrade to Viewer -> muting by identity ID must return 404 (no agent-name oracle).
    expect((await share(id, user.email, "viewer")).status).toBe(200);
    expect(
      (
        await api(app, R.meInboxMutes, user.cookie, {
          method: "POST",
          body: { kind: "agent", id: askIdentity },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(app, R.meInboxMutes, user.cookie, {
          method: "POST",
          body: { kind: "agent", id: itemIdentity },
        })
      ).status,
    ).toBe(404);

    // Restore Commenter, then turn comments OFF -> must still return 404.
    expect((await share(id, user.email, "commenter")).status).toBe(200);
    expect(
      (
        await api(app, R.artifact(id), owner.cookie, {
          method: "PATCH",
          body: { comments: "off" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(app, R.meInboxMutes, user.cookie, {
          method: "POST",
          body: { kind: "agent", id: askIdentity },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(app, R.meInboxMutes, user.cookie, {
          method: "POST",
          body: { kind: "agent", id: itemIdentity },
        })
      ).status,
    ).toBe(404);

    // Turn comments back ON -> Commenter can now mute and resolve the agent name.
    expect(
      (
        await api(app, R.artifact(id), owner.cookie, {
          method: "PATCH",
          body: { comments: "everyone" },
        })
      ).status,
    ).toBe(200);
    const okRes = await api(app, R.meInboxMutes, user.cookie, {
      method: "POST",
      body: { kind: "agent", id: askIdentity },
    });
    expect(okRes.status).toBe(200);
    expect(((await okRes.json()) as { name: string }).name).toBe(
      "SecretAskAgent",
    );
  });

  it("14. long move preview never drops commentReadChanges when truncating to COMMENT_BODY_MAX", () => {
    const gained = Array.from({ length: 120 }, (_, i) => ({
      email: `gained-person-${String(i).padStart(3, "0")}@example-long-domain.test`,
      name: `Gained Person Number ${i} With Very Long Display Name`,
      role: "editor" as const,
      pages: 10,
      folders: 2,
    }));
    const roleChanges = Array.from({ length: 80 }, (_, i) => ({
      email: `shifted-person-${String(i).padStart(3, "0")}@example-long-domain.test`,
      name: `Shifted Person Number ${i} With Very Long Display Name`,
      from: "viewer" as const,
      to: "editor" as const,
      pages: 10,
      folders: 2,
    }));
    const lost = Array.from({ length: 80 }, (_, i) => ({
      email: `lost-person-${String(i).padStart(3, "0")}@example-long-domain.test`,
      name: `Lost Person Number ${i} With Very Long Display Name`,
      pages: 10,
      folders: 2,
    }));

    const body = formatMovePreviewBody({
      kind: "folder",
      itemLabel: "Quarterly Architecture Reviews",
      fromLabel: "Restricted Folder",
      toLabel: "Shared Engineering Folder",
      preview: {
        preview: true,
        confirmToken: "tok",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        gains: [
          { role: "editor", people: gained.length, pages: 10, folders: 2 },
        ],
        losses: { people: lost.length, pages: 10, folders: 2 },
        roleChanges: [
          {
            from: "viewer",
            to: "editor",
            people: roleChanges.length,
            pages: 10,
            folders: 2,
          },
        ],
        trashedOpens: { people: 0, pages: 0, folders: 0 },
        publicLinksLost: { lost: false, pages: 0 },
        commentReadChanges: {
          gained: { people: 3, pages: 4 },
          lost: { people: 2, pages: 1 },
        },
      },
      accessChanges: { gained, roleChanges, lost },
    });

    expect(body.length).toBeLessThanOrEqual(COMMENT_BODY_MAX);
    expect(body).toContain(
      "3 people will gain comment read access on 4 pages.",
    );
    expect(body).toContain("2 people will lose comment read access on 1 page.");
  });
});
