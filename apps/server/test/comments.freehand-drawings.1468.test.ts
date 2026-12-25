import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  ANON_ID_HEADER,
  COMMENTS_FREEHAND_DRAWINGS_FLAG,
  type CommentList,
  CommentThreadSchema,
  DRAWING_LIMITS,
  detectDrawingDrift,
  type Member,
  newId,
  R,
  type CommentThread as Thread,
} from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { publish } from "../src/services/artifacts.js";
import { checkAnchor } from "../src/services/comments.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

const withEnv = (over: Record<string, unknown>) =>
  new Proxy(env, {
    get: (t, k) => (k in over ? over[k as string] : (t as never)[k]),
  }) as typeof env;

const FLAG_ON = withEnv({
  FLAG_OVERRIDES: `${COMMENTS_FREEHAND_DRAWINGS_FLAG}=true`,
});
const FLAG_OFF = withEnv({
  FLAG_OVERRIDES: `${COMMENTS_FREEHAND_DRAWINGS_FLAG}=false`,
});

// Valid 1x1 PNGs (two distinct pixel colors so their SHA-256 digests differ).
const PNG_1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const PNG_2_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const fromBase64 = (b64: string) =>
  Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const PNG_1 = fromBase64(PNG_1_B64);
const PNG_2 = fromBase64(PNG_2_B64);
const PDF_1 = "%PDF-1.4\n% freehand v1\n";
const PDF_2 = "%PDF-1.4\n% freehand v2 changed\n";

const sha256Hex = async (data: Uint8Array | string) => {
  const bytes =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes as BufferSource),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
};

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

type U = { cookie: string; userId: string; member: Member; email: string };
let owner: U;
let editor: U;
let commenter: U;
let viewer: U;
let stranger: U;

async function mkUser(prefix: string): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, "member");
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

let ipSeq = 0;
const nextIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;

