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
import { callWorker, oauthToken } from "./mcp-helpers.js";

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

    const listAttempt = await api(
      app,
      R.folderShares(sealed.id),
      ownerCookie,
      {},
      ON,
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

  it("effect parity: detects guest commenter-capability change even when highest share rank stays editor", async () => {
    const guestEmail = `comm-guest-${tag}@x.com`;
    const { cookie: guestCookie } = await login(guestEmail, "guest");
    const f = await makeFolderApi(ownerCookie, { name: `comm-f-${tag}` });
    const page = await makePage(ownerCookie, `comm-p-${tag}`, f.id);

    // Give guest a direct EDITOR share on the page (capped to viewer, cannot comment).
    const directShare = await api(
      app,
      R.shares(page.id),
      ownerCookie,
      { method: "PUT", body: { email: guestEmail, role: "editor" } },
      ON,
    );
    expect(directShare.status).toBe(200);

    // Real request path before folder commenter share: guest cannot comment (404).
    const cBefore = await api(
      app,
      R.comments(page.id),
      guestCookie,
      { method: "POST", body: { anchor: { kind: "note" }, body: "before" } },
      ON,
    );
    expect(cBefore.status).toBe(404);

    // Preview sharing folder with guest as commenter: highest share rank stays
    // editor (3), but guest gains commenter capability!
    const p = await api(
      app,
      R.folderShares(f.id),
      ownerCookie,
      { method: "PUT", body: { email: guestEmail, role: "commenter" } },
      ON,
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

    // Commit and verify real request path: guest can now comment!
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
      ON,
    );
    expect(commit.status).toBe(200);

    const cAfter = await api(
      app,
      R.comments(page.id),
      guestCookie,
      { method: "POST", body: { anchor: { kind: "note" }, body: "after" } },
      ON,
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
    expect((await errOf(c)).code).toBe("outside_sharing_off");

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

  it("refuses widening folder share commit over OAuth bearer token (401 on REST, 403 confirm_in_app for non-interactive caller)", async () => {
    const ownerEmail = `fshare-owner-${tag}@x.com`;
    const { accessToken } = await oauthToken(
      ownerEmail,
      "Folder Share Agent",
      { cookie: ownerCookie, userId: ownerId },
      ON,
    );
    const f = await makeFolderApi(ownerCookie, { name: `oauth-f-${tag}` });

    // Obtain a valid confirmToken via browser preview.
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

    // OAuth bearer token on REST is refused (401) even with a valid confirmToken.
    const c = await callWorker(
      new Request(`http://localhost${R.folderShares(f.id)}`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          email: memberEmail,
          role: "viewer",
          confirmToken: prev.confirmToken,
        }),
      }),
      ON,
    );
    expect(c.status).toBe(401);

    // Non-interactive service invocation (as an OAuth/MCP grant) is refused with 403 confirm_in_app.
    const ownerMember = await getUser(ON, ownerId);
    expect(ownerMember).toBeTruthy();
    if (!ownerMember) throw new Error("ownerMember missing");
    await expect(
      putFolderShare(
        ON,
        ownerMember,
        f.id,
        {
          email: memberEmail,
          role: "viewer",
          confirmToken: prev.confirmToken ?? undefined,
        },
        { interactive: false },
      ),
    ).rejects.toMatchObject({ code: "confirm_in_app" });

    // Nothing was written.
    const row = await env.DB.prepare(
      "select id from share_rows where resource_kind = 'folder' and resource_id = ? and grantee_id = ?",
    )
      .bind(f.id, memberEmail)
      .first();
    expect(row).toBeNull();
  });
});
