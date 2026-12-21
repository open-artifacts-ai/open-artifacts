// #1499: MCP move_artifact_folder and move_folder with access-change preview
// and interactive Ask-card human confirmation.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type AccessChangePreview,
  COMMENT_BODY_MAX,
  type CommentList,
  type Folder,
  HOSTED_AI_DEFAULT_MODEL,
  newId,
  R,
} from "@oa/shared";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { previewMove } from "../src/ai/move-preview.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { getDb } from "../src/db/client.js";
import { spaceMembers, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import {
  cancelFolderMoveConfirm,
  decodeFolderPathLabel,
  markFolderMoveConfirmStatus,
  mintHostedAiJobCaller,
} from "../src/page-reads/index.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { prepareAskEffect } from "../src/services/ask-effects.js";
import { answerAsk } from "../src/services/comments.js";
import {
  formatMovePreviewBody,
  type MovePreviewResult,
  requestArtifactFolderMove,
} from "../src/services/folder-move-confirm.js";
import {
  createSealedFolder,
  createSealedPage,
} from "../src/services/folders.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";
import {
  APP,
  callWorker,
  close,
  connect,
  MCP_URL,
  textOf,
  tool,
} from "./mcp-helpers.js";

const app = createApp();
const clients: Awaited<ReturnType<typeof connect>>[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map(close));
});

const ON = {
  ...(env as object),
  FLAG_OVERRIDES: "folders.enabled=true",
  FEATURES: "spaces",
} as Env;
const OFF = {
  ...(env as object),
  FLAG_OVERRIDES: "folders.enabled=false",
  FEATURES: "spaces",
} as Env;

const tag = newId().slice(0, 6).toLowerCase();
let owner: { cookie: string; userId: string; email: string };
let ownerPat: string;
let ownerReadOnlyPat: string;
let alice: { cookie: string; userId: string; email: string };
let bob: { cookie: string; userId: string; email: string };
let editor: { cookie: string; userId: string; email: string };
let editorPat: string;
let sharedSpaceId: string;

async function connectClient(token: string, bindings: Env = ON) {
  const c = await connect(token, { env: bindings });
  clients.push(c);
  return c;
}

async function makeFolderApi(
  cookie: string,
  body: { name: string; parentId?: string; spaceId?: string },
) {
  const r = await api(app, R.folders, cookie, { method: "POST", body }, ON);
  expect(r.status, await r.clone().text()).toBe(201);
  return (await r.json()) as Folder;
}

async function makePageApi(
  cookie: string,
  body: {
    title: string;
    folderId?: string;
    spaceId?: string;
    comments?: boolean;
  },
) {
  const r = await api(
    app,
    R.artifacts,
    cookie,
    {
      method: "POST",
      body: {
        format: "markdown",
        content: `# ${body.title}`,
        comments: body.comments ?? true,
        ...body,
      },
    },
    ON,
  );
  expect(r.status, await r.clone().text()).toBe(201);
  return (await r.json()) as { id: string; title: string };
}

async function shareFolderConfirmed(
  cookie: string,
  folderId: string,
  email: string,
  role: "viewer" | "commenter" | "editor",
) {
  const p = await api(
    app,
    R.folderShares(folderId),
    cookie,
    { method: "PUT", body: { email, role } },
    ON,
  );
  expect(p.status).toBe(200);
  const { confirmToken } = (await p.json()) as AccessChangePreview;
  expect(confirmToken).toBeTruthy();
  const c = await api(
    app,
    R.folderShares(folderId),
    cookie,
    { method: "PUT", body: { email, role, confirmToken } },
    ON,
  );
  expect(c.status).toBe(200);
}

async function readAskCard(
  client: Awaited<ReturnType<typeof connect>>,
  ref: MovePreviewResult["card"],
) {
  if (!ref) throw new Error("Expected confirmation ask card");
  const { artifactId, threadId, commentId } = ref;
  const listed = await tool(client, "list_comments", {
    id: artifactId,
    threadId,
  });
  expect(listed.isError, textOf(listed)).toBeFalsy();
  const comment = (
    listed.structuredContent as CommentList
  ).threads[0]?.comments.find((c) => c.id === commentId);
  if (!comment?.ask) throw new Error("Missing ask card comment");
  const confirmOpt = comment.ask.options.find(
    (o) => o.label === "Confirm move",
  );
  const cancelOpt = comment.ask.options.find((o) => o.label === "Cancel move");
  if (!confirmOpt || !cancelOpt) throw new Error("Missing move ask options");
  return {
    comment,
    confirmOptionId: confirmOpt.id,
    confirmAction: confirmOpt.action,
    cancelOptionId: cancelOpt.id,
    answerPath: R.commentAnswer(artifactId, threadId, commentId),
  };
}

async function readAskCardBrowser(
  cookie: string,
  ref: MovePreviewResult["card"],
) {
  if (!ref) throw new Error("Expected confirmation ask card");
  const { artifactId, threadId, commentId } = ref;
  const res = await api(app, R.comments(artifactId), cookie, {}, ON);
  expect(res.status).toBe(200);
  const list = (await res.json()) as CommentList;
  const comment = list.threads
    .find((t) => t.id === threadId)
    ?.comments.find((c) => c.id === commentId);
  if (!comment?.ask) throw new Error("Missing ask card comment");
  const confirmOpt = comment.ask.options.find(
    (o) => o.label === "Confirm move",
  );
  const cancelOpt = comment.ask.options.find((o) => o.label === "Cancel move");
  if (!confirmOpt || !cancelOpt) throw new Error("Missing move ask options");
  return {
    comment,
    confirmOptionId: confirmOpt.id,
    confirmAction: confirmOpt.action,
    cancelOptionId: cancelOpt.id,
    answerPath: R.commentAnswer(artifactId, threadId, commentId),
  };
}

function answerCard(
  path: string,
  optionId: string,
  credential: string,
  bindings: Env = ON,
) {
  return api(
    app,
    path,
    credential,
    { method: "POST", body: { optionId } },
    bindings,
  );
}

beforeAll(async () => {
  const ownerEmail = `move-owner-${tag}@example.com`;
  owner = { ...(await login(ownerEmail, "owner")), email: ownerEmail };
  ownerPat = (await createPat(env, owner.userId, "move-agent")).token;
  ownerReadOnlyPat = (await createPat(env, owner.userId, "move-ro", "read"))
    .token;

  const aliceEmail = `alice-${tag}@example.com`;
  alice = { ...(await login(aliceEmail, "member")), email: aliceEmail };
  await env.DB.prepare("update users set name = ? where id = ?")
    .bind("Alice Lovelace", alice.userId)
    .run();

  const bobEmail = `bob-${tag}@example.com`;
  bob = { ...(await login(bobEmail, "member")), email: bobEmail };

  const editorEmail = `editor-${tag}@example.com`;
  editor = { ...(await login(editorEmail, "member")), email: editorEmail };
  editorPat = (await createPat(env, editor.userId, "editor-agent")).token;

  sharedSpaceId = newId();
  const db = getDb(env);
  await db.insert(spaces).values({
    id: sharedSpaceId,
    kind: "shared",
    name: `Shared-${tag}`,
    allMembersRole: null,
    publicLinks: 1,
    createdAt: Date.now(),
  });
  await db.insert(spaceMembers).values([
    {
      spaceId: sharedSpaceId,
      userId: owner.userId,
      role: "manager",
      source: "manual",
      createdAt: Date.now(),
    },
    {
      spaceId: sharedSpaceId,
      userId: editor.userId,
      role: "editor",
      source: "manual",
      createdAt: Date.now(),
    },
  ]);
});

describe("flag gating (folders.enabled)", () => {
  it("fails closed with folders-disabled error when folders.enabled is off", async () => {
    const page = await makePageApi(owner.cookie, { title: `off-${tag}` });
    const folder = await makeFolderApi(owner.cookie, { name: `off-f-${tag}` });
    const cOff = await connectClient(ownerPat, OFF);
    const r1 = await tool(cOff, "move_artifact_folder", {
      id: page.id,
      folderId: folder.id,
    });
    expect(r1.isError).toBe(true);
    expect(textOf(r1)).toBe("Folders are not enabled on this instance.");

    const r2 = await tool(cOff, "move_folder", {
      id: folder.id,
      parentId: null,
    });
    expect(r2.isError).toBe(true);
    expect(textOf(r2)).toBe("Folders are not enabled on this instance.");

    // Create a valid card while ON, then attempt to confirm while OFF -> 404.
    const cOn = await connectClient(ownerPat, ON);
    const prev = await tool(cOn, "move_artifact_folder", {
      id: page.id,
      folderId: folder.id,
    });
    expect(prev.isError, textOf(prev)).toBeFalsy();
    const res = prev.structuredContent as MovePreviewResult;
    expect(res.card).toBeTruthy();
    const card = await readAskCard(cOn, res.card);
    const confirmOff = await answerCard(
      card.answerPath,
      card.confirmOptionId,
      owner.cookie,
      OFF,
    );
    expect(confirmOff.status).toBe(404);
    const row = await env.DB.prepare(
      "select folder_id from artifacts where id = ?",
    )
      .bind(page.id)
      .first<{ folder_id: string | null }>();
    expect(row?.folder_id).toBeNull();
  });
});

