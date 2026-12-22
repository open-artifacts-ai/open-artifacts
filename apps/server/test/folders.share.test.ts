// #1499 Slice 1 PR 4: Folder sharing (preview, confirm, inheritance, role
// changes, narrowing, unshare, revocation outbox, sealed rejection, authz).
import { env } from "cloudflare:workers";
import {
  type AccessChangePreview,
  InheritedSharesSchema,
  newId,
  R,
  type Share,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { withCred } from "../src/auth/cred.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import {
  deleteFolderShare,
  putFolderShare,
  widenBounds,
} from "../src/page-reads/index.js";
import {
  GUEST_LAPSE_REASON,
  requestDrainer,
} from "../src/runtime/revoke-outbox.js";
import { createSealedFolder } from "../src/services/folders.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";
import { APP, callWorker, MCP_URL, oauthToken } from "./mcp-helpers.js";

const app = createApp();
const ON = {
  ...(env as object),
  FLAG_OVERRIDES: "folders.enabled=true",
  FEATURES: "spaces",
} as Env;

const tag = newId().slice(0, 6).toLowerCase();
let ownerCookie: string;
let ownerId: string;
let ownerPat: string;
let memberCookie: string;
let memberId: string;
let memberEmail: string;
let otherCookie: string;
let otherEmail: string;
let spaceId: string;

async function makeFolderApi(
  cookie: string,
  body: { name: string; parentId?: string; spaceId?: string },
) {
  const r = await api(app, R.folders, cookie, { method: "POST", body }, ON);
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string; name: string; depth: number };
}

async function makePage(
  cookie: string,
  title: string,
  folderId?: string,
  spaceIdArg?: string,
) {
  const r = await api(
    app,
    R.artifacts,
    cookie,
    {
      method: "POST",
      body: {
        title,
        format: "markdown",
        content: `# ${title}`,
        ...(folderId ? { folderId } : {}),
        ...(spaceIdArg ? { spaceId: spaceIdArg } : {}),
      },
    },
    ON,
  );
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string };
}

async function shareFolderConfirmed(
  cookie: string,
  folderId: string,
  email: string,
  role: "viewer" | "commenter" | "editor",
): Promise<{ preview: AccessChangePreview; share: Share }> {
  const p = await api(
    app,
    R.folderShares(folderId),
    cookie,
    { method: "PUT", body: { email, role } },
    ON,
  );
  expect(p.status).toBe(200);
  const preview = (await p.json()) as AccessChangePreview;
  expect(preview.preview).toBe(true);
  expect(preview.confirmToken).toBeTruthy();

  const c = await api(
    app,
    R.folderShares(folderId),
    cookie,
    {
      method: "PUT",
      body: { email, role, confirmToken: preview.confirmToken },
    },
    ON,
  );
  expect(c.status).toBe(200);
  const share = (await c.json()) as Share;
  return { preview, share };
}

beforeAll(async () => {
  ({ cookie: ownerCookie, userId: ownerId } = await login(
    `fshare-owner-${tag}@x.com`,
    "owner",
  ));
  ownerPat = (await createPat(env, ownerId, "fshare-pat")).token;

  memberEmail = `fshare-member-${tag}@x.com`;
  ({ cookie: memberCookie, userId: memberId } = await login(
    memberEmail,
    "member",
  ));

  otherEmail = `fshare-other-${tag}@x.com`;
  ({ cookie: otherCookie } = await login(otherEmail, "member"));

  const sp = await api(
    app,
    R.spaces,
    ownerCookie,
    { method: "POST", body: { name: `fshare-space-${tag}` } },
    ON,
  );
  expect(sp.status).toBe(201);
  spaceId = ((await sp.json()) as { id: string }).id;
});

