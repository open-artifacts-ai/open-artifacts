import { env } from "cloudflare:workers";
import {
  type ArtifactEvent,
  ArtifactEventSchema,
  type ArtifactSummary,
  type AskSlot,
  type CommentList,
  type Inbox,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { type CanCtx, can } from "../src/auth/policy.js";
import { getDb } from "../src/db/client.js";
import { artifacts, users } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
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
