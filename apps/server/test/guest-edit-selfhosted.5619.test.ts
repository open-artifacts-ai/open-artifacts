// #5619: Self-hosted guests with explicit Editor shares (direct or inherited
// from a shared folder) can edit Live Docs, publish versions, update metadata,
// restore versions, upload to existing artifacts, and write live data, while
// keeping team/allMembersRole/workspace-admin/artifact-create boundaries intact.
// Hosted installs (HOSTED=1) stay 100% view/comment-only for guests.
import { env } from "cloudflare:workers";
import {
  type ArtifactSummary,
  type DataDoc,
  type Me,
  type Member,
  MeSchema,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import { listTrashedFolders } from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import { deliverMemberPush } from "../src/services/push.js";
import { getUser } from "../src/services/users.js";
import { b64u } from "../src/services/web-push.js";
import { insertFolder, insertShareRow } from "./folder-fixtures.js";
import { login } from "./helpers.js";

const SELF_HOSTED = {
  ...(env as unknown as Env),
  HOSTED: undefined,
  FLAG_OVERRIDES:
    "docs.enabled=true,docs.suggesting_and_ask_bar=true,artifacts.relink_agent=true,folders.project_links=true,slides.enabled=true,slides.live_present=true",
} as unknown as Env;

const HOSTED = {
  ...SELF_HOSTED,
  HOSTED: "1",
} as unknown as Env;

const app = createApp();
const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };

async function mk(
  prefix: string,
  role: "owner" | "admin" | "member" | "guest",
): Promise<U> {
  const email = `${prefix}-${tag}@x.com`.toLowerCase();
  const l = await login(email, role);
  const m = await getUser(SELF_HOSTED, l.userId);
  if (!m) throw new Error(`missing user ${email}`);
  return { ...l, member: m, email };
}

