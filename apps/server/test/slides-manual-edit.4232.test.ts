import { env } from "cloudflare:workers";
import {
  canonicalPresenterNotesJson,
  newId,
  R,
  SLIDES_MANIFEST_PATH,
  SLIDES_MANUAL_EDIT_FLAG,
  SlidesEditResultSchema,
  type SlidesManifest,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { fetchAndWait, login } from "./helpers.js";

const app = createApp();

const BOTH_OFF_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  FLAG_OVERRIDES: "slides.enabled=false,slides.manual_edit=false",
} as Env;

const SLIDES_ONLY_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  FLAG_OVERRIDES: "slides.enabled=true,slides.manual_edit=false",
} as Env;

const MANUAL_ONLY_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  FLAG_OVERRIDES: `slides.enabled=false,${SLIDES_MANUAL_EDIT_FLAG}=true`,
} as Env;

const BOTH_ON_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  FLAG_OVERRIDES: `slides.enabled=true,${SLIDES_MANUAL_EDIT_FLAG}=true`,
} as Env;

function sendReq(
  targetEnv: Env,
  path: string,
  auth: string | null,
  opts: { method?: string; body?: unknown } = {},
) {
  const headers = new Headers();
  if (auth) {
    if (auth.startsWith("oa_pat_") || auth.startsWith("Bearer ")) {
      headers.set(
        "authorization",
        auth.startsWith("Bearer ") ? auth : `Bearer ${auth}`,
      );
    } else {
      headers.set("cookie", auth);
      if (opts.method && opts.method !== "GET" && opts.method !== "HEAD") {
        headers.set("x-oa-request", "1");
      }
    }
  }
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(opts.body);
  }
  return fetchAndWait(
    app,
    new Request(`http://app.localhost${path}`, {
      method: opts.method ?? "GET",
      headers,
      body,
    }),
    targetEnv,
  );
}

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const BASE_DECK_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Color Deck</title></head>
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
<div class="os-page" data-idx="0"><main data-slide-id="cover"><h1>Cover</h1></main></div>
<div class="os-page" data-idx="1" hidden><main data-slide-id="trap"><h1>HSL Trap</h1></main></div>
</div></div>
<div class="os-counter"><span id="os-cur">1</span> / <span id="os-total">2</span></div>
</body>
</html>`;

const BASE_MANIFEST: SlidesManifest = {
  schemaVersion: 1,
  assets: ["assets/logo.png"],
  slides: [
    { id: "cover", title: "Cover", text: "Intro", alt: [] },
    { id: "trap", title: "HSL Trap", text: "Luminance", alt: [] },
  ],
};

describe("manual slides edit API (#4232 slice 1)", () => {
  const tag = newId()
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase()
    .slice(0, 8);

  let owner: { cookie: string; userId: string; email: string };
  let editor: { cookie: string; userId: string; email: string };
  let commenter: { cookie: string; userId: string; email: string };
  let viewer: { cookie: string; userId: string; email: string };
  let stranger: { cookie: string; userId: string; email: string };
  let ownerPat: string;

  let slideArtifactId: string;
  let htmlArtifactId: string;

  beforeAll(async () => {
    owner = {
      ...(await login(`smed-owner-${tag}@x.com`, "owner")),
      email: `smed-owner-${tag}@x.com`,
    };
    editor = {
      ...(await login(`smed-editor-${tag}@x.com`, "member")),
      email: `smed-editor-${tag}@x.com`,
    };
    commenter = {
      ...(await login(`smed-commenter-${tag}@x.com`, "member")),
      email: `smed-commenter-${tag}@x.com`,
    };
    viewer = {
      ...(await login(`smed-viewer-${tag}@x.com`, "member")),
      email: `smed-viewer-${tag}@x.com`,
    };
    stranger = {
      ...(await login(`smed-stranger-${tag}@x.com`, "member")),
      email: `smed-stranger-${tag}@x.com`,
    };

    const ownerMember = await getUser(BOTH_ON_ENV, owner.userId);
    if (!ownerMember) throw new Error("owner missing");

    const pat = await createPat(
      BOTH_ON_ENV,
      owner.userId,
      `slides-edit-pat-${tag}`,
      "full",
    );
    ownerPat = pat.token;

    const slidePub = await publish(
      BOTH_ON_ENV,
      ownerMember,
      {
        title: "Color Deck",
        format: "slides",
        entry: "deck.html",
        files: {
          "deck.html": BASE_DECK_HTML,
          [SLIDES_MANIFEST_PATH]: JSON.stringify(BASE_MANIFEST),
          "assets/logo.png": { base64: TINY_PNG_B64 },
        },
        presenterNotes: {
          cover: "Initial cover note.",
          trap: "Initial trap note.",
        },
      },
      null,
      undefined,
      "create",
    );
    slideArtifactId = slidePub.id;

    await putShare(BOTH_ON_ENV, ownerMember, slideArtifactId, {
      email: editor.email,
      role: "editor",
    });
    await putShare(BOTH_ON_ENV, ownerMember, slideArtifactId, {
      email: commenter.email,
      role: "commenter",
    });
    await putShare(BOTH_ON_ENV, ownerMember, slideArtifactId, {
      email: viewer.email,
      role: "viewer",
    });

    const htmlPub = await publish(
      BOTH_ON_ENV,
      ownerMember,
      {
        title: "Plain HTML Page",
        format: "html",
        content: "<!doctype html><html><body><h1>Hello</h1></body></html>",
      },
      null,
      undefined,
      "create",
    );
    htmlArtifactId = htmlPub.id;
  });

  it("fails closed with 404 when slides.manual_edit or slides.enabled is off (signed-in AND signed-out)", async () => {
    const body = {
      editSessionId: `sle-off-${tag}`,
      expectedVersion: 1,
      presenterNotes: { cover: "Blocked note" },
    };

    for (const auth of [owner.cookie, null] as const) {
      const r1 = await sendReq(
        BOTH_OFF_ENV,
        R.slidesEdit(slideArtifactId),
        auth,
        { method: "POST", body },
      );
      expect(r1.status).toBe(404);

      const r2 = await sendReq(
        SLIDES_ONLY_ENV,
        R.slidesEdit(slideArtifactId),
        auth,
        { method: "POST", body },
      );
      expect(r2.status).toBe(404);

      const r3 = await sendReq(
        MANUAL_ONLY_ENV,
        R.slidesEdit(slideArtifactId),
        auth,
        { method: "POST", body },
      );
      expect(r3.status).toBe(404);
    }
  });

  it("enforces auth, role gating, human session, and slides-only format", async () => {
    const body = {
      editSessionId: `sle-acl-${tag}`,
      expectedVersion: 1,
      presenterNotes: { cover: "Attempt" },
    };

    const anonRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      null,
      { method: "POST", body },
    );
    expect(anonRes.status).toBe(401);

    const strangerRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      stranger.cookie,
      { method: "POST", body },
    );
    expect(strangerRes.status).toBe(404);

    const viewerRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      viewer.cookie,
      { method: "POST", body },
    );
    expect(viewerRes.status).toBe(403);

    const commenterRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      commenter.cookie,
      { method: "POST", body },
    );
    expect(commenterRes.status).toBe(403);

    const patRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      ownerPat,
      { method: "POST", body },
    );
    expect(patRes.status).toBe(403);
    const patErr = (await patRes.json()) as { error?: { code?: string } };
    expect(patErr.error?.code).toBe("human_session_required");

    const htmlRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(htmlArtifactId),
      owner.cookie,
      { method: "POST", body },
    );
    expect(htmlRes.status).toBe(400);
    const htmlErr = (await htmlRes.json()) as { error?: { code?: string } };
    expect(htmlErr.error?.code).toBe("unsupported_format");
  });

  it("persists synced deck.html + slides.json, preserves untouched assets, coalesces session saves, syncs presenterNotes, and rejects 409 conflicts", async () => {
    const sessionId = `sle-main-${tag}`;
    const updatedManifest: SlidesManifest = {
      ...BASE_MANIFEST,
      slides: [
        ...BASE_MANIFEST.slides,
        { id: "slide-3", title: "Slide 3", text: "Added slide", alt: [] },
      ],
    };
    const updatedHtml = BASE_DECK_HTML.replace(
      '</div></div>\n<div class="os-counter"><span id="os-cur">1</span> / <span id="os-total">2</span></div>',
      '<div class="os-page" data-idx="2" hidden><main data-slide-id="slide-3"><h1>Slide 3</h1></main></div></div></div>\n<div class="os-counter"><span id="os-cur">1</span> / <span id="os-total">3</span></div>',
    );

    // 1. First save allocates v2 and keeps untouched assets/logo.png + existing notes.
    const r1 = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: sessionId,
          expectedVersion: 1,
          files: [
            { path: "deck.html", content: updatedHtml },
            {
              path: SLIDES_MANIFEST_PATH,
              content: JSON.stringify(updatedManifest),
            },
          ],
        },
      },
    );
    expect(r1.status).toBe(201);
    const res1 = SlidesEditResultSchema.parse(await r1.json());
    expect(res1.version).toBe(2);
    expect(res1.coalesced).toBe(false);
    expect(res1.presenterNotes).toEqual({
      cover: "Initial cover note.",
      trap: "Initial trap note.",
    });

    // Verify untouched binary asset is still downloadable on v2.
    const assetRes = await sendReq(
      BOTH_ON_ENV,
      R.versionFile(slideArtifactId, 2, "assets/logo.png"),
      owner.cookie,
    );
    expect(assetRes.status).toBe(200);

    // 2. Subsequent Speaker Notes edit in same session coalesces onto v2.
    const r2 = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: sessionId,
          expectedVersion: 2,
          presenterNotes: {
            cover: "Updated cover speaker note.",
            "slide-3": "New slide talking points.",
          },
        },
      },
    );
    expect(r2.status).toBe(200);
    const res2 = SlidesEditResultSchema.parse(await r2.json());
    expect(res2.version).toBe(2);
    expect(res2.coalesced).toBe(true);
    expect(res2.presenterNotes).toEqual({
      cover: "Updated cover speaker note.",
      "slide-3": "New slide talking points.",
    });

    // Verify Presenter Console endpoint reads the exact updated editor-only notes.
    const notesRes = await sendReq(
      BOTH_ON_ENV,
      R.presenterNotes(slideArtifactId, 2),
      editor.cookie,
    );
    expect(notesRes.status).toBe(200);
    expect(await notesRes.json()).toEqual({
      notes: {
        cover: "Updated cover speaker note.",
        "slide-3": "New slide talking points.",
      },
    });

    // Viewer still cannot read editor-only presenter notes.
    const viewerNotesRes = await sendReq(
      BOTH_ON_ENV,
      R.presenterNotes(slideArtifactId, 2),
      viewer.cookie,
    );
    expect(viewerNotesRes.status).toBe(404);

    // 3. Rejects presenterNotes referencing a nonexistent slide ID.
    const badNoteRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: sessionId,
          expectedVersion: 2,
          presenterNotes: { ghost_slide: "Should fail" },
        },
      },
    );
    expect(badNoteRes.status).toBe(400);

    // 4. Stale expectedVersion returns 409 version_conflict with currentVersion.
    const conflictRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      editor.cookie,
      {
        method: "POST",
        body: {
          editSessionId: `sle-editor-${tag}`,
          expectedVersion: 1,
          presenterNotes: { cover: "Stale edit" },
        },
      },
    );
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as {
      error?: { code?: string; details?: { currentVersion?: number } };
    };
    expect(conflictBody.error?.code).toBe("version_conflict");
    expect(conflictBody.error?.details?.currentVersion).toBe(2);

    // 5. Omitting presenterNotes on a subsequent bundle edit preserves existing notes (never wipes to {}).
    const preserveRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: sessionId,
          expectedVersion: 2,
          files: [
            { path: "deck.html", content: `${updatedHtml}\n<!-- keep -->` },
          ],
        },
      },
    );
    expect(preserveRes.status).toBe(200);
    const preserved = SlidesEditResultSchema.parse(await preserveRes.json());
    expect(preserved.presenterNotes).toEqual({
      cover: "Updated cover speaker note.",
      "slide-3": "New slide talking points.",
    });

    // 6. Notes-only edit with stale expectedNotesHash after a coalesced notes edit returns 409
    // even though version (2) and deck.html contentHash did NOT change!
    const sha256Hex = async (text: string) => {
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
      );
      return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join(
        "",
      );
    };
    const notesHashBefore = await sha256Hex(
      canonicalPresenterNotesJson(preserved.presenterNotes),
    );
    const coalesceNotesRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: sessionId,
          expectedVersion: 2,
          expectedContentHash: preserved.contentHash,
          expectedNotesHash: notesHashBefore,
          presenterNotes: {
            cover: "Owner coalesced note v2b.",
            "slide-3": "New slide talking points.",
          },
        },
      },
    );
    expect(coalesceNotesRes.status).toBe(200);
    const coalescedNotes = SlidesEditResultSchema.parse(
      await coalesceNotesRes.json(),
    );
    expect(coalescedNotes.version).toBe(2);
    expect(coalescedNotes.contentHash).toBe(preserved.contentHash);

    // Second editor loaded v2 before Owner's coalesced notes edit: same version (2) and same
    // deck.html contentHash, but stale expectedNotesHash -> MUST return 409!
    const staleNotesHashRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      editor.cookie,
      {
        method: "POST",
        body: {
          editSessionId: `sle-editor-notes-${tag}`,
          expectedVersion: 2,
          expectedContentHash: preserved.contentHash,
          expectedNotesHash: notesHashBefore,
          presenterNotes: { cover: "Editor stale overwrite attempt" },
        },
      },
    );
    expect(staleNotesHashRes.status).toBe(409);

    // 7. Editor saves a new notes-only version (v2 -> v3); Owner's stale expectedVersion: 2
    // with the unchanged deck.html contentHash MUST return 409 (never bypass 409!).
    const editorNotesRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      editor.cookie,
      {
        method: "POST",
        body: {
          editSessionId: `sle-editor-v3-${tag}`,
          expectedVersion: 2,
          expectedContentHash: preserved.contentHash,
          presenterNotes: { cover: "Editor v3 note" },
        },
      },
    );
    expect(editorNotesRes.status).toBe(201);
    const editorV3 = SlidesEditResultSchema.parse(await editorNotesRes.json());
    expect(editorV3.version).toBe(3);
    expect(editorV3.contentHash).toBe(preserved.contentHash);

    const staleOwnerNotesRes = await sendReq(
      BOTH_ON_ENV,
      R.slidesEdit(slideArtifactId),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: sessionId,
          expectedVersion: 2,
          expectedContentHash: preserved.contentHash,
          presenterNotes: { cover: "Owner stale v2 note" },
        },
      },
    );
    expect(staleOwnerNotesRes.status).toBe(409);
    const staleOwnerBody = (await staleOwnerNotesRes.json()) as {
      error?: { code?: string; details?: { currentVersion?: number } };
    };
    expect(staleOwnerBody.error?.code).toBe("version_conflict");
    expect(staleOwnerBody.error?.details?.currentVersion).toBe(3);

    // 8. Slide-ID + element-ID anchored comment persists stable slideId & elementId in anchor.
    const commentRes = await sendReq(
      BOTH_ON_ENV,
      R.comments(slideArtifactId),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note", slideId: "cover", elementId: "cover-shp-1" },
          body: "[slide:cover · Element: Card (cover-shp-1)] Tighten the headline",
        },
      },
    );
    expect(commentRes.status).toBe(201);
    const thread = (await commentRes.json()) as {
      anchor: { kind: string; slideId?: string; elementId?: string };
    };
    expect(thread.anchor).toEqual({
      kind: "note",
      slideId: "cover",
      elementId: "cover-shp-1",
    });

    // Reject invalid elementId in note anchor (400 invalid_anchor).
    const badAnchorRes = await sendReq(
      BOTH_ON_ENV,
      R.comments(slideArtifactId),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { kind: "note", slideId: "cover", elementId: "<script>" },
          body: "Bad anchor test",
        },
      },
    );
    expect(badAnchorRes.status).toBe(400);
  });

  it("Slice 3: tracked slide edits ride on note threads for commenters, refused on non-slides pages and incomplete anchors", async () => {
    const slideEdit = {
      op: "text",
      label: "Title box",
      before: "Architecture of Color",
      after: "The Invisible Architecture of Color.",
    };
    const anchor = {
      kind: "note",
      suggestionId: "ss-0123abcd",
      slideId: "cover",
      elementId: "cover-el-1",
      slideEdit,
    };

    // A commenter suggests: 201 and the anchor round-trips intact.
    const posted = await sendReq(
      BOTH_ON_ENV,
      R.comments(slideArtifactId),
      commenter.cookie,
      {
        method: "POST",
        body: { anchor, body: "Suggested edit on Slide 1 · Title box" },
      },
    );
    expect(posted.status).toBe(201);
    const thread = (await posted.json()) as {
      id: string;
      anchor: Record<string, unknown>;
    };
    expect(thread.anchor).toEqual(anchor);

    // The commenter can withdraw (resolve) it; the owner can reopen and resolve.
    const withdraw = await sendReq(
      BOTH_ON_ENV,
      R.commentThread(slideArtifactId, thread.id),
      commenter.cookie,
      { method: "PATCH", body: { status: "resolved" } },
    );
    expect(withdraw.status).toBe(200);

    // A viewer cannot suggest.
    const asViewer = await sendReq(
      BOTH_ON_ENV,
      R.comments(slideArtifactId),
      viewer.cookie,
      {
        method: "POST",
        body: { anchor, body: "Viewer suggestion" },
      },
    );
    expect(asViewer.status).toBe(404);

    // Not a slides page: 400 invalid_anchor.
    const onHtml = await sendReq(
      BOTH_ON_ENV,
      R.comments(htmlArtifactId),
      owner.cookie,
      {
        method: "POST",
        body: { anchor, body: "Wrong page" },
      },
    );
    expect(onHtml.status).toBe(400);
    expect(
      ((await onHtml.json()) as { error?: { code?: string } }).error?.code,
    ).toBe("invalid_anchor");

    // Missing elementId or suggestionId: 400 invalid_anchor.
    for (const partial of [
      { ...anchor, elementId: undefined },
      { ...anchor, suggestionId: undefined },
    ]) {
      const res = await sendReq(
        BOTH_ON_ENV,
        R.comments(slideArtifactId),
        owner.cookie,
        { method: "POST", body: { anchor: partial, body: "Incomplete" } },
      );
      expect(res.status).toBe(400);
    }

    // A raw-HTML payload is refused by the schema.
    const htmlPayload = await sendReq(
      BOTH_ON_ENV,
      R.comments(slideArtifactId),
      owner.cookie,
      {
        method: "POST",
        body: {
          anchor: { ...anchor, slideEdit: { ...slideEdit, html: "<b>x</b>" } },
          body: "HTML payload",
        },
      },
    );
    expect(htmlPayload.status).toBe(400);
  });
});
