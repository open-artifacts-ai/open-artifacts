// #3461: Make a copy of a page, like Google Docs, for anyone who can see it.
// Decision (Leo, 2026-11-29): "Let's add the ability to duplicate an artifact
// when I don't have the permission to edit it (or even when I do). Let's match
// Google Docs"
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type ArtifactSummary,
  type CommentList,
  DESIGN_CREATE_PATH,
  DESIGN_SOURCE,
  DesignSnapshotSchema,
  designAppearanceField,
  designBoardPath,
  designElementField,
  designPath,
  newId,
  R,
  type Share,
  UploadCreatedSchema,
  type VersionInfo,
  viewerPath,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { resetBreaker, setRetryDeps } from "../src/db/retry.js";
import type { Env } from "../src/env.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { purgeNow } from "../src/services/artifacts.js";
import { DOC_SWITCH } from "../src/services/doc-switch.js";
import {
  api,
  errOf,
  fetchAndWait,
  login,
  PAID_ENV,
  runIndex,
} from "./helpers.js";

const app = createApp();
const SPACES_ENV = { ...(env as object), FEATURES: "spaces" } as typeof env;
const DOCS_ENV = { ...(PAID_ENV as object), FEATURES: "spaces" } as typeof env;

// Minimal valid 1x1 PNG bytes for comment picture copy test.
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK18AAAAASUVORK5CYII=",
  ),
  (c) => c.charCodeAt(0),
);

async function publishPage(
  cookie: string,
  body: Record<string, unknown>,
  e = env,
): Promise<{ id: string; version: number }> {
  const r = await api(
    app as never,
    R.artifacts,
    cookie,
    {
      method: "POST",
      body,
    },
    e,
  );
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string; version: number };
}

