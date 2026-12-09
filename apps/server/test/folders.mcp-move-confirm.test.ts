// #1499: MCP move_artifact_folder and move_folder with access-change preview
// and interactive Ask-card human confirmation.
import { env } from "cloudflare:workers";
import {
  type AccessChangePreview,
  COMMENT_BODY_MAX,
  type CommentList,
  type Folder,
  newId,
  R,
} from "@oa/shared";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { getDb } from "../src/db/client.js";
import { spaceMembers, spaces } from "../src/db/schema.js";
import type { Env } from "../src/env.js";
import {
  formatMovePreviewBody,
  type MovePreviewResult,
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

    const card = await readAskCard(c, res.card);
    expect(card.comment.body).toContain("No new people will gain access.");
    expect(card.confirmAction).toBeUndefined();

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

    // Re-confirming the already-completed card is refused cleanly (409).
    const replay = await answerCard(
      card2.answerPath,
      card2.confirmOptionId,
      owner.cookie,
    );
    expect(replay.status).toBe(409);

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

    const card = await readAskCard(c, res.card);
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
    const card2 = await readAskCard(c, res2.card);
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
    const outCard = await readAskCard(c, outRes.card);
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

    const card = await readAskCard(c, withCardRes.card);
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

    // Moving a normal page into a sealed folder -> sealed_folder
    const rIntoSealed = await tool(c, "move_artifact_folder", {
      id: normalPage.id,
      folderId: sealed.id,
    });
    expect(rIntoSealed.isError).toBe(true);
    expect(textOf(rIntoSealed)).toContain("sealed_folder");

    // Using a memory item as askArtifactId -> memory_folder
    const rMemHost = await tool(c, "move_artifact_folder", {
      id: normalPage.id,
      folderId: normalFolder.id,
      askArtifactId: memPage.id,
    });
    expect(rMemHost.isError).toBe(true);
    expect(textOf(rMemHost)).toContain("memory_folder");

    // Moving a sealed folder or into a sealed folder -> sealed_folder
    const rMoveSealed = await tool(c, "move_folder", {
      id: sealed.id,
      parentId: normalFolder.id,
    });
    expect(rMoveSealed.isError).toBe(true);
    expect(textOf(rMoveSealed)).toContain("sealed_folder");

    const rMoveIntoSealed = await tool(c, "move_folder", {
      id: normalFolder.id,
      parentId: sealed.id,
    });
    expect(rMoveIntoSealed.isError).toBe(true);
    expect(textOf(rMoveIntoSealed)).toContain("sealed_folder");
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
