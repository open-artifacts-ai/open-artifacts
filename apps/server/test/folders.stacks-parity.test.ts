// #1499 Slice 2A: SpaceSheep "Stacks" Parity behind Quonfig `folders.enabled`:
// - Smart folder suggest & auto-filing (including strict sealed-folder exclusion)
// - Artifact summary folder ref & breadcrumb for viewer title folder pill (Rule 10)
// - Same-space normal-folder merge + bounded signed Undo (preview, authz, sealed/cross-user refusal)
import { env } from "cloudflare:workers";
import {
  type AccessChangePreview,
  type ArtifactSummary,
  type Folder,
  type FolderChildren,
  type MergeFolderResult,
  newId,
  R,
  type SuggestFolderResult,
  type UndoMergeFolderResult,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { withCred } from "../src/auth/cred.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { requestDrainer } from "../src/runtime/revoke-outbox.js";
import {
  createSealedFolder,
  createSealedPage,
  undoMergeFolder,
} from "../src/services/folders.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";
import { APP, callWorker, MCP_URL, oauthToken } from "./mcp-helpers.js";

const app = createApp();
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
const ownerEmail = `stacks-owner-${tag}@t.test`;
const otherEmail = `stacks-other-${tag}@t.test`;
let ownerCookie: string;
let ownerId: string;
let ownerPat: string;
let otherCookie: string;
let otherId: string;
let spaceId: string;

async function makeFolderApi(
  cookie: string,
  body: { name: string; parentId?: string; spaceId?: string },
) {
  const r = await api(app, R.folders, cookie, { method: "POST", body }, ON);
  expect(r.status).toBe(201);
  return (await r.json()) as Folder;
}

async function makePage(
  cookie: string,
  body: {
    title: string;
    description?: string;
    folderId?: string;
    folderPath?: string;
    autoFile?: boolean;
    spaceId?: string;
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
        ...body,
      },
    },
    ON,
  );
  return r;
}

beforeAll(async () => {
  const o = await login(ownerEmail, "owner");
  ownerCookie = o.cookie;
  ownerId = o.userId;
  const pat = await createPat(ON, ownerId, `stacks-pat-${tag}`);
  ownerPat = pat.token;

  const u2 = await login(otherEmail, "member");
  otherCookie = u2.cookie;
  otherId = u2.userId;

  const sp = await api(
    app,
    R.spaces,
    ownerCookie,
    { method: "POST", body: { name: `Stacks Team ${tag}` } },
    ON,
  );
  expect(sp.status).toBe(201);
  spaceId = ((await sp.json()) as { id: string }).id;

  // Add other user as an Editor (not Manager) in the shared space.
  const addEd = await api(
    app,
    R.spaceMember(spaceId, otherId),
    ownerCookie,
    { method: "PUT", body: { role: "editor" } },
    ON,
  );
  expect(addEd.status).toBe(200);
});