async function req(
  path: string,
  who: U | null,
  init: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    env?: typeof env;
  } = {},
) {
  const targetEnv = init.env ?? FLAG_ON;
  const headers: Record<string, string> = {
    ...(who ? { cookie: who.cookie } : { "cf-connecting-ip": nextIp() }),
    ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    ...(init.method && init.method !== "GET" ? { "X-OA-Request": "1" } : {}),
    ...init.headers,
  };
  return app.fetch(
    new Request(`http://app.localhost${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
    targetEnv,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
}

const pubImage = async (
  bytes: Uint8Array = PNG_1,
  extra: Record<string, unknown> = {},
  id?: string,
) =>
  (
    await publish(
      env,
      owner.member,
      {
        ...(id ? { id } : {}),
        title: "Diagram",
        entry: "diagram.png",
        files: {
          "diagram.png": { base64: toBase64(bytes) },
        },
        comments: "everyone",
        ...extra,
      } as never,
      null,
      undefined,
      id ? "version" : "create",
    )
  ).id;

const pubFormat = async (
  format: "pdf" | "html" | "markdown" | "code",
  content: string,
  extra: Record<string, unknown> = {},
  id?: string,
) =>
  (
    await publish(
      env,
      owner.member,
      {
        ...(id ? { id } : {}),
        title: `doc-${format}`,
        format,
        content,
        comments: "everyone",
        ...extra,
      } as never,
      null,
      undefined,
      id ? "version" : "create",
    )
  ).id;

const imageDrawing = (extra: Record<string, unknown> = {}) => ({
  kind: "drawing",
  strokes: [
    {
      points: [
        [0.1, 0.2],
        [0.25, 0.35],
        [0.4, 0.2],
      ],
      color: "red",
      width: "medium",
    },
  ],
  ...extra,
});

const pdfDrawing = (extra: Record<string, unknown> = {}) =>
  imageDrawing({
    page: 1,
    quote: "Total revenue",
    dimensions: { width: 612, height: 792 },
    ...extra,
  });

const inDo = <T>(id: string, cb: (i: ArtifactRuntime) => T | Promise<T>) =>
  runInDurableObject(
    runtimeStub(env, id) as unknown as DurableObjectStub<ArtifactRuntime>,
    cb,
  );

beforeAll(async () => {
  owner = await mkUser("fh-owner");
  editor = await mkUser("fh-editor");
  commenter = await mkUser("fh-commenter");
  viewer = await mkUser("fh-viewer");
  stranger = await mkUser("fh-stranger");
});

describe("freehand drawing comments: flag OFF (fail closed)", () => {
  it("rejects drawing anchors with 400 invalid_anchor and zero DB/R2 reads when flag is off", async () => {
    const imgId = await pubImage(PNG_1, { visibility: "team" });
    const pdfId = await pubFormat("pdf", PDF_1, { visibility: "team" });

    // HTTP POST with default (flag off) env fails closed.
    const rImg = await req(R.comments(imgId), owner, {
      method: "POST",
      body: { anchor: imageDrawing(), body: "circle here" },
      env: FLAG_OFF,
    });
    expect(rImg.status).toBe(400);
    expect(await errOf(rImg)).toMatchObject({
      code: "invalid_anchor",
      message: "Drawing comments are not enabled",
    });

    const rPdf = await req(R.comments(pdfId), owner, {
      method: "POST",
      body: { anchor: pdfDrawing(), body: "arrow on page 1" },
      env: FLAG_OFF,
    });
    expect(rPdf.status).toBe(400);
    expect(await errOf(rPdf)).toMatchObject({ code: "invalid_anchor" });

    // Direct checkAnchor fails closed before beforeVerify, DB, or R2 reads.
    const prepare = vi.fn(() => {
      throw new Error("must not query DB when flag is off");
    });
    const get = vi.fn(() => {
      throw new Error("must not read R2 when flag is off");
    });
    const beforeVerify = vi.fn();
    await expect(
      checkAnchor(
        { DB: { prepare }, FILES: { get }, PLAN: "paid" } as never,
        { id: imgId, format: "image", currentVersion: 1 },
        imageDrawing(),
        beforeVerify,
      ),
    ).rejects.toMatchObject({ code: "invalid_anchor" });
    expect(prepare).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(beforeVerify).not.toHaveBeenCalled();
  });

  it("leaves note, text, and pin anchors untouched when flag is off", async () => {
    const imgId = await pubImage(PNG_1, { visibility: "public" });
    const pinRes = await req(R.comments(imgId), owner, {
      method: "POST",
      body: { anchor: { kind: "pin", x: 0.5, y: 0.5 }, body: "pin works" },
      env: FLAG_OFF,
    });
    expect(pinRes.status).toBe(201);

    const noteRes = await req(R.comments(imgId), owner, {
      method: "POST",
      body: { anchor: { kind: "note" }, body: "note works" },
      env: FLAG_OFF,
    });
    expect(noteRes.status).toBe(201);

    // Signed-out GET omits freehandDrawings when off, sets true when on.
    const listOff = (await (
      await req(R.comments(imgId), null, { env: FLAG_OFF })
    ).json()) as CommentList;
    expect(listOff.freehandDrawings).toBeUndefined();

    const listOn = (await (
      await req(R.comments(imgId), null, { env: FLAG_ON })
    ).json()) as CommentList;
    expect(listOn.freehandDrawings).toBe(true);
  });
});

describe("freehand drawing comments: flag ON validation & storage", () => {
  it("creates, stamps contentHash, and persists drawing anchors on images (and rejects page on images)", async () => {
    const imgId = await pubImage(PNG_1, { visibility: "team" });
    const wantHash = await sha256Hex(PNG_1);

    // Rejects page on non-PDF image.
    const withPage = await req(R.comments(imgId), owner, {
      method: "POST",
      body: { anchor: imageDrawing({ page: 1 }), body: "bad page" },
    });
    expect(withPage.status).toBe(400);
    expect(await errOf(withPage)).toMatchObject({ code: "invalid_anchor" });

    // Accepts image drawing without page, defaults omitted color/width, overwrites client hash.
    const created = await req(R.comments(imgId), owner, {
      method: "POST",
      body: {
        anchor: {
          kind: "drawing",
          strokes: [
            {
              points: [
                [0.1, 0.2],
                [0.8, 0.9],
              ],
            },
          ],
          contentHash: "f".repeat(64),
          dimensions: { width: 640, height: 480 },
        },
        body: "Highlight this corner",
      },
    });
    expect(created.status).toBe(201);
    const t = CommentThreadSchema.parse(await created.json());
    expect(t.version).toBe(1);
    expect(t.anchor).toEqual({
      kind: "drawing",
      version: 1,
      strokes: [
        {
          points: [
            [0.1, 0.2],
            [0.8, 0.9],
          ],
          color: "amber",
          width: "medium",
        },
      ],
      contentHash: wantHash,
      dimensions: { width: 640, height: 480 },
    });

    // Persisted and readable on GET.
    const listed = (await (
      await req(R.comments(imgId), owner)
    ).json()) as CommentList;
    expect(listed.threads).toHaveLength(1);
    expect(listed.threads[0]?.anchor).toEqual(t.anchor);
  });

  it("creates drawing anchors on PDFs with required page and optional nearest quote", async () => {
    const pdfId = await pubFormat("pdf", PDF_1, { visibility: "team" });
    const wantHash = await sha256Hex(PDF_1);

    // Missing page on PDF is 400 invalid_anchor.
    const noPage = await req(R.comments(pdfId), owner, {
      method: "POST",
      body: { anchor: imageDrawing(), body: "missing page" },
    });
    expect(noPage.status).toBe(400);
    expect(await errOf(noPage)).toMatchObject({ code: "invalid_anchor" });

    // Valid PDF drawing with page, quote, and dimensions succeeds.
    const ok = await req(R.comments(pdfId), owner, {
      method: "POST",
      body: { anchor: pdfDrawing({ page: 2 }), body: "Check Q3 total" },
    });
    expect(ok.status).toBe(201);
    const t = CommentThreadSchema.parse(await ok.json());
    expect(t.anchor).toMatchObject({
      kind: "drawing",
      version: 1,
      page: 2,
      contentHash: wantHash,
      quote: "Total revenue",
      dimensions: { width: 612, height: 792 },
    });
  });

  it("rejects drawing anchors on html, markdown, and code artifacts and missing versions", async () => {
    const htmlId = await pubFormat("html", "<p>hello</p>", {
      visibility: "team",
    });
    const mdId = await pubFormat("markdown", "# hi", { visibility: "team" });
    const codeId = await pubFormat("code", "const x = 1;", {
      visibility: "team",
    });
    const imgId = await pubImage(PNG_1, { visibility: "team" });

    for (const id of [htmlId, mdId, codeId]) {
      const r = await req(R.comments(id), owner, {
        method: "POST",
        body: { anchor: imageDrawing(), body: "nope" },
      });
      expect(r.status).toBe(400);
      expect(await errOf(r)).toMatchObject({ code: "invalid_anchor" });
    }

    const missingVer = await req(R.comments(imgId), owner, {
      method: "POST",
      body: { anchor: imageDrawing({ version: 9 }), body: "missing version" },
    });
    expect(missingVer.status).toBe(422);
    expect(await errOf(missingVer)).toMatchObject({
      code: "anchor_not_in_version",
    });
  });

  it("rejects coordinate, stroke/point cap, enum injection, and payload byte cap violations", async () => {
    const imgId = await pubImage(PNG_1, { visibility: "team" });
    const badAnchors: unknown[] = [
      imageDrawing({
        strokes: [{ points: [[-0.01, 0.5]], color: "red", width: "thin" }],
      }),
      imageDrawing({
        strokes: [{ points: [[0.5, 1.01]], color: "red", width: "thin" }],
      }),
      imageDrawing({
        strokes: [
          {
            points: [[0.5, 0.5]],
            color: "red; background:url(javascript:alert(1))",
            width: "thin",
          },
        ],
      }),
      imageDrawing({
        strokes: [{ points: [[0.5, 0.5]], color: "red", width: "5px" }],
      }),
      imageDrawing({
        strokes: Array.from({ length: DRAWING_LIMITS.maxStrokes + 1 }, () => ({
          points: [[0.1, 0.2]],
          color: "ink",
          width: "thin",
        })),
      }),
      imageDrawing({
        strokes: [
          {
            points: Array.from(
              { length: DRAWING_LIMITS.maxPointsPerStroke + 1 },
              () => [0.1, 0.2],
            ),
            color: "blue",
            width: "medium",
          },
        ],
      }),
      imageDrawing({
        strokes: Array.from({ length: 5 }, () => ({
          points: Array.from({ length: 201 }, () => [0.1, 0.2]),
          color: "green",
          width: "thin",
        })),
      }),
      imageDrawing({
        strokes: Array.from({ length: 4 }, () => ({
          points: Array.from({ length: 200 }, () => [
            0.1234567890123456, 0.9876543210987654,
          ]),
          color: "purple",
          width: "thick",
        })),
      }),
      imageDrawing({ contentHash: "not-a-sha256" }),
    ];

    for (const anchor of badAnchors) {
      const r = await req(R.comments(imgId), owner, {
        method: "POST",
        body: { anchor, body: "invalid" },
      });
      expect(r.status).toBe(400);
      expect(await errOf(r)).toMatchObject({ code: "invalid_anchor" });
    }
  });

  it("enforces rate limit before pre-digest R2 hash reads", async () => {
    const pdfId = await pubFormat("pdf", PDF_1, { visibility: "team" });
    await env.DB.prepare(
      "update versions set manifest = json_remove(manifest, '$[0].digest') where artifact_id = ?",
    )
      .bind(pdfId)
      .run();
    const get = vi.fn();
    await expect(
      checkAnchor(
        { DB: env.DB, FILES: { get }, PLAN: "paid" } as never,
        { id: pdfId, format: "pdf", currentVersion: 1 },
        pdfDrawing({ version: 1 }),
        async () => {
          throw new Error("rate_limited");
        },
        undefined,
        undefined,
        async () => true,
      ),
    ).rejects.toThrow("rate_limited");
    expect(get).not.toHaveBeenCalled();
  });

  it("detects version drift across image and PDF versions using stamped contentHash and dimensions", async () => {
    // Image v1 -> v2
    const imgId = await pubImage(PNG_1, { visibility: "team" });
    const tImg = CommentThreadSchema.parse(
      await (
        await req(R.comments(imgId), owner, {
          method: "POST",
          body: {
            anchor: imageDrawing({ dimensions: { width: 800, height: 600 } }),
            body: "v1 diagram",
          },
        })
      ).json(),
    );
    await pubImage(PNG_2, { visibility: "team" }, imgId);
    const imgVersions = (await (
      await api(app, R.versions(imgId), owner.cookie)
    ).json()) as { version: number; contentHash: string | null }[];
    const v2ImgHash = imgVersions.find((v) => v.version === 2)?.contentHash;
    const v1ImgHash = imgVersions.find((v) => v.version === 1)?.contentHash;

    expect(tImg.anchor.kind).toBe("drawing");
    if (tImg.anchor.kind === "drawing") {
      expect(tImg.anchor.contentHash).toBe(v1ImgHash);
      expect(
        detectDrawingDrift(tImg.anchor, { contentHash: v1ImgHash }, "image"),
      ).toEqual({ changed: false, reason: null, message: null });
      expect(
        detectDrawingDrift(tImg.anchor, { contentHash: v2ImgHash }, "image"),
      ).toEqual({
        changed: true,
        reason: "content_hash",
        message: "The image changed since this was placed.",
      });
    }

    // PDF v1 -> v2
    const pdfId = await pubFormat("pdf", PDF_1, { visibility: "team" });
    const tPdf = CommentThreadSchema.parse(
      await (
        await req(R.comments(pdfId), owner, {
          method: "POST",
          body: { anchor: pdfDrawing({ page: 1 }), body: "v1 pdf page" },
        })
      ).json(),
    );
    await pubFormat("pdf", PDF_2, { visibility: "team" }, pdfId);
    const pdfVersions = (await (
      await api(app, R.versions(pdfId), owner.cookie)
    ).json()) as { version: number; contentHash: string | null }[];
    const v2PdfHash = pdfVersions.find((v) => v.version === 2)?.contentHash;

    if (tPdf.anchor.kind === "drawing") {
      expect(
        detectDrawingDrift(tPdf.anchor, { contentHash: v2PdfHash }, "pdf"),
      ).toEqual({
        changed: true,
        reason: "content_hash",
        message: "This page changed since this was placed.",
      });
    }
  });

  it("accounts for drawing anchor bytes in DO listThreads budget", async () => {
    const imgId = await pubImage(PNG_1, { visibility: "team" });
    const bigStroke = {
      points: Array.from(
        { length: 40 },
        (_, i) => [Number((i / 100).toFixed(2)), 0.5] as [number, number],
      ),
      color: "red" as const,
      width: "medium" as const,
    };
    await inDo(imgId, async (doInst) => {
      const { listThreads } = await import("../src/runtime/comments-store.js");
      const sql = (doInst as unknown as { sql: SqlStorage }).sql;
      doInst.now = () => 1_800_000_000_000;
      await doInst.commentsAdd({
        actor: { kind: "user", ref: owner.userId },
        rate: "u:1",
        anchor: {
          kind: "drawing",
          version: 1,
          strokes: [bigStroke],
          contentHash: "a".repeat(64),
        },
        version: 1,
        body: "first",
      });
      doInst.now = () => 1_800_000_060_000;
      await doInst.commentsAdd({
        actor: { kind: "user", ref: owner.userId },
        rate: "u:2",
        anchor: {
          kind: "drawing",
          version: 1,
          strokes: [bigStroke],
          contentHash: "a".repeat(64),
        },
        version: 1,
        body: "second",
      });
      // Bodies total only 11 bytes, but each drawing anchor is > 500 bytes.
      const cut = listThreads(sql, "all", 900);
      expect(cut.truncated).toBe(true);
      expect(cut.threads).toHaveLength(1);
      expect(cut.threads[0]?.comments[0]?.body).toBe("second");
    });
  });
});

describe("freehand drawing comments: authz (owner, editor, commenter, viewer, guest, stranger, embed)", () => {
  it("enforces owner, editor, commenter, viewer, stranger, and embed permissions on private image", async () => {
    const imgId = await pubImage(PNG_1, { visibility: "private" });
    expect(
      (
        await api(app, R.shares(imgId), owner.cookie, {
          method: "PUT",
          body: { email: editor.email, role: "editor" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(app, R.shares(imgId), owner.cookie, {
          method: "PUT",
          body: { email: commenter.email, role: "commenter" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(app, R.shares(imgId), owner.cookie, {
          method: "PUT",
          body: { email: viewer.email, role: "viewer" },
        })
      ).status,
    ).toBe(200);

    // Owner creates drawing thread.
    const ownerRes = await req(R.comments(imgId), owner, {
      method: "POST",
      body: { anchor: imageDrawing(), body: "owner draw" },
    });
    expect(ownerRes.status).toBe(201);
    const ownerThread = (await ownerRes.json()) as Thread;

    // Editor creates drawing thread.
    const editorRes = await req(R.comments(imgId), editor, {
      method: "POST",
      body: { anchor: imageDrawing(), body: "editor draw" },
    });
    expect(editorRes.status).toBe(201);
    const editorThread = (await editorRes.json()) as Thread;

    // Commenter creates drawing thread, can read all, cannot delete owner's.
    const commenterRes = await req(R.comments(imgId), commenter, {
      method: "POST",
      body: { anchor: imageDrawing(), body: "commenter draw" },
    });
    expect(commenterRes.status).toBe(201);
    const commenterThread = (await commenterRes.json()) as Thread;

    const commenterDelOwner = await req(
      `${R.comments(imgId)}/${ownerThread.id}/comments/${ownerThread.comments[0]?.id}`,
      commenter,
      { method: "DELETE" },
    );
    expect(commenterDelOwner.status).toBe(403);

    // Read-only viewer share cannot post or read comments on a private artifact (fail closed 404).
    const viewerPost = await req(R.comments(imgId), viewer, {
      method: "POST",
      body: { anchor: imageDrawing(), body: "viewer draw" },
    });
    expect(viewerPost.status).toBe(404);

    // Editor moderates: can delete commenter's drawing thread.
    const editorDelCommenter = await req(
      `${R.comments(imgId)}/${commenterThread.id}/comments/${commenterThread.comments[0]?.id}`,
      editor,
      { method: "DELETE" },
    );
    expect(editorDelCommenter.status).toBe(204);

    // Owner moderates: can delete editor's drawing thread.
    const ownerDelEditor = await req(
      `${R.comments(imgId)}/${editorThread.id}/comments/${editorThread.comments[0]?.id}`,
      owner,
      { method: "DELETE" },
    );
    expect(ownerDelEditor.status).toBe(204);

    // Stranger gets 404 on private image (never leaks flag or anchor validation).
    const strangerPost = await req(R.comments(imgId), stranger, {
      method: "POST",
      body: { anchor: imageDrawing(), body: "nope" },
    });
    expect(strangerPost.status).toBe(404);
    const strangerGet = await req(R.comments(imgId), stranger);
    expect(strangerGet.status).toBe(404);

    // Signed-out guest gets 404 on private image.
    const anonPrivate = await req(R.comments(imgId), null, {
      method: "POST",
      body: { anchor: imageDrawing(), body: "anon private" },
    });
    expect(anonPrivate.status).toBe(404);

    // Embed request on private image gets 404 (embeds are treated as signed out).
    const embedRes = await req(R.comments(imgId), owner, {
      method: "POST",
      headers: { "x-oa-embed": "1" },
      body: { anchor: imageDrawing(), body: "embed" },
    });
    expect(embedRes.status).toBe(404);
  });

  it("enforces guest permissions on public, signed-in-only, and comments-off artifacts", async () => {
    // Public with comments: everyone -> signed-out guest can post a drawing.
    const pubId = await pubImage(PNG_1, {
      visibility: "public",
      comments: "everyone",
    });
    const guestPost = await req(R.comments(pubId), null, {
      method: "POST",
      body: {
        anchor: imageDrawing(),
        body: "guest sketch",
        guestName: "Sam",
      },
    });
    expect(guestPost.status).toBe(201);
    expect(guestPost.headers.get(ANON_ID_HEADER)).toBeTruthy();
    const guestThread = CommentThreadSchema.parse(await guestPost.json());
    expect(guestThread.anchor.kind).toBe("drawing");
    expect(guestThread.comments[0]?.author).toMatchObject({
      kind: "guest",
      name: "Sam",
      me: true,
    });

    // Embed request on public image gets 403 forbidden.
    const embedPublic = await req(R.comments(pubId), null, {
      method: "POST",
      headers: { "x-oa-embed": "1" },
      body: { anchor: imageDrawing(), body: "embed public" },
    });
    expect(embedPublic.status).toBe(403);

    // Public with comments: signed-in -> signed-out guest blocked (403 comments_signed_in_only).
    const signedInId = await pubImage(PNG_1, {
      visibility: "public",
      comments: "signed-in",
    });
    const guestBlocked = await req(R.comments(signedInId), null, {
      method: "POST",
      body: { anchor: imageDrawing(), body: "blocked" },
    });
    expect(guestBlocked.status).toBe(403);
    expect(await errOf(guestBlocked)).toMatchObject({
      code: "comments_signed_in_only",
    });

    // Comments off -> 403 comments_off even for owner.
    const offId = await pubImage(PNG_1, {
      visibility: "public",
      comments: false,
    });
    const offRes = await req(R.comments(offId), owner, {
      method: "POST",
      body: { anchor: imageDrawing(), body: "comments off" },
    });
    expect(offRes.status).toBe(403);
    expect(await errOf(offRes)).toMatchObject({ code: "comments_off" });
  });
});

describe("freehand drawing comments: MCP add_comment & list_comments", () => {
  it("fails closed when flag is off and supports PDF drawing threads when flag is on", async () => {
    const pdfId = await pubFormat("pdf", PDF_1, { visibility: "private" });
    const { token } = await createPat(env, owner.userId, "fh-mcp");

    // Flag OFF: add_comment with drawing anchor fails closed.
    const clientOff = await connect(token, { env: FLAG_OFF });
    try {
      const denied = await tool(clientOff, "add_comment", {
        id: pdfId,
        body: "blocked drawing",
        anchor: pdfDrawing({ page: 1 }),
      });
      expect(denied.isError).toBe(true);
      expect(textOf(denied)).toContain("Drawing comments are not enabled");
    } finally {
      await close(clientOff);
    }

    // Flag ON: add_comment creates PDF drawing thread and list_comments reads it back.
    const clientOn = await connect(token, { env: FLAG_ON });
    try {
      const created = await tool(clientOn, "add_comment", {
        id: pdfId,
        body: "Circle on page 1",
        anchor: pdfDrawing({ page: 1 }),
        verbose: true,
      });
      expect(created.isError).toBeFalsy();
      expect(created.structuredContent).toMatchObject({
        thread: {
          anchor: {
            kind: "drawing",
            version: 1,
            page: 1,
            quote: "Total revenue",
            contentHash: await sha256Hex(PDF_1),
          },
        },
      });

      const listed = await tool(clientOn, "list_comments", {
        id: pdfId,
        verbose: true,
      });
      expect(listed.isError).toBeFalsy();
      const threads = (listed.structuredContent as { threads: Thread[] })
        .threads;
      expect(threads).toHaveLength(1);
      expect(threads[0]?.anchor.kind).toBe("drawing");
    } finally {
      await close(clientOn);
    }
  });
});