describe("POST /api/v1/artifacts/:id/copy (#3461)", () => {
  const tag = newId().slice(0, 6).toLowerCase();
  let owner: { cookie: string; userId: string; email: string };
  let viewer: { cookie: string; userId: string; email: string };
  let commenter: { cookie: string; userId: string; email: string };
  let editor: { cookie: string; userId: string; email: string };
  let stranger: { cookie: string; userId: string; email: string };
  let guest: { cookie: string; userId: string; email: string };
  let restricted: { cookie: string; userId: string; email: string };

  beforeAll(async () => {
    const mk = async (
      name: string,
      role: "owner" | "admin" | "member" | "guest" = "member",
    ) => {
      const email = `cp-${name}-${tag}@x.com`;
      const l = await login(email, role);
      return { ...l, email };
    };
    owner = await mk("owner", "owner");
    viewer = await mk("viewer", "member");
    commenter = await mk("commenter", "member");
    editor = await mk("editor", "member");
    stranger = await mk("stranger", "member");
    guest = await mk("guest", "guest");
    restricted = await mk("restricted", "member");
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(restricted.userId)
      .run();
  });

  it("copies a pinned native Design and its independent assets for a viewer", async () => {
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQDrjwHwAEIAJDihRn9wAAAABJRU5ErkJggg==",
      ),
      (char) => char.charCodeAt(0),
    );
    const designEnv = { ...env, FLAG_OVERRIDES: "design.enabled=true" } as Env;
    const dapi: typeof api = (a, path, auth, init = {}, e = designEnv) =>
      api(a, path, auth, init, e);
    const board = crypto.randomUUID();
    const layer = crypto.randomUUID();
    const created = await dapi(app, DESIGN_CREATE_PATH, owner.cookie, {
      method: "POST",
      body: {
        title: "Copyable Design",
        requestId: crypto.randomUUID(),
        pages: [
          {
            id: crypto.randomUUID(),
            name: "Catalog",
            boards: [
              {
                id: board,
                name: "Desktop",
                device: "desktop",
                elements: [
                  { id: layer, kind: "image", label: "Saved version" },
                ],
              },
            ],
          },
        ],
      },
    });
    expect(created.status).toBe(201);
    const { id } = await created.json<{ id: string }>();
    const sha256 = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", png)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const asset = `design/assets/${sha256}.png`;
    const signed = await dapi(app, R.uploads, owner.cookie, {
      method: "POST",
      body: { artifactId: id, path: asset, size: png.byteLength, sha256 },
    });
    expect(signed.status).toBe(201);
    const { url, uploadId } = UploadCreatedSchema.parse(await signed.json());
    expect(
      (
        await fetchAndWait(
          app,
          new Request(url, {
            method: "PUT",
            body: png,
            headers: { "content-length": String(png.byteLength) },
          }),
          designEnv,
        )
      ).status,
    ).toBe(204);
    const attached = await dapi(app, designPath(id), owner.cookie, {
      method: "POST",
      body: {
        requestId: crypto.randomUUID(),
        baseVersion: 1,
        changes: [
          {
            field: designAppearanceField(layer),
            revision: null,
            value: { image: asset },
          },
        ],
        uploads: { [asset]: uploadId },
      },
    });
    expect(attached.status, await attached.clone().text()).toBe(200);
    const snapshot = async (artifact: string, cookie: string) =>
      DesignSnapshotSchema.parse(
        await (await dapi(app, designPath(artifact), cookie)).json(),
      );
    const pinned = await snapshot(id, owner.cookie);
    const rename = (
      artifact: string,
      cookie: string,
      revision: string | undefined,
      baseVersion: number,
      value: string,
    ) =>
      dapi(app, designPath(artifact), cookie, {
        method: "POST",
        body: {
          requestId: crypto.randomUUID(),
          baseVersion,
          changes: [{ field: designElementField(layer), revision, value }],
        },
      });
    expect(
      (
        await rename(
          id,
          owner.cookie,
          pinned.native?.elements[layer].revision,
          2,
          "Newer version",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await dapi(app, R.shares(id), owner.cookie, {
          method: "PUT",
          body: { email: viewer.email, role: "viewer" },
        })
      ).status,
    ).toBe(200);
    const request = (cookie: string) =>
      dapi(app, R.copyArtifact(id), cookie, {
        method: "POST",
        body: { version: 2 },
      });
    expect((await request(stranger.cookie)).status).toBe(404);
    const copied = await request(viewer.cookie);
    expect(copied.status).toBe(201);
    const copy = await copied.json<ArtifactSummary>();
    expect(copy).toMatchObject({
      format: "design",
      visibility: "private",
      currentVersion: 1,
    });
    expect((await dapi(app, designPath(copy.id), owner.cookie)).status).toBe(
      404,
    );
    await runIndex(copy.id);
    const search = async (cookie: string, query: string) => {
      const response = await api(
        app,
        `${R.search}?q=${encodeURIComponent(query)}`,
        cookie,
      );
      expect(response.status).toBe(200);
      return (await response.json<{ items: ArtifactSummary[] }>()).items;
    };
    const copyHit = (hits: ArtifactSummary[]) =>
      hits.find(({ id }) => id === copy.id);
    expect(copyHit(await search(viewer.cookie, "Saved version"))?.format).toBe(
      "design",
    );
    expect(
      copyHit(await search(viewer.cookie, "Newer version")),
    ).toBeUndefined();
    expect(
      copyHit(await search(owner.cookie, "Saved version")),
    ).toBeUndefined();
    expect(
      (
        await api(app, R.shares(copy.id), viewer.cookie, {
          method: "PUT",
          body: { email: stranger.email, role: "viewer" },
        })
      ).status,
    ).toBe(200);
    expect(
      copyHit(await search(stranger.cookie, "Saved version")),
    ).toMatchObject({
      format: "design",
      description: null,
    });
    expect((await api(app, designPath(id), stranger.cookie)).status).toBe(404);
    const paths = [DESIGN_SOURCE, designBoardPath(board), asset];
    const bytes = (
      artifact: string,
      version: number,
      path: string,
      cookie: string,
    ) =>
      api(app, R.versionFile(artifact, version, path), cookie).then(
        async (response) => {
          expect(response.status).toBe(200);
          return new Uint8Array(await response.arrayBuffer());
        },
      );
    const sourceFiles = await Promise.all(
      paths.map((path) => bytes(id, 2, path, owner.cookie)),
    );
    expect(await purgeNow(env, id)).toBe(true);
    const copyFiles = await Promise.all(
      paths.map((path) => bytes(copy.id, 1, path, viewer.cookie)),
    );
    expect(copyFiles).toEqual(sourceFiles);
    expect(copyFiles[2]).toEqual(png);
    const draft = await snapshot(copy.id, viewer.cookie);
    expect(draft.native).toEqual(pinned.native);
    expect(
      (
        await rename(
          copy.id,
          viewer.cookie,
          draft.native?.elements[layer].revision,
          1,
          "Edited copy",
        )
      ).status,
    ).toBe(200);
    expect(
      (await snapshot(copy.id, viewer.cookie)).native?.elements[layer].value,
    ).toBe("Edited copy");
  });

  it("viewer, commenter, editor, and owner can copy; copy is private and owned by copier", async () => {
    const orig = await publishPage(owner.cookie, {
      title: "Quarterly Plan",
      format: "html",
      visibility: "private",
      content: "<h1>Plan v1</h1>",
    });
    for (const [who, role] of [
      [viewer, "viewer"],
      [commenter, "commenter"],
      [editor, "editor"],
    ] as const) {
      const s = await api(app as never, R.shares(orig.id), owner.cookie, {
        method: "PUT",
        body: { email: who.email, role },
      });
      expect(s.status).toBe(200);
    }

    for (const [label, who] of [
      ["viewer", viewer],
      ["commenter", commenter],
      ["editor", editor],
      ["owner", owner],
    ] as const) {
      const res = await api(app as never, R.copyArtifact(orig.id), who.cookie, {
        method: "POST",
        body: {},
      });
      expect(res.status, label).toBe(201);
      const copy = (await res.json()) as ArtifactSummary;
      expect(copy.id).not.toBe(orig.id);
      expect(copy.title).toBe("Copy of Quarterly Plan");
      expect(copy.owner.id).toBe(who.userId);
      expect(copy.access).toBe("owner");
      expect(copy.visibility).toBe("private");
      expect(copy.currentVersion).toBe(1);
      expect(copy.description).toContain("Quarterly Plan");
      expect(copy.description).toContain(viewerPath(orig.id));

      // Content matches original
      const file = await api(
        app as never,
        R.versionFile(copy.id, 1, "index.html"),
        who.cookie,
      );
      expect(file.status).toBe(200);
      expect(await file.text()).toBe("<h1>Plan v1</h1>");

      // Private by default: someone else (including original owner or stranger) gets 404
      const other = who === owner ? stranger : owner;
      const hidden = await api(app as never, R.artifact(copy.id), other.cookie);
      expect(hidden.status).toBe(404);
    }
  });

  it("refuses anonymous (401), unreadable/missing/deleted (404), and capped callers", async () => {
    const priv = await publishPage(owner.cookie, {
      title: "Secret Note",
      format: "markdown",
      visibility: "private",
      content: "top secret",
    });
    const pub = await publishPage(owner.cookie, {
      title: "Public Note",
      format: "markdown",
      visibility: "public",
      content: "hello world",
    });
    const del = await publishPage(owner.cookie, {
      title: "Deleted Note",
      format: "markdown",
      visibility: "team",
      content: "gone",
    });
    await api(app as never, R.artifact(del.id), owner.cookie, {
      method: "DELETE",
    });

    // Anonymous gets 401 even on public page
    const anon = await api(app as never, R.copyArtifact(pub.id), null, {
      method: "POST",
      body: {},
    });
    expect(anon.status).toBe(401);

    // Stranger cannot see private page -> 404 (same as missing)
    const noAccess = await api(
      app as never,
      R.copyArtifact(priv.id),
      stranger.cookie,
      { method: "POST", body: {} },
    );
    expect(noAccess.status).toBe(404);

    // Missing id -> 404
    const missing = await api(
      app as never,
      R.copyArtifact(newId()),
      stranger.cookie,
      { method: "POST", body: {} },
    );
    expect(missing.status).toBe(404);

    // Deleted page -> 404 even for owner
    const deleted = await api(
      app as never,
      R.copyArtifact(del.id),
      owner.cookie,
      { method: "POST", body: {} },
    );
    expect(deleted.status).toBe(404);

    // Guest and restricted member are capped -> refused (404)
    const g = await api(app as never, R.copyArtifact(pub.id), guest.cookie, {
      method: "POST",
      body: {},
    });
    expect(g.status).toBe(404);
    const r = await api(
      app as never,
      R.copyArtifact(pub.id),
      restricted.cookie,
      { method: "POST", body: {} },
    );
    expect(r.status).toBe(404);
  });

  it("copies an older version as v1 with all files, no prior version history, and no live data rows", async () => {
    const orig = await publishPage(owner.cookie, {
      title: "Multi-file App",
      format: "html",
      visibility: "team",
      capabilities: { db: true, viewer: false, storage: false },
      files: {
        "index.html": "<link href='style.css'><h1>v1</h1>",
        "style.css": "body { color: red; }",
      },
      entry: "index.html",
    });
    // Write a live data row on original
    const dw = await api(
      app as never,
      R.dataDoc(orig.id, "items", "row1"),
      owner.cookie,
      { method: "PUT", body: { name: "should not copy" } },
    );
    expect(dw.status).toBe(200);

    // Publish v2 with different content
    const v2 = await api(app as never, R.versions(orig.id), owner.cookie, {
      method: "POST",
      body: {
        format: "html",
        files: {
          "index.html": "<h1>v2 latest</h1>",
          "style.css": "body { color: blue; }",
        },
        entry: "index.html",
      },
    });
    expect(v2.status).toBe(201);

    // Viewer copies v1 specifically
    const cp = await api(app as never, R.copyArtifact(orig.id), viewer.cookie, {
      method: "POST",
      body: { title: "Saved v1 Copy", version: 1 },
    });
    expect(cp.status).toBe(201);
    const copy = (await cp.json()) as ArtifactSummary;
    expect(copy.title).toBe("Saved v1 Copy");
    expect(copy.currentVersion).toBe(1);
    expect(copy.capabilities.db).toBe(true);

    // Only 1 version exists (no version history copied)
    const versRes = await api(app as never, R.versions(copy.id), viewer.cookie);
    const vers = (await versRes.json()) as VersionInfo[];
    expect(vers).toHaveLength(1);
    expect(vers[0]?.version).toBe(1);

    // Both files match v1, not v2
    const html = await api(
      app as never,
      R.versionFile(copy.id, 1, "index.html"),
      viewer.cookie,
    );
    expect(await html.text()).toBe("<link href='style.css'><h1>v1</h1>");
    const css = await api(
      app as never,
      R.versionFile(copy.id, 1, "style.css"),
      viewer.cookie,
    );
    expect(await css.text()).toBe("body { color: red; }");

    // Live data rows are NOT copied
    const dataRes = await api(
      app as never,
      R.dataCollection(copy.id, "items"),
      viewer.cookie,
    );
    expect(dataRes.status).toBe(200);
    const data = (await dataRes.json()) as { items: unknown[] };
    expect(data.items).toEqual([]);

    // Requesting a nonexistent version -> 404
    const badVer = await api(
      app as never,
      R.copyArtifact(orig.id),
      viewer.cookie,
      { method: "POST", body: { version: 99 } },
    );
    expect(badVer.status).toBe(404);

    // Purging the original leaves the copy's files intact (independent R2 keys)
    await purgeNow(env, orig.id);
    const stillThere = await api(
      app as never,
      R.versionFile(copy.id, 1, "index.html"),
      viewer.cookie,
    );
    expect(stillThere.status).toBe(200);
    expect(await stillThere.text()).toBe("<link href='style.css'><h1>v1</h1>");
  });

  it("never leaks original title or link in description or search to people who cannot see original", async () => {
    const orig = await publishPage(owner.cookie, {
      title: "SuperSecretAcquisition2026",
      format: "markdown",
      visibility: "private",
      content: "Confidential notes",
    });
    await api(app as never, R.shares(orig.id), owner.cookie, {
      method: "PUT",
      body: { email: viewer.email, role: "viewer" },
    });

    // Viewer copies the page
    const cp = await api(app as never, R.copyArtifact(orig.id), viewer.cookie, {
      method: "POST",
      body: { title: "My Working Draft" },
    });
    expect(cp.status).toBe(201);
    const copy = (await cp.json()) as ArtifactSummary;
    // Viewer CAN see original -> description carries original's title & link
    expect(copy.description).toContain("SuperSecretAcquisition2026");
    expect(copy.description).toContain(viewerPath(orig.id));

    // Viewer shares the copy with stranger (who CANNOT see orig!)
    const sh = await api(app as never, R.shares(copy.id), viewer.cookie, {
      method: "PUT",
      body: { email: stranger.email, role: "viewer" },
    });
    expect(sh.status).toBe(200);
    await runIndex(copy.id);

    // Stranger reads GET /artifacts/:id -> description MUST be null (no leak!)
    const strangerGet = await api(
      app as never,
      R.artifact(copy.id),
      stranger.cookie,
    );
    expect(strangerGet.status).toBe(200);
    const strangerSummary = (await strangerGet.json()) as ArtifactSummary;
    expect(strangerSummary.description).toBeNull();

    // Stranger lists artifacts -> description MUST be null
    const strangerList = await api(
      app as never,
      `${R.artifacts}?scope=all`,
      stranger.cookie,
    );
    const listData = (await strangerList.json()) as {
      items: ArtifactSummary[];
    };
    const listedCopy = listData.items.find((a) => a.id === copy.id);
    expect(listedCopy).toBeDefined();
    expect(listedCopy?.description).toBeNull();

    // Stranger searches for original's secret title -> MUST NOT match copy!
    const searchRes = await api(
      app as never,
      `${R.search}?q=SuperSecretAcquisition2026`,
      stranger.cookie,
    );
    const hits = (await searchRes.json()) as { items: ArtifactSummary[] };
    expect(hits.items.find((a) => a.id === copy.id)).toBeUndefined();

    // Once owner revokes viewer's access to original, even viewer stops seeing provenance!
    await api(app as never, R.share(orig.id, viewer.email), owner.cookie, {
      method: "DELETE",
    });
    const afterRevoke = await api(
      app as never,
      R.artifact(copy.id),
      viewer.cookie,
    );
    expect(
      ((await afterRevoke.json()) as ArtifactSummary).description,
    ).toBeNull();

    // Editing description explicitly overrides it
    const patched = await api(
      app as never,
      R.artifact(copy.id),
      viewer.cookie,
      {
        method: "PATCH",
        body: { description: "My own description" },
      },
    );
    expect(((await patched.json()) as ArtifactSummary).description).toBe(
      "My own description",
    );
  });

  it("copyComments off copies none; on copies open & resolved threads with authors, pictures, and fresh history", async () => {
    const orig = await publishPage(owner.cookie, {
      title: "Reviewed Spec",
      format: "markdown",
      visibility: "team",
      content: "Alpha paragraph\n\nBeta paragraph",
    });

    // Reserve & upload a comment picture on orig
    const picRes = await api(
      app as never,
      R.commentPictures(orig.id),
      owner.cookie,
      {
        method: "POST",
        body: { type: "image/png", bytes: PNG.byteLength },
      },
    );
    expect(picRes.status).toBe(201);
    const pic = (await picRes.json()) as { pictureId: string; url: string };
    const putPic = await app.fetch(
      new Request(pic.url, {
        method: "PUT",
        headers: {
          "content-type": "image/png",
          "content-length": String(PNG.byteLength),
        },
        body: PNG,
      }),
      env,
    );
    expect(putPic.status).toBe(200);

    // Thread 1 (open): owner posts with picture, viewer replies, owner edits
    const t1Res = await api(app as never, R.comments(orig.id), owner.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note" },
        body: "Initial note",
        pictures: [{ pictureId: pic.pictureId, alt: "diagram" }],
      },
    });
    expect(t1Res.status).toBe(201);
    const t1 = (await t1Res.json()) as {
      id: string;
      comments: { id: string }[];
    };
    const c1Id = t1.comments[0]?.id as string;
    await api(app as never, R.comment(orig.id, t1.id, c1Id), owner.cookie, {
      method: "PATCH",
      body: { body: "Edited initial note" },
    });
    const r1Res = await api(
      app as never,
      R.commentReplies(orig.id, t1.id),
      viewer.cookie,
      { method: "POST", body: { body: "Viewer reply" } },
    );
    expect(r1Res.status).toBe(201);

    // Thread 2 (resolved): editor posts and resolves
    const t2Res = await api(app as never, R.comments(orig.id), editor.cookie, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "Resolved discussion" },
    });
    expect(t2Res.status).toBe(201);
    const t2 = (await t2Res.json()) as { id: string };
    const resRes = await api(
      app as never,
      R.commentThread(orig.id, t2.id),
      owner.cookie,
      { method: "PATCH", body: { status: "resolved" } },
    );
    expect(resRes.status).toBe(200);

    // Copy with copyComments OFF (default) -> 0 threads
    const noCommentsRes = await api(
      app as never,
      R.copyArtifact(orig.id),
      viewer.cookie,
      { method: "POST", body: { copyComments: false } },
    );
    const noCommentsCopy = (await noCommentsRes.json()) as ArtifactSummary;
    const emptyList = (await (
      await api(
        app as never,
        `${R.comments(noCommentsCopy.id)}?status=all`,
        viewer.cookie,
      )
    ).json()) as CommentList;
    expect(emptyList.threads).toEqual([]);

    // Copy with copyComments ON -> both open & resolved threads copied
    const withCommentsRes = await api(
      app as never,
      R.copyArtifact(orig.id),
      viewer.cookie,
      { method: "POST", body: { copyComments: true } },
    );
    expect(withCommentsRes.status).toBe(201);
    const withCommentsCopy = (await withCommentsRes.json()) as ArtifactSummary;

    const copiedList = (await (
      await api(
        app as never,
        `${R.comments(withCommentsCopy.id)}?status=all`,
        viewer.cookie,
      )
    ).json()) as CommentList;
    expect(copiedList.threads).toHaveLength(2);
    expect(copiedList.open).toBe(1);

    const openThread = copiedList.threads.find((t) => t.status === "open");
    const resolvedThread = copiedList.threads.find(
      (t) => t.status === "resolved",
    );
    expect(openThread).toBeDefined();
    expect(resolvedThread).toBeDefined();

    // Fresh IDs and fresh history (version 1, editedAt null)
    expect(openThread?.id).not.toBe(t1.id);
    expect(openThread?.version).toBe(1);
    expect(openThread?.comments).toHaveLength(2);
    expect(openThread?.comments[0]?.id).not.toBe(c1Id);
    expect(openThread?.comments[0]?.body).toBe("Edited initial note");
    expect(openThread?.comments[0]?.editedAt).toBeNull();
    expect(openThread?.comments[0]?.typed).toBe(false);
    expect(openThread?.comments[1]?.typed).toBe(false);
    const indexed = await env.DB.prepare(
      "select count(*) as n from user_words where artifact_id=?",
    )
      .bind(withCommentsCopy.id)
      .first<number>("n");
    expect(indexed).toBe(0);
    // Authors kept
    expect(openThread?.comments[0]?.author.kind).toBe("user");
    expect(
      openThread?.comments[0]?.author.kind === "user" &&
        openThread.comments[0].author.id,
    ).toBe(owner.userId);
    expect(
      openThread?.comments[1]?.author.kind === "user" &&
        openThread.comments[1].author.id,
    ).toBe(viewer.userId);
    expect(openThread?.comments[1]?.body).toBe("Viewer reply");

    const copyId = withCommentsCopy.id;
    const stub = runtimeStub(env, copyId);
    const copyStart = await env.DB.prepare(
      "select created_at from artifacts where id=?",
    )
      .bind(copyId)
      .first<number>("created_at");
    if (copyStart == null) throw new Error("Missing copy creation time");
    expect(
      await env.DB.prepare(
        "select imported_through from user_words_copy_origins where artifact_id=?",
      )
        .bind(copyId)
        .first<number>("imported_through"),
    ).toBe(copyStart + 2);
    const local = await api(app as never, R.comments(copyId), viewer.cookie, {
      method: "POST",
      body: { body: "New words on this copy", anchor: { kind: "note" } },
    });
    expect(local.status).toBe(201);
    const indexedBodies = async () =>
      (
        await env.DB.prepare(
          "select text from user_words where artifact_id=? order by text",
        )
          .bind(copyId)
          .all<{ text: string }>()
      ).results.map((r) => r.text);
    await runInDurableObject(
      stub as unknown as DurableObjectStub<ArtifactRuntime>,
      (_i, state) => {
        const sql = state.storage.sql;
        expect(
          sql
            .exec(
              "select count(*) as n from comments where json_extract(author,'$.origin')='copy'",
            )
            .one().n,
        ).toBe(3);
        // Exercise pre-marker author data, including a real comment inside five seconds.
        sql.exec(
          "update comments set author=json_set(json_remove(author,'$.origin','$.typedHere'),'$.typed',json('true'))",
        );
        sql.exec(
          "update comments set created_at=? where body=?",
          new Date(copyStart + 1000).toISOString(),
          "New words on this copy",
        );
      },
    );
    const check = async (count: number) => {
      await stub.backfillWords(0);
      const bodies = await indexedBodies();
      expect(bodies).toHaveLength(count);
      if (count === 1) expect(bodies).toEqual(["New words on this copy"]);
    };
    await check(1); // Actual import boundary drops exactly three of four.
    await env.DB.prepare(
      "update user_words_copy_origins set imported_through=null where artifact_id=?",
    )
      .bind(copyId)
      .run();
    await check(1); // Old, source-linked copy with an intact timestamp sequence.
    await env.DB.prepare("update artifacts set copied_from_id=null where id=?")
      .bind(copyId)
      .run();
    await check(1); // Copy recorded at migration, then its description was edited.
    await runInDurableObject(
      stub as unknown as DurableObjectStub<ArtifactRuntime>,
      (_i, state) => {
        state.storage.sql.exec(
          "update comments set created_at=? where body<>?",
          new Date(copyStart + 42).toISOString(),
          "New words on this copy",
        );
      },
    );
    await env.DB.prepare(
      "update user_words_copy_origins set imported_through=null where artifact_id=?",
    )
      .bind(copyId)
      .run();
    await check(0); // Known copy without a usable boundary: all four inside the fallback.
    await env.DB.prepare(
      "delete from user_words_copy_origins where artifact_id=?",
    )
      .bind(copyId)
      .run();
    await check(4); // No evidence of copying: same treatment as an ordinary page.

    const originalStart = await env.DB.prepare(
      "select created_at from artifacts where id=?",
    )
      .bind(orig.id)
      .first<number>("created_at");
    if (originalStart == null)
      throw new Error("Missing original creation time");
    const original = runtimeStub(env, orig.id);
    await runInDurableObject(
      original as unknown as DurableObjectStub<ArtifactRuntime>,
      (_i, state) => {
        state.storage.sql.exec(
          "update comments set author=json_remove(author,'$.typedHere'), created_at=? where body=?",
          new Date(originalStart + 1).toISOString(),
          "Resolved discussion",
        );
      },
    );
    await original.backfillWords(0);
    expect(
      await env.DB.prepare(
        "select count(*) as n from user_words where artifact_id=? and text=?",
      )
        .bind(orig.id, "Resolved discussion")
        .first<number>("n"),
    ).toBe(1);

    // Picture copied with fresh id and readable on the copy
    const copiedPic = openThread?.comments[0]?.pictures?.[0];
    expect(copiedPic).toBeDefined();
    expect(copiedPic?.id).not.toBe(pic.pictureId);
    expect(copiedPic?.alt).toBe("diagram");
    const picBytesRes = await api(
      app as never,
      R.commentPicture(withCommentsCopy.id, copiedPic?.id as string),
      viewer.cookie,
    );
    expect(picBytesRes.status).toBe(200);
    expect(new Uint8Array(await picBytesRes.arrayBuffer())).toEqual(PNG);

    // Resolved thread preserves status, author, and resolvedBy
    expect(resolvedThread?.id).not.toBe(t2.id);
    expect(resolvedThread?.comments[0]?.body).toBe("Resolved discussion");
    expect(
      resolvedThread?.comments[0]?.author.kind === "user" &&
        resolvedThread.comments[0].author.id,
    ).toBe(editor.userId);
    expect(
      resolvedThread?.resolvedBy?.kind === "user" &&
        resolvedThread.resolvedBy.id,
    ).toBe(owner.userId);

    // No inbox notifications sent to original owner for copied comments
    const inboxRows = await env.DB.prepare(
      "select count(*) as n from inbox_items where artifact_id = ?",
    )
      .bind(withCommentsCopy.id)
      .first<{ n: number }>();
    expect(inboxRows?.n ?? 0).toBe(0);

    // If comments are turned off on original, copyComments does NOT copy hidden comments
    await api(app as never, R.artifact(orig.id), owner.cookie, {
      method: "PATCH",
      body: { comments: false },
    });
    const offCopyRes = await api(
      app as never,
      R.copyArtifact(orig.id),
      viewer.cookie,
      { method: "POST", body: { copyComments: true } },
    );
    const offCopy = (await offCopyRes.json()) as ArtifactSummary;
    // Enable comments on the copy and confirm zero threads leaked
    await api(app as never, R.artifact(offCopy.id), viewer.cookie, {
      method: "PATCH",
      body: { comments: true },
    });
    const offList = (await (
      await api(
        app as never,
        `${R.comments(offCopy.id)}?status=all`,
        viewer.cookie,
      )
    ).json()) as CommentList;
    expect(offList.threads).toEqual([]);
  });

  it("copyShares is forbidden for viewers/editors, and copies shares & visibility for owner", async () => {
    const orig = await publishPage(owner.cookie, {
      title: "Shared Doc",
      format: "html",
      visibility: "private",
      content: "<p>hello</p>",
    });
    await api(app as never, R.shares(orig.id), owner.cookie, {
      method: "PUT",
      body: { email: viewer.email, role: "viewer" },
    });
    await api(app as never, R.shares(orig.id), owner.cookie, {
      method: "PUT",
      body: { email: commenter.email, role: "commenter" },
    });
    await api(app as never, R.shares(orig.id), owner.cookie, {
      method: "PUT",
      body: { email: editor.email, role: "editor" },
    });

    // Viewer cannot copy shares -> 403
    const viewerTry = await api(
      app as never,
      R.copyArtifact(orig.id),
      viewer.cookie,
      { method: "POST", body: { copyShares: true } },
    );
    expect(viewerTry.status).toBe(403);
    expect((await errOf(viewerTry)).code).toBe("forbidden");

    // Editor cannot copy shares -> 403
    const editorTry = await api(
      app as never,
      R.copyArtifact(orig.id),
      editor.cookie,
      { method: "POST", body: { copyShares: true } },
    );
    expect(editorTry.status).toBe(403);

    // Owner copies with copyShares: true -> all 3 shares copied with exact roles
    const ownerCopyRes = await api(
      app as never,
      R.copyArtifact(orig.id),
      owner.cookie,
      { method: "POST", body: { copyShares: true } },
    );
    expect(ownerCopyRes.status).toBe(201);
    const ownerCopy = (await ownerCopyRes.json()) as ArtifactSummary;
    const sharesRes = await api(
      app as never,
      R.shares(ownerCopy.id),
      owner.cookie,
    );
    const copiedShares = (await sharesRes.json()) as Share[];
    expect(copiedShares.map((s) => [s.email, s.role]).sort()).toEqual(
      [
        [viewer.email, "viewer"],
        [commenter.email, "commenter"],
        [editor.email, "editor"],
      ].sort(),
    );

    // Viewer, commenter, editor all have access; stranger still gets 404
    expect(
      (await api(app as never, R.artifact(ownerCopy.id), viewer.cookie)).status,
    ).toBe(200);
    expect(
      (await api(app as never, R.artifact(ownerCopy.id), stranger.cookie))
        .status,
    ).toBe(404);

    // Team visibility copied when copyShares: true, private when copyShares: false
    const teamOrig = await publishPage(owner.cookie, {
      title: "Team Handbook",
      format: "markdown",
      visibility: "team",
      content: "Handbook",
    });
    const privCopy = (await (
      await api(app as never, R.copyArtifact(teamOrig.id), owner.cookie, {
        method: "POST",
        body: {},
      })
    ).json()) as ArtifactSummary;
    expect(privCopy.visibility).toBe("private");

    const teamCopy = (await (
      await api(app as never, R.copyArtifact(teamOrig.id), owner.cookie, {
        method: "POST",
        body: { copyShares: true },
      })
    ).json()) as ArtifactSummary;
    expect(teamCopy.visibility).toBe("team");
  });

  it("target spaceId: defaults to personal, allows publishable shared space, refuses viewer-only space and downgrades public in publicLinks-off space", async () => {
    // Create two shared spaces: Engineering (publicLinks on, viewer is editor) and Exec (publicLinks off, viewer is viewer; owner is manager)
    const engRes = await api(
      app as never,
      R.spaces,
      owner.cookie,
      {
        method: "POST",
        body: { name: `Eng-${tag}`, publicLinks: true, addMe: true },
      },
      SPACES_ENV,
    );
    expect(engRes.status).toBe(201);
    const eng = (await engRes.json()) as { id: string };
    await api(
      app as never,
      R.spaceMember(eng.id, viewer.userId),
      owner.cookie,
      { method: "PUT", body: { role: "editor" } },
      SPACES_ENV,
    );

    const execRes = await api(
      app as never,
      R.spaces,
      owner.cookie,
      {
        method: "POST",
        body: { name: `Exec-${tag}`, publicLinks: false, addMe: true },
      },
      SPACES_ENV,
    );
    expect(execRes.status).toBe(201);
    const exec = (await execRes.json()) as { id: string };
    await api(
      app as never,
      R.spaceMember(exec.id, viewer.userId),
      owner.cookie,
      { method: "PUT", body: { role: "viewer" } },
      SPACES_ENV,
    );

    const pubOrig = await publishPage(
      owner.cookie,
      {
        title: "Public Launch",
        format: "html",
        visibility: "public",
        content: "<p>Launch</p>",
      },
      SPACES_ENV,
    );

    // Viewer copies into Engineering (where viewer is editor) -> 201, in Engineering, private by default
    const inEng = await api(
      app as never,
      R.copyArtifact(pubOrig.id),
      viewer.cookie,
      { method: "POST", body: { spaceId: eng.id } },
      SPACES_ENV,
    );
    expect(inEng.status).toBe(201);
    const engCopy = (await inEng.json()) as ArtifactSummary;
    expect(engCopy.space?.id).toBe(eng.id);
    expect(engCopy.visibility).toBe("private");

    // Viewer tries to copy into Exec (where viewer is only viewer) -> 403 space_forbidden
    const inExec = await api(
      app as never,
      R.copyArtifact(pubOrig.id),
      viewer.cookie,
      { method: "POST", body: { spaceId: exec.id } },
      SPACES_ENV,
    );
    expect(inExec.status).toBe(403);
    expect((await errOf(inExec)).code).toBe("space_forbidden");

    // Viewer tries to copy into owner's personal space -> 404
    const inOtherPersonal = await api(
      app as never,
      R.copyArtifact(pubOrig.id),
      viewer.cookie,
      { method: "POST", body: { spaceId: owner.userId } },
      SPACES_ENV,
    );
    expect(inOtherPersonal.status).toBe(404);

    // Owner copies public page with copyShares into publicLinks-off space Exec -> visibility downgraded to team
    const downgraded = await api(
      app as never,
      R.copyArtifact(pubOrig.id),
      owner.cookie,
      { method: "POST", body: { spaceId: exec.id, copyShares: true } },
      SPACES_ENV,
    );
    expect(downgraded.status).toBe(201);
    const downgradedCopy = (await downgraded.json()) as ArtifactSummary;
    expect(downgradedCopy.space?.id).toBe(exec.id);
    expect(downgradedCopy.visibility).toBe("team");
  });

  it("copies collaborative docs (format: doc) cleanly as fresh v1 doc, including live edits and older versions", async () => {
    const prev = DOC_SWITCH.creation;
    DOC_SWITCH.creation = true;
    try {
      const orig = await publishPage(
        owner.cookie,
        {
          title: "Live Doc",
          format: "doc",
          visibility: "team",
          content: "# Heading\n\nInitial paragraph.",
        },
        DOCS_ENV,
      );
      // Edit via doc/ops and save v2, then make an unsaved live edit on top of v2
      const edit = await api(
        app as never,
        `/api/v1/artifacts/${orig.id}/doc/ops`,
        owner.cookie,
        {
          method: "POST",
          body: {
            ops: [
              {
                op: "replace",
                quote: "Initial paragraph.",
                with: "Saved v2 paragraph.",
              },
            ],
          },
        },
        DOCS_ENV,
      );
      expect(edit.status).toBe(200);
      const saveV2 = await api(
        app as never,
        `/api/v1/artifacts/${orig.id}/doc/versions`,
        owner.cookie,
        { method: "POST", body: { name: "Saved v2" } },
        DOCS_ENV,
      );
      expect(saveV2.status).toBe(201);
      const liveEdit = await api(
        app as never,
        `/api/v1/artifacts/${orig.id}/doc/ops`,
        owner.cookie,
        {
          method: "POST",
          body: {
            ops: [
              {
                op: "replace",
                quote: "Saved v2 paragraph.",
                with: "Updated live paragraph.",
              },
            ],
          },
        },
        DOCS_ENV,
      );
      expect(liveEdit.status).toBe(200);

      // Copy latest (captures live edits from DocRoom)
      const latestRes = await api(
        app as never,
        R.copyArtifact(orig.id),
        viewer.cookie,
        { method: "POST", body: {} },
        DOCS_ENV,
      );
      expect(latestRes.status).toBe(201);
      const latestCopy = (await latestRes.json()) as ArtifactSummary;
      expect(latestCopy.format).toBe("doc");
      expect(latestCopy.currentVersion).toBe(1);
      const latestMd = await api(
        app as never,
        R.versionFile(latestCopy.id, 1, "doc.md"),
        viewer.cookie,
        {},
        DOCS_ENV,
      );
      expect(latestMd.status).toBe(200);
      expect(await latestMd.text()).toContain("Updated live paragraph.");

      // Copy v1 specifically (older saved version, before live edit)
      const v1Res = await api(
        app as never,
        R.copyArtifact(orig.id),
        viewer.cookie,
        { method: "POST", body: { version: 1 } },
        DOCS_ENV,
      );
      expect(v1Res.status).toBe(201);
      const v1Copy = (await v1Res.json()) as ArtifactSummary;
      const v1Md = await api(
        app as never,
        R.versionFile(v1Copy.id, 1, "doc.md"),
        viewer.cookie,
        {},
        DOCS_ENV,
      );
      expect(v1Md.status).toBe(200);
      expect(await v1Md.text()).toContain("Initial paragraph.");
    } finally {
      DOC_SWITCH.creation = prev;
    }
  });

  it("works with PAT bearer auth too", async () => {
    const pat = (await createPat(env, viewer.userId, "my-cli")).token;
    const orig = await publishPage(owner.cookie, {
      title: "PAT Test",
      format: "markdown",
      visibility: "team",
      content: "hello pat",
    });
    const res = await api(app as never, R.copyArtifact(orig.id), pat, {
      method: "POST",
      body: { title: "PAT Copy" },
    });
    expect(res.status).toBe(201);
    const copy = (await res.json()) as ArtifactSummary;
    expect(copy.title).toBe("PAT Copy");
    expect(copy.owner.id).toBe(viewer.userId);
  });

  it("streams R2 objects directly without arrayBuffer() and re-opens the source on retry", async () => {
    const orig = await publishPage(owner.cookie, {
      title: "Stream Copy Page",
      format: "html",
      visibility: "team",
      content: "<h1>streamed payload</h1>",
    });

    const getCounts = new Map<string, number>();
    let putCalls = 0;
    let sawStream = false;
    const realFiles = env.FILES;
    const filesProxy = new Proxy(realFiles, {
      get(target, prop) {
        if (prop === "get") {
          return async (key: string, options?: R2GetOptions) => {
            getCounts.set(key, (getCounts.get(key) ?? 0) + 1);
            const obj = await target.get(key, options);
            if (!obj) return null;
            return new Proxy(obj, {
              get(o, p) {
                if (p === "arrayBuffer") {
                  return () => {
                    throw new Error(
                      "obj.arrayBuffer() must not be called during streaming copy",
                    );
                  };
                }
                const v = Reflect.get(o, p, o);
                return typeof v === "function" ? v.bind(o) : v;
              },
            });
          };
        }
        if (prop === "put") {
          return async (
            key: string,
            value: unknown,
            options?: R2PutOptions,
          ) => {
            putCalls++;
            if (value instanceof ReadableStream) sawStream = true;
            if (putCalls === 1) {
              if (value instanceof ReadableStream) {
                await value.cancel().catch(() => undefined);
              }
              throw new Error("put: internal error (10001)");
            }
            return target.put(key, value as never, options);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    setRetryDeps({ sleep: async () => {} });
    try {
      const res = await api(
        app as never,
        R.copyArtifact(orig.id),
        viewer.cookie,
        { method: "POST", body: { title: "Streamed Copy" } },
        { ...env, FILES: filesProxy } as Env,
      );
      expect(res.status).toBe(201);
      const copy = (await res.json()) as ArtifactSummary;
      expect(sawStream).toBe(true);
      expect(putCalls).toBe(2);
      const sourceGets = [...getCounts.entries()].filter(([k]) =>
        k.startsWith(`files/${orig.id}/`),
      );
      expect(sourceGets).toHaveLength(1);
      expect(sourceGets[0]?.[1]).toBe(2);

      const fileRes = await api(
        app as never,
        R.versionFile(copy.id, 1, "index.html"),
        viewer.cookie,
      );
      expect(fileRes.status).toBe(200);
      expect(await fileRes.text()).toBe("<h1>streamed payload</h1>");
    } finally {
      setRetryDeps(null);
    }
  });

  it("re-verifies source access before reading live DO comments so comments added after revocation never reach the copier", async () => {
    const orig = await publishPage(owner.cookie, {
      title: "Revoked Mid-Copy",
      format: "html",
      content: "<h1>before revoke</h1>",
    });
    expect(
      (
        await api(app as never, R.shares(orig.id), owner.cookie, {
          method: "PUT",
          body: { email: viewer.email, role: "commenter" },
        })
      ).status,
    ).toBe(200);

    const beforeCount = await env.DB.prepare(
      "select count(*) as n from artifacts where owner_id = ?",
    )
      .bind(viewer.userId)
      .first<{ n: number }>();

    // Simulate revocation + a sensitive comment posted while files are streaming,
    // right before copyPage reads live comments from the source DO.
    let revokedDuringStream = false;
    const filesProxy = new Proxy(env.FILES, {
      get(target, prop) {
        if (prop === "get") {
          return async (key: string, options?: R2GetOptions) => {
            const obj = await target.get(key, options);
            if (!revokedDuringStream && key.startsWith(`files/${orig.id}/`)) {
              revokedDuringStream = true;
              const unshare = await api(
                app as never,
                R.share(orig.id, viewer.email),
                owner.cookie,
                { method: "DELETE" },
              );
              expect(unshare.status).toBe(204);
              const postComment = await api(
                app as never,
                R.comments(orig.id),
                owner.cookie,
                {
                  method: "POST",
                  body: {
                    anchor: { kind: "note" },
                    body: "TOP_SECRET_AFTER_REVOKE",
                  },
                },
              );
              expect(postComment.status).toBe(201);
            }
            return obj;
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const res = await api(
      app as never,
      R.copyArtifact(orig.id),
      viewer.cookie,
      { method: "POST", body: { copyComments: true } },
      { ...env, FILES: filesProxy } as Env,
    );
    expect(revokedDuringStream).toBe(true);
    expect(res.status).toBe(404);

    // No copy artifact was committed for the copier.
    const afterCount = await env.DB.prepare(
      "select count(*) as n from artifacts where owner_id = ?",
    )
      .bind(viewer.userId)
      .first<{ n: number }>();
    expect(afterCount?.n).toBe(beforeCount?.n);
  });

  it("deletes copied comment picture keys from destination R2 when comments are disabled mid-picture-copy", async () => {
    const orig = await publishPage(owner.cookie, {
      title: "Comments Disabled Mid-Picture-Copy",
      format: "html",
      visibility: "team",
      content: "<h1>page stays intact</h1>",
    });

    // Reserve and upload two comment pictures on orig, then attach both to a comment.
    const uploadCommentPic = async () => {
      const picRes = await api(
        app as never,
        R.commentPictures(orig.id),
        owner.cookie,
        {
          method: "POST",
          body: { type: "image/png", bytes: PNG.byteLength },
        },
      );
      expect(picRes.status).toBe(201);
      const pic = (await picRes.json()) as { pictureId: string; url: string };
      const putPic = await app.fetch(
        new Request(pic.url, {
          method: "PUT",
          headers: {
            "content-type": "image/png",
            "content-length": String(PNG.byteLength),
          },
          body: PNG,
        }),
        env,
      );
      expect(putPic.status).toBe(200);
      return pic;
    };
    const pic1 = await uploadCommentPic();
    const pic2 = await uploadCommentPic();

    const threadRes = await api(
      app as never,
      R.comments(orig.id),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Comment with two pictures",
          pictures: [
            { pictureId: pic1.pictureId, alt: "screenshot 1" },
            { pictureId: pic2.pictureId, alt: "screenshot 2" },
          ],
        },
      },
    );
    expect(threadRes.status).toBe(201);

    const srcPicRows = await env.DB.prepare(
      "select r2_key from comment_pictures where id in (?, ?)",
    )
      .bind(pic1.pictureId, pic2.pictureId)
      .all<{ r2_key: string }>();
    expect(srcPicRows.results).toHaveLength(2);
    const srcPicKeys = new Set(srcPicRows.results.map((r) => r.r2_key));

    // Intercept the picture copy: after the first destination picture is put to
    // R2, disable comments on orig mid-copy so the second picture still copies
    // before final verifySourceComments discards both copied keys and returns 201.
    const sawPicGets = new Set<string>();
    let pendingPicPut = false;
    let disabledDuringPicCopy = false;
    const copiedPicKeys: string[] = [];
    const filesProxy = new Proxy(env.FILES, {
      get(target, prop) {
        if (prop === "get") {
          return async (key: string, options?: R2GetOptions) => {
            if (srcPicKeys.has(key)) {
              sawPicGets.add(key);
              pendingPicPut = true;
            }
            return target.get(key, options);
          };
        }
        if (prop === "put") {
          return async (
            key: string,
            value: unknown,
            options?: R2PutOptions,
          ) => {
            const putRes = await target.put(key, value as never, options);
            if (pendingPicPut) {
              pendingPicPut = false;
              copiedPicKeys.push(key);
              expect(await target.head(key)).not.toBeNull();
              if (!disabledDuringPicCopy) {
                disabledDuringPicCopy = true;
                const disableRes = await api(
                  app as never,
                  R.artifact(orig.id),
                  owner.cookie,
                  { method: "PATCH", body: { comments: false } },
                );
                expect(disableRes.status).toBe(200);
              }
            }
            return putRes;
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const copyRes = await api(
      app as never,
      R.copyArtifact(orig.id),
      viewer.cookie,
      { method: "POST", body: { copyComments: true } },
      { ...env, FILES: filesProxy } as Env,
    );
    expect(sawPicGets.size).toBe(2);
    expect(disabledDuringPicCopy).toBe(true);
    expect(copyRes.status).toBe(201);
    expect(copiedPicKeys).toHaveLength(2);

    const copy = (await copyRes.json()) as ArtifactSummary;
    // Every copied destination picture key must be deleted from R2.
    for (const key of copiedPicKeys) {
      expect(key.startsWith(`files/${copy.id}/`)).toBe(true);
      expect(await env.FILES.head(key)).toBeNull();
    }

    // No comment_pictures rows or comment threads were imported onto the copy.
    const picCount = await env.DB.prepare(
      "select count(*) as n from comment_pictures where artifact_id = ?",
    )
      .bind(copy.id)
      .first<{ n: number }>();
    expect(picCount?.n).toBe(0);

    const commentsRes = await api(
      app as never,
      `${R.comments(copy.id)}?status=all`,
      viewer.cookie,
    );
    expect(commentsRes.status).toBe(200);
    expect(((await commentsRes.json()) as CommentList).threads).toEqual([]);

    // The copy's own page file remains intact.
    const fileRes = await api(
      app as never,
      R.versionFile(copy.id, 1, "index.html"),
      viewer.cookie,
    );
    expect(fileRes.status).toBe(200);
    expect(await fileRes.text()).toBe("<h1>page stays intact</h1>");
  });

  it("retries discarded comment picture R2 deletes and fails copy without committing when delete keeps failing", async () => {
    const orig = await publishPage(owner.cookie, {
      title: "Discarded Picture Delete Failure",
      format: "html",
      visibility: "team",
      content: "<h1>must not leak</h1>",
    });

    const picRes = await api(
      app as never,
      R.commentPictures(orig.id),
      owner.cookie,
      {
        method: "POST",
        body: { type: "image/png", bytes: PNG.byteLength },
      },
    );
    expect(picRes.status).toBe(201);
    const pic = (await picRes.json()) as { pictureId: string; url: string };
    const putPic = await app.fetch(
      new Request(pic.url, {
        method: "PUT",
        headers: {
          "content-type": "image/png",
          "content-length": String(PNG.byteLength),
        },
        body: PNG,
      }),
      env,
    );
    expect(putPic.status).toBe(200);

    const threadRes = await api(
      app as never,
      R.comments(orig.id),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "Comment with picture",
          pictures: [{ pictureId: pic.pictureId, alt: "shot" }],
        },
      },
    );
    expect(threadRes.status).toBe(201);

    const srcPicRow = await env.DB.prepare(
      "select r2_key from comment_pictures where id = ?",
    )
      .bind(pic.pictureId)
      .first<{ r2_key: string }>();
    const srcPicKey = srcPicRow?.r2_key as string;

    setRetryDeps({ sleep: async () => {} });
    try {
      // 1) Transient delete failure is retried and succeeds with no leaked picture.
      let sawPicGet = false;
      let disabled = false;
      let deleteAttempts = 0;
      const retriedKeys: string[] = [];
      const transientProxy = new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "get") {
            return async (key: string, options?: R2GetOptions) => {
              if (key === srcPicKey) sawPicGet = true;
              return target.get(key, options);
            };
          }
          if (prop === "put") {
            return async (
              key: string,
              value: unknown,
              options?: R2PutOptions,
            ) => {
              const putRes = await target.put(key, value as never, options);
              if (sawPicGet && !disabled) {
                retriedKeys.push(key);
                disabled = true;
                expect(
                  (
                    await api(app as never, R.artifact(orig.id), owner.cookie, {
                      method: "PATCH",
                      body: { comments: false },
                    })
                  ).status,
                ).toBe(200);
              }
              return putRes;
            };
          }
          if (prop === "delete") {
            return async (keys: string | string[]) => {
              deleteAttempts++;
              if (deleteAttempts === 1) {
                throw new Error("delete: internal error (10001)");
              }
              return target.delete(keys);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });

      const okRes = await api(
        app as never,
        R.copyArtifact(orig.id),
        viewer.cookie,
        { method: "POST", body: { copyComments: true } },
        { ...env, FILES: transientProxy } as Env,
      );
      expect(okRes.status).toBe(201);
      expect(deleteAttempts).toBe(2);
      expect(retriedKeys).toHaveLength(1);
      expect(await env.FILES.head(retriedKeys[0] as string)).toBeNull();

      // Re-enable comments on orig for the persistent-failure check.
      expect(
        (
          await api(app as never, R.artifact(orig.id), owner.cookie, {
            method: "PATCH",
            body: { comments: true },
          })
        ).status,
      ).toBe(200);
      resetBreaker();

      const beforeCount = await env.DB.prepare(
        "select count(*) as n from artifacts where owner_id = ?",
      )
        .bind(viewer.userId)
        .first<{ n: number }>();

      // 2) Persistent delete failure rethrows (never 201), runs outer cleanup,
      // and commits no copy artifact.
      let sawPicGet2 = false;
      let disabled2 = false;
      let failDeleteCalls = 0;
      const writtenKeys: string[] = [];
      let outerCleanupKeys: string[] = [];
      const failingProxy = new Proxy(env.FILES, {
        get(target, prop) {
          if (prop === "get") {
            return async (key: string, options?: R2GetOptions) => {
              if (key === srcPicKey) sawPicGet2 = true;
              return target.get(key, options);
            };
          }
          if (prop === "put") {
            return async (
              key: string,
              value: unknown,
              options?: R2PutOptions,
            ) => {
              writtenKeys.push(key);
              const putRes = await target.put(key, value as never, options);
              if (sawPicGet2 && !disabled2) {
                disabled2 = true;
                expect(
                  (
                    await api(app as never, R.artifact(orig.id), owner.cookie, {
                      method: "PATCH",
                      body: { comments: false },
                    })
                  ).status,
                ).toBe(200);
              }
              return putRes;
            };
          }
          if (prop === "delete") {
            return async (keys: string | string[]) => {
              const list = Array.isArray(keys) ? keys : [keys];
              // Fail all retry attempts of the discarded-picture batch delete;
              // allow the outer catch full cleanup (which includes page + pic keys).
              if (list.length === 1) {
                failDeleteCalls++;
                throw new Error("delete: internal error (10001)");
              }
              outerCleanupKeys = list;
              return target.delete(keys);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });

      const failRes = await api(
        app as never,
        R.copyArtifact(orig.id),
        viewer.cookie,
        { method: "POST", body: { copyComments: true } },
        { ...env, FILES: failingProxy } as Env,
      );
      expect(failRes.status).toBe(503);
      expect(failDeleteCalls).toBe(3);
      expect(writtenKeys).toHaveLength(2);
      expect(outerCleanupKeys).toEqual(writtenKeys);
      for (const key of writtenKeys) {
        expect(await env.FILES.head(key)).toBeNull();
      }

      const afterCount = await env.DB.prepare(
        "select count(*) as n from artifacts where owner_id = ?",
      )
        .bind(viewer.userId)
        .first<{ n: number }>();
      expect(afterCount?.n).toBe(beforeCount?.n);
    } finally {
      resetBreaker();
      setRetryDeps(null);
    }
  });
});