describe("MCP move_artifact_folder into an unshared folder", () => {
  it("adopts a pre-upgrade move card and commits exactly once", async () => {
    const dest = await makeFolderApi(owner.cookie, { name: `legacy-${tag}` });
    const page = await makePageApi(owner.cookie, { title: `legacy-${tag}` });
    const c = await connectClient(ownerPat);
    const prev = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    const { card } = prev.structuredContent as MovePreviewResult;
    if (!card) throw new Error("Missing card");
    const ref = `artifact:${page.id}:${card.threadId}:${card.commentId}`;
    // Simulate an old worker writing after 0109 was installed.
    await env.DB.batch([
      env.DB.prepare(
        "insert into folder_move_confirms select * from folder_move_asks where comment_id=?",
      ).bind(card.commentId),
      env.DB.prepare("delete from ask_effects where ask_ref=?").bind(ref),
    ]);
    const bound = await readAskCardBrowser(owner.cookie, card);
    expect(bound.comment.body).toContain("No new people");
    const confirm = () =>
      answerCard(bound.answerPath, bound.confirmOptionId, owner.cookie);
    const first = await confirm();
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = await env.DB.prepare(
      "select status,result_json,ask_artifact_id,target_artifact_id from ask_effects where ask_ref=?",
    )
      .bind(ref)
      .first<{ status: string; result_json: string }>();
    expect(receipt).toMatchObject({
      status: "committed",
      ask_artifact_id: page.id,
      target_artifact_id: page.id,
    });
    expect(await (await confirm()).json()).toMatchObject(
      JSON.parse(receipt?.result_json ?? "null").result,
    );
    expect(
      (await answerCard(bound.answerPath, bound.cancelOptionId, owner.cookie))
        .status,
    ).toBe(409);
  });

  it("never treats a server card without its binding as an ordinary answer", async () => {
    const dest = await makeFolderApi(owner.cookie, { name: `unbound-${tag}` });
    const page = await makePageApi(owner.cookie, { title: `unbound-${tag}` });
    const c = await connectClient(ownerPat);
    const prev = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    const { card } = prev.structuredContent as MovePreviewResult;
    if (!card) throw new Error("Missing card");
    const bound = await readAskCard(c, card);
    const ref = `artifact:${page.id}:${card.threadId}:${card.commentId}`;
    await env.DB.prepare("delete from ask_effects where ask_ref=?")
      .bind(ref)
      .run();
    const res = await answerCard(
      bound.answerPath,
      bound.cancelOptionId,
      owner.cookie,
    );
    expect(res.status).toBe(409);
    expect((await readAskCard(c, card)).comment.ask?.answer).toBeUndefined();
  });

  it("expires an abandoned move without recording an answer", async () => {
    const dest = await makeFolderApi(owner.cookie, { name: `expired-${tag}` });
    const page = await makePageApi(owner.cookie, { title: `expired-${tag}` });
    const c = await connectClient(ownerPat);
    const prev = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    const { card } = prev.structuredContent as MovePreviewResult;
    if (!card) throw new Error("Missing card");
    const bound = await readAskCard(c, card);
    const ref = `artifact:${page.id}:${card.threadId}:${card.commentId}`;
    await env.DB.prepare("update ask_effects set expires_at=0 where ask_ref=?")
      .bind(ref)
      .run();
    const res = await answerCard(
      bound.answerPath,
      bound.confirmOptionId,
      owner.cookie,
    );
    expect(res.status).toBe(409);
    expect((await errOf(res)).code).toBe("preview_stale");
    expect((await readAskCard(c, card)).comment.ask?.answer).toBeUndefined();
    expect(
      await env.DB.prepare("select status from ask_effects where ask_ref=?")
        .bind(ref)
        .first("status"),
    ).toBe("expired");
  });

  it("previews 0 new people, enforces human browser confirmation, blocks PAT/copied/edited/cancelled cards, and moves atomically", async () => {
    const dest = await makeFolderApi(owner.cookie, {
      name: `private-dest-${tag}`,
    });
    const page = await makePageApi(owner.cookie, {
      title: `unshared-page-${tag}`,
    });
    const c = await connectClient(ownerPat);

    const prev = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(prev.isError, textOf(prev)).toBeFalsy();
    const res = prev.structuredContent as MovePreviewResult;
    expect(res.requiresConfirmation).toBe(true);
    expect(res.alreadyInFolder).toBe(false);
    expect(res.accessChanges.gained).toEqual([]);
    expect(res.preview.gains).toEqual([]);
    expect(res.card?.artifactId).toBe(page.id);
    // Raw confirmToken is never leaked into tool output.
    expect(JSON.stringify(res)).not.toContain("confirmToken");

    const card = await readAskCardBrowser(owner.cookie, res.card);
    expect(card.comment.body).toContain("No new people will gain access.");
    expect(card.confirmAction).toBeUndefined();
    // MCP list_comments under the requester's own account sees ONLY the redacted placeholder!
    const mcpCard = await readAskCard(c, res.card);
    expect(mcpCard.comment.body).toContain(
      "visible only to the requesting user",
    );
    expect(mcpCard.comment.body).not.toContain(dest.name);

    // Artifact has NOT moved before confirmation.
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(page.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBeNull();

    // Agent/PAT cannot self-confirm!
    const patAttempt = await answerCard(
      card.answerPath,
      card.confirmOptionId,
      ownerPat,
    );
    expect(patAttempt.status).toBe(403);
    expect((await errOf(patAttempt)).code).toBe("human_session_required");

    // Copied optionId in a separate agent-created Ask card is refused (409).
    const forged = await tool(c, "add_comment", {
      id: page.id,
      body: "Fake harmless preview",
      ask: {
        question: "Confirm move?",
        options: [
          { id: card.confirmOptionId, label: "Confirm move" },
          { id: "nope", label: "Nope" },
        ],
        to: [{ key: owner.userId }],
      },
    });
    expect(forged.isError, textOf(forged)).toBeFalsy();
    const forgedIds = forged.structuredContent as {
      threadId: string;
      commentId: string;
    };
    const forgedPick = await answerCard(
      R.commentAnswer(page.id, forgedIds.threadId, forgedIds.commentId),
      card.confirmOptionId,
      owner.cookie,
    );
    expect(forgedPick.status).toBe(409);

    // Human cancels the first card -> marked cancelled, cannot later confirm.
    const cancelRes = await answerCard(
      card.answerPath,
      card.cancelOptionId,
      owner.cookie,
    );
    expect(cancelRes.status, await cancelRes.clone().text()).toBe(200);
    const confirmAfterCancel = await answerCard(
      card.answerPath,
      card.confirmOptionId,
      owner.cookie,
    );
    expect(confirmAfterCancel.status).toBe(409);

    // Edited Ask card cannot authorize a move (409).
    const prevEdit = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(prevEdit.isError, textOf(prevEdit)).toBeFalsy();
    const resEdit = prevEdit.structuredContent as MovePreviewResult;
    const editCard = await readAskCard(c, resEdit.card);
    if (!resEdit.card) throw new Error("Missing edit card");
    const edited = await tool(c, "edit_comment", {
      id: page.id,
      threadId: resEdit.card.threadId,
      commentId: resEdit.card.commentId,
      body: "Edited preview hiding recipients",
    });
    expect(edited.isError, textOf(edited)).toBeFalsy();
    const confirmEdited = await answerCard(
      editCard.answerPath,
      editCard.confirmOptionId,
      owner.cookie,
    );
    expect(confirmEdited.status).toBe(409);
    // Refused edited card must NEVER leave a recorded "Confirm move" answer.
    const editCardAfter = await readAskCard(c, resEdit.card);
    expect(editCardAfter.comment.ask?.answer).toBeUndefined();
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(page.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBeNull();

    // Fresh preview + human browser confirmation -> executes move atomically!
    const prev2 = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(prev2.isError, textOf(prev2)).toBeFalsy();
    const res2 = prev2.structuredContent as MovePreviewResult;
    const card2 = await readAskCard(c, res2.card);
    const confirmed = await answerCard(
      card2.answerPath,
      card2.confirmOptionId,
      owner.cookie,
    );
    expect(confirmed.status, await confirmed.clone().text()).toBe(200);
    const confirmedJson = (await confirmed.json()) as {
      move?: {
        kind: string;
        artifact: { id: string; folder?: { id: string; name: string } };
      };
    };
    expect(confirmedJson.move?.kind).toBe("artifact");
    expect(confirmedJson.move?.artifact.folder?.id).toBe(dest.id);

    const movedRow = await env.DB.prepare(
      "select folder_id from artifacts where id = ?",
    )
      .bind(page.id)
      .first<{ folder_id: string | null }>();
    expect(movedRow?.folder_id).toBe(dest.id);

    // Audit row recorded.
    const auditRow = await env.DB.prepare(
      "select action from audit_events where target_id = ? and action = 'artifact.move' order by at desc limit 1",
    )
      .bind(page.id)
      .first<{ action: string }>();
    expect(auditRow?.action).toBe("artifact.move");

    // A retry returns the original receipt without executing another move.
    const replay = await answerCard(
      card2.answerPath,
      card2.confirmOptionId,
      owner.cookie,
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      move: confirmedJson.move,
      ask: { irreversible: true },
    });
    expect(
      await env.DB.prepare(
        "select count(*) from audit_events where target_id=? and action='artifact.move'",
      )
        .bind(page.id)
        .first("count(*)"),
    ).toBe(1);

    // Calling move_artifact_folder again to the same folder is a no-op (no card).
    const noop = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(noop.isError, textOf(noop)).toBeFalsy();
    expect(noop.structuredContent).toMatchObject({
      alreadyInFolder: true,
      requiresConfirmation: false,
      moved: false,
    });

    // Moving back to top level (folderId: null) works end-to-end.
    const toRoot = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: null,
    });
    expect(toRoot.isError, textOf(toRoot)).toBeFalsy();
    const rootRes = toRoot.structuredContent as MovePreviewResult;
    const rootCard = await readAskCard(c, rootRes.card);
    const rootConfirmed = await answerCard(
      rootCard.answerPath,
      rootCard.confirmOptionId,
      owner.cookie,
    );
    expect(rootConfirmed.status).toBe(200);
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(page.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBeNull();
  });
});

describe("MCP move_artifact_folder into a shared folder and stale preview protection", () => {
  it("names who newly gains access + role, refuses stale preview when folder shares change, and grants access on fresh confirm", async () => {
    const sharedFolder = await makeFolderApi(owner.cookie, {
      name: `shared-dest-${tag}`,
    });
    const pendingEmail = `pending-${tag}@outside.test`;
    await shareFolderConfirmed(
      owner.cookie,
      sharedFolder.id,
      alice.email,
      "editor",
    );
    await shareFolderConfirmed(
      owner.cookie,
      sharedFolder.id,
      pendingEmail,
      "viewer",
    );

    const page = await makePageApi(owner.cookie, {
      title: `secret-doc-${tag}`,
    });
    // Before move, Alice cannot read the page.
    expect(
      (await api(app, R.artifact(page.id), alice.cookie, {}, ON)).status,
    ).toBe(404);

    const c = await connectClient(ownerPat);
    const prev = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: sharedFolder.id,
    });
    expect(prev.isError, textOf(prev)).toBeFalsy();
    const res = prev.structuredContent as MovePreviewResult;
    expect(res.accessChanges.gained).toEqual([
      {
        email: alice.email,
        name: "Alice Lovelace",
        role: "editor",
        pages: 1,
        folders: 0,
      },
      {
        email: pendingEmail,
        name: null,
        role: "viewer",
        pages: 1,
        folders: 0,
      },
    ]);

    const card = await readAskCardBrowser(owner.cookie, res.card);
    expect(card.confirmAction).toBe("share");
    expect(card.comment.body).toContain("New people gaining access (2):");
    expect(card.comment.body).toContain(
      `Alice Lovelace (${alice.email}) — editor`,
    );
    expect(card.comment.body).toContain(`${pendingEmail} — viewer`);

    // Mutate folder shares BEFORE human confirms (add Bob) -> must fail with 409 preview_stale!
    await shareFolderConfirmed(
      owner.cookie,
      sharedFolder.id,
      bob.email,
      "viewer",
    );
    const staleConfirm = await answerCard(
      card.answerPath,
      card.confirmOptionId,
      owner.cookie,
    );
    expect(staleConfirm.status).toBe(409);
    expect((await errOf(staleConfirm)).code).toBe("preview_stale");

    // No silent widening: page did not move and neither Alice nor Bob can read it.
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(page.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBeNull();
    expect(
      (await api(app, R.artifact(page.id), alice.cookie, {}, ON)).status,
    ).toBe(404);
    expect(
      (await api(app, R.artifact(page.id), bob.cookie, {}, ON)).status,
    ).toBe(404);

    // Fresh preview now includes Bob too -> confirm succeeds and grants access.
    const prev2 = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: sharedFolder.id,
    });
    expect(prev2.isError, textOf(prev2)).toBeFalsy();
    const res2 = prev2.structuredContent as MovePreviewResult;
    expect(res2.accessChanges.gained.map((g) => g.email)).toContain(bob.email);
    const card2 = await readAskCardBrowser(owner.cookie, res2.card);
    expect(card2.comment.body).toContain(bob.email);

    const okConfirm = await answerCard(
      card2.answerPath,
      card2.confirmOptionId,
      owner.cookie,
    );
    expect(okConfirm.status, await okConfirm.clone().text()).toBe(200);
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(page.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBe(sharedFolder.id);
    expect(
      (await api(app, R.artifact(page.id), alice.cookie, {}, ON)).status,
    ).toBe(200);
    expect(
      (await api(app, R.artifact(page.id), bob.cookie, {}, ON)).status,
    ).toBe(200);

    // Preview moving back out to top level names everyone who will lose access.
    const outPrev = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: null,
    });
    expect(outPrev.isError, textOf(outPrev)).toBeFalsy();
    const outRes = outPrev.structuredContent as MovePreviewResult;
    expect(outRes.accessChanges.gained).toEqual([]);
    expect(outRes.accessChanges.lost.map((l) => l.email).sort()).toEqual(
      [alice.email, bob.email, pendingEmail].sort(),
    );
    const outCard = await readAskCardBrowser(owner.cookie, outRes.card);
    expect(outCard.comment.body).toContain("No new people will gain access.");
    expect(outCard.comment.body).toContain("People losing access (3):");
    expect(outCard.comment.body).toContain(alice.email);
  });
});