describe("Folders Slice 2A — Stacks Parity (#1499)", () => {
  describe("Feature flag gating (folders.enabled=false)", () => {
    it("fails closed with 404 on suggest, merge, undo, folderPath, and autoFile when flag is off", async () => {
      const f1 = await makeFolderApi(ownerCookie, { name: `FlagSrc-${tag}` });
      const f2 = await makeFolderApi(ownerCookie, { name: `FlagDst-${tag}` });

      const rSuggest = await api(
        app,
        R.suggestFolder,
        ownerCookie,
        { method: "POST", body: { title: "Roadmap" } },
        OFF,
      );
      expect(rSuggest.status).toBe(404);

      const rMerge = await api(
        app,
        R.mergeFolder(f1.id),
        ownerCookie,
        { method: "POST", body: { targetFolderId: f2.id } },
        OFF,
      );
      expect(rMerge.status).toBe(404);

      const rUndo = await api(
        app,
        R.undoMergeFolder,
        ownerCookie,
        { method: "POST", body: { undoToken: "invalid.token" } },
        OFF,
      );
      expect(rUndo.status).toBe(404);

      const rPath = await api(
        app,
        R.artifacts,
        ownerCookie,
        {
          method: "POST",
          body: {
            title: "Off path",
            format: "markdown",
            content: "# hi",
            folderPath: f1.name,
          },
        },
        OFF,
      );
      expect(rPath.status).toBe(404);

      const rAuto = await api(
        app,
        R.artifacts,
        ownerCookie,
        {
          method: "POST",
          body: {
            title: "Off auto",
            format: "markdown",
            content: "# hi",
            autoFile: true,
          },
        },
        OFF,
      );
      expect(rAuto.status).toBe(404);
    });

    it("MCP suggest_folder returns a clean disabled error when folders.enabled is off", async () => {
      const { accessToken } = await oauthToken(
        ownerEmail,
        "Stacks Agent",
        { cookie: ownerCookie, userId: ownerId },
        OFF,
      );
      const res = await callWorker(
        new Request(MCP_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Origin: APP,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "suggest_folder", arguments: { title: "RFC" } },
          }),
        }),
        OFF,
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
      const body = JSON.parse(dataLine ? dataLine.slice(6) : text) as {
        result: { isError?: boolean; content: { text: string }[] };
      };
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0]?.text).toMatch(/not enabled/i);
    });
  });

  describe("Smart folder suggest & auto-filing (with sealed-folder exclusion)", () => {
    let engFolder: Folder;
    let rfcFolder: Folder;
    let designFolder: Folder;
    let sealedFolderId: string;

    beforeAll(async () => {
      engFolder = await makeFolderApi(ownerCookie, { name: "Engineering" });
      rfcFolder = await makeFolderApi(ownerCookie, {
        name: "RFCs",
        parentId: engFolder.id,
      });
      designFolder = await makeFolderApi(ownerCookie, { name: "Design" });

      // Seed a page in Design so page-title similarity is also exercised.
      const p = await makePage(ownerCookie, {
        title: "Typography Token Scale",
        folderId: designFolder.id,
      });
      expect(p.status).toBe(201);

      // Create a sealed Memory folder and a sealed page inside it.
      const ownerMember = await getUser(ON, ownerId);
      if (!ownerMember) throw new Error("expected ownerMember");
      const sealed = await createSealedFolder(ON, ownerId, null, "Memory");
      sealedFolderId = sealed.id;
      await createSealedPage(ON, ownerMember, sealed.id, {
        title: "Memory Architecture Notes",
        format: "markdown",
        content: "# Private memory",
      });
    });

    it("suggests matching normal folders and contextual new-folder name", async () => {
      const r = await api(
        app,
        R.suggestFolder,
        ownerCookie,
        {
          method: "POST",
          body: {
            title: "RFCs: Distributed Queueing",
            description: "Engineering proposal for worker queues",
          },
        },
        ON,
      );
      expect(r.status).toBe(200);
      const data = (await r.json()) as SuggestFolderResult;
      expect(data.suggestions.length).toBeGreaterThan(0);
      expect(data.suggestions[0]?.folder.id).toBe(rfcFolder.id);
      expect(data.suggestions[0]?.path).toBe("Engineering / RFCs");
      expect(data.suggestions[0]?.score).toBeGreaterThanOrEqual(0.7);
      expect(data.suggestedNewName).toBe("RFCs");
    });

    it("STRICTLY excludes sealed folders from suggestions even on exact name + page match", async () => {
      const r = await api(
        app,
        R.suggestFolder,
        ownerCookie,
        {
          method: "POST",
          body: {
            title: "Memory Architecture Notes",
            description: "Memory folder secret",
          },
        },
        ON,
      );
      expect(r.status).toBe(200);
      const data = (await r.json()) as SuggestFolderResult;
      const ids = data.suggestions.map((s) => s.folder.id);
      expect(ids).not.toContain(sealedFolderId);
      expect(
        data.suggestions.every((s) => s.folder.name.toLowerCase() !== "memory"),
      ).toBe(true);
    });

    it("files into nested normal folder via folderPath and refuses sealed folderPath with 404", async () => {
      const ok = await makePage(ownerCookie, {
        title: "Queue Backpressure RFC",
        folderPath: "Engineering/RFCs",
      });
      expect(ok.status).toBe(201);
      const created = (await ok.json()) as { id: string };

      const summaryRes = await api(
        app,
        R.artifact(created.id),
        ownerCookie,
        {},
        ON,
      );
      expect(summaryRes.status).toBe(200);
      const summary = (await summaryRes.json()) as ArtifactSummary;
      expect(summary.folder?.id).toBe(rfcFolder.id);
      expect(summary.folderBreadcrumb?.map((b) => b.name)).toEqual([
        "Engineering",
        "RFCs",
      ]);

      // Sealed folder path must fail closed with 404.
      const sealedAttempt = await makePage(ownerCookie, {
        title: "Attempt into Memory",
        folderPath: "Memory",
      });
      expect(sealedAttempt.status).toBe(404);
    });

    it("auto-files confident matches into normal folders and NEVER into sealed folders", async () => {
      // Confident match -> Engineering / RFCs
      const autoHit = await makePage(ownerCookie, {
        title: "RFCs: Storage Sharding",
        autoFile: true,
      });
      expect(autoHit.status).toBe(201);
      const hitId = ((await autoHit.json()) as { id: string }).id;
      const hitSummary = (await (
        await api(app, R.artifact(hitId), ownerCookie, {}, ON)
      ).json()) as ArtifactSummary;
      expect(hitSummary.folder?.id).toBe(rfcFolder.id);

      // Exact match to sealed "Memory" -> must stay unfiled at root (never sealed!)
      const autoSealed = await makePage(ownerCookie, {
        title: "Memory Architecture Notes Copy",
        autoFile: true,
      });
      expect(autoSealed.status).toBe(201);
      const sealedId = ((await autoSealed.json()) as { id: string }).id;
      const sealedSummary = (await (
        await api(app, R.artifact(sealedId), ownerCookie, {}, ON)
      ).json()) as ArtifactSummary;
      expect(sealedSummary.folder).toBeUndefined();
    });

    it("refuses cross-user suggest on another person's personal space (404)", async () => {
      const r = await api(
        app,
        R.suggestFolder,
        otherCookie,
        {
          method: "POST",
          body: { title: "Engineering", spaceId: ownerId },
        },
        ON,
      );
      expect(r.status).toBe(404);
    });
  });

  describe("Viewer folder pill metadata (GET /api/v1/artifacts/:id)", () => {
    it("exposes folder + breadcrumb when folders.enabled is on and caller has folder access, and omits when off or direct-share only", async () => {
      const f = await makeFolderApi(ownerCookie, { name: `PillFolder-${tag}` });
      const pRes = await makePage(ownerCookie, {
        title: "Pill Page",
        folderId: f.id,
      });
      expect(pRes.status).toBe(201);
      const pageId = ((await pRes.json()) as { id: string }).id;

      // Owner with flag ON sees folder + breadcrumb.
      const ownerOn = (await (
        await api(app, R.artifact(pageId), ownerCookie, {}, ON)
      ).json()) as ArtifactSummary;
      expect(ownerOn.folder).toEqual({
        id: f.id,
        name: f.name,
        parentId: null,
      });
      expect(ownerOn.folderBreadcrumb?.length).toBe(1);
      expect(ownerOn.folderSealed).toBeUndefined();

      // Owner with flag OFF sees no folder metadata.
      const ownerOff = (await (
        await api(app, R.artifact(pageId), ownerCookie, {}, OFF)
      ).json()) as ArtifactSummary;
      expect(ownerOff.folder).toBeUndefined();
      expect(ownerOff.folderBreadcrumb).toBeUndefined();

      // Direct page share to otherUser (no folder share): Rule 10 hides folder ref!
      const sh = await api(
        app,
        R.shares(pageId),
        ownerCookie,
        { method: "PUT", body: { email: otherEmail, role: "viewer" } },
        ON,
      );
      expect(sh.status).toBe(200);
      const otherSummary = (await (
        await api(app, R.artifact(pageId), otherCookie, {}, ON)
      ).json()) as ArtifactSummary;
      expect(otherSummary.folder).toBeUndefined();
      expect(otherSummary.folderBreadcrumb).toBeUndefined();
    });
  });

  describe("Folder merge + bounded signed Undo", () => {
    it("merges normal folder A into B (artifacts + subfolders), returns undoToken, and cleanly undoes once", async () => {
      const src = await makeFolderApi(ownerCookie, { name: `MergeSrc-${tag}` });
      const dst = await makeFolderApi(ownerCookie, { name: `MergeDst-${tag}` });
      const child = await makeFolderApi(ownerCookie, {
        name: `MergeChild-${tag}`,
        parentId: src.id,
      });
      const p1 = (
        (await (
          await makePage(ownerCookie, {
            title: "Merge Page 1",
            folderId: src.id,
          })
        ).json()) as { id: string }
      ).id;
      const p2 = (
        (await (
          await makePage(ownerCookie, {
            title: "Merge Page 2",
            folderId: src.id,
          })
        ).json()) as { id: string }
      ).id;
      const pChild = (
        (await (
          await makePage(ownerCookie, {
            title: "Child Page",
            folderId: child.id,
          })
        ).json()) as { id: string }
      ).id;

      // Step 1: Preview
      const prevRes = await api(
        app,
        R.mergeFolder(src.id),
        ownerCookie,
        { method: "POST", body: { targetFolderId: dst.id } },
        ON,
      );
      expect(prevRes.status).toBe(200);
      const preview = (await prevRes.json()) as AccessChangePreview;
      expect(preview.preview).toBe(true);
      expect(preview.confirmToken).toBeTruthy();

      // PAT (non-interactive) cannot commit merge.
      const patCommit = await app.request(
        R.mergeFolder(src.id),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ownerPat}`,
            "Content-Type": "application/json",
            "X-OA-Request": "1",
          },
          body: JSON.stringify({
            targetFolderId: dst.id,
            confirmToken: preview.confirmToken,
          }),
        },
        ON,
      );
      expect(patCommit.status).toBe(403);

      // Step 2: Interactive commit
      const commitRes = await api(
        app,
        R.mergeFolder(src.id),
        ownerCookie,
        {
          method: "POST",
          body: {
            targetFolderId: dst.id,
            confirmToken: preview.confirmToken,
          },
        },
        ON,
      );
      expect(commitRes.status).toBe(200);
      const merged = (await commitRes.json()) as MergeFolderResult;
      expect(merged.targetFolder.id).toBe(dst.id);
      expect(merged.mergedFolderId).toBe(src.id);
      expect(merged.movedArtifacts).toBe(2);
      expect(merged.movedSubfolders).toBe(1);
      expect(merged.undoToken).toBeTruthy();
      expect(merged.undoExpiresAt).toBeTruthy();

      // Verify source is trashed (404 on GET) and dst now holds p1, p2, child (with pChild intact).
      const srcAfter = await api(app, R.folder(src.id), ownerCookie, {}, ON);
      expect(srcAfter.status).toBe(404);

      const dstKids = (await (
        await api(app, R.folderChildren(dst.id), ownerCookie, {}, ON)
      ).json()) as FolderChildren;
      expect(dstKids.folders.map((f) => f.id)).toContain(child.id);
      expect(dstKids.items.map((a) => a.id).sort()).toEqual([p1, p2].sort());

      const childSummary = (await (
        await api(app, R.artifact(pChild), ownerCookie, {}, ON)
      ).json()) as ArtifactSummary;
      expect(childSummary.folderBreadcrumb?.map((b) => b.id)).toEqual([
        dst.id,
        child.id,
      ]);

      // Cross-user cannot use owner's undoToken (403).
      const stolenUndo = await api(
        app,
        R.undoMergeFolder,
        otherCookie,
        { method: "POST", body: { undoToken: merged.undoToken } },
        ON,
      );
      expect(stolenUndo.status).toBe(403);

      // Step 3: Owner undoes merge cleanly.
      const undoRes = await api(
        app,
        R.undoMergeFolder,
        ownerCookie,
        { method: "POST", body: { undoToken: merged.undoToken } },
        ON,
      );
      expect(undoRes.status).toBe(200);
      const undone = (await undoRes.json()) as UndoMergeFolderResult;
      expect(undone.restoredFolder.id).toBe(src.id);
      expect(undone.restoredArtifacts).toBe(2);
      expect(undone.restoredSubfolders).toBe(1);

      // Verify items and child subfolder are back in src with intact breadcrumbs.
      const srcKids = (await (
        await api(app, R.folderChildren(src.id), ownerCookie, {}, ON)
      ).json()) as FolderChildren;
      expect(srcKids.folders.map((f) => f.id)).toContain(child.id);
      expect(srcKids.items.map((a) => a.id).sort()).toEqual([p1, p2].sort());

      const childRestoredSummary = (await (
        await api(app, R.artifact(pChild), ownerCookie, {}, ON)
      ).json()) as ArtifactSummary;
      expect(childRestoredSummary.folderBreadcrumb?.map((b) => b.id)).toEqual([
        src.id,
        child.id,
      ]);

      // Replay of same undoToken fails cleanly with 409 conflict.
      const replay = await api(
        app,
        R.undoMergeFolder,
        ownerCookie,
        { method: "POST", body: { undoToken: merged.undoToken } },
        ON,
      );
      expect(replay.status).toBe(409);
    });

    it("invalidates a stale merge preview when a descendant page title or version changes without altering access", async () => {
      const src = await makeFolderApi(ownerCookie, {
        name: `MergeStaleSrc-${tag}`,
      });
      const child = await makeFolderApi(ownerCookie, {
        name: `MergeStaleChild-${tag}`,
        parentId: src.id,
      });
      const dst = await makeFolderApi(ownerCookie, {
        name: `MergeStaleDst-${tag}`,
      });
      const pChild = (
        (await (
          await makePage(ownerCookie, {
            title: `MergeStalePage-${tag}`,
            folderId: child.id,
          })
        ).json()) as { id: string }
      ).id;

      // Step 1: Preview merging src into dst.
      const previewRes = await api(
        app,
        R.mergeFolder(src.id),
        ownerCookie,
        { method: "POST", body: { targetFolderId: dst.id } },
        ON,
      );
      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as AccessChangePreview;
      expect(preview.confirmToken).toBeTruthy();

      // Edit descendant page title & version without touching any shares/access.
      await env.DB.prepare(
        "update artifacts set title = ?, current_version = current_version + 1 where id = ?",
      )
        .bind(`EditedDescendant-${tag}`, pChild)
        .run();

      // Step 2: Old merge token must be rejected as 409 preview_stale.
      const staleCommit = await api(
        app,
        R.mergeFolder(src.id),
        ownerCookie,
        {
          method: "POST",
          body: {
            targetFolderId: dst.id,
            confirmToken: preview.confirmToken,
          },
        },
        ON,
      );
      expect(staleCommit.status).toBe(409);
      const body = (await staleCommit.json()) as {
        error?: { code?: string };
      };
      expect(body.error?.code).toBe("preview_stale");

      // Source folder was NOT trashed and descendant page stayed under child.
      const srcStillLive = await api(
        app,
        R.folder(src.id),
        ownerCookie,
        {},
        ON,
      );
      expect(srcStillLive.status).toBe(200);
      const childRow = await env.DB.prepare(
        "select parent_id from folders where id = ?",
      )
        .bind(child.id)
        .first<{ parent_id: string | null }>();
      expect(childRow?.parent_id).toBe(src.id);
    });

    it("refuses merging sealed folders, cross-space folders, self/descendant cycles, and unauthorized editors", async () => {
      const normal = await makeFolderApi(ownerCookie, { name: `Norm-${tag}` });
      const sub = await makeFolderApi(ownerCookie, {
        name: `Sub-${tag}`,
        parentId: normal.id,
      });
      const teamA = await makeFolderApi(ownerCookie, {
        name: `TeamA-${tag}`,
        spaceId,
      });
      const teamB = await makeFolderApi(ownerCookie, {
        name: `TeamB-${tag}`,
        spaceId,
      });

      // Find the owner's sealed Memory folder created earlier (visible when memory.enabled=true).
      const ON_MEMORY = {
        ...ON,
        FLAG_OVERRIDES: "folders.enabled=true,memory.enabled=true",
      } as Env;
      const topOffRes = await api(app, R.folders, ownerCookie, {}, ON);
      const topOff = (await topOffRes.json()) as { items: Folder[] };
      expect(topOff.items.find((f) => f.kind === "sealed")).toBeUndefined();

      const topRes = await api(app, R.folders, ownerCookie, {}, ON_MEMORY);
      const top = (await topRes.json()) as { items: Folder[] };
      const sealed = top.items.find((f) => f.kind === "sealed");
      if (!sealed) throw new Error("expected sealed folder");

      // Sealed as source -> 403 sealed_folder
      const s1 = await api(
        app,
        R.mergeFolder(sealed.id),
        ownerCookie,
        { method: "POST", body: { targetFolderId: normal.id } },
        ON,
      );
      expect(s1.status).toBe(403);
      expect((await errOf(s1)).code).toBe("sealed_folder");

      // Sealed as target -> 403 sealed_folder
      const s2 = await api(
        app,
        R.mergeFolder(normal.id),
        ownerCookie,
        { method: "POST", body: { targetFolderId: sealed.id } },
        ON,
      );
      expect(s2.status).toBe(403);
      expect((await errOf(s2)).code).toBe("sealed_folder");

      // Cross-space -> 400 folder_space_mismatch
      const cross = await api(
        app,
        R.mergeFolder(normal.id),
        ownerCookie,
        { method: "POST", body: { targetFolderId: teamA.id } },
        ON,
      );
      expect(cross.status).toBe(400);

      // Self -> 400 folder_cycle
      const selfMerge = await api(
        app,
        R.mergeFolder(normal.id),
        ownerCookie,
        { method: "POST", body: { targetFolderId: normal.id } },
        ON,
      );
      expect(selfMerge.status).toBe(400);
      expect((await errOf(selfMerge)).code).toBe("folder_cycle");

      // Descendant -> 400 folder_cycle
      const descMerge = await api(
        app,
        R.mergeFolder(normal.id),
        ownerCookie,
        { method: "POST", body: { targetFolderId: sub.id } },
        ON,
      );
      expect(descMerge.status).toBe(400);
      expect((await errOf(descMerge)).code).toBe("folder_cycle");

      // Shared space Editor (not Manager) -> 403 move_needs_share_right
      const edMerge = await api(
        app,
        R.mergeFolder(teamA.id),
        otherCookie,
        { method: "POST", body: { targetFolderId: teamB.id } },
        ON,
      );
      expect(edMerge.status).toBe(403);
      expect((await errOf(edMerge)).code).toBe("move_needs_share_right");
    });

    it("reports direct share loss on source in merge preview, lapses guest on merge, and refuses widening undo", async () => {
      const src = await makeFolderApi(ownerCookie, { name: `ShareSrc-${tag}` });
      const dst = await makeFolderApi(ownerCookie, { name: `ShareDst-${tag}` });
      const p1 = (
        (await (
          await makePage(ownerCookie, {
            title: "Guest Shared Page",
            folderId: src.id,
          })
        ).json()) as { id: string }
      ).id;

      // Create an active uninvited guest whose ONLY live grant is a direct share on `src`.
      const guestEmail = `merge-guest-${tag}@guest.test`;
      const guestId = newId();
      const now = Date.now();
      await env.DB.prepare(
        `insert into users (id, email, name, role, status, created_at)
         values (?, ?, 'Merge Guest', 'guest', 'active', ?)`,
      )
        .bind(guestId, guestEmail, now)
        .run();

      // Share `src` directly with the guest (preview + confirm).
      const shPrev = (await (
        await api(
          app,
          R.folderShares(src.id),
          ownerCookie,
          { method: "PUT", body: { email: guestEmail, role: "viewer" } },
          ON,
        )
      ).json()) as AccessChangePreview;
      expect(shPrev.preview).toBe(true);
      expect(shPrev.confirmToken).toBeTruthy();
      const shCommit = await api(
        app,
        R.folderShares(src.id),
        ownerCookie,
        {
          method: "PUT",
          body: {
            email: guestEmail,
            role: "viewer",
            confirmToken: shPrev.confirmToken,
          },
        },
        ON,
      );
      expect(shCommit.status).toBe(200);

      // Merge preview must report direct share loss on `src` (and its live page `p1`).
      const prevRes = await api(
        app,
        R.mergeFolder(src.id),
        ownerCookie,
        { method: "POST", body: { targetFolderId: dst.id } },
        ON,
      );
      expect(prevRes.status).toBe(200);
      const preview = (await prevRes.json()) as AccessChangePreview;
      expect(preview.losses.people).toBe(1);
      expect(preview.losses.folders).toBe(1);
      expect(preview.losses.pages).toBe(1);
      expect(preview.confirmToken).toBeTruthy();

      // Commit merge -> guest whose last live grant was on `src` must be lapsed atomically.
      const commitRes = await api(
        app,
        R.mergeFolder(src.id),
        ownerCookie,
        {
          method: "POST",
          body: {
            targetFolderId: dst.id,
            confirmToken: preview.confirmToken,
          },
        },
        ON,
      );
      expect(commitRes.status).toBe(200);
      const merged = (await commitRes.json()) as MergeFolderResult;
      expect(merged.movedArtifacts).toBe(1);
      expect(merged.undoToken).toBeTruthy();
      expect(p1).toBeTruthy();

      const guestRow = await env.DB.prepare(
        "select status, guest_lapsed as guestLapsed from users where id = ?",
      )
        .bind(guestId)
        .first<{ status: string; guestLapsed: number }>();
      expect(guestRow).toEqual({ status: "removed", guestLapsed: 1 });

      // Attempting to undo must be refused (409 conflict) because restoring `src`
      // with its direct share would silently widen access relative to `dst`.
      const widenUndo = await api(
        app,
        R.undoMergeFolder,
        ownerCookie,
        { method: "POST", body: { undoToken: merged.undoToken } },
        ON,
      );
      expect(widenUndo.status).toBe(409);
      expect((await errOf(widenUndo)).code).toBe("conflict");
    });

    it("keeps already-trashed subfolders intact under source in folder_paths after merge", async () => {
      const src = await makeFolderApi(ownerCookie, {
        name: `TrashSubSrc-${tag}`,
      });
      const dst = await makeFolderApi(ownerCookie, {
        name: `TrashSubDst-${tag}`,
      });
      const liveSub = await makeFolderApi(ownerCookie, {
        name: `LiveSub-${tag}`,
        parentId: src.id,
      });
      const trashedSub = await makeFolderApi(ownerCookie, {
        name: `TrashedSub-${tag}`,
        parentId: src.id,
      });

      const trashRes = await api(
        app,
        R.trashFolder(trashedSub.id),
        ownerCookie,
        { method: "POST" },
        ON,
      );
      expect(trashRes.status).toBe(200);

      // Preview + commit merge.
      const preview = (await (
        await api(
          app,
          R.mergeFolder(src.id),
          ownerCookie,
          { method: "POST", body: { targetFolderId: dst.id } },
          ON,
        )
      ).json()) as AccessChangePreview;
      const commitRes = await api(
        app,
        R.mergeFolder(src.id),
        ownerCookie,
        {
          method: "POST",
          body: { targetFolderId: dst.id, confirmToken: preview.confirmToken },
        },
        ON,
      );
      expect(commitRes.status).toBe(200);
      const merged = (await commitRes.json()) as MergeFolderResult;
      expect(merged.movedSubfolders).toBe(1);

      // `trashedSub` must stay under `src` (parent_id and folder_paths), never re-linked under `dst`.
      const trashedRow = await env.DB.prepare(
        "select parent_id as parentId, deleted_at as deletedAt from folders where id = ?",
      )
        .bind(trashedSub.id)
        .first<{ parentId: string | null; deletedAt: number | null }>();
      expect(trashedRow?.parentId).toBe(src.id);
      expect(trashedRow?.deletedAt).not.toBeNull();

      const trashedAncs = (
        await env.DB.prepare(
          "select ancestor_id as id, distance from folder_paths where folder_id = ? order by distance",
        )
          .bind(trashedSub.id)
          .all<{ id: string; distance: number }>()
      ).results;
      expect(trashedAncs).toEqual([
        { id: trashedSub.id, distance: 0 },
        { id: src.id, distance: 1 },
      ]);

      // `liveSub` must now be under `dst` and detached from `src`.
      const liveAncs = (
        await env.DB.prepare(
          "select ancestor_id as id, distance from folder_paths where folder_id = ? order by distance",
        )
          .bind(liveSub.id)
          .all<{ id: string; distance: number }>()
      ).results;
      expect(liveAncs).toEqual([
        { id: liveSub.id, distance: 0 },
        { id: dst.id, distance: 1 },
      ]);
    });

    it("hardens undoMergeFolder: refuses non-interactive PAT/OAuth, records revoke_outbox, and enforces MAX_FOLDER_DEPTH", async () => {
      const src = await makeFolderApi(ownerCookie, { name: `HardSrc-${tag}` });
      const dst = await makeFolderApi(ownerCookie, { name: `HardDst-${tag}` });
      await makePage(ownerCookie, {
        title: "Hardened Undo Page",
        folderId: src.id,
      });

      // Share `dst` with `otherEmail` so undoing the merge revokes `otherEmail`'s access to the moved-back page.
      const shPrev = (await (
        await api(
          app,
          R.folderShares(dst.id),
          ownerCookie,
          { method: "PUT", body: { email: otherEmail, role: "viewer" } },
          ON,
        )
      ).json()) as AccessChangePreview;
      expect(
        (
          await api(
            app,
            R.folderShares(dst.id),
            ownerCookie,
            {
              method: "PUT",
              body: {
                email: otherEmail,
                role: "viewer",
                confirmToken: shPrev.confirmToken,
              },
            },
            ON,
          )
        ).status,
      ).toBe(200);

      // Merge `src` into `dst`.
      const preview = (await (
        await api(
          app,
          R.mergeFolder(src.id),
          ownerCookie,
          { method: "POST", body: { targetFolderId: dst.id } },
          ON,
        )
      ).json()) as AccessChangePreview;
      const merged = (await (
        await api(
          app,
          R.mergeFolder(src.id),
          ownerCookie,
          {
            method: "POST",
            body: {
              targetFolderId: dst.id,
              confirmToken: preview.confirmToken,
            },
          },
          ON,
        )
      ).json()) as MergeFolderResult;
      expect(merged.undoToken).toBeTruthy();

      // 1) PAT (non-interactive) cannot call undo -> 403 confirm_in_app.
      const patUndo = await app.request(
        R.undoMergeFolder,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ownerPat}`,
            "Content-Type": "application/json",
            "X-OA-Request": "1",
          },
          body: JSON.stringify({ undoToken: merged.undoToken }),
        },
        ON,
      );
      expect(patUndo.status).toBe(403);
      expect((await errOf(patUndo)).code).toBe("confirm_in_app");

      // 2) OAuth grant (non-interactive) cannot call undo -> confirm_in_app (even if interactive: true).
      const ownerMember = await getUser(ON, ownerId);
      if (!ownerMember || !merged.undoToken)
        throw new Error("expected ownerMember and undoToken");
      const undoTokenStr = merged.undoToken;
      await expect(
        withCred({ kind: "oauth_grant", id: "oauth-test" }, () =>
          undoMergeFolder(ON, ownerMember, undoTokenStr, {
            interactive: true,
          }),
        ),
      ).rejects.toMatchObject({ code: "confirm_in_app" });

      // 3) Interactive undo succeeds AND inserts target's grantee into revoke_outbox.
      const origRun = requestDrainer.run;
      requestDrainer.run = async () => ({
        closed: 0,
        failed: 0,
        remaining: true,
      });
      try {
        await env.DB.prepare("delete from revoke_outbox where target_id = ?")
          .bind(otherId)
          .run();

        const undoRes = await api(
          app,
          R.undoMergeFolder,
          ownerCookie,
          { method: "POST", body: { undoToken: merged.undoToken } },
          ON,
        );
        expect(undoRes.status).toBe(200);

        const outbox = await env.DB.prepare(
          "select count(*) as n from revoke_outbox where kind = 'user' and target_id = ? and reason = 'folder merge undone'",
        )
          .bind(otherId)
          .first<{ n: number }>();
        expect(outbox?.n).toBeGreaterThanOrEqual(1);
      } finally {
        requestDrainer.run = origRun;
      }

      // 4) MAX_FOLDER_DEPTH violation on undo -> 400 folder_too_deep.
      // Build a chain of depth 18 so `deepSrc` is at depth 18 and `deepSub` is at depth 19.
      let parentId: string | undefined;
      for (let i = 1; i <= 17; i++) {
        const f = await makeFolderApi(ownerCookie, {
          name: `DeepChain-${i}-${tag}`,
          ...(parentId ? { parentId } : {}),
        });
        parentId = f.id;
      }
      const deepSrc = await makeFolderApi(ownerCookie, {
        name: `DeepSrc-${tag}`,
        parentId,
      });
      const deepSub = await makeFolderApi(ownerCookie, {
        name: `DeepSub-${tag}`,
        parentId: deepSrc.id,
      });
      const shallowDst = await makeFolderApi(ownerCookie, {
        name: `ShallowDst-${tag}`,
      });

      const dPrev = (await (
        await api(
          app,
          R.mergeFolder(deepSrc.id),
          ownerCookie,
          { method: "POST", body: { targetFolderId: shallowDst.id } },
          ON,
        )
      ).json()) as AccessChangePreview;
      const dMerged = (await (
        await api(
          app,
          R.mergeFolder(deepSrc.id),
          ownerCookie,
          {
            method: "POST",
            body: {
              targetFolderId: shallowDst.id,
              confirmToken: dPrev.confirmToken,
            },
          },
          ON,
        )
      ).json()) as MergeFolderResult;
      expect(dMerged.undoToken).toBeTruthy();

      // While `deepSub` sits at depth 2 under `shallowDst`, grow its subtree by 2 levels
      // (height = 2), so returning under `deepSrc` (depth 18) would reach depth 21 > 20.
      const g1 = await makeFolderApi(ownerCookie, {
        name: `DeepGrow1-${tag}`,
        parentId: deepSub.id,
      });
      await makeFolderApi(ownerCookie, {
        name: `DeepGrow2-${tag}`,
        parentId: g1.id,
      });

      const deepUndo = await api(
        app,
        R.undoMergeFolder,
        ownerCookie,
        { method: "POST", body: { undoToken: dMerged.undoToken } },
        ON,
      );
      expect(deepUndo.status).toBe(400);
      expect((await errOf(deepUndo)).code).toBe("folder_too_deep");
    });
  });
});