function req(
  e: Env,
  path: string,
  cookie: string | null,
  opts: { method?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = { "x-oa-request": "1" };
  if (cookie) headers.cookie = cookie;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return app.fetch(
    new Request(`http://app.localhost${path}`, {
      method: opts.method ?? "GET",
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    }),
    e,
    ctx,
  );
}

let owner: U;
let guestEditor: U;
let guestCommenter: U;
let guestViewer: U;
let guestStranger: U;

beforeAll(async () => {
  owner = await mk("g5619-owner", "owner");
  guestEditor = await mk("g5619-ed", "guest");
  guestCommenter = await mk("g5619-cm", "guest");
  guestViewer = await mk("g5619-vw", "guest");
  guestStranger = await mk("g5619-st", "guest");
});

async function makeArtifact(extra: Record<string, unknown> = {}) {
  return (
    await publish(
      SELF_HOSTED,
      owner.member,
      {
        title: "Initial title",
        description: "Initial description",
        format: "html",
        content: "<h1>Hello</h1>",
        capabilities: { db: true, viewer: true, storage: true },
        dataWriters: "editors",
        ...extra,
      } as never,
      null,
      ctx,
      "create",
    )
  ).id;
}

async function makeDoc(content = "Alpha paragraph.\n\nBeta paragraph.") {
  return (
    await publish(
      SELF_HOSTED,
      owner.member,
      {
        title: "Live Doc",
        format: "doc",
        content,
        comments: "everyone",
      } as never,
      null,
      ctx,
      "create",
    )
  ).id;
}

async function sharePage(id: string, email: string, role: string) {
  const r = await req(SELF_HOSTED, R.shares(id), owner.cookie, {
    method: "PUT",
    body: { email, role },
  });
  expect(r.status).toBe(200);
}

describe("#5619 self-hosted guest editing vs hosted guest read-only", () => {
  it("/me omits guests_read_only and leaves guest uncapped on self-hosted (including email code sessions), while keeping hosted capped", async () => {
    const shMe = MeSchema.parse(
      await (await req(SELF_HOSTED, R.me, guestEditor.cookie)).json(),
    ) as Me;
    expect(shMe.instance.features).not.toContain("guests_read_only");
    expect(shMe.auth).toMatchObject({ readOnly: false, cap: null });

    // Email code session for a guest (no tenant, not rowCode): uncapped on self-hosted, capped on hosted.
    const codeToken = await signSession(
      SELF_HOSTED,
      guestEditor.userId,
      Date.now(),
      { provider: "code", epoch: 0 },
    );
    const codeCookie = `${sessionCookieName(SELF_HOSTED)}=${codeToken}`;
    const shCodeMe = MeSchema.parse(
      await (await req(SELF_HOSTED, R.me, codeCookie)).json(),
    ) as Me;
    expect(shCodeMe.auth).toMatchObject({ readOnly: false, cap: null });

    const hostedCodeMe = MeSchema.parse(
      await (await req(HOSTED, R.me, codeCookie)).json(),
    ) as Me;
    expect(hostedCodeMe.instance.features).toContain("guests_read_only");
    expect(hostedCodeMe.auth).toMatchObject({ readOnly: true, cap: "guest" });
  });

  it("self-hosted guest with direct Editor share can publish versions, update title/description, restore versions, upload to existing artifact, and write live data", async () => {
    const id = await makeArtifact();
    await sharePage(id, guestEditor.email, "editor");
    await sharePage(id, guestViewer.email, "viewer");

    const summary = (await (
      await req(SELF_HOSTED, R.artifact(id), guestEditor.cookie)
    ).json()) as ArtifactSummary;
    expect(summary.access).toBe("editor");
    expect(summary.can).toMatchObject({
      edit: true,
      dataWrite: true,
      comment: true,
      share: false,
      setVisibility: false,
      delete: false,
    });

    // Publish new version -> 201
    const v2 = await req(SELF_HOSTED, R.versions(id), guestEditor.cookie, {
      method: "POST",
      body: { title: "v2 title", format: "html", content: "<h1>V2</h1>" },
    });
    expect(v2.status).toBe(201);

    // Update title & description -> 200
    const patched = await req(SELF_HOSTED, R.artifact(id), guestEditor.cookie, {
      method: "PATCH",
      body: { title: "Edited by guest", description: "Updated desc" },
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      title: "Edited by guest",
      description: "Updated desc",
    });

    // Cannot widen visibility -> 400/403
    const widen = await req(SELF_HOSTED, R.artifact(id), guestEditor.cookie, {
      method: "PATCH",
      body: { visibility: "public" },
    });
    expect(widen.status).toBeGreaterThanOrEqual(400);

    // Restore version 1 -> 201
    const restored = await req(
      SELF_HOSTED,
      R.restoreVersion(id, 1),
      guestEditor.cookie,
      { method: "POST" },
    );
    expect(restored.status).toBe(201);

    // Upload for existing artifact -> 201
    const up = await req(SELF_HOSTED, R.uploads, guestEditor.cookie, {
      method: "POST",
      body: { artifactId: id, path: "index.html", size: 12 },
    });
    expect(up.status).toBe(201);

    // Write live data on editors-only artifact -> 200 (and marked outsider)
    const write = await req(
      SELF_HOSTED,
      R.dataDoc(id, "items", "row1"),
      guestEditor.cookie,
      { method: "PUT", body: { ok: true } },
    );
    expect(write.status).toBe(200);
    const readBack = (await (
      await req(SELF_HOSTED, R.dataDoc(id, "items", "row1"), owner.cookie)
    ).json()) as DataDoc;
    expect(readBack.data).toEqual({ ok: true });
    expect(readBack.outsider).toBe(true);

    // Viewer guest still gets refused on edits and editors-only live data
    expect(
      (
        await req(SELF_HOSTED, R.versions(id), guestViewer.cookie, {
          method: "POST",
          body: { title: "nope", format: "html", content: "<p>no</p>" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(SELF_HOSTED, R.artifact(id), guestViewer.cookie, {
          method: "PATCH",
          body: { title: "nope" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(
          SELF_HOSTED,
          R.dataDoc(id, "items", "row2"),
          guestViewer.cookie,
          { method: "PUT", body: { ok: false } },
        )
      ).status,
    ).toBe(403);
  });

  it("self-hosted guest with shared folder Editor access can edit pages and Live Docs inside the folder", async () => {
    const folderId = await insertFolder({
      spaceId: owner.userId,
      createdBy: owner.userId,
    });
    await insertShareRow({
      resourceId: folderId,
      granteeId: guestEditor.email,
      role: "editor",
      createdBy: owner.userId,
    });

    const pageId = await makeArtifact();
    const docId = await makeDoc();
    await SELF_HOSTED.DB.batch([
      SELF_HOSTED.DB.prepare(
        "update artifacts set folder_id = ? where id = ?",
      ).bind(folderId, pageId),
      SELF_HOSTED.DB.prepare(
        "update artifacts set folder_id = ? where id = ?",
      ).bind(folderId, docId),
    ]);

    // Page in shared folder: publish version, patch metadata, write live data
    expect(
      (
        await req(SELF_HOSTED, R.versions(pageId), guestEditor.cookie, {
          method: "POST",
          body: { title: "Folder v2", format: "html", content: "<p>v2</p>" },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await req(SELF_HOSTED, R.artifact(pageId), guestEditor.cookie, {
          method: "PATCH",
          body: { title: "Folder renamed" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req(
          SELF_HOSTED,
          R.dataDoc(pageId, "c", "d1"),
          guestEditor.cookie,
          { method: "PUT", body: { fromFolder: true } },
        )
      ).status,
    ).toBe(200);

    // Live Doc in shared folder: direct edit via /doc/ops, save version, restore version
    const editRes = await req(
      SELF_HOSTED,
      `/api/v1/artifacts/${docId}/doc/ops`,
      guestEditor.cookie,
      {
        method: "POST",
        body: {
          ops: [
            {
              op: "replace",
              quote: "Alpha paragraph.",
              with: "Updated by guest editor.",
            },
          ],
        },
      },
    );
    expect(editRes.status).toBe(200);

    const saveVer = await req(
      SELF_HOSTED,
      `/api/v1/artifacts/${docId}/doc/versions`,
      guestEditor.cookie,
      { method: "POST", body: { name: "Guest checkpoint" } },
    );
    expect(saveVer.status).toBe(201);

    const restoreDoc = await req(
      SELF_HOSTED,
      `/api/v1/artifacts/${docId}/doc/versions/1/restore`,
      guestEditor.cookie,
      { method: "POST" },
    );
    expect(restoreDoc.status).toBe(201);
  });

  it("self-hosted guest with Commenter share can suggest on Live Docs (and cannot direct-edit), while hosted guest Commenter cannot suggest", async () => {
    const docId = await makeDoc("Original sentence here.");
    await sharePage(docId, guestCommenter.email, "commenter");
    await sharePage(docId, guestViewer.email, "viewer");

    const suggestBody = {
      suggest: true,
      ops: [
        {
          op: "replace",
          quote: "Original sentence here.",
          with: "Suggested sentence here.",
        },
      ],
    };

    // Hosted guest Commenter -> rejected (capped)
    const hostedSuggest = await req(
      HOSTED,
      `/api/v1/artifacts/${docId}/doc/ops`,
      guestCommenter.cookie,
      { method: "POST", body: suggestBody },
    );
    expect([403, 404]).toContain(hostedSuggest.status);

    // Self-hosted guest Commenter -> direct edit refused (403), suggest allowed (200)
    const directEdit = await req(
      SELF_HOSTED,
      `/api/v1/artifacts/${docId}/doc/ops`,
      guestCommenter.cookie,
      {
        method: "POST",
        body: {
          ops: [
            {
              op: "replace",
              quote: "Original sentence here.",
              with: "Direct edit attempt.",
            },
          ],
        },
      },
    );
    expect(directEdit.status).toBe(403);

    const selfHostedSuggest = await req(
      SELF_HOSTED,
      `/api/v1/artifacts/${docId}/doc/ops`,
      guestCommenter.cookie,
      { method: "POST", body: suggestBody },
    );
    expect(selfHostedSuggest.status).toBe(200);
    expect(await selfHostedSuggest.json()).toMatchObject({
      ok: true,
      suggested: true,
    });

    // Self-hosted guest Viewer -> suggest refused (403)
    const viewerSuggest = await req(
      SELF_HOSTED,
      `/api/v1/artifacts/${docId}/doc/ops`,
      guestViewer.cookie,
      { method: "POST", body: suggestBody },
    );
    expect(viewerSuggest.status).toBe(403);
  });

  it("self-hosted guests still cannot access team artifacts, allMembersRole spaces, root creation, personal copy, personal folders, or admin routes", async () => {
    const teamId = await makeArtifact({ visibility: "team" });
    expect(
      (await req(SELF_HOSTED, R.artifact(teamId), guestStranger.cookie)).status,
    ).toBe(404);

    // Shared space with allMembersRole = editor: guest still gets 404
    const spaceId = newId();
    const spaceArtId = await makeArtifact({ visibility: "private" });
    await SELF_HOSTED.DB.batch([
      SELF_HOSTED.DB.prepare(
        "insert into spaces (id, kind, name, all_members_role, public_links, created_at) values (?, 'shared', ?, 'editor', 1, 1)",
      ).bind(spaceId, `AllMem-${tag}`),
      SELF_HOSTED.DB.prepare(
        "update artifacts set space_id = ? where id = ?",
      ).bind(spaceId, spaceArtId),
    ]);
    const spacesEnv = { ...SELF_HOSTED, FEATURES: "spaces" } as Env;
    expect(
      (await req(spacesEnv, R.artifact(spaceArtId), guestStranger.cookie))
        .status,
    ).toBe(404);

    // Cannot create new top-level artifact -> 403 space_forbidden
    const createArt = await req(SELF_HOSTED, R.artifacts, guestEditor.cookie, {
      method: "POST",
      body: { title: "Rogue", format: "markdown", content: "hi" },
    });
    expect(createArt.status).toBe(403);

    // Cannot reserve new upload without artifactId -> 403
    const createUpload = await req(SELF_HOSTED, R.uploads, guestEditor.cookie, {
      method: "POST",
      body: { path: "index.html", size: 10 },
    });
    expect(createUpload.status).toBe(403);

    // Cannot copy shared artifact into personal space -> 404
    const sharedId = await makeArtifact();
    await sharePage(sharedId, guestEditor.email, "editor");
    const copyRes = await req(
      SELF_HOSTED,
      `/api/v1/artifacts/${sharedId}/copy`,
      guestEditor.cookie,
      { method: "POST", body: {} },
    );
    expect(copyRes.status).toBe(404);

    // Cannot create personal folder -> 404 (refused at route gate before body parse)
    const makeFld = await req(SELF_HOSTED, R.folders, guestEditor.cookie, {
      method: "POST",
      body: { name: "Guest Folder" },
    });
    expect(makeFld.status).toBe(404);

    // Self-hosted guest Editor cannot unlink an artifact's linked agent -> 403
    const unlinkRes = await req(
      SELF_HOSTED,
      R.artifactLinkedAgent(sharedId),
      guestEditor.cookie,
      { method: "PUT", body: { agentKey: null } },
    );
    expect(unlinkRes.status).toBe(403);

    // Self-hosted guest Editor on a native Slides deck cannot start a live presentation -> 403
    const { id: slidesId } = await publish(
      SELF_HOSTED,
      owner.member,
      {
        title: `Slides-${tag}`,
        format: "slides",
        entry: "index.html",
        files: {
          "index.html":
            "<!doctype html><html><body><section>Slide 1</section></body></html>",
          "slides.json": JSON.stringify({
            schemaVersion: 1,
            assets: [],
            slides: [{ id: "cover", title: "Cover", text: "Slide 1", alt: [] }],
          }),
        },
        visibility: "private",
      },
      null,
      undefined,
      "create",
    );
    await sharePage(slidesId, guestEditor.email, "editor");
    const presentRes = await req(
      SELF_HOSTED,
      R.presentation(slidesId),
      guestEditor.cookie,
      { method: "POST", body: { action: "start", slideIndex: 0 } },
    );
    expect(presentRes.status).toBe(403);

    // Workspace admin/settings/members routes -> 404/403
    expect((await req(SELF_HOSTED, R.members, guestEditor.cookie)).status).toBe(
      404,
    );
    expect(
      (await req(SELF_HOSTED, R.settings, guestEditor.cookie)).status,
    ).toBe(404);
    expect(
      (
        await req(SELF_HOSTED, R.settings, guestEditor.cookie, {
          method: "PATCH",
          body: { name: "Hacked" },
        })
      ).status,
    ).toBe(404);
  });

  it("self-hosted guest owning a legacy personal folder is refused across all personal-folder operations and reports Folder.can.* === false", async () => {
    const f1 = await insertFolder({
      spaceId: guestEditor.userId,
      createdBy: guestEditor.userId,
      name: `LegacyF1-${tag}`,
    });
    const f2 = await insertFolder({
      spaceId: guestEditor.userId,
      createdBy: guestEditor.userId,
      name: `LegacyF2-${tag}`,
    });
    const trashedF = await insertFolder({
      spaceId: guestEditor.userId,
      createdBy: guestEditor.userId,
      name: `LegacyTrash-${tag}`,
      deletedAt: Date.now() - 1000,
    });
    const ownedArtId = newId();
    await SELF_HOSTED.DB.prepare(
      `insert into artifacts (id, owner_id, space_id, title, format, visibility, current_version, created_at, updated_at)
       values (?, ?, ?, 'Legacy Guest Page', 'markdown', 'private', 1, 1, 1)`,
    )
      .bind(ownedArtId, guestEditor.userId, guestEditor.userId)
      .run();

    // Folder detail reports all can.* === false for a guest
    const detailRes = await req(SELF_HOSTED, R.folder(f1), guestEditor.cookie);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      can: Record<string, boolean>;
    };
    expect(detail.can).toEqual({
      rename: false,
      move: false,
      share: false,
      trash: false,
      createFolder: false,
      createPage: false,
    });

    // Rename, trash, restore, move, merge, share, artifact-folder all refused (404)
    expect(
      (
        await req(SELF_HOSTED, R.folder(f1), guestEditor.cookie, {
          method: "PATCH",
          body: { name: "Renamed" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(SELF_HOSTED, R.trashFolder(f1), guestEditor.cookie, {
          method: "POST",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(SELF_HOSTED, R.restoreFolder(trashedF), guestEditor.cookie, {
          method: "POST",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(SELF_HOSTED, R.moveFolder(f1), guestEditor.cookie, {
          method: "POST",
          body: { parentId: f2 },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(SELF_HOSTED, R.mergeFolder(f1), guestEditor.cookie, {
          method: "POST",
          body: { targetFolderId: f2 },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(SELF_HOSTED, R.folderShares(f1), guestEditor.cookie, {
          method: "PUT",
          body: { email: owner.email, role: "viewer" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(
          SELF_HOSTED,
          R.moveArtifactFolder(ownedArtId),
          guestEditor.cookie,
          { method: "POST", body: { folderId: f1 } },
        )
      ).status,
    ).toBe(404);

    // Project links refused (403/404) and list returns empty
    expect([403, 404]).toContain(
      (
        await req(SELF_HOSTED, R.folderProjectLinks, guestEditor.cookie, {
          method: "PUT",
          body: { namespace: "ns-test", folderId: f1 },
        })
      ).status,
    );
    expect([403, 404]).toContain(
      (
        await req(SELF_HOSTED, R.folderProjectBackfill, guestEditor.cookie, {
          method: "POST",
          body: { namespace: "ns-test", folderId: f1 },
        })
      ).status,
    );
    expect([403, 404]).toContain(
      (
        await req(
          SELF_HOSTED,
          `${R.folderProjectLinks}?namespace=ns-test`,
          guestEditor.cookie,
          { method: "DELETE" },
        )
      ).status,
    );
    const linksRes = await req(
      SELF_HOSTED,
      R.folderProjectLinks,
      guestEditor.cookie,
    );
    expect(linksRes.status).toBe(200);
    expect(await linksRes.json()).toEqual({ items: [], unfiledCounts: {} });

    // Trashed folders list returns empty for guest
    const trashListRes = await req(SELF_HOSTED, R.trash, guestEditor.cookie);
    expect(trashListRes.status).toBe(200);
    expect(await trashListRes.json()).toEqual({
      items: [],
      nextCursor: null,
      folders: [],
      nextFolderCursor: null,
    });
  });

  it("self-hosted guests (demoted personal owners and shared-space manager-mapped guests) see empty trash, 404 on shared-space trash, manageMappings=false, suppressed pending pushes, and 404 on memory-always-on", async () => {
    const spacesEnv = {
      ...SELF_HOSTED,
      FEATURES: "spaces",
      FLAG_OVERRIDES: `${SELF_HOSTED.FLAG_OVERRIDES},memory.enabled=true`,
    } as Env;

    // 1a. Demoted self-hosted guest with trashed personal artifact & trashed personal folder
    const demoted = await mk("g5619-demoted", "member");
    const demotedArtId = newId();
    const now = Date.now();
    await SELF_HOSTED.DB.prepare(
      `insert into artifacts (id, owner_id, space_id, title, format, visibility, current_version, created_at, updated_at, deleted_at)
       values (?, ?, ?, 'Demoted Trashed Page', 'markdown', 'private', 1, ?, ?, ?)`,
    )
      .bind(
        demotedArtId,
        demoted.userId,
        demoted.userId,
        now - 5000,
        now - 5000,
        now - 1000,
      )
      .run();
    const demotedTrashedF = await insertFolder({
      spaceId: demoted.userId,
      createdBy: demoted.userId,
      name: `DemotedTrashedF-${tag}`,
      deletedAt: now - 1000,
    });
    await SELF_HOSTED.DB.prepare(
      "update folders set deleted_via = ? where id = ?",
    )
      .bind(demotedTrashedF, demotedTrashedF)
      .run();

    // Also enroll a push subscription + open ask + pending push BEFORE demotion
    const kp = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const pubRaw = new Uint8Array(
      (await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer,
    );
    const authBytes = crypto.getRandomValues(new Uint8Array(16));
    const pushArtId = await makeArtifact({ comments: "everyone" });
    await sharePage(pushArtId, demoted.email, "editor");
    const askCommentId = newId();
    await SELF_HOSTED.DB.batch([
      SELF_HOSTED.DB.prepare(
        `insert into push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
         values (?, ?, ?, ?, ?, ?)`,
      ).bind(
        newId(),
        demoted.userId,
        `https://fcm.googleapis.com/fcm/send/${newId()}`,
        b64u(pubRaw),
        b64u(authBytes),
        now - 5000,
      ),
      SELF_HOSTED.DB.prepare(
        `insert into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, question, asked_at)
         values (?, 'th1', ?, ?, 1, 'Ready to ship?', ?)`,
      ).bind(
        pushArtId,
        askCommentId,
        demoted.userId,
        new Date(now).toISOString(),
      ),
      SELF_HOSTED.DB.prepare(
        `insert into push_pending (id, user_id, key, kind, artifact_id, thread_id, asker_name, excerpt, send_after, created_at)
         values (?, ?, ?, 'ask', ?, 'th1', 'Scout', 'Ready to ship?', ?, ?)`,
      ).bind(
        newId(),
        demoted.userId,
        `ask:${askCommentId}`,
        pushArtId,
        now - 1000,
        now - 1000,
      ),
      // Demote member -> guest
      SELF_HOSTED.DB.prepare(
        "update users set role = 'guest' where id = ?",
      ).bind(demoted.userId),
    ]);

    // Demoted guest: GET /api/v1/trash returns empty items & folders
    const demotedTrashRes = await req(SELF_HOSTED, R.trash, demoted.cookie);
    expect(demotedTrashRes.status).toBe(200);
    expect(await demotedTrashRes.json()).toEqual({
      items: [],
      nextCursor: null,
      folders: [],
      nextFolderCursor: null,
    });

    // Demoted guest: pending push is suppressed (stillWanted returns [])
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("", { status: 201 }));
    try {
      const pushResult = await deliverMemberPush(
        SELF_HOSTED,
        demoted.userId,
        now,
      );
      expect(pushResult.sent).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }

    // 1b + 3. Shared-space manager-mapped self-hosted guest
    const mgrGuest = await mk("g5619-spmgr", "guest");
    const sharedSpaceId = newId();
    const sharedTrashedArtId = newId();
    await SELF_HOSTED.DB.batch([
      SELF_HOSTED.DB.prepare(
        "insert into spaces (id, kind, name, public_links, created_at) values (?, 'shared', ?, 1, 1)",
      ).bind(sharedSpaceId, `GuestMgrSpace-${tag}`),
      SELF_HOSTED.DB.prepare(
        "insert into space_members (space_id, user_id, role, source, created_at) values (?, ?, 'manager', 'manual', 1)",
      ).bind(sharedSpaceId, mgrGuest.userId),
      SELF_HOSTED.DB.prepare(
        `insert into artifacts (id, owner_id, space_id, title, format, visibility, current_version, created_at, updated_at, deleted_at)
         values (?, ?, ?, 'Shared Trashed Page', 'markdown', 'private', 1, ?, ?, ?)`,
      ).bind(
        sharedTrashedArtId,
        owner.userId,
        sharedSpaceId,
        now - 5000,
        now - 5000,
        now - 1000,
      ),
    ]);
    const sharedTrashedF = await insertFolder({
      spaceId: sharedSpaceId,
      createdBy: owner.userId,
      name: `SharedTrashedF-${tag}`,
      deletedAt: now - 1000,
    });
    await SELF_HOSTED.DB.prepare(
      "update folders set deleted_via = ? where id = ?",
    )
      .bind(sharedTrashedF, sharedTrashedF)
      .run();

    // Shared-space manager-mapped guest: GET /api/v1/trash returns empty items & folders
    const mgrTrashRes = await req(spacesEnv, R.trash, mgrGuest.cookie);
    expect(mgrTrashRes.status).toBe(200);
    expect(await mgrTrashRes.json()).toEqual({
      items: [],
      nextCursor: null,
      folders: [],
      nextFolderCursor: null,
    });

    // GET /api/v1/trash?spaceId=<sharedSpaceId> -> 404
    const mgrScopedTrashRes = await req(
      spacesEnv,
      `${R.trash}?spaceId=${encodeURIComponent(sharedSpaceId)}`,
      mgrGuest.cookie,
    );
    expect(mgrScopedTrashRes.status).toBe(404);

    // Direct listTrashedFolders guard also returns empty for shared-space manager-mapped guest
    expect(
      await listTrashedFolders(spacesEnv, callerOf(mgrGuest.member)),
    ).toEqual({ folders: [], nextCursor: null });
    expect(
      await listTrashedFolders(spacesEnv, callerOf(mgrGuest.member), {
        spaceId: sharedSpaceId,
      }),
    ).toEqual({ folders: [], nextCursor: null });

    // Space detail & list report can.manageMappings === false for manager-mapped guest
    const spRes = await req(spacesEnv, R.space(sharedSpaceId), mgrGuest.cookie);
    expect(spRes.status).toBe(200);
    const spBody = (await spRes.json()) as {
      can: { manageMappings: boolean };
    };
    expect(spBody.can.manageMappings).toBe(false);

    const spacesListRes = await req(spacesEnv, R.spaces, mgrGuest.cookie);
    expect(spacesListRes.status).toBe(200);
    const spacesList = (await spacesListRes.json()) as {
      items: Array<{ id: string; can: { manageMappings: boolean } }>;
    };
    const listed = spacesList.items.find((s) => s.id === sharedSpaceId);
    expect(listed?.can.manageMappings).toBe(false);

    // 4. POST /api/v1/artifacts/:id/memory-always-on -> 404 for self-hosted guest
    // (both with malformed body before schema validation AND on a legacy personal memory item)
    const memFolderId = await insertFolder({
      spaceId: demoted.userId,
      createdBy: demoted.userId,
      name: "Memory",
      kind: "sealed",
    });
    const legacyMemArtId = newId();
    await SELF_HOSTED.DB.prepare(
      `insert into artifacts (id, owner_id, space_id, folder_id, title, format, visibility, current_version, created_at, updated_at)
       values (?, ?, ?, ?, 'Legacy Memory', 'markdown', 'private', 1, ?, ?)`,
    )
      .bind(
        legacyMemArtId,
        demoted.userId,
        demoted.userId,
        memFolderId,
        now - 5000,
        now - 5000,
      )
      .run();

    const malformedMemRes = await req(
      spacesEnv,
      `/api/v1/artifacts/${legacyMemArtId}/memory-always-on`,
      demoted.cookie,
      { method: "POST", body: { bogus: "not-boolean" } },
    );
    expect(malformedMemRes.status).toBe(404);

    const validMemRes = await req(
      spacesEnv,
      `/api/v1/artifacts/${legacyMemArtId}/memory-always-on`,
      demoted.cookie,
      { method: "POST", body: { alwaysOn: true } },
    );
    expect(validMemRes.status).toBe(404);
  });

  it("hosted (HOSTED=1) keeps guest Editor shares 100% capped at viewer across all edit paths", async () => {
    const id = await makeArtifact();
    const docId = await makeDoc("Hosted doc text.");
    await sharePage(id, guestEditor.email, "editor");
    await sharePage(docId, guestEditor.email, "editor");

    const summary = (await (
      await req(HOSTED, R.artifact(id), guestEditor.cookie)
    ).json()) as ArtifactSummary;
    expect(summary.access).toBe("viewer");
    expect(summary.can).toMatchObject({
      edit: false,
      dataWrite: false,
      comment: false,
    });

    expect(
      (
        await req(HOSTED, R.versions(id), guestEditor.cookie, {
          method: "POST",
          body: { title: "v2", format: "html", content: "<p>v2</p>" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(HOSTED, R.artifact(id), guestEditor.cookie, {
          method: "PATCH",
          body: { title: "Renamed" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(HOSTED, R.restoreVersion(id, 1), guestEditor.cookie, {
          method: "POST",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(HOSTED, R.dataDoc(id, "c", "d1"), guestEditor.cookie, {
          method: "PUT",
          body: { x: 1 },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(
          HOSTED,
          `/api/v1/artifacts/${docId}/doc/ops`,
          guestEditor.cookie,
          {
            method: "POST",
            body: {
              ops: [{ op: "replace", quote: "Hosted doc text.", with: "Nope" }],
            },
          },
        )
      ).status,
    ).toBe(404);
  });
});