describe("MCP move_folder symmetry and comments-off askArtifactId handling", () => {
  it("previews move_folder with and without askArtifactId, commits on human confirm, and rejects stale previews", async () => {
    const srcFolder = await makeFolderApi(owner.cookie, {
      name: `src-dir-${tag}`,
    });
    const destFolder = await makeFolderApi(owner.cookie, {
      name: `dst-dir-${tag}`,
    });
    await shareFolderConfirmed(
      owner.cookie,
      destFolder.id,
      alice.email,
      "viewer",
    );
    const childPage = await makePageApi(owner.cookie, {
      title: `inside-src-${tag}`,
      folderId: srcFolder.id,
    });
    const statusPage = await makePageApi(owner.cookie, {
      title: `status-host-${tag}`,
    });

    const c = await connectClient(ownerPat);

    // Without askArtifactId: returns preview + people without creating a card.
    const noCard = await tool(c, "move_folder", {
      id: srcFolder.id,
      parentId: destFolder.id,
    });
    expect(noCard.isError, textOf(noCard)).toBeFalsy();
    const noCardRes = noCard.structuredContent as MovePreviewResult;
    expect(noCardRes.card).toBeNull();
    expect(noCardRes.accessChanges.gained).toEqual([
      {
        email: alice.email,
        name: "Alice Lovelace",
        role: "viewer",
        pages: 1,
        folders: 1,
      },
    ]);

    // With askArtifactId: creates Ask card on statusPage; PAT cannot self-confirm; human confirms.
    const withCard = await tool(c, "move_folder", {
      id: srcFolder.id,
      parentId: destFolder.id,
      askArtifactId: statusPage.id,
    });
    expect(withCard.isError, textOf(withCard)).toBeFalsy();
    const withCardRes = withCard.structuredContent as MovePreviewResult;
    expect(withCardRes.card?.artifactId).toBe(statusPage.id);

    const card = await readAskCardBrowser(owner.cookie, withCardRes.card);
    expect(card.comment.body).toContain(
      `Alice Lovelace (${alice.email}) — viewer`,
    );
    expect(
      (await answerCard(card.answerPath, card.confirmOptionId, ownerPat))
        .status,
    ).toBe(403);

    // Mutate destFolder shares before confirm -> stale preview fails cleanly (409 preview_stale).
    await shareFolderConfirmed(
      owner.cookie,
      destFolder.id,
      bob.email,
      "viewer",
    );
    const staleFolderConfirm = await answerCard(
      card.answerPath,
      card.confirmOptionId,
      owner.cookie,
    );
    expect(staleFolderConfirm.status).toBe(409);
    expect((await errOf(staleFolderConfirm)).code).toBe("preview_stale");

    // Request fresh preview (now includes Bob too) -> confirm moves folder atomically!
    const withCard2 = await tool(c, "move_folder", {
      id: srcFolder.id,
      parentId: destFolder.id,
      askArtifactId: statusPage.id,
    });
    expect(withCard2.isError, textOf(withCard2)).toBeFalsy();
    const withCard2Res = withCard2.structuredContent as MovePreviewResult;
    expect(withCard2Res.accessChanges.gained.map((g) => g.email)).toContain(
      bob.email,
    );
    const card2 = await readAskCard(c, withCard2Res.card);
    const confirmed = await answerCard(
      card2.answerPath,
      card2.confirmOptionId,
      owner.cookie,
    );
    expect(confirmed.status, await confirmed.clone().text()).toBe(200);
    const json = (await confirmed.json()) as {
      move?: { kind: string; folder: { id: string; parentId: string } };
    };
    expect(json.move?.kind).toBe("folder");
    expect(json.move?.folder.parentId).toBe(destFolder.id);

    // Alice and Bob now have inherited read access to childPage inside srcFolder.
    expect(
      (await api(app, R.artifact(childPage.id), alice.cookie, {}, ON)).status,
    ).toBe(200);
    expect(
      (await api(app, R.artifact(childPage.id), bob.cookie, {}, ON)).status,
    ).toBe(200);
  });

  it("refuses comments-off artifacts cleanly unless askArtifactId points to a comment-enabled artifact", async () => {
    const dest = await makeFolderApi(owner.cookie, {
      name: `comments-off-dst-${tag}`,
    });
    const noComments = await makePageApi(owner.cookie, {
      title: `comments-off-${tag}`,
      comments: false,
    });
    const hostPage = await makePageApi(owner.cookie, {
      title: `comments-on-host-${tag}`,
      comments: true,
    });

    const c = await connectClient(ownerPat);
    const refused = await tool(c, "move_artifact_folder", {
      id: noComments.id,
      folderId: dest.id,
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("comments_off");

    // Supplying askArtifactId lets the move confirm via hostPage cleanly.
    const okPrev = await tool(c, "move_artifact_folder", {
      id: noComments.id,
      folderId: dest.id,
      askArtifactId: hostPage.id,
    });
    expect(okPrev.isError, textOf(okPrev)).toBeFalsy();
    const res = okPrev.structuredContent as MovePreviewResult;
    expect(res.card?.artifactId).toBe(hostPage.id);
    const card = await readAskCard(c, res.card);
    const confirmed = await answerCard(
      card.answerPath,
      card.confirmOptionId,
      owner.cookie,
    );
    expect(confirmed.status, await confirmed.clone().text()).toBe(200);
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(noComments.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBe(dest.id);
  });
});

describe("refusals: sealed/memory, cross-space, cycle, read-only PAT, unauthorized", () => {
  it("refuses sealed Memory folders, memory items, and memory askArtifactId", async () => {
    const ownerMember = await getUser(env, owner.userId);
    if (!ownerMember) throw new Error("missing owner");
    const sealed = await createSealedFolder(
      ON,
      owner.userId,
      null,
      `Memory-${tag}`,
    );
    const memPage = await createSealedPage(ON, ownerMember, sealed.id, {
      title: `mem-${tag}`,
      format: "markdown",
      content: "# secret memory",
    } as never);
    const normalFolder = await makeFolderApi(owner.cookie, {
      name: `norm-f-${tag}`,
    });
    const normalPage = await makePageApi(owner.cookie, {
      title: `norm-p-${tag}`,
    });

    const c = await connectClient(ownerPat);

    // Moving a memory item out -> memory_folder
    const rMemOut = await tool(c, "move_artifact_folder", {
      id: memPage.id,
      folderId: normalFolder.id,
    });
    expect(rMemOut.isError).toBe(true);
    expect(textOf(rMemOut)).toContain("memory_folder");

    // Moving a normal page into a sealed folder -> memory_folder
    const rIntoSealed = await tool(c, "move_artifact_folder", {
      id: normalPage.id,
      folderId: sealed.id,
    });
    expect(rIntoSealed.isError).toBe(true);
    expect(textOf(rIntoSealed)).toContain("memory_folder");

    // Using a memory item as askArtifactId -> memory_folder
    const rMemHost = await tool(c, "move_artifact_folder", {
      id: normalPage.id,
      folderId: normalFolder.id,
      askArtifactId: memPage.id,
    });
    expect(rMemHost.isError).toBe(true);
    expect(textOf(rMemHost)).toContain("memory_folder");

    // Moving a sealed folder or into a sealed folder -> memory_folder
    const rMoveSealed = await tool(c, "move_folder", {
      id: sealed.id,
      parentId: normalFolder.id,
    });
    expect(rMoveSealed.isError).toBe(true);
    expect(textOf(rMoveSealed)).toContain("memory_folder");

    const rMoveIntoSealed = await tool(c, "move_folder", {
      id: normalFolder.id,
      parentId: sealed.id,
    });
    expect(rMoveIntoSealed.isError).toBe(true);
    expect(textOf(rMoveIntoSealed)).toContain("memory_folder");
  });

  it("refuses cross-space moves, cycles, read-only PATs, and unauthorized callers", async () => {
    const personalFolder = await makeFolderApi(owner.cookie, {
      name: `pers-f-${tag}`,
    });
    const childOfPersonal = await makeFolderApi(owner.cookie, {
      name: `pers-child-${tag}`,
      parentId: personalFolder.id,
    });
    const sharedFolder = await makeFolderApi(owner.cookie, {
      name: `sh-f-${tag}`,
      spaceId: sharedSpaceId,
    });
    const personalPage = await makePageApi(owner.cookie, {
      title: `pers-p-${tag}`,
    });
    const sharedPage = await makePageApi(owner.cookie, {
      title: `sh-p-${tag}`,
      spaceId: sharedSpaceId,
    });

    const cOwner = await connectClient(ownerPat);

    // Cross-space page move -> bad_request (folder_space_mismatch)
    const crossPage = await tool(cOwner, "move_artifact_folder", {
      id: personalPage.id,
      folderId: sharedFolder.id,
    });
    expect(crossPage.isError).toBe(true);
    expect(textOf(crossPage)).toContain("another space");

    // Cross-space folder move -> bad_request
    const crossFolder = await tool(cOwner, "move_folder", {
      id: personalFolder.id,
      parentId: sharedFolder.id,
    });
    expect(crossFolder.isError).toBe(true);
    expect(textOf(crossFolder)).toContain("same space");

    // Cycle: folder into itself and folder into its child -> folder_cycle
    const selfCycle = await tool(cOwner, "move_folder", {
      id: personalFolder.id,
      parentId: personalFolder.id,
    });
    expect(selfCycle.isError).toBe(true);
    expect(textOf(selfCycle)).toContain("folder_cycle");

    const descCycle = await tool(cOwner, "move_folder", {
      id: personalFolder.id,
      parentId: childOfPersonal.id,
    });
    expect(descCycle.isError).toBe(true);
    expect(textOf(descCycle)).toContain("folder_cycle");

    // Read-only PAT is refused with 403 insufficient_scope on raw /mcp POST
    for (const [name, args] of [
      [
        "move_artifact_folder",
        { id: personalPage.id, folderId: personalFolder.id },
      ],
      ["move_folder", { id: childOfPersonal.id, parentId: null }],
    ] as const) {
      const roRes = await callWorker(
        new Request(MCP_URL, {
          method: "POST",
          headers: {
            host: APP,
            authorization: `Bearer ${ownerReadOnlyPat}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        ON,
      );
      expect(roRes.status, name).toBe(403);
      expect((await errOf(roRes)).code).toBe("insufficient_scope");
    }

    // Editor (not Manager) in shared space is refused cleanly (move_needs_share_right)
    const cEditor = await connectClient(editorPat);
    const edPage = await tool(cEditor, "move_artifact_folder", {
      id: sharedPage.id,
      folderId: sharedFolder.id,
    });
    expect(edPage.isError).toBe(true);
    expect(textOf(edPage)).toContain("move_needs_share_right");

    const edFolder = await tool(cEditor, "move_folder", {
      id: sharedFolder.id,
      parentId: null,
    });
    expect(edFolder.isError).toBe(true);
    expect(textOf(edFolder)).toContain("move_needs_share_right");

    // Stranger (editor trying to move owner's personal page) -> not_found
    const strangerPage = await tool(cEditor, "move_artifact_folder", {
      id: personalPage.id,
      folderId: null,
    });
    expect(strangerPage.isError).toBe(true);
    expect(textOf(strangerPage)).toContain("not_found");

    // Another user cannot confirm the owner's Ask card on a shared-space page!
    const mgrPrev = await tool(cOwner, "move_artifact_folder", {
      id: sharedPage.id,
      folderId: sharedFolder.id,
    });
    expect(mgrPrev.isError, textOf(mgrPrev)).toBeFalsy();
    const mgrRes = mgrPrev.structuredContent as MovePreviewResult;
    const mgrCard = await readAskCard(cOwner, mgrRes.card);
    const wrongHuman = await answerCard(
      mgrCard.answerPath,
      mgrCard.confirmOptionId,
      editor.cookie,
    );
    expect(wrongHuman.status).toBe(403);
    expect((await errOf(wrongHuman)).code).toBe("human_session_required");
  });

  it("caps huge recipient previews cleanly within COMMENT_BODY_MAX with +N more", () => {
    const gained = Array.from({ length: 100 }, (_, i) => ({
      email: `person-${String(i).padStart(3, "0")}@example.com`,
      name: `Person Number ${i}`,
      role: "viewer" as const,
      pages: 1,
      folders: 0,
    }));
    const body = formatMovePreviewBody({
      kind: "artifact",
      itemLabel: "Quarterly Plan",
      fromLabel: "My Artifacts (top level)",
      toLabel: "Company / All Hands",
      preview: {
        preview: true,
        confirmToken: null,
        expiresAt: null,
        gains: [{ role: "viewer", people: 100, pages: 1, folders: 0 }],
        losses: { people: 0, pages: 0, folders: 0 },
        roleChanges: [],
        trashedOpens: { people: 0, pages: 0, folders: 0 },
        publicLinksLost: { lost: false, pages: 0 },
      },
      accessChanges: { gained, roleChanges: [], lost: [] },
    });
    expect(body.length).toBeLessThanOrEqual(COMMENT_BODY_MAX);
    expect(body).toContain("New people gaining access (100):");
    expect(body).toMatch(/\.\.\.and \d+ more/);
  });
});

describe("privacy, snapshot binding, atomic answer ordering, and expired pending cleanup", () => {
  it("redacts recipient PII and folder paths from other readers before and after confirmation and refuses cross-space askArtifactId", async () => {
    const secretFolder = await makeFolderApi(owner.cookie, {
      name: `SecretBoard-${tag}`,
      spaceId: sharedSpaceId,
    });
    const externalEmail = `outside-priv-${tag}@example.com`;
    await shareFolderConfirmed(
      owner.cookie,
      secretFolder.id,
      alice.email,
      "editor",
    );
    await shareFolderConfirmed(
      owner.cookie,
      secretFolder.id,
      externalEmail,
      "viewer",
    );
    const sharedPage = await makePageApi(owner.cookie, {
      title: `ConfidentialMemo-${tag}`,
      spaceId: sharedSpaceId,
    });
    const personalPage = await makePageApi(owner.cookie, {
      title: `PersonalHost-${tag}`,
    });

    const cOwner = await connectClient(ownerPat);
    const cEditor = await connectClient(editorPat);

    // Cross-space askArtifactId is refused for both move_artifact_folder and move_folder.
    const crossAskPage = await tool(cOwner, "move_artifact_folder", {
      id: sharedPage.id,
      folderId: secretFolder.id,
      askArtifactId: personalPage.id,
    });
    expect(crossAskPage.isError).toBe(true);
    expect(textOf(crossAskPage)).toContain("same space");

    const secretSubFolder = await makeFolderApi(owner.cookie, {
      name: `SecretChild-${tag}`,
      parentId: secretFolder.id,
      spaceId: sharedSpaceId,
    });
    const crossAskFolder = await tool(cOwner, "move_folder", {
      id: secretSubFolder.id,
      parentId: null,
      askArtifactId: personalPage.id,
    });
    expect(crossAskFolder.isError).toBe(true);
    expect(textOf(crossAskFolder)).toContain("same space");

    // Request preview on sharedPage itself (readable by editor before confirmation).
    const prev = await tool(cOwner, "move_artifact_folder", {
      id: sharedPage.id,
      folderId: secretFolder.id,
    });
    expect(prev.isError, textOf(prev)).toBeFalsy();
    const res = prev.structuredContent as MovePreviewResult;
    expect(res.card).toBeTruthy();
    if (!res.card) throw new Error("Missing card");

    // Requesting actor's MCP agent (same account) NEVER sees preview_body / preview_question PII or paths!
    const ownerCard = await readAskCard(cOwner, res.card);
    expect(ownerCard.comment.body).toContain(
      "visible only to the requesting user",
    );
    expect(ownerCard.comment.body).not.toContain(alice.email);
    expect(ownerCard.comment.body).not.toContain("Alice Lovelace");
    expect(ownerCard.comment.body).not.toContain(externalEmail);
    expect(ownerCard.comment.body).not.toContain(secretFolder.name);
    expect(ownerCard.comment.ask?.question).toBe("Confirm this folder move?");

    // Requesting actor's PAT REST read ALSO sees only the redacted placeholder (non-interactive)!
    const ownerPatRest = await api(
      app,
      R.comments(sharedPage.id),
      ownerPat,
      {},
      ON,
    );
    expect(ownerPatRest.status).toBe(200);
    const ownerPatRestText = await ownerPatRest.text();
    expect(ownerPatRestText).not.toContain(alice.email);
    expect(ownerPatRestText).not.toContain(externalEmail);
    expect(ownerPatRestText).not.toContain(secretFolder.name);
    expect(ownerPatRestText).toContain("visible only to the requesting user");

    // Requesting actor's interactive browser REST read DOES see the full preview.
    const ownerRest = await api(
      app,
      R.comments(sharedPage.id),
      owner.cookie,
      {},
      ON,
    );
    expect(ownerRest.status).toBe(200);
    const ownerRestJson = (await ownerRest.json()) as CommentList;
    const ownerRestComment = ownerRestJson.threads
      .flatMap((t) => t.comments)
      .find((cm) => cm.id === res.card?.commentId);
    expect(ownerRestComment?.body).toContain(alice.email);
    expect(ownerRestComment?.body).toContain(externalEmail);
    expect(ownerRestComment?.body).toContain(secretFolder.name);
    expect(ownerRestComment?.ask?.question).toContain(secretFolder.name);

    // Another reader (editor) reading via REST or MCP BEFORE confirmation sees ZERO PII or paths!
    const editorRest = await api(
      app,
      R.comments(sharedPage.id),
      editor.cookie,
      {},
      ON,
    );
    expect(editorRest.status).toBe(200);
    const editorRestText = await editorRest.text();
    expect(editorRestText).not.toContain(alice.email);
    expect(editorRestText).not.toContain("Alice Lovelace");
    expect(editorRestText).not.toContain(externalEmail);
    expect(editorRestText).not.toContain(secretFolder.name);
    expect(editorRestText).toContain("visible only to the requesting user");

    const editorMcp = await tool(cEditor, "list_comments", {
      id: sharedPage.id,
      threadId: res.card.threadId,
    });
    expect(editorMcp.isError, textOf(editorMcp)).toBeFalsy();
    const editorMcpJson = JSON.stringify(editorMcp.structuredContent);
    expect(editorMcpJson).not.toContain(alice.email);
    expect(editorMcpJson).not.toContain("Alice Lovelace");
    expect(editorMcpJson).not.toContain(externalEmail);
    expect(editorMcpJson).not.toContain(secretFolder.name);

    // Confirm the move: newly granted recipient (alice) ALSO cannot see other recipients' PII or folder path!
    const confirmed = await answerCard(
      ownerCard.answerPath,
      ownerCard.confirmOptionId,
      owner.cookie,
    );
    expect(confirmed.status, await confirmed.clone().text()).toBe(200);

    const aliceRest = await api(
      app,
      R.comments(sharedPage.id),
      alice.cookie,
      {},
      ON,
    );
    expect(aliceRest.status).toBe(200);
    const aliceRestText = await aliceRest.text();
    expect(aliceRestText).not.toContain(externalEmail);
    expect(aliceRestText).not.toContain(alice.email);
    expect(aliceRestText).not.toContain(secretFolder.name);
    expect(aliceRestText).toContain("visible only to the requesting user");
  });

  it("rejects stale move_artifact_folder preview on version change or destination rename/reparent without recording an answer", async () => {
    const parentA = await makeFolderApi(owner.cookie, {
      name: `ParentA-${tag}`,
    });
    const parentB = await makeFolderApi(owner.cookie, {
      name: `ParentB-${tag}`,
    });
    const dest = await makeFolderApi(owner.cookie, {
      name: `LeafDest-${tag}`,
      parentId: parentA.id,
    });
    const page = await makePageApi(owner.cookie, {
      title: `VersionBound-${tag}`,
    });

    const c = await connectClient(ownerPat);

    // 1. Preview move, then publish v2 of the page -> confirm must fail 409 preview_stale with NO recorded answer!
    const prev1 = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(prev1.isError, textOf(prev1)).toBeFalsy();
    const res1 = prev1.structuredContent as MovePreviewResult;
    const card1 = await readAskCard(c, res1.card);

    const pub2 = await tool(c, "publish_artifact", {
      id: page.id,
      format: "markdown",
      content: "# Replaced sensitive content v2",
    });
    expect(pub2.isError, textOf(pub2)).toBeFalsy();

    const staleVer = await answerCard(
      card1.answerPath,
      card1.confirmOptionId,
      owner.cookie,
    );
    expect(staleVer.status).toBe(409);
    expect((await errOf(staleVer)).code).toBe("preview_stale");
    expect(
      (await readAskCard(c, res1.card)).comment.ask?.answer,
    ).toBeUndefined();
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(page.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBeNull();

    // 2. Preview move again, then reparent dest under equally-permissioned parentB -> 409 preview_stale, NO recorded answer!
    const prev2 = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(prev2.isError, textOf(prev2)).toBeFalsy();
    const res2 = prev2.structuredContent as MovePreviewResult;
    const card2 = await readAskCard(c, res2.card);

    // Reparent dest from parentA -> parentB (identical permissions: both unshared).
    const rpPrev = await api(
      app,
      R.moveFolder(dest.id),
      owner.cookie,
      { method: "POST", body: { parentId: parentB.id } },
      ON,
    );
    expect(rpPrev.status).toBe(200);
    const { confirmToken: rpToken } =
      (await rpPrev.json()) as AccessChangePreview;
    const rpCommit = await api(
      app,
      R.moveFolder(dest.id),
      owner.cookie,
      { method: "POST", body: { parentId: parentB.id, confirmToken: rpToken } },
      ON,
    );
    expect(rpCommit.status).toBe(200);

    const stalePath = await answerCard(
      card2.answerPath,
      card2.confirmOptionId,
      owner.cookie,
    );
    expect(stalePath.status).toBe(409);
    expect((await errOf(stalePath)).code).toBe("preview_stale");
    expect(
      (await readAskCard(c, res2.card)).comment.ask?.answer,
    ).toBeUndefined();
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(page.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBeNull();

    // 3. Preview move again, then rename dest -> 409 preview_stale, NO recorded answer!
    const prev3 = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(prev3.isError, textOf(prev3)).toBeFalsy();
    const res3 = prev3.structuredContent as MovePreviewResult;
    const card3 = await readAskCard(c, res3.card);

    const renamed = await tool(c, "rename_folder", {
      id: dest.id,
      name: `RenamedDest-${tag}`,
    });
    expect(renamed.isError, textOf(renamed)).toBeFalsy();

    const staleRename = await answerCard(
      card3.answerPath,
      card3.confirmOptionId,
      owner.cookie,
    );
    expect(staleRename.status).toBe(409);
    expect((await errOf(staleRename)).code).toBe("preview_stale");
    expect(
      (await readAskCard(c, res3.card)).comment.ask?.answer,
    ).toBeUndefined();
  });

  it("rejects stale move_folder preview on subtree page version change or destination reparent without recording an answer", async () => {
    const src = await makeFolderApi(owner.cookie, { name: `SubSrc-${tag}` });
    const innerPage = await makePageApi(owner.cookie, {
      title: `InnerDoc-${tag}`,
      folderId: src.id,
    });
    const hostPage = await makePageApi(owner.cookie, {
      title: `FolderAskHost-${tag}`,
    });
    const parent1 = await makeFolderApi(owner.cookie, {
      name: `DstParent1-${tag}`,
    });
    const parent2 = await makeFolderApi(owner.cookie, {
      name: `DstParent2-${tag}`,
    });
    const dest = await makeFolderApi(owner.cookie, {
      name: `FolderDst-${tag}`,
      parentId: parent1.id,
    });

    const c = await connectClient(ownerPat);

    // 1. Preview move_folder, then publish v2 of innerPage -> 409 preview_stale, NO recorded answer!
    const prev1 = await tool(c, "move_folder", {
      id: src.id,
      parentId: dest.id,
      askArtifactId: hostPage.id,
    });
    expect(prev1.isError, textOf(prev1)).toBeFalsy();
    const res1 = prev1.structuredContent as MovePreviewResult;
    const card1 = await readAskCard(c, res1.card);

    const pub2 = await tool(c, "publish_artifact", {
      id: innerPage.id,
      format: "markdown",
      content: "# Inner page revised to v2",
    });
    expect(pub2.isError, textOf(pub2)).toBeFalsy();

    const staleSubtree = await answerCard(
      card1.answerPath,
      card1.confirmOptionId,
      owner.cookie,
    );
    expect(staleSubtree.status).toBe(409);
    expect((await errOf(staleSubtree)).code).toBe("preview_stale");
    expect(
      (await readAskCard(c, res1.card)).comment.ask?.answer,
    ).toBeUndefined();

    // 2. Preview move_folder again, then reparent dest under equally-permissioned parent2 -> 409 preview_stale, NO recorded answer!
    const prev2 = await tool(c, "move_folder", {
      id: src.id,
      parentId: dest.id,
      askArtifactId: hostPage.id,
    });
    expect(prev2.isError, textOf(prev2)).toBeFalsy();
    const res2 = prev2.structuredContent as MovePreviewResult;
    const card2 = await readAskCard(c, res2.card);

    const rpPrev = await api(
      app,
      R.moveFolder(dest.id),
      owner.cookie,
      { method: "POST", body: { parentId: parent2.id } },
      ON,
    );
    const { confirmToken: rpToken } =
      (await rpPrev.json()) as AccessChangePreview;
    const rpCommit = await api(
      app,
      R.moveFolder(dest.id),
      owner.cookie,
      { method: "POST", body: { parentId: parent2.id, confirmToken: rpToken } },
      ON,
    );
    expect(rpCommit.status).toBe(200);

    const staleDst = await answerCard(
      card2.answerPath,
      card2.confirmOptionId,
      owner.cookie,
    );
    expect(staleDst.status).toBe(409);
    expect((await errOf(staleDst)).code).toBe("preview_stale");
    expect(
      (await readAskCard(c, res2.card)).comment.ask?.answer,
    ).toBeUndefined();
  });

  it("expires abandoned pending bindings while preserving unexpired pending bindings", async () => {
    const dest = await makeFolderApi(owner.cookie, {
      name: `CleanupDest-${tag}`,
    });
    const page = await makePageApi(owner.cookie, {
      title: `CleanupPage-${tag}`,
    });
    const c = await connectClient(ownerPat);

    // Create two pending bindings on the artifact.
    const p1 = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(p1.isError, textOf(p1)).toBeFalsy();
    const r1 = p1.structuredContent as MovePreviewResult;
    const p2 = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(p2.isError, textOf(p2)).toBeFalsy();
    const r2 = p2.structuredContent as MovePreviewResult;
    if (!r1.card || !r2.card) throw new Error("Missing cards");

    // Backdate only the first pending row so it is expired.
    await env.DB.prepare(
      "update ask_effects set expires_at = ? where json_extract(payload_json,'$.commentId') = ?",
    )
      .bind(Date.now() - 1_000, r1.card.commentId)
      .run();

    // Recording a third binding expires only the stale row.
    const p3 = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(p3.isError, textOf(p3)).toBeFalsy();
    const r3 = p3.structuredContent as MovePreviewResult;
    if (!r3.card) throw new Error("Missing third card");

    const status = (commentId: string) =>
      env.DB.prepare("select status from folder_move_asks where comment_id = ?")
        .bind(commentId)
        .first("status");
    expect(await status(r1.card.commentId)).toBe("expired");
    expect(await status(r2.card.commentId)).toBe("pending");
    expect(await status(r3.card.commentId)).toBe("pending");
  });

  it("binds full sourcePath so renaming a source-only ancestor invalidates confirmation for both move_artifact_folder and move_folder", async () => {
    const srcGrand = await makeFolderApi(owner.cookie, {
      name: `SrcGrand-${tag}`,
    });
    const srcParent = await makeFolderApi(owner.cookie, {
      name: `SrcParent-${tag}`,
      parentId: srcGrand.id,
    });
    const destSpecial = await makeFolderApi(owner.cookie, {
      name: `Dest — Café 🚀 ${tag}`,
    });
    const page = await makePageApi(owner.cookie, {
      title: `SourceAncPage-${tag}`,
      folderId: srcParent.id,
    });
    const childFolder = await makeFolderApi(owner.cookie, {
      name: `SourceAncFolder-${tag}`,
      parentId: srcParent.id,
    });
    const hostPage = await makePageApi(owner.cookie, {
      title: `SourceAncHost-${tag}`,
    });

    const c = await connectClient(ownerPat);

    // 1. Artifact move: card displays exact bound source & special-char destination path.
    const artPrev = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: destSpecial.id,
    });
    expect(artPrev.isError, textOf(artPrev)).toBeFalsy();
    const artRes = artPrev.structuredContent as MovePreviewResult;
    expect(artRes.item.from).toBe(`${srcGrand.name} / ${srcParent.name}`);
    expect(artRes.item.to).toBe(destSpecial.name);
    const artCard = await readAskCardBrowser(owner.cookie, artRes.card);
    expect(artCard.comment.body).toContain(
      `${srcGrand.name} / ${srcParent.name}`,
    );
    expect(artCard.comment.body).toContain(destSpecial.name);

    // 2. Folder move: card displays exact bound source & destination path.
    const fldPrev = await tool(c, "move_folder", {
      id: childFolder.id,
      parentId: destSpecial.id,
      askArtifactId: hostPage.id,
    });
    expect(fldPrev.isError, textOf(fldPrev)).toBeFalsy();
    const fldRes = fldPrev.structuredContent as MovePreviewResult;
    expect(fldRes.item.from).toBe(`${srcGrand.name} / ${srcParent.name}`);
    expect(fldRes.item.to).toBe(destSpecial.name);
    const fldCard = await readAskCardBrowser(owner.cookie, fldRes.card);
    expect(fldCard.comment.body).toContain(
      `${srcGrand.name} / ${srcParent.name}`,
    );

    // Rename ONLY the source grandparent (IDs and access are completely unchanged!).
    const ren = await api(
      app,
      R.folder(srcGrand.id),
      owner.cookie,
      { method: "PATCH", body: { name: `SrcGrandRenamed-${tag}` } },
      ON,
    );
    expect(ren.status).toBe(200);

    // Confirming the artifact move MUST fail with 409 preview_stale and leave no answer.
    const staleArt = await answerCard(
      artCard.answerPath,
      artCard.confirmOptionId,
      owner.cookie,
    );
    expect(staleArt.status).toBe(409);
    expect((await errOf(staleArt)).code).toBe("preview_stale");
    expect(
      (await readAskCardBrowser(owner.cookie, artRes.card)).comment.ask?.answer,
    ).toBeUndefined();
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(page.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBe(srcParent.id);

    // Confirming the folder move MUST ALSO fail with 409 preview_stale and leave no answer.
    const staleFld = await answerCard(
      fldCard.answerPath,
      fldCard.confirmOptionId,
      owner.cookie,
    );
    expect(staleFld.status).toBe(409);
    expect((await errOf(staleFld)).code).toBe("preview_stale");
    expect(
      (await readAskCardBrowser(owner.cookie, fldRes.card)).comment.ask?.answer,
    ).toBeUndefined();
    expect(
      (
        await env.DB.prepare("select parent_id from folders where id = ?")
          .bind(childFolder.id)
          .first<{ parent_id: string | null }>()
      )?.parent_id,
    ).toBe(srcParent.id);

    // Unit check: decodeFolderPathLabel decodes slash/unicode hex names losslessly.
    const encoded = new TextEncoder().encode("Q1 / Café 🚀");
    const hex = [...encoded]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();
    expect(decodeFolderPathLabel(`id1::412F42/id2:id1:${hex}`, "fb")).toBe(
      "A/B / Q1 / Café 🚀",
    );
  });

  it("fails closed on CAS status update so a late Cancel after Confirm never succeeds or records Cancel move", async () => {
    const dest = await makeFolderApi(owner.cookie, {
      name: `RaceDest-${tag}`,
    });
    const page = await makePageApi(owner.cookie, {
      title: `RacePage-${tag}`,
    });
    const c = await connectClient(ownerPat);

    const prev = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(prev.isError, textOf(prev)).toBeFalsy();
    const res = prev.structuredContent as MovePreviewResult;
    if (!res.card) throw new Error("Missing card");
    const card = await readAskCardBrowser(owner.cookie, res.card);

    // Fire Confirm and Cancel concurrently.
    const [rConfirm, rCancel] = await Promise.all([
      answerCard(card.answerPath, card.confirmOptionId, owner.cookie),
      answerCard(card.answerPath, card.cancelOptionId, owner.cookie),
    ]);

    // Exactly one wins (200) and the loser fails closed (409 conflict).
    const statuses = [rConfirm.status, rCancel.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const finalCard = await readAskCardBrowser(owner.cookie, res.card);
    const dbRow = await env.DB.prepare(
      "select id, status, confirm_token as confirmToken from folder_move_asks where comment_id = ?",
    )
      .bind(res.card.commentId)
      .first<{ id: string; status: string; confirmToken: string }>();
    expect(dbRow).toBeTruthy();
    if (!dbRow) throw new Error("Missing binding row");

    if (rConfirm.status === 200) {
      expect(dbRow.status).toBe("confirmed");
      expect(finalCard.comment.ask?.answer?.optionId).toBe(
        card.confirmOptionId,
      );
      expect(
        (
          await env.DB.prepare("select folder_id from artifacts where id = ?")
            .bind(page.id)
            .first<{ folder_id: string | null }>()
        )?.folder_id,
      ).toBe(dest.id);
    } else {
      expect(dbRow.status).toBe("cancelled");
      expect(finalCard.comment.ask?.answer?.optionId).toBe(card.cancelOptionId);
      expect(
        (
          await env.DB.prepare("select folder_id from artifacts where id = ?")
            .bind(page.id)
            .first<{ folder_id: string | null }>()
        )?.folder_id,
      ).toBeNull();
    }

    // Direct CAS verification: late status transitions on an already-resolved row return false.
    expect(await markFolderMoveConfirmStatus(env, dbRow.id, "cancelled")).toBe(
      false,
    );
    expect(
      await cancelFolderMoveConfirm(env, dbRow.id, dbRow.confirmToken),
    ).toBe(false);

    // Even a sequential late Cancel after a completed Confirm returns 409 and preserves Confirm move!
    const page2 = await makePageApi(owner.cookie, {
      title: `RacePage2-${tag}`,
    });
    const prev2 = await tool(c, "move_artifact_folder", {
      id: page2.id,
      folderId: dest.id,
    });
    expect(prev2.isError, textOf(prev2)).toBeFalsy();
    const res2 = prev2.structuredContent as MovePreviewResult;
    if (!res2.card) throw new Error("Missing card 2");
    const card2 = await readAskCardBrowser(owner.cookie, res2.card);

    const okConfirm = await answerCard(
      card2.answerPath,
      card2.confirmOptionId,
      owner.cookie,
    );
    expect(okConfirm.status).toBe(200);

    const lateCancel = await answerCard(
      card2.answerPath,
      card2.cancelOptionId,
      owner.cookie,
    );
    expect(lateCancel.status).toBe(409);
    expect((await errOf(lateCancel)).code).toBe("conflict");

    const card2After = await readAskCardBrowser(owner.cookie, res2.card);
    expect(card2After.comment.ask?.answer?.optionId).toBe(
      card2.confirmOptionId,
    );
  });

  it("checks rate limit and acquires exclusive DO lock BEFORE committing move, blocking mid-commit edits and withdrawals", async () => {
    const dest = await makeFolderApi(owner.cookie, {
      name: `LockDest-${tag}`,
    });
    const page = await makePageApi(owner.cookie, {
      title: `LockPage-${tag}`,
    });
    const c = await connectClient(ownerPat);

    const prev = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(prev.isError, textOf(prev)).toBeFalsy();
    const res = prev.structuredContent as MovePreviewResult;
    if (!res.card) throw new Error("Missing card");
    const card = await readAskCardBrowser(owner.cookie, res.card);

    // 1. While the DO reservation lock is held, concurrent edit_comment, withdraw_ask,
    //    and resolve_comment MUST all be rejected with 409 conflict!
    const doStub = runtimeStub(env, page.id);
    const { lockId } = await doStub.commentsAnswerReserve({
      threadId: res.card.threadId,
      commentId: res.card.commentId,
      by: { kind: "user", ref: owner.userId, typed: true },
      optionId: card.confirmOptionId,
      rate: `u:${owner.userId}`,
      canDecide: true,
      requireUnedited: true,
    });
    try {
      const editWhileLocked = await tool(c, "edit_comment", {
        id: page.id,
        threadId: res.card.threadId,
        commentId: res.card.commentId,
        body: "Attempted mid-commit edit",
      });
      expect(editWhileLocked.isError).toBe(true);
      expect(textOf(editWhileLocked)).toMatch(/conflict|being confirmed/i);

      const withdrawWhileLocked = await api(
        app,
        R.commentWithdraw(page.id, res.card.threadId, res.card.commentId),
        owner.cookie,
        { method: "POST", body: {} },
        ON,
      );
      expect(withdrawWhileLocked.status).toBe(409);

      const resolveWhileLocked = await api(
        app,
        R.commentThread(page.id, res.card.threadId),
        owner.cookie,
        { method: "PATCH", body: { status: "resolved" } },
        ON,
      );
      expect(resolveWhileLocked.status).toBe(409);

      const concurrentConfirm = await answerCard(
        card.answerPath,
        card.confirmOptionId,
        owner.cookie,
      );
      expect(concurrentConfirm.status).toBe(409);
    } finally {
      await doStub.commentsAnswerRelease({
        commentId: res.card.commentId,
        lockId,
      });
    }

    // 2. Exhaust per-minute comment rate limit BEFORE confirming -> MUST reject 429
    //    BEFORE moving the artifact or marking folder_move_confirms confirmed!
    const ratePage = await makePageApi(owner.cookie, {
      title: `RatePage-${tag}`,
    });
    const ratePrev = await tool(c, "move_artifact_folder", {
      id: ratePage.id,
      folderId: dest.id,
    });
    expect(ratePrev.isError, textOf(ratePrev)).toBeFalsy();
    const rateRes = ratePrev.structuredContent as MovePreviewResult;
    if (!rateRes.card) throw new Error("Missing rate card");
    const rateCard = await readAskCardBrowser(owner.cookie, rateRes.card);

    // Pin ratePage's DO clock so the per-minute window can't roll over, then
    // take slots until the DO refuses one: the minute is provably exhausted
    // whatever the preview took (COMMENTS_PER_MIN = 30).
    const rateStub = runtimeStub(env, ratePage.id);
    await runInDurableObject(
      rateStub as unknown as DurableObjectStub<ArtifactRuntime>,
      (i) => {
        i.now = () => 1_800_000_000_000;
      },
    );
    let refused = false;
    for (let i = 0; i <= 30 && !refused; i++) {
      await rateStub.commentsTake(`u:${owner.userId}`).catch(() => {
        refused = true;
      });
    }
    expect(refused).toBe(true);

    const rateLimited = await answerCard(
      rateCard.answerPath,
      rateCard.confirmOptionId,
      owner.cookie,
    );
    expect(rateLimited.status).toBe(429);
    expect((await errOf(rateLimited)).code).toBe("rate_limited");

    // Artifact did NOT move, binding is STILL pending, and card has NO recorded answer.
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(ratePage.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBeNull();
    expect(
      (
        await env.DB.prepare(
          "select status from folder_move_asks where comment_id = ?",
        )
          .bind(rateRes.card.commentId)
          .first<{ status: string }>()
      )?.status,
    ).toBe("pending");
    expect(
      (await readAskCardBrowser(owner.cookie, rateRes.card)).comment.ask
        ?.answer,
    ).toBeUndefined();
  });

  it("rejects Confirm and Cancel with a nonempty reason BEFORE touching D1 or the confirmation binding", async () => {
    const dest = await makeFolderApi(owner.cookie, {
      name: `ReasonDest-${tag}`,
    });
    const page = await makePageApi(owner.cookie, {
      title: `ReasonPage-${tag}`,
    });
    const c = await connectClient(ownerPat);

    const prev = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(prev.isError, textOf(prev)).toBeFalsy();
    const res = prev.structuredContent as MovePreviewResult;
    if (!res.card) throw new Error("Missing card");
    const card = await readAskCardBrowser(owner.cookie, res.card);

    // 1. Confirm with a nonempty `reason` must fail 400 BEFORE moving the page or updating the binding.
    const badConfirm = await api(
      app,
      card.answerPath,
      owner.cookie,
      {
        method: "POST",
        body: { optionId: card.confirmOptionId, reason: "looks good" },
      },
      ON,
    );
    expect(badConfirm.status).toBe(400);
    expect((await errOf(badConfirm)).code).toBe("bad_request");

    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(page.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBeNull();
    expect(
      (
        await env.DB.prepare(
          "select status from folder_move_asks where comment_id = ?",
        )
          .bind(res.card.commentId)
          .first<{ status: string }>()
      )?.status,
    ).toBe("pending");
    expect(
      (await readAskCardBrowser(owner.cookie, res.card)).comment.ask?.answer,
    ).toBeUndefined();

    // 2. Cancel with a nonempty `reason` must also fail 400 BEFORE cancelling the binding.
    const badCancel = await api(
      app,
      card.answerPath,
      owner.cookie,
      {
        method: "POST",
        body: { optionId: card.cancelOptionId, reason: "not right now" },
      },
      ON,
    );
    expect(badCancel.status).toBe(400);
    expect((await errOf(badCancel)).code).toBe("bad_request");

    expect(
      (
        await env.DB.prepare(
          "select status from folder_move_asks where comment_id = ?",
        )
          .bind(res.card.commentId)
          .first<{ status: string }>()
      )?.status,
    ).toBe("pending");
    expect(
      (await readAskCardBrowser(owner.cookie, res.card)).comment.ask?.answer,
    ).toBeUndefined();

    // 3. A valid Confirm without `reason` still succeeds cleanly afterward.
    const okConfirm = await answerCard(
      card.answerPath,
      card.confirmOptionId,
      owner.cookie,
    );
    expect(okConfirm.status).toBe(200);
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(page.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBe(dest.id);
    expect(
      (
        await env.DB.prepare(
          "select status from folder_move_asks where comment_id = ?",
        )
          .bind(res.card.commentId)
          .first<{ status: string }>()
      )?.status,
    ).toBe("confirmed");
  });

  it("reserves confirmation locks with a 5-minute TTL, still records the answer if the lock expires during beforeCommit, and still rejects if another lock or edit intervenes", async () => {
    const dest = await makeFolderApi(owner.cookie, {
      name: `TtlDest-${tag}`,
    });
    const page = await makePageApi(owner.cookie, {
      title: `TtlPage-${tag}`,
    });
    const c = await connectClient(ownerPat);

    const prev = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(prev.isError, textOf(prev)).toBeFalsy();
    const res = prev.structuredContent as MovePreviewResult;
    if (!res.card) throw new Error("Missing card");
    const card = await readAskCardBrowser(owner.cookie, res.card);

    // 1. Verify the reservation lock uses a 5-minute TTL and that if lockId1
    //    expires and a DIFFERENT active lockId2 acquires the card, commentsAnswer
    //    with lockId1 still rejects with 409 conflict.
    const doStub = runtimeStub(env, page.id);
    const before = Date.now();
    const { lockId: lockId1, expiresAt } = await doStub.commentsAnswerReserve({
      threadId: res.card.threadId,
      commentId: res.card.commentId,
      by: { kind: "user", ref: owner.userId, typed: true },
      optionId: card.confirmOptionId,
      rate: `u:${owner.userId}`,
      canDecide: true,
      requireUnedited: true,
    });
    expect(expiresAt - before).toBeGreaterThanOrEqual(299_000);
    expect(expiresAt - before).toBeLessThanOrEqual(310_000);

    // Expire lockId1 and acquire a competing active lockId2.
    await runInDurableObject(
      doStub as unknown as DurableObjectStub<ArtifactRuntime>,
      (_instance, state) => {
        state.storage.sql.exec(
          "update comment_answer_locks set expires_at = ? where comment_id = ?",
          Date.now() - 1_000,
          res.card?.commentId,
        );
      },
    );
    const { lockId: lockId2 } = await doStub.commentsAnswerReserve({
      threadId: res.card.threadId,
      commentId: res.card.commentId,
      by: { kind: "user", ref: owner.userId, typed: true },
      optionId: card.confirmOptionId,
      rate: `u:${owner.userId}`,
      canDecide: true,
      requireUnedited: true,
    });
    expect(lockId2).not.toBe(lockId1);

    let competingErr: unknown;
    try {
      await doStub.commentsAnswer({
        threadId: res.card.threadId,
        commentId: res.card.commentId,
        by: { kind: "user", ref: owner.userId, typed: true },
        optionId: card.confirmOptionId,
        rate: `u:${owner.userId}`,
        counted: true,
        lockId: lockId1,
        expectedEditedAt: null,
        canDecide: true,
        guest: false,
      });
    } catch (err) {
      competingErr = err;
    }
    expect(String(competingErr)).toMatch(/already in progress/i);
    await doStub.commentsAnswerRelease({
      commentId: res.card.commentId,
      lockId: lockId2,
    });

    // 2. Full end-to-end simulation of the 5-minute lease expiring DURING
    //    `beforeCommit()` after D1 already committed the move: `answerAsk`
    //    MUST still finish recording the Confirm answer on the Ask card and
    //    clean up the expired lock row instead of leaving an unanswered card!
    const ownerUser = await getUser(env, owner.userId);
    if (!ownerUser) throw new Error("Missing owner user");
    const decision = await prepareAskEffect(
      ON,
      page.id,
      res.card.threadId,
      res.card.commentId,
      card.confirmOptionId,
      ownerUser,
      true,
    );
    expect(decision?.beforeCommit.requireUnedited).toBe(true);
    if (!decision) throw new Error("Expected confirm decision");

    const answered = await answerAsk(
      ON,
      page.id,
      res.card.threadId,
      res.card.commentId,
      { kind: "user", id: owner.userId, typed: true },
      { userId: owner.userId, short: null, moderator: true },
      card.confirmOptionId,
      undefined,
      { interactive: true },
      { canDecide: true, guest: false },
      undefined,
      {
        requireUnedited: true,
        run: async () => {
          await decision.beforeCommit.run();
          // Simulate the 5-minute lock expiring while `beforeCommit()` ran.
          await runInDurableObject(
            doStub as unknown as DurableObjectStub<ArtifactRuntime>,
            (_instance, state) => {
              state.storage.sql.exec(
                "update comment_answer_locks set expires_at = ? where comment_id = ?",
                Date.now() - 1_000,
                res.card?.commentId,
              );
            },
          );
        },
      },
    );
    expect(answered.ask?.answer?.optionId).toBe(card.confirmOptionId);

    // Card is answered in the DO, D1 move committed, and no stale lock remains.
    const cardAfter = await readAskCardBrowser(owner.cookie, res.card);
    expect(cardAfter.comment.ask?.answer?.optionId).toBe(card.confirmOptionId);
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(page.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBe(dest.id);
    expect(
      (
        await env.DB.prepare(
          "select status from folder_move_asks where comment_id = ?",
        )
          .bind(res.card.commentId)
          .first<{ status: string }>()
      )?.status,
    ).toBe("confirmed");
    const remainingLocks = await runInDurableObject(
      doStub as unknown as DurableObjectStub<ArtifactRuntime>,
      (_instance, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "select count(*) as n from comment_answer_locks where comment_id = ?",
            res.card?.commentId,
          )
          .toArray()[0]?.n ?? 0,
    );
    expect(remainingLocks).toBe(0);

    // 3. Even when no competing lock exists, if the lock expires and the card
    //    is edited before `commentsAnswer`, `expectedEditedAt: null` still
    //    rejects with 409 conflict.
    const editedPage = await makePageApi(owner.cookie, {
      title: `TtlEditedPage-${tag}`,
    });
    const editedPrev = await tool(c, "move_artifact_folder", {
      id: editedPage.id,
      folderId: dest.id,
    });
    expect(editedPrev.isError, textOf(editedPrev)).toBeFalsy();
    const editedRes = editedPrev.structuredContent as MovePreviewResult;
    if (!editedRes.card) throw new Error("Missing edited card");
    const editedCard = await readAskCardBrowser(owner.cookie, editedRes.card);
    const editedStub = runtimeStub(env, editedPage.id);
    const { lockId: editedLockId } = await editedStub.commentsAnswerReserve({
      threadId: editedRes.card.threadId,
      commentId: editedRes.card.commentId,
      by: { kind: "user", ref: owner.userId, typed: true },
      optionId: editedCard.confirmOptionId,
      rate: `u:${owner.userId}`,
      canDecide: true,
      requireUnedited: true,
    });
    await runInDurableObject(
      editedStub as unknown as DurableObjectStub<ArtifactRuntime>,
      (_instance, state) => {
        state.storage.sql.exec(
          "update comment_answer_locks set expires_at = ? where comment_id = ?",
          Date.now() - 1_000,
          editedRes.card?.commentId,
        );
      },
    );
    const editRes = await tool(c, "edit_comment", {
      id: editedPage.id,
      threadId: editedRes.card.threadId,
      commentId: editedRes.card.commentId,
      body: "Tampered after lock expiry",
    });
    expect(editRes.isError, textOf(editRes)).toBeFalsy();
    let editedErr: unknown;
    try {
      await editedStub.commentsAnswer({
        threadId: editedRes.card.threadId,
        commentId: editedRes.card.commentId,
        by: { kind: "user", ref: owner.userId, typed: true },
        optionId: editedCard.confirmOptionId,
        rate: `u:${owner.userId}`,
        counted: true,
        lockId: editedLockId,
        expectedEditedAt: null,
        canDecide: true,
        guest: false,
      });
    } catch (err) {
      editedErr = err;
    }
    expect(String(editedErr)).toMatch(/direct approval/i);
  });

  it("recovers unanswered Ask cards on same-actor retry after D1 already confirmed or cancelled while rejecting cross-action mismatches", async () => {
    const dest = await makeFolderApi(owner.cookie, {
      name: `RecoverDest-${tag}`,
    });
    const c = await connectClient(ownerPat);

    // 1. Confirmed binding in D1 whose Ask card is still unanswered.
    const page1 = await makePageApi(owner.cookie, {
      title: `RecoverConfirm-${tag}`,
    });
    const prev1 = await tool(c, "move_artifact_folder", {
      id: page1.id,
      folderId: dest.id,
    });
    expect(prev1.isError, textOf(prev1)).toBeFalsy();
    const res1 = prev1.structuredContent as MovePreviewResult;
    if (!res1.card) throw new Error("Missing card 1");
    const card1 = await readAskCardBrowser(owner.cookie, res1.card);
    const row1 = await env.DB.prepare(
      "select id from folder_move_asks where comment_id = ?",
    )
      .bind(res1.card.commentId)
      .first<{ id: string }>();
    if (!row1) throw new Error("Missing binding row 1");
    expect(await markFolderMoveConfirmStatus(env, row1.id, "confirmed")).toBe(
      true,
    );

    // Cross-action Cancel on an already-confirmed unanswered card MUST fail 409.
    const wrongCancel = await answerCard(
      card1.answerPath,
      card1.cancelOptionId,
      owner.cookie,
    );
    expect(wrongCancel.status).toBe(409);
    expect((await errOf(wrongCancel)).code).toBe("conflict");
    expect(
      (await readAskCardBrowser(owner.cookie, res1.card)).comment.ask?.answer,
    ).toBeUndefined();

    // Non-interactive PAT retry MUST still fail 403 human_session_required.
    const patRetry = await answerCard(
      card1.answerPath,
      card1.confirmOptionId,
      ownerPat,
    );
    expect(patRetry.status).toBe(403);
    expect((await errOf(patRetry)).code).toBe("human_session_required");
    expect(
      (await readAskCardBrowser(owner.cookie, res1.card)).comment.ask?.answer,
    ).toBeUndefined();

    // Same-actor interactive Confirm retry finishes recording the answer cleanly.
    const recoverConfirm = await answerCard(
      card1.answerPath,
      card1.confirmOptionId,
      owner.cookie,
    );
    expect(recoverConfirm.status, await recoverConfirm.clone().text()).toBe(
      200,
    );
    const recoverConfirmJson = (await recoverConfirm.json()) as {
      ask?: { answer?: { optionId: string } };
      move?: { kind?: string; alreadyCompleted?: boolean };
    };
    expect(recoverConfirmJson.ask?.answer?.optionId).toBe(
      card1.confirmOptionId,
    );
    expect(recoverConfirmJson.move).toEqual({
      kind: "artifact",
      alreadyCompleted: true,
    });
    expect(
      (await readAskCardBrowser(owner.cookie, res1.card)).comment.ask?.answer
        ?.optionId,
    ).toBe(card1.confirmOptionId);

    // A repeated Confirm replays the recovered receipt.
    const secondConfirm = await answerCard(
      card1.answerPath,
      card1.confirmOptionId,
      owner.cookie,
    );
    expect(secondConfirm.status).toBe(200);

    // 2. Cancelled binding in D1 whose Ask card is still unanswered.
    const page2 = await makePageApi(owner.cookie, {
      title: `RecoverCancel-${tag}`,
    });
    const prev2 = await tool(c, "move_artifact_folder", {
      id: page2.id,
      folderId: dest.id,
    });
    expect(prev2.isError, textOf(prev2)).toBeFalsy();
    const res2 = prev2.structuredContent as MovePreviewResult;
    if (!res2.card) throw new Error("Missing card 2");
    const card2 = await readAskCardBrowser(owner.cookie, res2.card);
    const row2 = await env.DB.prepare(
      "select id, confirm_token as confirmToken from folder_move_asks where comment_id = ?",
    )
      .bind(res2.card.commentId)
      .first<{ id: string; confirmToken: string }>();
    if (!row2) throw new Error("Missing binding row 2");
    expect(await cancelFolderMoveConfirm(env, row2.id, row2.confirmToken)).toBe(
      true,
    );

    // Cross-action Confirm on an already-cancelled unanswered card MUST fail 409.
    const wrongConfirm = await answerCard(
      card2.answerPath,
      card2.confirmOptionId,
      owner.cookie,
    );
    expect(wrongConfirm.status).toBe(409);
    expect((await errOf(wrongConfirm)).code).toBe("conflict");
    expect(
      (await readAskCardBrowser(owner.cookie, res2.card)).comment.ask?.answer,
    ).toBeUndefined();

    // Same-actor interactive Cancel retry finishes recording the Cancel answer.
    const recoverCancel = await answerCard(
      card2.answerPath,
      card2.cancelOptionId,
      owner.cookie,
    );
    expect(recoverCancel.status, await recoverCancel.clone().text()).toBe(200);
    const recoverCancelJson = (await recoverCancel.json()) as {
      ask?: { answer?: { optionId: string } };
      move?: { cancelled?: boolean };
    };
    expect(recoverCancelJson.ask?.answer?.optionId).toBe(card2.cancelOptionId);
    expect(recoverCancelJson.move).toEqual({ cancelled: true });
    expect(
      (await readAskCardBrowser(owner.cookie, res2.card)).comment.ask?.answer
        ?.optionId,
    ).toBe(card2.cancelOptionId);

    // A repeated Cancel replays the recovered receipt.
    const secondCancel = await answerCard(
      card2.answerPath,
      card2.cancelOptionId,
      owner.cookie,
    );
    expect(secondCancel.status).toBe(200);
  });

  it("binds top-level shared space name into ConfirmOp and rejects confirmation if the shared space is renamed", async () => {
    const renameSpaceId = newId();
    const initialSpaceName = `SpaceAlpha-${tag}`;
    const renamedSpaceName = `SpaceBeta-${tag}`;
    const renamedSpaceName2 = `SpaceGamma-${tag}`;
    const now = Date.now();
    await getDb(env).insert(spaces).values({
      id: renameSpaceId,
      name: initialSpaceName,
      kind: "shared",
      createdAt: now,
    });
    await getDb(env).insert(spaceMembers).values({
      spaceId: renameSpaceId,
      userId: owner.userId,
      role: "manager",
      source: "manual",
      createdAt: now,
    });

    const dest = await makeFolderApi(owner.cookie, {
      name: `SpDest-${tag}`,
      spaceId: renameSpaceId,
    });
    const topPage = await makePageApi(owner.cookie, {
      title: `SpTopPage-${tag}`,
      spaceId: renameSpaceId,
    });
    const askHost = await makePageApi(owner.cookie, {
      title: `SpAskHost-${tag}`,
      spaceId: renameSpaceId,
    });
    const c = await connectClient(ownerPat);

    // 1. Artifact move from shared space top-level (sourceId === null) -> folder.
    const artPrev = await tool(c, "move_artifact_folder", {
      id: topPage.id,
      folderId: dest.id,
    });
    expect(artPrev.isError, textOf(artPrev)).toBeFalsy();
    const artRes = artPrev.structuredContent as MovePreviewResult;
    expect(artRes.item.from).toBe(`${initialSpaceName} (top level)`);
    if (!artRes.card) throw new Error("Missing artifact card");
    const artCard = await readAskCardBrowser(owner.cookie, artRes.card);
    expect(artCard.comment.body).toContain(`${initialSpaceName} (top level)`);

    // Rename the shared space before confirmation -> MUST fail 409 preview_stale.
    await env.DB.prepare("update spaces set name = ? where id = ?")
      .bind(renamedSpaceName, renameSpaceId)
      .run();

    const staleArtConfirm = await answerCard(
      artCard.answerPath,
      artCard.confirmOptionId,
      owner.cookie,
    );
    expect(staleArtConfirm.status).toBe(409);
    expect((await errOf(staleArtConfirm)).code).toBe("preview_stale");
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(topPage.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBeNull();
    expect(
      (await readAskCardBrowser(owner.cookie, artRes.card)).comment.ask?.answer,
    ).toBeUndefined();

    // 2. Folder move from folder -> shared space top-level (destId === null).
    const subFolder = await makeFolderApi(owner.cookie, {
      name: `SpSub-${tag}`,
      parentId: dest.id,
      spaceId: renameSpaceId,
    });
    const fldPrev = await tool(c, "move_folder", {
      id: subFolder.id,
      parentId: null,
      askArtifactId: askHost.id,
    });
    expect(fldPrev.isError, textOf(fldPrev)).toBeFalsy();
    const fldRes = fldPrev.structuredContent as MovePreviewResult;
    expect(fldRes.item.to).toBe(`${renamedSpaceName} (top level)`);
    if (!fldRes.card) throw new Error("Missing folder card");
    const fldCard = await readAskCardBrowser(owner.cookie, fldRes.card);
    expect(fldCard.comment.body).toContain(`${renamedSpaceName} (top level)`);

    // Rename the shared space again before confirmation -> MUST fail 409 preview_stale.
    await env.DB.prepare("update spaces set name = ? where id = ?")
      .bind(renamedSpaceName2, renameSpaceId)
      .run();

    const staleFldConfirm = await answerCard(
      fldCard.answerPath,
      fldCard.confirmOptionId,
      owner.cookie,
    );
    expect(staleFldConfirm.status).toBe(409);
    expect((await errOf(staleFldConfirm)).code).toBe("preview_stale");
    expect(
      (
        await env.DB.prepare("select parent_id from folders where id = ?")
          .bind(subFolder.id)
          .first<{ parent_id: string | null }>()
      )?.parent_id,
    ).toBe(dest.id);
    expect(
      (await readAskCardBrowser(owner.cookie, fldRes.card)).comment.ask?.answer,
    ).toBeUndefined();
  });

  it("rejects non-interactive PAT ownWords (403) and interactive ownWords/addToAnswer/other options (400) on folder-move confirm cards", async () => {
    const dest = await makeFolderApi(owner.cookie, {
      name: `OwnWordsDest-${tag}`,
    });
    const page = await makePageApi(owner.cookie, {
      title: `OwnWordsPage-${tag}`,
    });
    const c = await connectClient(ownerPat);

    const prev = await tool(c, "move_artifact_folder", {
      id: page.id,
      folderId: dest.id,
    });
    expect(prev.isError, textOf(prev)).toBeFalsy();
    const res = prev.structuredContent as MovePreviewResult;
    if (!res.card) throw new Error("Missing card");
    const card = await readAskCardBrowser(owner.cookie, res.card);

    // 1. While pending: non-interactive PAT sending ownWords, ownWords+addToAnswer,
    //    or an arbitrary optionId MUST be rejected with 403 human_session_required.
    const patOwnWords = await api(
      app,
      card.answerPath,
      ownerPat,
      { method: "POST", body: { ownWords: { text: "Approved via PAT" } } },
      ON,
    );
    expect(patOwnWords.status).toBe(403);
    expect((await errOf(patOwnWords)).code).toBe("human_session_required");

    const patAddToAnswer = await api(
      app,
      card.answerPath,
      ownerPat,
      {
        method: "POST",
        body: {
          ownWords: { text: "Append via PAT" },
          addToAnswer: new Date().toISOString(),
        },
      },
      ON,
    );
    expect(patAddToAnswer.status).toBe(403);
    expect((await errOf(patAddToAnswer)).code).toBe("human_session_required");

    const patOtherOpt = await answerCard(
      card.answerPath,
      "other_option",
      ownerPat,
    );
    expect(patOtherOpt.status).toBe(403);
    expect((await errOf(patOtherOpt)).code).toBe("human_session_required");

    // 2. While pending: interactive requester sending ownWords, ownWords+addToAnswer,
    //    or any option other than Confirm/Cancel MUST be rejected with 400 bad_request.
    const humanOwnWords = await api(
      app,
      card.answerPath,
      owner.cookie,
      { method: "POST", body: { ownWords: { text: "Looks good to me" } } },
      ON,
    );
    expect(humanOwnWords.status).toBe(400);
    expect((await errOf(humanOwnWords)).code).toBe("bad_request");

    const humanAddToAnswer = await api(
      app,
      card.answerPath,
      owner.cookie,
      {
        method: "POST",
        body: {
          ownWords: { text: "Extra note" },
          addToAnswer: new Date().toISOString(),
        },
      },
      ON,
    );
    expect(humanAddToAnswer.status).toBe(400);
    expect((await errOf(humanAddToAnswer)).code).toBe("bad_request");

    const humanOtherOpt = await answerCard(
      card.answerPath,
      "other_option",
      owner.cookie,
    );
    expect(humanOtherOpt.status).toBe(400);
    expect((await errOf(humanOtherOpt)).code).toBe("bad_request");

    // Card remains unanswered, page did not move, binding is still pending.
    expect(
      (await readAskCardBrowser(owner.cookie, res.card)).comment.ask?.answer,
    ).toBeUndefined();
    expect(
      (
        await env.DB.prepare("select folder_id from artifacts where id = ?")
          .bind(page.id)
          .first<{ folder_id: string | null }>()
      )?.folder_id,
    ).toBeNull();
    expect(
      (
        await env.DB.prepare(
          "select status from folder_move_asks where comment_id = ?",
        )
          .bind(res.card.commentId)
          .first<{ status: string }>()
      )?.status,
    ).toBe("pending");

    // 3. After D1 already confirmed while card is still unanswered (e.g. lease expired):
    //    both non-interactive PAT ownWords (403) and interactive ownWords (400) are still
    //    rejected, leaving the card clean for same-actor Confirm recovery.
    const bindingRow = await env.DB.prepare(
      "select id from folder_move_asks where comment_id = ?",
    )
      .bind(res.card.commentId)
      .first<{ id: string }>();
    if (!bindingRow) throw new Error("Missing binding row");
    expect(
      await markFolderMoveConfirmStatus(env, bindingRow.id, "confirmed"),
    ).toBe(true);

    const patPostCommitOwnWords = await api(
      app,
      card.answerPath,
      ownerPat,
      { method: "POST", body: { ownWords: { text: "Hijack after lease" } } },
      ON,
    );
    expect(patPostCommitOwnWords.status).toBe(403);
    expect((await errOf(patPostCommitOwnWords)).code).toBe(
      "human_session_required",
    );

    const humanPostCommitOwnWords = await api(
      app,
      card.answerPath,
      owner.cookie,
      { method: "POST", body: { ownWords: { text: "Note after lease" } } },
      ON,
    );
    expect(humanPostCommitOwnWords.status).toBe(400);
    expect((await errOf(humanPostCommitOwnWords)).code).toBe("bad_request");

    expect(
      (await readAskCardBrowser(owner.cookie, res.card)).comment.ask?.answer,
    ).toBeUndefined();

    // Interactive requester's Confirm recovery still succeeds cleanly.
    const recovered = await answerCard(
      card.answerPath,
      card.confirmOptionId,
      owner.cookie,
    );
    expect(recovered.status, await recovered.clone().text()).toBe(200);
    expect(
      (await readAskCardBrowser(owner.cookie, res.card)).comment.ask?.answer
        ?.optionId,
    ).toBe(card.confirmOptionId);
  });
});

describe("MCP move_artifacts_folder (#4771)", () => {
  const bulk = {
    ...ON,
    FLAG_OVERRIDES: "folders.enabled=true,folders.bulk_mcp_move=true",
  } as Env;
  const name = "move_artifacts_folder";
  async function request(
    ids: string[],
    folderId: string | null,
    askArtifactId?: string,
    bindings = bulk,
  ) {
    const client = await connectClient(ownerPat, bindings);
    const response = await tool(client, name, { ids, folderId, askArtifactId });
    expect(response.isError, textOf(response)).toBeFalsy();
    const { card } = response.structuredContent as Pick<
      MovePreviewResult,
      "card"
    >;
    if (!card) throw new Error("Missing bulk move card");
    const bound = await readAskCardBrowser(owner.cookie, card);
    return {
      client,
      response,
      card,
      ...bound,
      confirm: () =>
        answerCard(
          bound.answerPath,
          bound.confirmOptionId,
          owner.cookie,
          bindings,
        ),
    };
  }
  async function inFolder(ids: string[], folderId: string | null) {
    return env.DB.prepare(
      "select count(*) as n from artifacts where id in (select value from json_each(?)) and folder_id is ?",
    )
      .bind(JSON.stringify(ids), folderId)
      .first<number>("n");
  }

  it.each([418, 500])(
    "moves %i pages once in one browser decision with at most 80 binds per statement",
    async (size) => {
      const dest = await makeFolderApi(owner.cookie, {
        name: `Bulk ${size} ${tag}`,
      });
      if (size === 500)
        await shareFolderConfirmed(
          owner.cookie,
          dest.id,
          alice.email,
          "viewer",
        );
      const host = await makePageApi(owner.cookie, { title: `Host ${size}` });
      const ids = Array.from({ length: size }, () => newId());
      await env.DB.prepare(`insert into artifacts(id,owner_id,space_id,title,format,visibility,created_at,updated_at)
      select value,?1,?1,'Item ' || key,'html','private',1,1 from json_each(?2)`)
        .bind(owner.userId, JSON.stringify(ids))
        .run();
      const binds: number[] = [];
      const DB = new Proxy(env.DB, {
        get(db, key) {
          if (key === "prepare")
            return (sql: string) =>
              new Proxy(db.prepare(sql), {
                get(stmt, k) {
                  if (k === "bind")
                    return (...args: unknown[]) => {
                      binds.push(args.length);
                      return stmt.bind(...args);
                    };
                  const v = Reflect.get(stmt, k);
                  return typeof v === "function" ? v.bind(stmt) : v;
                },
              });
          const v = Reflect.get(db, key);
          return typeof v === "function" ? v.bind(db) : v;
        },
      });
      const result = await request(ids, dest.id, host.id, {
        ...bulk,
        DB,
      } as Env);
      expect(result.comment.body).toContain(
        `Move ${size} pages to ${dest.name}`,
      );
      expect(result.comment.body).toContain(
        `Item 0\n- Item 1\n- Item 2\n- Item 3\n+ ${size - 4} more`,
      );
      if (size === 500) {
        expect(result.comment.body).toContain(
          "1 person will gain viewer access on 500 pages",
        );
        expect(result.confirmAction).toBe("share");
      } else {
        expect(result.comment.body).toContain("No access changes");
        expect(result.confirmAction).toBeUndefined();
      }
      const list = await api(app, R.comments(host.id), owner.cookie, {}, bulk);
      expect(((await list.json()) as CommentList).threads).toHaveLength(1);
      expect(await inFolder(ids, null)).toBe(size);
      expect(
        (
          await answerCard(
            result.answerPath,
            result.confirmOptionId,
            ownerPat,
            bulk,
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await answerCard(
            result.answerPath,
            result.confirmOptionId,
            owner.cookie,
            ON,
          )
        ).status,
      ).toBe(404);
      expect(await inFolder(ids, null)).toBe(size);
      const res = await result.confirm();
      expect(res.status, await res.clone().text()).toBe(200);
      const receipt = { move: { movedCount: size, skippedCount: 0 } };
      expect(await res.json()).toMatchObject(receipt);
      expect(await inFolder(ids, dest.id)).toBe(size);
      expect(await (await result.confirm()).json()).toMatchObject(receipt);
      const effects = await env.DB.prepare(
        "select status,result_json from ask_effects where ask_artifact_id=? and kind='bulk_folder_move'",
      )
        .bind(host.id)
        .all<{ status: string; result_json: string }>();
      expect(effects.results).toHaveLength(1);
      expect(effects.results[0]?.status).toBe("committed");
      expect(
        JSON.parse(effects.results[0]?.result_json ?? "null").result,
      ).toEqual(receipt);
      expect(
        await env.DB.prepare(
          "select count(*) as n from audit_events where action='artifact.move' and target_id in (select value from json_each(?))",
        )
          .bind(JSON.stringify(ids))
          .first("n"),
      ).toBe(size);
      expect(Math.max(...binds)).toBeGreaterThanOrEqual(50);
      expect(Math.max(...binds)).toBeLessThanOrEqual(80);
    },
  );
  it("fails closed with either flag off and requires a bounded nonempty list and a comment-enabled host", async () => {
    const page = await makePageApi(owner.cookie, {
      title: "No comments",
      comments: false,
    });
    for (const flags of [
      "folders.enabled=false,folders.bulk_mcp_move=true",
      "folders.enabled=true",
    ]) {
      const disabled = await connectClient(ownerPat, {
        ...bulk,
        FLAG_OVERRIDES: flags,
      } as Env);
      const result = await tool(disabled, name, {
        ids: [page.id],
        folderId: null,
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("not enabled");
    }
    const c = await connectClient(ownerPat, bulk);
    for (const ids of [[], Array.from({ length: 501 }, () => newId())])
      expect((await tool(c, name, { ids, folderId: null })).isError).toBe(true);
    const off = await tool(c, name, { ids: [page.id], folderId: null });
    expect(textOf(off)).toContain("comments_off");
    const host = await makePageApi(owner.cookie, { title: "Separate host" });
    expect((await request([page.id], null, host.id)).card.artifactId).toBe(
      host.id,
    );
  });

  it("deduplicates in order, previews distinct gains and losses privately, and rejects stale grants", async () => {
    const source = await makeFolderApi(owner.cookie, { name: `Old ${tag}` });
    const dest = await makeFolderApi(owner.cookie, { name: `Secret ${tag}` });
    await shareFolderConfirmed(owner.cookie, source.id, alice.email, "editor");
    await shareFolderConfirmed(owner.cookie, dest.id, bob.email, "viewer");
    const first = await makePageApi(owner.cookie, {
      title: "First",
      comments: false,
    });
    const second = await makePageApi(owner.cookie, {
      title: "Second",
      folderId: source.id,
    });
    const third = await makePageApi(owner.cookie, {
      title: "Third",
      folderId: source.id,
    });
    const result = await request(
      [first.id, second.id, first.id, third.id],
      dest.id,
    );
    expect(result.card.artifactId).toBe(second.id);
    expect(result.confirmAction).toBe("share");
    expect(result.comment.body).toContain("Move 3 pages");
    expect(result.comment.body).toContain("- First\n- Second\n- Third");
    expect(result.comment.body).toContain(
      "1 person will gain viewer access on 3 pages",
    );
    expect(result.comment.body).toContain(
      "1 person will lose access on 2 pages",
    );
    const other = await readAskCardBrowser(alice.cookie, result.card);
    const mcp = await readAskCard(result.client, result.card);
    for (const data of [other.comment, mcp.comment, result.response]) {
      const json = JSON.stringify(data);
      for (const secret of [
        dest.name,
        "First",
        "gain viewer access",
        "confirmToken",
      ])
        expect(json).not.toContain(secret);
    }
    expect(
      (
        await answerCard(
          result.answerPath,
          result.confirmOptionId,
          alice.cookie,
          bulk,
        )
      ).status,
    ).toBe(403);
    await shareFolderConfirmed(owner.cookie, dest.id, editor.email, "editor");
    const stale = await result.confirm();
    expect((await errOf(stale)).code).toBe("preview_stale");
    expect(await inFolder([first.id, second.id, third.id], dest.id)).toBe(0);
    expect(
      (await readAskCard(result.client, result.card)).comment.ask?.answer,
    ).toBeUndefined();
  });

  it("skips deleted, trashed and already filed pages and confirms a move to the top level", async () => {
    const folder = await makeFolderApi(owner.cookie, {
      name: `Remove inherited access ${tag}`,
    });
    await shareFolderConfirmed(owner.cookie, folder.id, alice.email, "viewer");
    const pages = [];
    for (const title of ["Keep", "Delete", "Trash", "Already"])
      pages.push(
        await makePageApi(owner.cookie, { title, folderId: folder.id }),
      );
    const ids = pages.map((p) => p.id);
    const result = await request(ids, null);
    expect(result.comment.body).toContain("top level");
    expect(result.comment.body).toContain("lose access on 4 pages");
    await env.DB.batch([
      env.DB.prepare("delete from artifacts where id=?").bind(ids[1]),
      env.DB.prepare("update artifacts set deleted_at=1 where id=?").bind(
        ids[2],
      ),
      env.DB.prepare("update artifacts set folder_id=null where id=?").bind(
        ids[3],
      ),
    ]);
    const response = await result.confirm();
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      move: { movedCount: 1, skippedCount: 3 },
    });
    expect(await inFolder(ids, null)).toBe(2);
    expect(await inFolder(ids, folder.id)).toBe(1);
  });

  it("can still cancel a bulk move after HMAC key rotation", async () => {
    const dest = await makeFolderApi(owner.cookie, { name: `Rotate ${tag}` });
    const page = await makePageApi(owner.cookie, { title: "Rotate" });
    const { card, cancelOptionId, confirm } = await request([page.id], dest.id);
    const decision = await prepareAskEffect(
      { ...bulk, SESSION_SECRET: newId() + newId() },
      page.id,
      card.threadId,
      card.commentId,
      cancelOptionId,
      await getUser(env, owner.userId),
      true,
    );
    if (!decision) throw new Error("Missing bulk move decision");
    await decision.beforeCommit.run();
    expect(await decision.result()).toEqual({ move: { cancelled: true } });
    expect((await confirm()).ok).toBe(false);
    expect(await inFolder([page.id], null)).toBe(1);
  });

  it.each(["cancel", "withdraw"])(
    "%s leaves every page in place and blocks later confirmation",
    async (action) => {
      const dest = await makeFolderApi(owner.cookie, {
        name: `${action} ${tag}`,
      });
      const a = await makePageApi(owner.cookie, { title: "A" });
      const b = await makePageApi(owner.cookie, { title: "B" });
      const ids = [a.id, b.id];
      const result = await request(ids, dest.id);
      if (action === "cancel") {
        const response = await answerCard(
          result.answerPath,
          result.cancelOptionId,
          owner.cookie,
          bulk,
        );
        expect(response.status, await response.clone().text()).toBe(200);
      } else {
        const { artifactId: id, threadId, commentId } = result.card;
        const response = await tool(result.client, "withdraw_ask", {
          id,
          threadId,
          commentId,
        });
        expect(response.isError, textOf(response)).toBeFalsy();
      }
      expect((await result.confirm()).ok).toBe(false);
      expect(await inFolder(ids, null)).toBe(2);
    },
  );

  it("rejects foreign, cross-space, sealed and trashed targets before posting", async () => {
    const c = await connectClient(ownerPat, bulk);
    const page = await makePageApi(owner.cookie, { title: "Personal" });
    const foreign = await makePageApi(alice.cookie, { title: "Foreign" });
    const shared = await makePageApi(owner.cookie, {
      title: "Team",
      spaceId: sharedSpaceId,
    });
    const sealed = await createSealedFolder(
      bulk,
      owner.userId,
      null,
      `Memory-${tag}`,
    );
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("Missing owner");
    const memory = await createSealedPage(bulk, member, sealed.id, {
      title: "Rule",
      format: "markdown",
      content: "# Private",
    } as never);
    const folder = await makeFolderApi(owner.cookie, { name: `Trash ${tag}` });
    const pending = await request([page.id], folder.id);
    await env.DB.prepare("update folders set deleted_at=1 where id=?")
      .bind(folder.id)
      .run();
    expect((await pending.confirm()).ok).toBe(false);
    for (const [input, code] of [
      [{ ids: [page.id, foreign.id], folderId: null }, "not_found"],
      [{ ids: [page.id, shared.id], folderId: null }, "bad_request"],
      [
        { ids: [page.id], folderId: null, askArtifactId: shared.id },
        "bad_request",
      ],
      [{ ids: [page.id, memory.id], folderId: null }, "memory_folder"],
      [{ ids: [page.id], folderId: sealed.id }, "memory_folder"],
      [
        { ids: [page.id], folderId: null, askArtifactId: memory.id },
        "memory_folder",
      ],
      [{ ids: [page.id], folderId: folder.id }, "parent_in_trash"],
    ] as const) {
      const result = await tool(c, name, input);
      expect(result.isError, textOf(result)).toBe(true);
      expect(textOf(result)).toContain(code);
    }
    const asEditor = await connectClient(editorPat, bulk);
    expect(
      textOf(await tool(asEditor, name, { ids: [shared.id], folderId: null })),
    ).toContain("move_needs_share_right");
    expect(await inFolder([page.id], null)).toBe(1);
  });
  it("rechecks Manager authority even if the actor can still edit the host", async () => {
    const page = await makePageApi(owner.cookie, {
      title: "Shared",
      spaceId: sharedSpaceId,
    });
    const dest = await makeFolderApi(owner.cookie, {
      name: `Shared destination ${tag}`,
      spaceId: sharedSpaceId,
    });
    const result = await request([page.id], dest.id);
    const setRole = (role: string) =>
      env.DB.prepare(
        "update space_members set role=? where space_id=? and user_id=?",
      )
        .bind(role, sharedSpaceId, owner.userId)
        .run();
    await setRole("editor");
    try {
      const response = await result.confirm();
      expect((await errOf(response)).code).toBe("move_needs_share_right");
      expect(await inFolder([page.id], null)).toBe(1);
    } finally {
      await setRole("manager");
    }
  });

  it("rolls back earlier chunks and the receipt when the final page changes after preflight", async () => {
    const dest = await makeFolderApi(owner.cookie, { name: `Race ${tag}` });
    const host = await makePageApi(owner.cookie, { title: "Race host" });
    const ids = Array.from({ length: 51 }, () => newId());
    await env.DB.prepare(`insert into artifacts(id,owner_id,space_id,title,format,visibility,created_at,updated_at)
      select value,?1,?1,'Item ' || key,'html','private',1,1 from json_each(?2)`)
      .bind(owner.userId, JSON.stringify(ids))
      .run();
    const result = await request(ids, dest.id, host.id);
    let committing = false;
    const DB = new Proxy(env.DB, {
      get(db, key) {
        if (key === "prepare")
          return (sql: string) => {
            if (sql.includes("update artifacts set folder_id"))
              committing = true;
            return db.prepare(sql);
          };
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            if (committing) {
              committing = false;
              await db
                .prepare(
                  "update artifacts set current_version=current_version+1 where id=?",
                )
                .bind(ids.at(-1))
                .run();
            }
            return db.batch(statements);
          };
        const v = Reflect.get(db, key);
        return typeof v === "function" ? v.bind(db) : v;
      },
    });
    const response = await answerCard(
      result.answerPath,
      result.confirmOptionId,
      owner.cookie,
      { ...bulk, DB } as Env,
    );
    expect((await errOf(response)).code).toBe("preview_stale");
    expect(await inFolder(ids, null)).toBe(51);
    expect(
      await env.DB.prepare(
        "select status,result_json from ask_effects where ask_artifact_id=?",
      )
        .bind(host.id)
        .first(),
    ).toEqual({ status: "pending", result_json: null });
  });
});
describe("Assistant folder previews (#5429)", () => {
  const flags =
    "folders.enabled=true,folders.bulk_mcp_move=true,agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true";
  async function context(
    id: string,
    overrides = flags,
  ): Promise<HostedAiToolContext> {
    const installation = { ...ON, FLAG_OVERRIDES: overrides };
    const auth = await mintHostedAiJobCaller(installation, owner.userId);
    if (!auth) throw Error("missing user");
    return {
      env: installation,
      user: auth.user,
      caller: auth.caller,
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
  }
  async function review(ctx: HostedAiToolContext) {
    const row = await env.DB.prepare(
      "select payload_json from ask_effects where kind in ('folder_move','bulk_folder_move') and ask_artifact_id=? and status='pending'",
    )
      .bind(ctx.artifactId)
      .first<string>("payload_json");
    if (!row) throw Error("missing binding");
    const { askArtifactId, threadId, commentId, assistantEpoch } =
      JSON.parse(row);
    expect(assistantEpoch).toBeTypeOf("number");
    return readAskCardBrowser(owner.cookie, {
      artifactId: askArtifactId,
      threadId,
      commentId,
      url: "",
    });
  }
  it.each(["move_artifact_folder", "move_artifacts_folder", "move_folder"])(
    "keeps %s pending until the exact owner's browser decision",
    async (name) => {
      const host = await makePageApi(owner.cookie, {
        title: "Approval " + newId(),
      });
      const ctx = await context(host.id);
      const dest = await makeFolderApi(owner.cookie, {
        name: "Destination " + newId(),
      });
      const folder = name === "move_folder";
      const item = folder
        ? await makeFolderApi(owner.cookie, { name: "Source " + newId() })
        : await makePageApi(owner.cookie, { title: "Moving " + newId() });
      const bulk = name === "move_artifacts_folder";
      const input = folder
        ? { id: item.id, parentId: dest.id }
        : bulk
          ? { ids: [item.id], folderId: dest.id }
          : { id: item.id, folderId: dest.id };
      const parent = () =>
        env.DB.prepare(
          folder
            ? "select parent_id from folders where id=?"
            : "select folder_id from artifacts where id=?",
        )
          .bind(item.id)
          .first<string>(folder ? "parent_id" : "folder_id");
      expect(await previewMove(ctx, name, input)).toEqual({
        ok: true,
        output: { requested: true, moved: false },
      });
      expect((await previewMove(ctx, name, input)).ok).toBe(false);
      expect(ctx.effects.workspaceWrites).toBe(1);
      expect(await parent()).toBeNull();
      const card = await review(ctx);
      expect(card.comment.body).toContain(dest.name);
      const decide = (credential: string, bindings = ctx.env) =>
        answerCard(card.answerPath, card.confirmOptionId, credential, bindings);
      expect((await decide(ownerPat)).ok).toBe(false);
      expect(
        (
          await decide(owner.cookie, {
            ...ctx.env,
            FLAG_OVERRIDES: flags.replace(
              "ai.tool_search=true",
              "ai.tool_search=false",
            ),
          })
        ).ok,
      ).toBe(false);
      expect(await parent()).toBeNull();
      const response = await decide(owner.cookie);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await parent()).toBe(dest.id);
    },
  );
  it("never executes a direct Memory move from a hosted preview", async () => {
    const session = await login(`memmove-${newId()}@example.com`, "owner");
    const who = await getUser(env, session.userId);
    if (!who) throw Error("missing user");
    const root = await createSealedFolder(ON, who.id, null, "Memory");
    const project = await createSealedFolder(ON, who.id, root.id, "Project");
    const memory = await createSealedPage(ON, who, root.id, {
      title: "Note",
      format: "markdown",
      content: "# Private",
    } as never);
    const auth = await mintHostedAiJobCaller(ON, who.id);
    if (!auth) throw Error("missing caller");
    await expect(
      requestArtifactFolderMove(
        ON,
        who,
        { id: memory.id, folderId: project.id },
        hostedAiAgentAttr(),
        auth.caller,
      ),
    ).rejects.toMatchObject({ code: "sealed_folder" });
    expect(
      await env.DB.prepare("select folder_id from artifacts where id=?")
        .bind(memory.id)
        .first("folder_id"),
    ).toBe(root.id);
  });
  it("refuses a different host, disabled paths, long lists and shared hosts", async () => {
    const host = await makePageApi(owner.cookie, {
      title: "Approval " + newId(),
    });
    const dest = await makeFolderApi(owner.cookie, { name: "Dest " + newId() });
    const input = { id: host.id, folderId: dest.id };
    for (const key of [
      "folders.enabled",
      "agents.hosted_ai",
      "ai.guarded_authoring",
      "ai.tool_search",
    ]) {
      const ctx = await context(
        host.id,
        flags.replace(`${key}=true`, `${key}=false`),
      );
      expect((await previewMove(ctx, "move_artifact_folder", input)).ok).toBe(
        false,
      );
    }
    const ctx = await context(host.id);
    expect(
      (
        await previewMove(ctx, "move_artifact_folder", {
          ...input,
          askArtifactId: newId(),
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await previewMove(ctx, "move_artifacts_folder", {
          ids: Array.from({ length: 5 }, () => newId()),
          folderId: dest.id,
        })
      ).ok,
    ).toBe(false);
    await env.DB.prepare("update artifacts set visibility='public' where id=?")
      .bind(host.id)
      .run();
    expect((await previewMove(ctx, "move_artifact_folder", input)).ok).toBe(
      false,
    );
    expect(ctx.effects.workspaceWrites).toBeUndefined();
    expect(
      await env.DB.prepare("select id from ask_effects where ask_artifact_id=?")
        .bind(host.id)
        .first(),
    ).toBeNull();
  });
});
