// #1499 Slice 1 PR 4: Folder sharing (preview, confirm, inheritance, role
// changes, narrowing, unshare, revocation outbox, sealed rejection, authz).
import { env } from "cloudflare:workers";
import { type AccessChangePreview, newId, R, type Share } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { requestDrainer } from "../src/runtime/revoke-outbox.js";
import { createSealedFolder } from "../src/services/folders.js";
import { api, errOf, login } from "./helpers.js";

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
    // Unchanged role is a no-op; test replay after unshare.
    expect(replay.status).toBe(200);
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
});