describe("folder sharing: preview, confirm, inheritance and revocation", () => {
  it("previews counts, commits with confirmToken, and grants access down subtree", async () => {
    const parent = await makeFolderApi(ownerCookie, { name: `root-${tag}` });
    const child = await makeFolderApi(ownerCookie, {
      name: `child-${tag}`,
      parentId: parent.id,
    });
    const page = await makePage(ownerCookie, `p-${tag}`, child.id);

    // Before share: member cannot open folder or page.
    expect(
      (await api(app, R.folder(parent.id), memberCookie, {}, ON)).status,
    ).toBe(404);
    expect(
      (await api(app, R.artifact(page.id), memberCookie, {}, ON)).status,
    ).toBe(404);

    // Preview & commit.
    const { preview, share } = await shareFolderConfirmed(
      ownerCookie,
      parent.id,
      memberEmail,
      "viewer",
    );
    expect(preview.gains).toEqual([
      { role: "viewer", people: 1, pages: 1, folders: 2 },
    ]);
    expect(preview.losses).toEqual({ people: 0, pages: 0, folders: 0 });
    expect(share.email).toBe(memberEmail);
    expect(share.role).toBe("viewer");

    // List direct shares on folder.
    const listRes = await api(
      app,
      R.folderShares(parent.id),
      ownerCookie,
      {},
      ON,
    );
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Share[];
    expect(list.map((s) => [s.email, s.role])).toEqual([
      [memberEmail, "viewer"],
    ]);

    // Member can now open both folders and the descendant page.
    expect(
      (await api(app, R.folder(parent.id), memberCookie, {}, ON)).status,
    ).toBe(200);
    expect(
      (await api(app, R.folder(child.id), memberCookie, {}, ON)).status,
    ).toBe(200);
    expect(
      (await api(app, R.artifact(page.id), memberCookie, {}, ON)).status,
    ).toBe(200);

    // Row-only grantee cannot share or list shares on My Artifacts folder.
    const rowShare = await api(
      app,
      R.folderShares(parent.id),
      memberCookie,
      {},
      ON,
    );
    expect(rowShare.status).toBe(403);
    expect((await errOf(rowShare)).code).toBe("folder_add_owner_only");

    // Outsider gets 404 (rule 11).
    expect(
      (await api(app, R.folderShares(parent.id), otherCookie, {}, ON)).status,
    ).toBe(404);
  });

  it("refuses widening commit over PAT (403 confirm_in_app), while preview and narrowing accept PAT", async () => {
    const f = await makeFolderApi(ownerCookie, { name: `pat-${tag}` });
    const patHeader = { authorization: `Bearer ${ownerPat}` };

    // Preview over PAT succeeds.
    const p = await app.fetch(
      new Request(`http://localhost${R.folderShares(f.id)}`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...patHeader },
        body: JSON.stringify({ email: memberEmail, role: "editor" }),
      }),
      ON,
    );
    expect(p.status).toBe(200);
    const preview = (await p.json()) as AccessChangePreview;
    expect(preview.confirmToken).toBeTruthy();

    // Commit over PAT is refused with 403 confirm_in_app even with a valid token.
    const cPat = await app.fetch(
      new Request(`http://localhost${R.folderShares(f.id)}`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...patHeader },
        body: JSON.stringify({
          email: memberEmail,
          role: "editor",
          confirmToken: preview.confirmToken,
        }),
      }),
      ON,
    );
    expect(cPat.status).toBe(403);
    expect((await errOf(cPat)).code).toBe("confirm_in_app");

    // Commit over browser session succeeds with the same token.
    const cCookie = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: memberEmail,
          role: "editor",
          confirmToken: preview.confirmToken,
        },
      },
      ON,
    );
    expect(cCookie.status).toBe(200);

    // Narrowing role change (editor -> viewer) over PAT succeeds without a token.
    const narrowPat = await app.fetch(
      new Request(`http://localhost${R.folderShares(f.id)}`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...patHeader },
        body: JSON.stringify({ email: memberEmail, role: "viewer" }),
      }),
      ON,
    );
    expect(narrowPat.status).toBe(200);
    expect(((await narrowPat.json()) as Share).role).toBe("viewer");

    // Unshare over PAT succeeds without a token.
    const delPat = await app.fetch(
      new Request(`http://localhost${R.folderShare(f.id, memberEmail)}`, {
        method: "DELETE",
        headers: patHeader,
      }),
      ON,
    );
    expect(delPat.status).toBe(204);
  });

  it("rejects stale previews (409 preview_stale) when a page is added or token is reused/mismatched", async () => {
    const f = await makeFolderApi(ownerCookie, { name: `stale-${tag}` });

    const p = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      { method: "PUT", body: { email: memberEmail, role: "viewer" } },
      ON,
    );
    const preview = (await p.json()) as AccessChangePreview;
    expect(preview.confirmToken).toBeTruthy();

    // Token refused for a different grantee.
    const wrongGrantee = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: otherEmail,
          role: "viewer",
          confirmToken: preview.confirmToken,
        },
      },
      ON,
    );
    expect(wrongGrantee.status).toBe(409);
    expect((await errOf(wrongGrantee)).code).toBe("preview_stale");

    // Token refused for a different role.
    const wrongRole = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: memberEmail,
          role: "editor",
          confirmToken: preview.confirmToken,
        },
      },
      ON,
    );
    expect(wrongRole.status).toBe(409);
    expect((await errOf(wrongRole)).code).toBe("preview_stale");

    // File a new private page into the folder between preview and commit -> stale!
    await makePage(ownerCookie, `added-after-preview-${tag}`, f.id);
    const staleCommit = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: memberEmail,
          role: "viewer",
          confirmToken: preview.confirmToken,
        },
      },
      ON,
    );
    expect(staleCommit.status).toBe(409);
    expect((await errOf(staleCommit)).code).toBe("preview_stale");

    // Fresh preview reflects the new page and commits cleanly.
    const { preview: fresh, share } = await shareFolderConfirmed(
      ownerCookie,
      f.id,
      memberEmail,
      "viewer",
    );
    expect(fresh.gains).toEqual([
      { role: "viewer", people: 1, pages: 1, folders: 1 },
    ]);
    expect(share.role).toBe("viewer");

    // Reusing the same token fails (single-use).
    const replay = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: memberEmail,
          role: "viewer",
          confirmToken: fresh.confirmToken,
        },
      },
      ON,
    );
    // Reusing the same token fails immediately (never bypassed as no-op).
    expect(replay.status).toBe(409);
    expect((await errOf(replay)).code).toBe("preview_stale");

    // Tokenless unchanged-role call stays a 200 no-op.
    const noop = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      { method: "PUT", body: { email: memberEmail, role: "viewer" } },
      ON,
    );
    expect(noop.status).toBe(200);

    await api(
      app,
      R.folderShare(f.id, memberEmail),
      ownerCookie,
      { method: "DELETE" },
      ON,
    );
    const replayAfterUnshare = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: memberEmail,
          role: "viewer",
          confirmToken: fresh.confirmToken,
        },
      },
      ON,
    );
    expect(replayAfterUnshare.status).toBe(409);
    expect((await errOf(replayAfterUnshare)).code).toBe("preview_stale");
  });

  it("enqueues revoke_outbox on every role replacement and unshare, and editor->commenter requires confirmToken", async () => {
    const f = await makeFolderApi(ownerCookie, { name: `outbox-${tag}` });
    await shareFolderConfirmed(ownerCookie, f.id, memberEmail, "editor");

    // Disable immediate drain so we can inspect revoke_outbox rows directly.
    const origRun = requestDrainer.run;
    requestDrainer.run = async () => ({
      closed: 0,
      failed: 0,
      remaining: true,
    });
    try {
      await env.DB.prepare("delete from revoke_outbox where target_id = ?")
        .bind(memberId)
        .run();

      // Editor -> Commenter is WIDENING (guest gains comment & live-data writes),
      // so without confirmToken it returns a preview!
      const p = await api(
        app,
        R.folderShares(f.id),
        ownerCookie,
        { method: "PUT", body: { email: memberEmail, role: "commenter" } },
        ON,
      );
      expect(p.status).toBe(200);
      const preview = (await p.json()) as AccessChangePreview;
      expect(preview.preview).toBe(true);
      expect(preview.confirmToken).toBeTruthy();

      // Commit editor -> commenter enqueues memberId in revoke_outbox.
      const c = await api(
        app,
        R.folderShares(f.id),
        ownerCookie,
        {
          method: "PUT",
          body: {
            email: memberEmail,
            role: "commenter",
            confirmToken: preview.confirmToken,
          },
        },
        ON,
      );
      expect(c.status).toBe(200);
      const row1 = await env.DB.prepare(
        "select count(*) as n from revoke_outbox where kind = 'user' and target_id = ?",
      )
        .bind(memberId)
        .first<{ n: number }>();
      expect(row1?.n).toBeGreaterThanOrEqual(1);

      // Narrowing: commenter -> viewer commits immediately without token and enqueues.
      await env.DB.prepare("delete from revoke_outbox where target_id = ?")
        .bind(memberId)
        .run();
      const narrow = await api(
        app,
        R.folderShares(f.id),
        ownerCookie,
        { method: "PUT", body: { email: memberEmail, role: "viewer" } },
        ON,
      );
      expect(narrow.status).toBe(200);
      const row2 = await env.DB.prepare(
        "select count(*) as n from revoke_outbox where kind = 'user' and target_id = ?",
      )
        .bind(memberId)
        .first<{ n: number }>();
      expect(row2?.n).toBeGreaterThanOrEqual(1);

      // Unshare enqueues memberId in revoke_outbox and removes access.
      await env.DB.prepare("delete from revoke_outbox where target_id = ?")
        .bind(memberId)
        .run();
      const del = await api(
        app,
        R.folderShare(f.id, memberEmail),
        ownerCookie,
        { method: "DELETE" },
        ON,
      );
      expect(del.status).toBe(204);
      const row3 = await env.DB.prepare(
        "select count(*) as n from revoke_outbox where kind = 'user' and target_id = ?",
      )
        .bind(memberId)
        .first<{ n: number }>();
      expect(row3?.n).toBeGreaterThanOrEqual(1);
    } finally {
      requestDrainer.run = origRun;
    }

    // Access is gone immediately.
    expect((await api(app, R.folder(f.id), memberCookie, {}, ON)).status).toBe(
      404,
    );
  });

  it("refuses sharing a sealed folder (403 sealed_folder for owner, 404 for outsider)", async () => {
    const sealed = await createSealedFolder(
      env,
      ownerId,
      null,
      `Memory-${tag}`,
    );

    const ownerAttempt = await api(
      app,
      R.folderShares(sealed.id),
      ownerCookie,
      { method: "PUT", body: { email: memberEmail, role: "viewer" } },
      ON,
    );
    expect(ownerAttempt.status).toBe(403);
    expect((await errOf(ownerAttempt)).code).toBe("sealed_folder");

    // When memory.enabled is OFF (default in ON), share reads hide sealed folders with 404.
    const listOff = await api(
      app,
      R.folderShares(sealed.id),
      ownerCookie,
      {},
      ON,
    );
    expect(listOff.status).toBe(404);
    const inheritedOff = await api(
      app,
      `${R.folderShares(sealed.id)}?inherited=1`,
      ownerCookie,
      {},
      ON,
    );
    expect(inheritedOff.status).toBe(404);

    // When memory.enabled is ON, owner share reads get 403 sealed_folder.
    const ON_MEMORY = {
      ...ON,
      FLAG_OVERRIDES: "folders.enabled=true,memory.enabled=true",
    } as Env;
    const listAttempt = await api(
      app,
      R.folderShares(sealed.id),
      ownerCookie,
      {},
      ON_MEMORY,
    );
    expect(listAttempt.status).toBe(403);
    expect((await errOf(listAttempt)).code).toBe("sealed_folder");

    const outsiderAttempt = await api(
      app,
      R.folderShares(sealed.id),
      memberCookie,
      { method: "PUT", body: { email: otherEmail, role: "viewer" } },
      ON,
    );
    expect(outsiderAttempt.status).toBe(404);
  });

  it("enforces shared space Manager authority (space Editor gets 403 space_forbidden)", async () => {
    // Add member as Editor in spaceId.
    const addEd = await api(
      app,
      R.spaceMember(spaceId, memberId),
      ownerCookie,
      { method: "PUT", body: { role: "editor" } },
      ON,
    );
    expect(addEd.status).toBe(200);

    const sf = await makeFolderApi(ownerCookie, {
      name: `sp-f-${tag}`,
      spaceId,
    });

    // Space Editor can open folder, but cannot share it.
    expect((await api(app, R.folder(sf.id), memberCookie, {}, ON)).status).toBe(
      200,
    );
    const edShare = await api(
      app,
      R.folderShares(sf.id),
      memberCookie,
      { method: "PUT", body: { email: otherEmail, role: "viewer" } },
      ON,
    );
    expect(edShare.status).toBe(403);
    expect((await errOf(edShare)).code).toBe("space_forbidden");

    // Space Manager (owner) can share it.
    const { share } = await shareFolderConfirmed(
      ownerCookie,
      sf.id,
      otherEmail,
      "viewer",
    );
    expect(share.email).toBe(otherEmail);
    expect((await api(app, R.folder(sf.id), otherCookie, {}, ON)).status).toBe(
      200,
    );
  });

  it("supports pending email grantees (no user row yet)", async () => {
    const f = await makeFolderApi(ownerCookie, { name: `pending-${tag}` });
    const pendingEmail = `pending-${tag}@x.com`;
    const { preview, share } = await shareFolderConfirmed(
      ownerCookie,
      f.id,
      pendingEmail,
      "commenter",
    );
    expect(preview.gains).toEqual([
      { role: "commenter", people: 1, pages: 0, folders: 1 },
    ]);
    expect(share.email).toBe(pendingEmail);
    expect(share.role).toBe("commenter");
  });

  it("effect parity: grantee losing space membership between preview & commit triggers 409 preview_stale", async () => {
    const sp = await api(
      app,
      R.spaces,
      ownerCookie,
      { method: "POST", body: { name: `eff-sp-${tag}` } },
      ON,
    );
    expect(sp.status).toBe(201);
    const spId = ((await sp.json()) as { id: string }).id;
    const sf = await makeFolderApi(ownerCookie, {
      name: `eff-f-${tag}`,
      spaceId: spId,
    });
    await makePage(ownerCookie, `eff-p-${tag}`, sf.id, spId);

    // Add otherEmail as space editor before preview.
    const otherUser = await env.DB.prepare(
      "select id from users where email = ?",
    )
      .bind(otherEmail)
      .first<{ id: string }>();
    expect(otherUser).toBeTruthy();
    if (!otherUser) throw new Error("otherUser missing");
    await api(
      app,
      R.spaceMember(spId, otherUser.id),
      ownerCookie,
      { method: "PUT", body: { role: "editor" } },
      ON,
    );

    // Preview sharing folder with otherEmail as viewer while they are space editor.
    const p1 = await api(
      app,
      R.folderShares(sf.id),
      ownerCookie,
      { method: "PUT", body: { email: otherEmail, role: "viewer" } },
      ON,
    );
    expect(p1.status).toBe(200);
    const prev1 = (await p1.json()) as AccessChangePreview;
    // Already space editor -> no new gain reported.
    expect(prev1.gains).toEqual([]);
    expect(prev1.confirmToken).toBeTruthy();

    // Remove otherEmail from space between preview and commit.
    await api(
      app,
      R.spaceMember(spId, otherUser.id),
      ownerCookie,
      { method: "DELETE" },
      ON,
    );

    // Commit with stale token must fail with 409 preview_stale.
    const cStale = await api(
      app,
      R.folderShares(sf.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: otherEmail,
          role: "viewer",
          confirmToken: prev1.confirmToken,
        },
      },
      ON,
    );
    expect(cStale.status).toBe(409);
    expect((await errOf(cStale)).code).toBe("preview_stale");

    // Fresh preview now reports the real viewer gain (1 folder, 1 page).
    const { preview: prev2 } = await shareFolderConfirmed(
      ownerCookie,
      sf.id,
      otherEmail,
      "viewer",
    );
    expect(prev2.gains).toEqual([
      { role: "viewer", people: 1, pages: 1, folders: 1 },
    ]);
  });

  it("effect parity: detects guest commenter-capability change even when highest share rank stays editor (hosted)", async () => {
    const HOSTED_ON = { ...ON, HOSTED: "1" } as Env;
    const guestEmail = `comm-guest-${tag}@x.com`;
    const { cookie: guestCookie } = await login(guestEmail, "guest");
    const f = await makeFolderApi(ownerCookie, { name: `comm-f-${tag}` });
    const page = await makePage(ownerCookie, `comm-p-${tag}`, f.id);

    // Give guest a direct EDITOR share on the page (capped to viewer on hosted, cannot comment).
    const directShare = await api(
      app,
      R.shares(page.id),
      ownerCookie,
      { method: "PUT", body: { email: guestEmail, role: "editor" } },
      HOSTED_ON,
    );
    expect(directShare.status).toBe(200);

    // Real request path before folder commenter share: hosted guest cannot comment (404).
    const cBefore = await api(
      app,
      R.comments(page.id),
      guestCookie,
      { method: "POST", body: { anchor: { kind: "note" }, body: "before" } },
      HOSTED_ON,
    );
    expect(cBefore.status).toBe(404);

    // On self-hosted, the same guest with an editor share CAN comment.
    const cSelfHosted = await api(
      app,
      R.comments(page.id),
      guestCookie,
      {
        method: "POST",
        body: { anchor: { kind: "note" }, body: "self-hosted" },
      },
      ON,
    );
    expect(cSelfHosted.status).toBe(201);

    // Preview sharing folder with guest as commenter on hosted: highest share rank stays
    // editor (3), but guest gains commenter capability!
    const p = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      { method: "PUT", body: { email: guestEmail, role: "commenter" } },
      HOSTED_ON,
    );
    expect(p.status).toBe(200);
    const preview = (await p.json()) as AccessChangePreview;
    expect(preview.roleChanges).toContainEqual({
      from: "viewer",
      to: "commenter",
      people: 1,
      pages: 1,
      folders: 0,
    });
    expect(preview.confirmToken).toBeTruthy();

    // Commit and verify real request path on hosted: guest can now comment!
    const commit = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: guestEmail,
          role: "commenter",
          confirmToken: preview.confirmToken,
        },
      },
      HOSTED_ON,
    );
    expect(commit.status).toBe(200);

    const cAfter = await api(
      app,
      R.comments(page.id),
      guestCookie,
      { method: "POST", body: { anchor: { kind: "note" }, body: "after" } },
      HOSTED_ON,
    );
    expect(cAfter.status).toBe(201);
  });

  it("effect parity: agent-request delivery change between preview and commit triggers 409 preview_stale", async () => {
    const sp = await api(
      app,
      R.spaces,
      ownerCookie,
      { method: "POST", body: { name: `deliv-sp-${tag}` } },
      ON,
    );
    expect(sp.status).toBe(201);
    const spId = ((await sp.json()) as { id: string }).id;
    const sf = await makeFolderApi(ownerCookie, {
      name: `deliv-f-${tag}`,
      spaceId: spId,
    });
    const page = await makePage(ownerCookie, `deliv-p-${tag}`, sf.id, spId);

    // Receiver (owner) listens to member in this space, but hasn't published an
    // agent version on the page yet -> delivery is hold -> hold.
    await env.DB.prepare(
      `insert into agent_listens (id, owner_id, member_id, scope, space_id, until, created_at, created_via)
       values (?, ?, ?, 'space', ?, ?, ?, 'settings')`,
    )
      .bind(
        newId(),
        ownerId,
        memberId,
        spId,
        Date.now() + 86_400_000,
        Date.now(),
      )
      .run();

    const p = await api(
      app,
      R.folderShares(sf.id),
      ownerCookie,
      { method: "PUT", body: { email: memberEmail, role: "editor" } },
      ON,
    );
    expect(p.status).toBe(200);
    const prev = (await p.json()) as AccessChangePreview;
    expect(prev.confirmToken).toBeTruthy();

    // Between preview and commit, receiver publishes an agent version on the page
    // so sharing as editor now flips delivery from hold -> deliver.
    await env.DB.prepare(
      "update versions set agent_name = 'bot' where artifact_id = ? and created_by = ?",
    )
      .bind(page.id, ownerId)
      .run();

    const cStale = await api(
      app,
      R.folderShares(sf.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: memberEmail,
          role: "editor",
          confirmToken: prev.confirmToken,
        },
      },
      ON,
    );
    expect(cStale.status).toBe(409);
    expect((await errOf(cStale)).code).toBe("preview_stale");
  });

  it("atomically lapses unshared guest (with guest_lapse outbox & audit) and reactivates on new folder share", async () => {
    const guestEmail = `lapse-guest-${tag}@x.com`;
    const { userId: guestId } = await login(guestEmail, "guest");
    await env.DB.prepare("update users set invited_at = null where id = ?")
      .bind(guestId)
      .run();
    await createPat(env, guestId, "guest-pat");

    const f = await makeFolderApi(ownerCookie, { name: `lapse-f-${tag}` });
    await shareFolderConfirmed(ownerCookie, f.id, guestEmail, "viewer");

    const origDrain = requestDrainer.run;
    requestDrainer.run = async () => ({
      closed: 0,
      failed: 0,
      remaining: false,
    });
    try {
      const del = await api(
        app,
        R.folderShare(f.id, guestEmail),
        ownerCookie,
        { method: "DELETE" },
        ON,
      );
      expect(del.status).toBe(204);

      const uRow = await env.DB.prepare(
        "select status, guest_lapsed as gl from users where id = ?",
      )
        .bind(guestId)
        .first<{ status: string; gl: number }>();
      expect(uRow).toEqual({ status: "removed", gl: 1 });

      // Guest's PAT was deleted atomically.
      const tok = await env.DB.prepare(
        "select count(*) as n from tokens where user_id = ?",
      )
        .bind(guestId)
        .first<{ n: number }>();
      expect(tok?.n).toBe(0);

      // Retryable guest_lapse outbox entry was written in the same batch.
      const lapseOutbox = await env.DB.prepare(
        "select reason from revoke_outbox where kind = 'user' and target_id = ? and reason = ?",
      )
        .bind(guestId, GUEST_LAPSE_REASON)
        .first<{ reason: string }>();
      expect(lapseOutbox?.reason).toBe(GUEST_LAPSE_REASON);
    } finally {
      requestDrainer.run = origDrain;
    }

    // Re-sharing reactivates the lapsed guest atomically in the insert batch.
    const { preview } = await shareFolderConfirmed(
      ownerCookie,
      f.id,
      guestEmail,
      "viewer",
    );
    expect(preview.guestReactivated).toBe(true);

    const uAfter = await env.DB.prepare(
      "select status, guest_lapsed as gl from users where id = ?",
    )
      .bind(guestId)
      .first<{ status: string; gl: number }>();
    expect(uAfter).toEqual({ status: "active", gl: 0 });
  });

  it("enforces widening size bounds (live + trashed) inside preview & commit batches, while narrowing stays unbounded", async () => {
    const f = await makeFolderApi(ownerCookie, { name: `bound-f-${tag}` });
    await makePage(ownerCookie, `b1-${tag}`, f.id);
    const p2 = await makePage(ownerCookie, `b2-${tag}`, f.id);
    // Trash p2: trashed pages still count toward the widening bound.
    await api(app, R.artifact(p2.id), ownerCookie, { method: "DELETE" }, ON);

    const origPages = widenBounds.pages;
    try {
      widenBounds.pages = 2;
      // Exactly 2 pages (1 live + 1 trashed) -> preview succeeds.
      const prevRes = await api(
        app,
        R.folderShares(f.id),
        ownerCookie,
        { method: "PUT", body: { email: memberEmail, role: "editor" } },
        ON,
      );
      expect(prevRes.status).toBe(200);
      const prev = (await prevRes.json()) as AccessChangePreview;
      expect(prev.confirmToken).toBeTruthy();

      // Add a 3rd page between preview and commit -> commit fails 409 folder_too_large.
      await makePage(ownerCookie, `b3-${tag}`, f.id);
      const cOver = await api(
        app,
        R.folderShares(f.id),
        ownerCookie,
        {
          method: "PUT",
          body: {
            email: memberEmail,
            role: "editor",
            confirmToken: prev.confirmToken,
          },
        },
        ON,
      );
      expect(cOver.status).toBe(409);
      expect((await errOf(cOver)).code).toBe("folder_too_large");

      // Preview when already over bound -> 409 folder_too_large.
      const pOver = await api(
        app,
        R.folderShares(f.id),
        ownerCookie,
        { method: "PUT", body: { email: memberEmail, role: "editor" } },
        ON,
      );
      expect(pOver.status).toBe(409);
      expect((await errOf(pOver)).code).toBe("folder_too_large");

      // Grant temporarily under raised bound, then verify narrowing & unshare succeed over bound.
      widenBounds.pages = 10;
      await shareFolderConfirmed(ownerCookie, f.id, memberEmail, "editor");
      widenBounds.pages = 2;

      const narrow = await api(
        app,
        R.folderShares(f.id),
        ownerCookie,
        { method: "PUT", body: { email: memberEmail, role: "viewer" } },
        ON,
      );
      expect(narrow.status).toBe(200);

      const unshare = await api(
        app,
        R.folderShare(f.id, memberEmail),
        ownerCookie,
        { method: "DELETE" },
        ON,
      );
      expect(unshare.status).toBe(204);
    } finally {
      widenBounds.pages = origPages;
    }
  });

  it("refuses commit when outside sharing is disabled between preview and commit", async () => {
    const DOMAINS_ON = { ...ON, AUTH_DOMAINS: "x.com" } as Env;
    const outsider = `outsider-${tag}@outside.test`;
    const f = await makeFolderApi(ownerCookie, { name: `out-f-${tag}` });

    await env.DB.prepare(
      "insert into settings (key, value) values ('outside_sharing', 'true') on conflict (key) do update set value = 'true'",
    ).run();

    const p = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      { method: "PUT", body: { email: outsider, role: "viewer" } },
      DOMAINS_ON,
    );
    expect(p.status).toBe(200);
    const prev = (await p.json()) as AccessChangePreview;
    expect(prev.confirmToken).toBeTruthy();

    // Owner disables outside sharing before commit.
    await env.DB.prepare(
      "update settings set value = 'false' where key = 'outside_sharing'",
    ).run();

    const c = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: outsider,
          role: "viewer",
          confirmToken: prev.confirmToken,
        },
      },
      DOMAINS_ON,
    );
    expect(c.status).toBe(403);
    // #4272: names where the switch really is.
    expect(await errOf(c)).toMatchObject({
      code: "outside_sharing_off",
      message:
        "Sharing with people outside is off. An owner can turn it on in Settings → Instance.",
    });

    // Restore setting for other tests.
    await env.DB.prepare(
      "update settings set value = 'true' where key = 'outside_sharing'",
    ).run();
  });

  it("unshare CAS aborts with 409 preview_stale when a concurrent write changes the row role", async () => {
    const f = await makeFolderApi(ownerCookie, { name: `ucas-f-${tag}` });
    await shareFolderConfirmed(ownerCookie, f.id, memberEmail, "viewer");
    const ownerMember = await getUser(ON, ownerId);
    expect(ownerMember).toBeTruthy();
    if (!ownerMember) throw new Error("ownerMember missing");

    // Wrap env.DB.batch to simulate a concurrent role upgrade to 'editor' right
    // after deleteFolderShare observes `(id, 'viewer')` and before its batch runs.
    let raced = false;
    const racingDb = new Proxy(ON.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!raced) {
              raced = true;
              await target
                .prepare(
                  "update share_rows set role = 'editor' where resource_kind = 'folder' and resource_id = ? and grantee_id = ?",
                )
                .bind(f.id, memberEmail)
                .run();
            }
            return target.batch(stmts);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    await expect(
      deleteFolderShare(
        { ...ON, DB: racingDb } as Env,
        ownerMember,
        f.id,
        memberEmail,
      ),
    ).rejects.toMatchObject({ code: "preview_stale" });

    // The concurrent editor grant must remain untouched.
    const row = await env.DB.prepare(
      "select role from share_rows where resource_kind = 'folder' and resource_id = ? and grantee_id = ?",
    )
      .bind(f.id, memberEmail)
      .first<{ role: string }>();
    expect(row?.role).toBe("editor");
  });

  it("never turns a stale token-bearing widening confirmation into a narrowing downgrade, while tokenless downgrade works", async () => {
    const f = await makeFolderApi(ownerCookie, { name: `nodown-f-${tag}` });

    // Preview sharing with member as viewer (no existing row).
    const p = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      { method: "PUT", body: { email: memberEmail, role: "viewer" } },
      ON,
    );
    expect(p.status).toBe(200);
    const prev = (await p.json()) as AccessChangePreview;
    expect(prev.confirmToken).toBeTruthy();

    // Concurrent request grants member Editor before commit.
    await shareFolderConfirmed(ownerCookie, f.id, memberEmail, "editor");

    // Committing the stale viewer token MUST return 409 preview_stale and NOT downgrade Editor!
    const staleCommit = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: memberEmail,
          role: "viewer",
          confirmToken: prev.confirmToken,
        },
      },
      ON,
    );
    expect(staleCommit.status).toBe(409);
    expect((await errOf(staleCommit)).code).toBe("preview_stale");

    // Verify member is still editor.
    const stillEd = await env.DB.prepare(
      "select role from share_rows where resource_kind = 'folder' and resource_id = ? and grantee_id = ?",
    )
      .bind(f.id, memberEmail)
      .first<{ role: string }>();
    expect(stillEd?.role).toBe("editor");

    // Intentional tokenless downgrade (editor -> viewer) succeeds cleanly.
    const down = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      { method: "PUT", body: { email: memberEmail, role: "viewer" } },
      ON,
    );
    expect(down.status).toBe(200);
    expect(((await down.json()) as Share).role).toBe("viewer");
  });

  it("supports GET /api/v1/folders/:id/shares?inherited=1 for ancestor folder shares", async () => {
    const gp = await makeFolderApi(ownerCookie, { name: `inh-gp-${tag}` });
    const par = await makeFolderApi(ownerCookie, {
      name: `inh-par-${tag}`,
      parentId: gp.id,
    });
    const ch = await makeFolderApi(ownerCookie, {
      name: `inh-ch-${tag}`,
      parentId: par.id,
    });

    await shareFolderConfirmed(ownerCookie, gp.id, memberEmail, "viewer");
    await shareFolderConfirmed(ownerCookie, par.id, otherEmail, "commenter");

    // Bare GET on child returns only direct shares (empty).
    const directRes = await api(
      app,
      R.folderShares(ch.id),
      ownerCookie,
      {},
      ON,
    );
    expect(directRes.status).toBe(200);
    expect(await directRes.json()).toEqual([]);

    // ?inherited=1 returns ancestor shares with `from`.
    const inhRes = await api(
      app,
      `${R.folderShares(ch.id)}?inherited=1`,
      ownerCookie,
      {},
      ON,
    );
    expect(inhRes.status).toBe(200);
    const body = InheritedSharesSchema.parse(await inhRes.json());
    expect(body.nextCursor).toBeNull();
    expect(body.inherited).toHaveLength(2);
    expect(body.inherited.map((x) => [x.email, x.role, x.from?.id])).toEqual(
      expect.arrayContaining([
        [memberEmail, "viewer", gp.id],
        [otherEmail, "commenter", par.id],
      ]),
    );
  });

  it("binds previewed direct share row state (absence or id:role) in confirmToken so concurrent direct editor is never overwritten by empty-effect viewer token", async () => {
    const parent = await makeFolderApi(ownerCookie, {
      name: `cas-par-${tag}`,
    });
    const child = await makeFolderApi(ownerCookie, {
      name: `cas-ch-${tag}`,
      parentId: parent.id,
    });
    await makePage(ownerCookie, `cas-pg-${tag}`, child.id);

    // Grantee already inherits `editor` from parent.
    const pp = await api(
      app,
      R.folderShares(parent.id),
      ownerCookie,
      { method: "PUT", body: { email: memberEmail, role: "editor" } },
      ON,
    );
    expect(pp.status).toBe(200);
    const pPrev = (await pp.json()) as AccessChangePreview;
    const ps = await api(
      app,
      R.folderShares(parent.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: memberEmail,
          role: "editor",
          confirmToken: pPrev.confirmToken,
        },
      },
      ON,
    );
    expect(ps.status).toBe(200);

    // Preview adding a new direct `viewer` row on child: effective access is
    // unchanged (empty effect), because grantee already inherits `editor`.
    const prevRes = await api(
      app,
      R.folderShares(child.id),
      ownerCookie,
      { method: "PUT", body: { email: memberEmail, role: "viewer" } },
      ON,
    );
    expect(prevRes.status).toBe(200);
    const prev = (await prevRes.json()) as AccessChangePreview;
    expect(prev.confirmToken).toBeTruthy();
    expect(prev.gains).toEqual([]);
    expect(prev.roleChanges).toEqual([]);

    // Concurrently, a direct `editor` row lands on child before commit.
    const concId = newId();
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'editor', ?, ?)",
    )
      .bind(concId, child.id, memberEmail, ownerId, Date.now())
      .run();

    // Committing with the stale token MUST return 409 preview_stale and leave
    // the concurrent direct `editor` row intact!
    const commitRes = await api(
      app,
      R.folderShares(child.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: memberEmail,
          role: "viewer",
          confirmToken: prev.confirmToken,
        },
      },
      ON,
    );
    expect(commitRes.status).toBe(409);
    expect((await errOf(commitRes)).code).toBe("preview_stale");

    const row = await env.DB.prepare(
      "select id, role from share_rows where resource_kind = 'folder' and resource_id = ? and grantee_id = ?",
    )
      .bind(child.id, memberEmail)
      .first<{ id: string; role: string }>();
    expect(row).toEqual({ id: concId, role: "editor" });
  });

  it("guards outside-sharing on pending outside recipient role upgrade and preserves token & outbox on 403 outside_sharing_off", async () => {
    const OUT_ON = {
      ...ON,
      AUTH_DOMAINS: "x.com",
    } as Env;
    const f = await makeFolderApi(ownerCookie, { name: `out-upd-${tag}` });
    const pendingOut = `pending-out-${tag}@external.test`;

    // Ensure outside_sharing is on initially.
    await env.DB.prepare(
      "insert or replace into settings (key, value) values ('outside_sharing', 'true')",
    ).run();

    // Share with pending outside recipient as viewer.
    const p1 = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      { method: "PUT", body: { email: pendingOut, role: "viewer" } },
      OUT_ON,
    );
    expect(p1.status).toBe(200);
    const prev1 = (await p1.json()) as AccessChangePreview;
    const c1 = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: pendingOut,
          role: "viewer",
          confirmToken: prev1.confirmToken,
        },
      },
      OUT_ON,
    );
    expect(c1.status).toBe(200);

    // Preview upgrading pending outside recipient from viewer -> editor.
    const p2 = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      { method: "PUT", body: { email: pendingOut, role: "editor" } },
      OUT_ON,
    );
    expect(p2.status).toBe(200);
    const prev2 = (await p2.json()) as AccessChangePreview;
    expect(prev2.confirmToken).toBeTruthy();

    // Disable outside_sharing between preview and commit.
    await env.DB.prepare(
      "insert or replace into settings (key, value) values ('outside_sharing', 'false')",
    ).run();

    try {
      const c2 = await api(
        app,
        R.folderShares(f.id),
        ownerCookie,
        {
          method: "PUT",
          body: {
            email: pendingOut,
            role: "editor",
            confirmToken: prev2.confirmToken,
          },
        },
        OUT_ON,
      );
      expect(c2.status).toBe(403);
      expect((await errOf(c2)).code).toBe("outside_sharing_off");

      // Role remains viewer.
      const row = await env.DB.prepare(
        "select role from share_rows where resource_kind = 'folder' and resource_id = ? and grantee_id = ?",
      )
        .bind(f.id, pendingOut)
        .first<{ role: string }>();
      expect(row?.role).toBe("viewer");

      // Re-enabling outside_sharing lets the unconsumed token commit cleanly!
      await env.DB.prepare(
        "insert or replace into settings (key, value) values ('outside_sharing', 'true')",
      ).run();
      const c3 = await api(
        app,
        R.folderShares(f.id),
        ownerCookie,
        {
          method: "PUT",
          body: {
            email: pendingOut,
            role: "editor",
            confirmToken: prev2.confirmToken,
          },
        },
        OUT_ON,
      );
      expect(c3.status).toBe(200);
      const afterRow = await env.DB.prepare(
        "select role from share_rows where resource_kind = 'folder' and resource_id = ? and grantee_id = ?",
      )
        .bind(f.id, pendingOut)
        .first<{ role: string }>();
      expect(afterRow?.role).toBe("editor");
    } finally {
      await env.DB.prepare(
        "delete from settings where key = 'outside_sharing'",
      ).run();
    }
  });

  it("blocks mid-request outside_sharing disable and Manager demotion inside the D1 batch (widening and narrowing, zero outbox/audit writes)", async () => {
    const envWithBatchRace = <E extends { DB: D1Database }>(
      baseEnv: E,
      onBeforeBatch: () => Promise<void>,
    ): E => {
      let fired = false;
      const wrappedDb = new Proxy(baseEnv.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              if (!fired) {
                fired = true;
                await onBeforeBatch();
              }
              return target.batch(stmts);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      return { ...baseEnv, DB: wrappedDb };
    };

    const OUT_ON = {
      ...ON,
      AUTH_ALLOWED_DOMAINS: "x.com",
    } as typeof env;
    const ownerMember = await getUser(OUT_ON, ownerId);
    if (!ownerMember) throw new Error("ownerMember missing");

    const f = await makeFolderApi(ownerCookie, { name: `out-race-${tag}` });
    const pendingOut = `pending-race-${tag}@external.test`;

    // Seed pending outside viewer share while outside sharing is on.
    await env.DB.prepare(
      "insert or replace into settings (key, value) values ('outside_sharing', 'true')",
    ).run();
    const p1 = (await putFolderShare(
      OUT_ON,
      ownerMember,
      f.id,
      { email: pendingOut, role: "viewer" },
      { interactive: true },
    )) as AccessChangePreview;
    expect(p1.confirmToken).toBeTruthy();
    await putFolderShare(
      OUT_ON,
      ownerMember,
      f.id,
      {
        email: pendingOut,
        role: "viewer",
        confirmToken: p1.confirmToken ?? undefined,
      },
      { interactive: true },
    );

    const countOutbox = async () =>
      (
        await env.DB.prepare("select count(*) as n from revoke_outbox").first<{
          n: number;
        }>()
      )?.n ?? 0;
    const countAudits = async (folderId: string) =>
      (
        await env.DB.prepare(
          "select count(*) as n from audit_events where action = 'folder.share' and target_id = ?",
        )
          .bind(folderId)
          .first<{ n: number }>()
      )?.n ?? 0;

    try {
      // 1. Widening mid-request race: preview succeeds, precheck passes, then
      // outside_sharing flips to 'false' right before env.DB.batch executes.
      const pWiden = (await putFolderShare(
        OUT_ON,
        ownerMember,
        f.id,
        { email: pendingOut, role: "editor" },
        { interactive: true },
      )) as AccessChangePreview;
      expect(pWiden.confirmToken).toBeTruthy();

      const outboxBeforeWiden = await countOutbox();
      const auditsBeforeWiden = await countAudits(f.id);
      const widenRaceEnv = envWithBatchRace(OUT_ON, async () => {
        await env.DB.prepare(
          "insert or replace into settings (key, value) values ('outside_sharing', 'false')",
        ).run();
      });

      await expect(
        putFolderShare(
          widenRaceEnv,
          ownerMember,
          f.id,
          {
            email: pendingOut,
            role: "editor",
            confirmToken: pWiden.confirmToken ?? undefined,
          },
          { interactive: true },
        ),
      ).rejects.toMatchObject({ code: "outside_sharing_off" });

      const roleAfterWidenRace = await env.DB.prepare(
        "select role from share_rows where resource_kind = 'folder' and resource_id = ? and grantee_id = ?",
      )
        .bind(f.id, pendingOut)
        .first<{ role: string }>();
      expect(roleAfterWidenRace?.role).toBe("viewer");
      expect(await countOutbox()).toBe(outboxBeforeWiden);
      expect(await countAudits(f.id)).toBe(auditsBeforeWiden);

      // Re-enable outside_sharing and commit the upgrade to editor so we can test narrowing race.
      await env.DB.prepare(
        "insert or replace into settings (key, value) values ('outside_sharing', 'true')",
      ).run();
      await putFolderShare(
        OUT_ON,
        ownerMember,
        f.id,
        {
          email: pendingOut,
          role: "editor",
          confirmToken: pWiden.confirmToken ?? undefined,
        },
        { interactive: true },
      );

      // 2. Narrowing mid-request race (editor -> viewer, tokenless): precheck passes,
      // then outside_sharing flips to 'false' right before env.DB.batch executes.
      const outboxBeforeNarrow = await countOutbox();
      const auditsBeforeNarrow = await countAudits(f.id);
      const narrowRaceEnv = envWithBatchRace(OUT_ON, async () => {
        await env.DB.prepare(
          "insert or replace into settings (key, value) values ('outside_sharing', 'false')",
        ).run();
      });

      await expect(
        putFolderShare(
          narrowRaceEnv,
          ownerMember,
          f.id,
          { email: pendingOut, role: "viewer" },
          { interactive: true },
        ),
      ).rejects.toMatchObject({ code: "outside_sharing_off" });

      const roleAfterNarrowRace = await env.DB.prepare(
        "select role from share_rows where resource_kind = 'folder' and resource_id = ? and grantee_id = ?",
      )
        .bind(f.id, pendingOut)
        .first<{ role: string }>();
      expect(roleAfterNarrowRace?.role).toBe("editor");
      expect(await countOutbox()).toBe(outboxBeforeNarrow);
      expect(await countAudits(f.id)).toBe(auditsBeforeNarrow);
    } finally {
      await env.DB.prepare(
        "delete from settings where key = 'outside_sharing'",
      ).run();
    }

    // 3. Manager demotion mid-request race: Manager passes precheck, then is
    // demoted to viewer right before env.DB.batch runs (both widening & narrowing).
    const sp = newId();
    const now = Date.now();
    await env.DB.prepare(
      "insert into spaces (id, name, kind, created_at) values (?, ?, 'shared', ?)",
    )
      .bind(sp, `mgr-race-sp-${tag}`, now)
      .run();
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'manager', 'manual', ?)",
    )
      .bind(sp, ownerId, now)
      .run();
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'manager', 'manual', ?)",
    )
      .bind(sp, memberId, now)
      .run();

    const sf = await makeFolderApi(ownerCookie, {
      name: `mgr-race-f-${tag}`,
      spaceId: sp,
    });
    const mgrMember = await getUser(ON, memberId);
    if (!mgrMember) throw new Error("mgrMember missing");
    const targetEmail = `mgr-race-grantee-${tag}@x.com`;

    // 3a. Widening commit blocked by mid-request Manager demotion.
    const pMgr = (await putFolderShare(
      ON,
      mgrMember,
      sf.id,
      { email: targetEmail, role: "editor" },
      { interactive: true },
    )) as AccessChangePreview;
    const outboxBeforeDemote = await countOutbox();
    const auditsBeforeDemote = await countAudits(sf.id);
    const demoteWidenEnv = envWithBatchRace(ON, async () => {
      await env.DB.prepare(
        "update space_members set role = 'viewer' where space_id = ? and user_id = ?",
      )
        .bind(sp, memberId)
        .run();
    });
    await expect(
      putFolderShare(
        demoteWidenEnv,
        mgrMember,
        sf.id,
        {
          email: targetEmail,
          role: "editor",
          confirmToken: pMgr.confirmToken ?? undefined,
        },
        { interactive: true },
      ),
    ).rejects.toMatchObject({ code: "preview_stale" });
    const rowAfterDemoteWiden = await env.DB.prepare(
      "select id from share_rows where resource_kind = 'folder' and resource_id = ? and grantee_id = ?",
    )
      .bind(sf.id, targetEmail)
      .first();
    expect(rowAfterDemoteWiden).toBeNull();
    expect(await countOutbox()).toBe(outboxBeforeDemote);
    expect(await countAudits(sf.id)).toBe(auditsBeforeDemote);

    // 3b. Re-promote Manager, seed editor share, then test narrowing mid-request demotion.
    await env.DB.prepare(
      "update space_members set role = 'manager' where space_id = ? and user_id = ?",
    )
      .bind(sp, memberId)
      .run();
    await env.DB.prepare(
      "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'editor', ?, ?)",
    )
      .bind(newId(), sf.id, targetEmail, ownerId, now)
      .run();

    const outboxBeforeNarrowDemote = await countOutbox();
    const auditsBeforeNarrowDemote = await countAudits(sf.id);
    const demoteNarrowEnv = envWithBatchRace(ON, async () => {
      await env.DB.prepare(
        "update space_members set role = 'viewer' where space_id = ? and user_id = ?",
      )
        .bind(sp, memberId)
        .run();
    });
    await expect(
      putFolderShare(
        demoteNarrowEnv,
        mgrMember,
        sf.id,
        { email: targetEmail, role: "viewer" },
        { interactive: true },
      ),
    ).rejects.toMatchObject({ code: "preview_stale" });
    const rowAfterDemoteNarrow = await env.DB.prepare(
      "select role from share_rows where resource_kind = 'folder' and resource_id = ? and grantee_id = ?",
    )
      .bind(sf.id, targetEmail)
      .first<{ role: string }>();
    expect(rowAfterDemoteNarrow?.role).toBe("editor");
    expect(await countOutbox()).toBe(outboxBeforeNarrowDemote);
    expect(await countAudits(sf.id)).toBe(auditsBeforeNarrowDemote);
  });

  it("same-snapshot authority check on inherited shares refuses revoked Manager with zero leaked rows, and paginates across 200-row boundary with duplicate emails", async () => {
    const sp = newId();
    await env.DB.prepare(
      "insert into spaces (id, name, kind, created_at) values (?, ?, 'shared', ?)",
    )
      .bind(sp, `inh-sp-${tag}`, Date.now())
      .run();
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'manager', 'manual', ?)",
    )
      .bind(sp, ownerId, Date.now())
      .run();
    await env.DB.prepare(
      "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'manager', 'manual', ?)",
    )
      .bind(sp, memberId, Date.now())
      .run();

    const gp = await makeFolderApi(ownerCookie, {
      name: `inh-gp-${tag}`,
      spaceId: sp,
    });
    const par = await makeFolderApi(ownerCookie, {
      name: `inh-par-${tag}`,
      parentId: gp.id,
      spaceId: sp,
    });
    const ch = await makeFolderApi(ownerCookie, {
      name: `inh-ch-${tag}`,
      parentId: par.id,
      spaceId: sp,
    });

    // Seed 205 inherited share rows across gp and par, with a duplicate email
    // ("m199@dup.test") spanning the 200/201 page boundary!
    const now = Date.now();
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 199; i++) {
      const e = `m${String(i).padStart(3, "0")}@dup.test`;
      stmts.push(
        env.DB.prepare(
          "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'viewer', ?, ?)",
        ).bind(`sr-${String(i).padStart(3, "0")}`, gp.id, e, ownerId, now),
      );
    }
    // Two rows for the SAME email across gp and par right at index 199 & 200!
    stmts.push(
      env.DB.prepare(
        "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'viewer', ?, ?)",
      ).bind("sr-dup-a", gp.id, "m199@dup.test", ownerId, now),
      env.DB.prepare(
        "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'editor', ?, ?)",
      ).bind("sr-dup-b", par.id, "m199@dup.test", ownerId, now),
    );
    for (let i = 200; i < 204; i++) {
      const e = `m${String(i).padStart(3, "0")}@dup.test`;
      stmts.push(
        env.DB.prepare(
          "insert into share_rows (id, resource_kind, resource_id, grantee_kind, grantee_id, role, created_by, created_at) values (?, 'folder', ?, 'email', ?, 'viewer', ?, ?)",
        ).bind(`sr-${String(i).padStart(3, "0")}`, par.id, e, ownerId, now),
      );
    }
    await env.DB.batch(stmts);

    // Manager paginates cleanly across 200-row boundary including duplicate email.
    const page1Res = await api(
      app,
      `${R.folderShares(ch.id)}?inherited=1`,
      memberCookie,
      {},
      ON,
    );
    expect(page1Res.status).toBe(200);
    const page1 = InheritedSharesSchema.parse(await page1Res.json());
    expect(page1.inherited).toHaveLength(200);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.inherited[199]?.email).toBe("m199@dup.test");
    expect(page1.inherited[199]?.from?.id).toBe(gp.id);

    const page2Res = await api(
      app,
      `${R.folderShares(ch.id)}?inherited=1&cursor=${encodeURIComponent(page1.nextCursor as string)}`,
      memberCookie,
      {},
      ON,
    );
    expect(page2Res.status).toBe(200);
    const page2 = InheritedSharesSchema.parse(await page2Res.json());
    expect(page2.inherited).toHaveLength(5);
    expect(page2.nextCursor).toBeNull();
    expect(page2.inherited[0]?.email).toBe("m199@dup.test");
    expect(page2.inherited[0]?.from?.id).toBe(par.id);

    const seenKeys = new Set(
      [...page1.inherited, ...page2.inherited].map(
        (x) => `${x.email}|${x.from?.id}`,
      ),
    );
    expect(seenKeys.size).toBe(205);

    // Demoting Manager to viewer -> 403 space_forbidden with zero leaked rows.
    await env.DB.prepare(
      "update space_members set role = 'viewer' where space_id = ? and user_id = ?",
    )
      .bind(sp, memberId)
      .run();
    const demotedRes = await api(
      app,
      `${R.folderShares(ch.id)}?inherited=1`,
      memberCookie,
      {},
      ON,
    );
    expect(demotedRes.status).toBe(403);
    expect((await errOf(demotedRes)).code).toBe("space_forbidden");

    // Removing from space -> 404 not_found with zero leaked rows.
    await env.DB.prepare(
      "delete from space_members where space_id = ? and user_id = ?",
    )
      .bind(sp, memberId)
      .run();
    const removedRes = await api(
      app,
      `${R.folderShares(ch.id)}?inherited=1`,
      memberCookie,
      {},
      ON,
    );
    expect(removedRes.status).toBe(404);
  });

  it("verifies real authenticated OAuth bearer contract: preview -> 200, narrowing -> 200/204, widening commit -> 403 confirm_in_app", async () => {
    const ownerEmail = `fshare-owner-${tag}@x.com`;
    const { accessToken } = await oauthToken(
      ownerEmail,
      "Folder Share Agent",
      { cookie: ownerCookie, userId: ownerId },
      ON,
    );
    const grantId = accessToken.split(":")[1] ?? "grant";

    // Prove the issued OAuth bearer token is genuinely authenticated against /mcp
    // and that NO folder-share MCP tool is listed (docs/design/share-row.md).
    // (move_artifact_folder and move_folder only preview + post an interactive
    // Ask confirmation card and never commit moves via MCP.)
    const mcpCheck = await callWorker(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      ON,
    );
    expect(mcpCheck.status).toBe(200);
    const mcpText = await mcpCheck.text();
    const mcpJsonLine = mcpText
      .split("\n")
      .map((l) => (l.startsWith("data:") ? l.slice(5).trim() : l.trim()))
      .find((l) => l.startsWith("{"));
    const mcpPayload = JSON.parse(mcpJsonLine ?? "{}") as {
      result?: { tools?: Array<{ name: string }> };
    };
    const toolNames = (mcpPayload.result?.tools ?? []).map((t) => t.name);
    expect(toolNames.length).toBeGreaterThan(0);
    for (const name of toolNames) {
      expect(name).not.toMatch(/folder.*share|share.*folder/i);
    }

    const f = await makeFolderApi(ownerCookie, { name: `oauth-f-${tag}` });
    const ownerMember = await getUser(ON, ownerId);
    expect(ownerMember).toBeTruthy();
    if (!ownerMember) throw new Error("ownerMember missing");

    // 1. Authenticated OAuth caller: preview succeeds (returns confirmToken).
    // Pass { interactive: true } to prove the entry point itself checks currentCred().
    const oauthPrev = (await withCred(
      { kind: "oauth_grant", id: grantId },
      () =>
        putFolderShare(
          ON,
          ownerMember,
          f.id,
          { email: memberEmail, role: "editor" },
          { interactive: true },
        ),
    )) as AccessChangePreview;
    expect(oauthPrev.preview).toBe(true);
    expect(oauthPrev.confirmToken).toBeTruthy();

    // 2. Authenticated OAuth caller: widening commit with valid token is refused
    // 403 confirm_in_app via currentCred(), even when opts.interactive is true.
    await expect(
      withCred({ kind: "oauth_grant", id: grantId }, () =>
        putFolderShare(
          ON,
          ownerMember,
          f.id,
          {
            email: memberEmail,
            role: "editor",
            confirmToken: oauthPrev.confirmToken ?? undefined,
          },
          { interactive: true },
        ),
      ),
    ).rejects.toMatchObject({ code: "confirm_in_app" });

    // OAuth bearer token sent directly to REST /api/v1/* (even with a session cookie)
    // is refused 401 because OAuth tokens are MCP-scoped, never REST credentials.
    const restOAuth = await callWorker(
      new Request(`${APP}${R.folderShares(f.id)}`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${accessToken}`,
          cookie: ownerCookie,
        },
        body: JSON.stringify({
          email: memberEmail,
          role: "editor",
          confirmToken: oauthPrev.confirmToken,
        }),
      }),
      ON,
    );
    expect(restOAuth.status).toBe(401);

    // Browser commits the share so we can verify narrowing writes over OAuth.
    const committed = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      {
        method: "PUT",
        body: {
          email: memberEmail,
          role: "editor",
          confirmToken: oauthPrev.confirmToken,
        },
      },
      ON,
    );
    expect(committed.status).toBe(200);

    // 3. Authenticated OAuth caller: narrowing downgrade (editor -> viewer) succeeds without token.
    const narrowed = (await withCred({ kind: "oauth_grant", id: grantId }, () =>
      putFolderShare(
        ON,
        ownerMember,
        f.id,
        { email: memberEmail, role: "viewer" },
        { interactive: true },
      ),
    )) as Share;
    expect(narrowed.role).toBe("viewer");

    // 4. Authenticated OAuth caller: narrowing unshare succeeds.
    await withCred({ kind: "oauth_grant", id: grantId }, () =>
      deleteFolderShare(ON, ownerMember, f.id, memberEmail),
    );
    const row = await env.DB.prepare(
      "select id from share_rows where resource_kind = 'folder' and resource_id = ? and grantee_id = ?",
    )
      .bind(f.id, memberEmail)
      .first();
    expect(row).toBeNull();
  });
});
