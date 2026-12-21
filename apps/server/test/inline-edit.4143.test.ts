import { env } from "cloudflare:workers";
import {
  INLINE_EDIT_FLAG,
  InlineEditResultSchema,
  newId,
  R,
  type VersionInfo,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import { contentApp } from "../src/content/app.js";
import { signContent } from "../src/content/signing.js";
import type { Env } from "../src/env.js";
import { createSignatureRequest } from "../src/esigning/service.js";
import {
  createSealedFolder,
  createSealedPage,
  INLINE_EDIT_GC_GRACE_MS,
  readVersionSnapshotForSigning,
  sweepSupersededInlineEditKeys,
} from "../src/page-reads/index.js";
import {
  publish,
  restoreVersion,
  softDelete,
} from "../src/services/artifacts.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, fetchAndWait, login, requestCallerFor } from "./helpers.js";
import { E as mcpEnv, oauthToken } from "./mcp-helpers.js";

const app = createApp();

const OFF_ENV: Env = {
  ...(env as object),
  FLAG_OVERRIDES: undefined,
} as Env;

const ON_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  FLAG_OVERRIDES: `${INLINE_EDIT_FLAG}=true`,
} as Env;

const ON_WITH_ESIGN_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  FLAG_OVERRIDES: `${INLINE_EDIT_FLAG}=true,artifacts.esigning=true`,
} as Env;

const ON_WITH_SLIDES_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  FLAG_OVERRIDES: `${INLINE_EDIT_FLAG}=true,slides.enabled=true`,
} as Env;

const ON_WITH_SLIDES_MANUAL_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  FLAG_OVERRIDES: `${INLINE_EDIT_FLAG}=true,slides.enabled=true,slides.manual_edit=true`,
} as Env;

function sendReq(
  targetEnv: Env,
  path: string,
  auth: string | null,
  opts: { method?: string; body?: unknown; rawBody?: string } = {},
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
  if (opts.rawBody !== undefined) {
    headers.set("content-type", "application/json");
    body = opts.rawBody;
  } else if (opts.body !== undefined) {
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

const SAMPLE_HTML = `<!DOCTYPE html>
<html>
<head>
  <!-- Keep head comment -->
  <style>.hero { font-weight: 700; }</style>
</head>
<body>
  <h1 data-oa-id="h1">Initial Title</h1>
  <p data-oa-id="p1">Initial body copy.</p>
  <script>window.__untouched = 42;</script>
</body>
</html>
`;

const SAMPLE_MD = `---
title: Inline MD
version: 1
---

# Markdown Heading

Initial paragraph text.

\`\`\`js
const keep = "Initial paragraph text.";
\`\`\`
`;

describe("inline edit (#4143 slice 1)", () => {
  const tag = newId()
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase()
    .slice(0, 8);

  let owner: { cookie: string; userId: string; email: string };
  let editor: { cookie: string; userId: string; email: string };
  let viewer: { cookie: string; userId: string; email: string };
  let commenter: { cookie: string; userId: string; email: string };
  let guest: { cookie: string; userId: string; email: string };
  let stranger: { cookie: string; userId: string; email: string };
  let ownerReadOnlyPat: string;
  let ownerFullPat: string;

  beforeAll(async () => {
    owner = {
      ...(await login(`ie-owner-${tag}@x.com`, "owner")),
      email: `ie-owner-${tag}@x.com`,
    };
    editor = {
      ...(await login(`ie-editor-${tag}@x.com`, "member")),
      email: `ie-editor-${tag}@x.com`,
    };
    viewer = {
      ...(await login(`ie-viewer-${tag}@x.com`, "member")),
      email: `ie-viewer-${tag}@x.com`,
    };
    commenter = {
      ...(await login(`ie-commenter-${tag}@x.com`, "member")),
      email: `ie-commenter-${tag}@x.com`,
    };
    guest = {
      ...(await login(`ie-guest-${tag}@x.com`, "guest")),
      email: `ie-guest-${tag}@x.com`,
    };
    stranger = {
      ...(await login(`ie-stranger-${tag}@x.com`, "member")),
      email: `ie-stranger-${tag}@x.com`,
    };
    ownerReadOnlyPat = (
      await createPat(env, owner.userId, `ie-ro-${tag}`, "read")
    ).token;
    ownerFullPat = (await createPat(env, owner.userId, `ie-rw-${tag}`, "full"))
      .token;
  });

  async function createHtmlArtifact(content = SAMPLE_HTML): Promise<string> {
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");
    const pub = await publish(
      env,
      member as never,
      {
        title: `Inline HTML ${tag}`,
        format: "html",
        content,
      } as never,
      null,
      undefined,
      "create",
    );
    return pub.id;
  }

  async function shareAllRoles(id: string): Promise<void> {
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");
    await putShare(env, member as never, id, {
      email: editor.email,
      role: "editor",
    });
    await putShare(env, member as never, id, {
      email: viewer.email,
      role: "viewer",
    });
    await putShare(env, member as never, id, {
      email: commenter.email,
      role: "commenter",
    });
    await putShare(env, member as never, id, {
      email: guest.email,
      role: "editor",
    });
  }

  it("fails closed with 404 when artifacts.inline_edit is off", async () => {
    const id = await createHtmlArtifact();
    const res = await sendReq(OFF_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-flag-off-1",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Initial Title",
            afterText: "Should 404",
          },
        ],
      },
    });
    expect(res.status).toBe(404);
  });

  it("enforces owner/editor-only ACL (rejects viewer, commenter, guest, anon, stranger, read-only PAT)", async () => {
    const id = await createHtmlArtifact();
    await shareAllRoles(id);

    const payload = {
      editSessionId: "sess-acl-check-1",
      expectedVersion: 1,
      patches: [
        {
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "Initial Title",
          afterText: "Edited",
        },
      ],
    };

    // Anonymous -> 401
    const anonRes = await sendReq(ON_ENV, R.inlineEdit(id), null, {
      method: "POST",
      body: payload,
    });
    expect(anonRes.status).toBe(401);

    // Read-only PAT -> 403 insufficient_scope
    const roRes = await sendReq(ON_ENV, R.inlineEdit(id), ownerReadOnlyPat, {
      method: "POST",
      body: payload,
    });
    expect(roRes.status).toBe(403);
    expect(
      ((await roRes.json()) as { error: { code: string } }).error.code,
    ).toBe("insufficient_scope");

    // Viewer -> 403 forbidden
    const viewerRes = await sendReq(ON_ENV, R.inlineEdit(id), viewer.cookie, {
      method: "POST",
      body: payload,
    });
    expect(viewerRes.status).toBe(403);
    expect(
      ((await viewerRes.json()) as { error: { code: string } }).error.code,
    ).toBe("forbidden");

    // Commenter -> 403 forbidden
    const commenterRes = await sendReq(
      ON_ENV,
      R.inlineEdit(id),
      commenter.cookie,
      {
        method: "POST",
        body: payload,
      },
    );
    expect(commenterRes.status).toBe(403);

    // Hosted guest (even with editor share, capped under guests_read_only) -> rejected (404 by readOnlyCap middleware).
    const hostedGuestRes = await sendReq(
      { ...ON_ENV, HOSTED: "1" } as Env,
      R.inlineEdit(id),
      guest.cookie,
      {
        method: "POST",
        body: payload,
      },
    );
    expect([403, 404]).toContain(hostedGuestRes.status);

    // Stranger (no access) -> 404 (no existence oracle)
    const strangerRes = await sendReq(
      ON_ENV,
      R.inlineEdit(id),
      stranger.cookie,
      {
        method: "POST",
        body: payload,
      },
    );
    expect(strangerRes.status).toBe(404);

    // Shared editor -> 201 allowed
    const editorRes = await sendReq(ON_ENV, R.inlineEdit(id), editor.cookie, {
      method: "POST",
      body: payload,
    });
    expect(editorRes.status).toBe(201);
    const parsed = InlineEditResultSchema.parse(await editorRes.json());
    expect(parsed.version).toBe(2);
    expect(parsed.coalesced).toBe(false);

    // Self-hosted guest with explicit Editor share -> 201 allowed
    const selfHostedGuestRes = await sendReq(
      ON_ENV,
      R.inlineEdit(id),
      guest.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-guest-edit",
          expectedVersion: 2,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "h1" },
              beforeText: "Edited",
              afterText: "Guest Edited",
            },
          ],
        },
      },
    );
    expect(selfHostedGuestRes.status).toBe(201);
    const guestParsed = InlineEditResultSchema.parse(
      await selfHostedGuestRes.json(),
    );
    expect(guestParsed.version).toBe(3);
  });

  it("coalesces pauses within the same editSessionId by the same editor, preserves untouched HTML bytes verbatim, and allocates new versions across sessions or actors", async () => {
    const id = await createHtmlArtifact();
    await shareAllRoles(id);

    // Pause 1: owner edits heading -> allocates v2 (coalesced: false).
    const r1 = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-coalesce-01",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Initial Title",
            afterText: "Pause 1 Title",
          },
        ],
      },
    });
    expect(r1.status).toBe(201);
    const d1 = InlineEditResultSchema.parse(await r1.json());
    expect(d1.version).toBe(2);
    expect(d1.previousVersion).toBe(1);
    expect(d1.coalesced).toBe(false);

    // Pause 2: SAME editSessionId & SAME owner -> coalesces into v2 (200, coalesced: true)!
    const r2 = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-coalesce-01",
        expectedVersion: 2,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "p1" },
            beforeText: "Initial body copy.",
            afterText: "Updated body with <img onerror=alert(1)> & safety.",
          },
        ],
      },
    });
    expect(r2.status).toBe(200);
    const d2 = InlineEditResultSchema.parse(await r2.json());
    expect(d2.version).toBe(2);
    expect(d2.coalesced).toBe(true);
    expect(d2.contentHash).not.toBe(d1.contentHash);

    // Check version list: still ONLY 2 versions (v2 coalesced, human-attributed, updated contentHash).
    const versionsRes = await sendReq(ON_ENV, R.versions(id), owner.cookie);
    expect(versionsRes.status).toBe(200);
    const versions = (await versionsRes.json()) as VersionInfo[];
    expect(versions.map((v) => v.version)).toEqual([2, 1]);
    expect(versions[0]?.agent).toBeNull();
    expect(versions[0]?.contentHash).toBe(d2.contentHash);

    // Verify raw v2 HTML bytes preserve <style>, <script>, comment, data-oa-id verbatim & escaped XSS!
    const fileRes = await sendReq(
      ON_ENV,
      R.versionFile(id, 2, "index.html"),
      owner.cookie,
    );
    expect(fileRes.status).toBe(200);
    const htmlV2 = await fileRes.text();
    expect(htmlV2).toBe(
      SAMPLE_HTML.replace("Initial Title", "Pause 1 Title").replace(
        "Initial body copy.",
        "Updated body with &lt;img onerror=alert(1)&gt; &amp; safety.",
      ),
    );

    // Pause 3: DIFFERENT editor (even sending the same editSessionId!) -> must NOT coalesce; allocates v3.
    const r3 = await sendReq(ON_ENV, R.inlineEdit(id), editor.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-coalesce-01",
        expectedVersion: 2,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Pause 1 Title",
            afterText: "Editor Title",
          },
        ],
      },
    });
    expect(r3.status).toBe(201);
    const d3 = InlineEditResultSchema.parse(await r3.json());
    expect(d3.version).toBe(3);
    expect(d3.coalesced).toBe(false);

    // Pause 4: New session by owner -> allocates v4.
    const r4 = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-coalesce-02",
        expectedVersion: 3,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Editor Title",
            afterText: "Session 2 Title",
          },
        ],
      },
    });
    expect(r4.status).toBe(201);
    const d4 = InlineEditResultSchema.parse(await r4.json());
    expect(d4.version).toBe(4);
    expect(d4.coalesced).toBe(false);
  });

  it("returns 409 version_conflict when another actor/agent publishes concurrently, and does not coalesce after external publish", async () => {
    const id = await createHtmlArtifact();

    // Owner starts session on v1 -> allocates v2.
    const r1 = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-concurrent-1",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Initial Title",
            afterText: "Human Edit",
          },
        ],
      },
    });
    expect(r1.status).toBe(201);

    // Agent publishes v3 via PAT.
    const agentPub = await sendReq(ON_ENV, R.versions(id), ownerFullPat, {
      method: "POST",
      body: {
        format: "html",
        content: SAMPLE_HTML.replace("Initial Title", "Agent v3 Title"),
      },
    });
    expect(agentPub.status).toBe(201);

    // Stale inline edit with expectedVersion: 2 -> 409 version_conflict with currentVersion: 3!
    const staleRes = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-concurrent-1",
        expectedVersion: 2,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "p1" },
            beforeText: "Initial body copy.",
            afterText: "Stale write",
          },
        ],
      },
    });
    expect(staleRes.status).toBe(409);
    const staleJson = (await staleRes.json()) as {
      error: { code: string; details: { currentVersion: number } };
    };
    expect(staleJson.error.code).toBe("version_conflict");
    expect(staleJson.error.details.currentVersion).toBe(3);

    // After reloading v3, even with the same editSessionId, v3 was published by an agent -> allocates v4 (never coalesces into v3).
    const freshRes = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-concurrent-1",
        expectedVersion: 3,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Agent v3 Title",
            afterText: "Human v4 Title",
          },
        ],
      },
    });
    expect(freshRes.status).toBe(201);
    const fresh = InlineEditResultSchema.parse(await freshRes.json());
    expect(fresh.version).toBe(4);
    expect(fresh.coalesced).toBe(false);
  });

  it("NEVER mutates or coalesces into a version with a signature request (#4005 immutability)", async () => {
    const id = await createHtmlArtifact();

    // Pause 1: allocates v2 under sess-signed-1.
    const r1 = await sendReq(
      ON_WITH_ESIGN_ENV,
      R.inlineEdit(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-signed-1",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "h1" },
              beforeText: "Initial Title",
              afterText: "Contract v2",
            },
          ],
        },
      },
    );
    expect(r1.status).toBe(201);
    const d1 = InlineEditResultSchema.parse(await r1.json());
    expect(d1.version).toBe(2);

    const v2BeforeRes = await sendReq(
      ON_WITH_ESIGN_ENV,
      R.versionFile(id, 2, "index.html"),
      owner.cookie,
    );
    const v2BytesBefore = await v2BeforeRes.text();

    // Attach an e-signing request to v2.
    const signReqRes = await sendReq(
      ON_WITH_ESIGN_ENV,
      `/api/v1/artifacts/${id}/signatures`,
      owner.cookie,
      {
        method: "POST",
        body: {
          version: 2,
          title: "Sign Contract v2",
          parties: [
            {
              name: "Signer One",
              email: `signer-${tag}@example.com`,
              role: "Counterparty",
            },
          ],
        },
      },
    );
    expect(signReqRes.status).toBe(201);
    const signReq = (
      (await signReqRes.json()) as {
        request: { version: number; contentHash: string };
      }
    ).request;
    expect(signReq.version).toBe(2);
    expect(signReq.contentHash).toBe(d1.contentHash);

    // Pause 2 in the SAME editSessionId against v2 -> MUST allocate v3 instead of mutating signed v2!
    const r2 = await sendReq(
      ON_WITH_ESIGN_ENV,
      R.inlineEdit(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-signed-1",
          expectedVersion: 2,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "p1" },
              beforeText: "Initial body copy.",
              afterText: "Post-signature revision in v3",
            },
          ],
        },
      },
    );
    expect(r2.status).toBe(201);
    const d2 = InlineEditResultSchema.parse(await r2.json());
    expect(d2.version).toBe(3);
    expect(d2.coalesced).toBe(false);

    // Verify v2 bytes and contentHash are 100% unchanged and still match the signature request!
    const v2AfterRes = await sendReq(
      ON_WITH_ESIGN_ENV,
      R.versionFile(id, 2, "index.html"),
      owner.cookie,
    );
    expect(await v2AfterRes.text()).toBe(v2BytesBefore);

    const versionsRes = await sendReq(
      ON_WITH_ESIGN_ENV,
      R.versions(id),
      owner.cookie,
    );
    const versions = (await versionsRes.json()) as VersionInfo[];
    const v2Info = versions.find((v) => v.version === 2);
    expect(v2Info?.contentHash).toBe(signReq.contentHash);
  });

  it("supports surgical Markdown inline editing, preserves frontmatter/code fences, and rejects forbidden regions", async () => {
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");
    const pub = await publish(
      env,
      member as never,
      {
        title: `Inline MD ${tag}`,
        format: "markdown",
        content: SAMPLE_MD,
      } as never,
      null,
      undefined,
      "create",
    );

    // Reject attempt to edit YAML frontmatter.
    const fmRes = await sendReq(ON_ENV, R.inlineEdit(pub.id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-md-0001",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "markdown_block", line: 2 },
            beforeText: "Inline MD",
            afterText: "Tampered",
          },
        ],
      },
    });
    expect(fmRes.status).toBe(400);
    expect(
      ((await fmRes.json()) as { error: { details: { reason: string } } }).error
        .details.reason,
    ).toBe("forbidden_region");

    // Valid edit to editable paragraph (leaving identical string in fenced code block untouched).
    const okRes = await sendReq(ON_ENV, R.inlineEdit(pub.id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-md-0001",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "markdown_block", blockKind: "paragraph" },
            beforeText: "Initial paragraph text.",
            afterText: "Surgically updated paragraph.",
          },
        ],
      },
    });
    expect(okRes.status).toBe(201);
    const okData = InlineEditResultSchema.parse(await okRes.json());
    expect(okData.version).toBe(2);

    const mdFile = await sendReq(
      ON_ENV,
      R.versionFile(pub.id, 2, "README.md"),
      owner.cookie,
    );
    const mdText = await mdFile.text();
    expect(mdText).toContain("---\ntitle: Inline MD\nversion: 1\n---");
    expect(mdText).toContain("Surgically updated paragraph.");
    expect(mdText).toContain('const keep = "Initial paragraph text.";');
  });

  it("rejects unsupported formats (code, image, pdf, slides), trashed pages, and sealed memory pages", async () => {
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");

    const codeArt = await publish(
      env,
      member as never,
      {
        title: `Code ${tag}`,
        format: "code",
        language: "ts",
        content: "export const x = 1;\n",
      } as never,
      null,
      undefined,
      "create",
    );
    const codeRes = await sendReq(
      ON_ENV,
      R.inlineEdit(codeArt.id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-unsupported-1",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "markdown_block" },
              beforeText: "x = 1",
              afterText: "x = 2",
            },
          ],
        },
      },
    );
    expect(codeRes.status).toBe(400);
    expect(
      ((await codeRes.json()) as { error: { code: string } }).error.code,
    ).toBe("unsupported_format");

    const imgArt = await publish(
      env,
      member as never,
      {
        title: `SVG ${tag}`,
        format: "image",
        content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      } as never,
      null,
      undefined,
      "create",
    );
    const imgRes = await sendReq(
      ON_ENV,
      R.inlineEdit(imgArt.id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-unsupported-2",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "x" },
              beforeText: "",
              afterText: "y",
            },
          ],
        },
      },
    );
    expect(imgRes.status).toBe(400);
    expect(
      ((await imgRes.json()) as { error: { code: string } }).error.code,
    ).toBe("unsupported_format");

    const slidesArt = await publish(
      ON_WITH_SLIDES_ENV,
      member as never,
      {
        title: `Slides ${tag}`,
        format: "slides",
        entry: "deck.html",
        files: {
          "deck.html":
            "<!doctype html><html><body><h1 data-oa-id='s1'>Slide</h1></body></html>",
          "slides.json": JSON.stringify({
            schemaVersion: 1,
            slides: [{ id: "s1", title: "Slide 1", text: "Slide", alt: [] }],
            assets: [],
          }),
        },
      } as never,
      null,
      undefined,
      "create",
    );
    const slidesRes = await sendReq(
      ON_WITH_SLIDES_ENV,
      R.inlineEdit(slidesArt.id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-unsupported-3",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "s1" },
              beforeText: "Slide",
              afterText: "Edited",
            },
          ],
        },
      },
    );
    // When slides.manual_edit is off, Slides inline-edit fails closed with 404.
    expect(slidesRes.status).toBe(404);

    // Trashed artifact -> 404.
    const trashedId = await createHtmlArtifact();
    await softDelete(env, member as never, trashedId);
    const trashedRes = await sendReq(
      ON_ENV,
      R.inlineEdit(trashedId),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-trashed-1",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "h1" },
              beforeText: "Initial Title",
              afterText: "Nope",
            },
          ],
        },
      },
    );
    expect(trashedRes.status).toBe(404);

    // Sealed / memory page -> 403 forbidden.
    const sealedFolder = await createSealedFolder(
      env,
      owner.userId,
      null,
      `Mem-${tag}`,
    );
    const sealedPage = await createSealedPage(
      env,
      member as never,
      sealedFolder.id,
      {
        title: `Memory ${tag}`,
        format: "markdown",
        entry: "memory.md",
        content: "# Remember\n\nSecret note.\n",
      } as never,
    );
    const sealedRes = await sendReq(
      ON_ENV,
      R.inlineEdit(sealedPage.id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-sealed-1",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "markdown_block" },
              beforeText: "Secret note.",
              afterText: "Edited note.",
            },
          ],
        },
      },
    );
    expect(sealedRes.status).toBe(403);
    expect(
      ((await sealedRes.json()) as { error: { code: string } }).error.code,
    ).toBe("forbidden");

    // PDF artifact -> 400 unsupported_format.
    const pdfArt = await publish(
      env,
      member as never,
      {
        title: `PDF ${tag}`,
        format: "pdf",
        entry: "doc.pdf",
        files: {
          "doc.pdf": {
            base64: btoa("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF"),
          },
        },
      } as never,
      null,
      undefined,
      "create",
    );
    const pdfRes = await sendReq(
      ON_ENV,
      R.inlineEdit(pdfArt.id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-pdf-1",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "x" },
              beforeText: "",
              afterText: "y",
            },
          ],
        },
      },
    );
    expect(pdfRes.status).toBe(400);
    expect(
      ((await pdfRes.json()) as { error: { code: string } }).error.code,
    ).toBe("unsupported_format");

    // Doc artifact (marked doc = 1) -> 400 unsupported_format.
    const docArtId = await createHtmlArtifact();
    await env.DB.prepare("update artifacts set doc = 1 where id = ?1")
      .bind(docArtId)
      .run();
    const docRes = await sendReq(ON_ENV, R.inlineEdit(docArtId), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-doc-1",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Initial Title",
            afterText: "Nope",
          },
        ],
      },
    });
    expect(docRes.status).toBe(400);
    expect(
      ((await docRes.json()) as { error: { code: string } }).error.code,
    ).toBe("unsupported_format");
  });

  it("is quiet by default: human inline edit sends zero unsolicited bus notifications to followers", async () => {
    const id = await createHtmlArtifact();
    // Seed a follower row for this artifact to verify inline edit does NOT deliver a changed notice.
    await env.DB.prepare(
      `insert into follows (user_id, artifact_id, namespace, agent_name, created_at)
       values (?1, ?2, ?3, ?4, ?5)`,
    )
      .bind(owner.userId, id, "default", `agent-watcher-${tag}`, Date.now())
      .run();

    const res = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-quiet-0001",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Initial Title",
            afterText: "Quiet Edit",
          },
        ],
      },
    });
    expect(res.status).toBe(201);

    const followRow = await env.DB.prepare(
      "select last_notice_at from follows where artifact_id = ?1 and user_id = ?2",
    )
      .bind(id, owner.userId)
      .first<{ last_notice_at: number | null }>();
    expect(followRow?.last_notice_at).toBeNull();
  });

  it("rejects oversized request bodies with 413 too_large and beforeText conflicts with 409", async () => {
    const id = await createHtmlArtifact();

    const mismatch = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-conflict-1",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Wrong Text",
            afterText: "Won't Apply",
          },
        ],
      },
    });
    expect(mismatch.status).toBe(409);
    const mismatchJson = (await mismatch.json()) as {
      error: { code: string; details: { reason: string } };
    };
    expect(mismatchJson.error.code).toBe("conflict");
    expect(mismatchJson.error.details.reason).toBe("before_text_mismatch");

    const hugeRaw = JSON.stringify({
      editSessionId: "sess-huge-00001",
      expectedVersion: 1,
      patches: [
        {
          locator: { kind: "oa_id", oaId: "p1" },
          beforeText: "Initial body copy.",
          afterText: "x".repeat(350 * 1024),
        },
      ],
    });
    const tooBig = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      rawBody: hugeRaw,
    });
    expect(tooBig.status).toBe(413);
    expect(
      ((await tooBig.json()) as { error: { code: string } }).error.code,
    ).toBe("too_large");

    // Verify helper smoke: api() works too.
    const check = await api(app, R.artifact(id), owner.cookie, {}, ON_ENV);
    expect(check.status).toBe(200);
    expect(
      ((await check.json()) as { currentVersion: number }).currentVersion,
    ).toBe(1);
  });

  it("rejects write-capable PAT and OAuth agent tokens with 403 human_session_required (#4143 finding #5)", async () => {
    const id = await createHtmlArtifact();
    const payload = {
      editSessionId: "sess-agent-forbid-1",
      expectedVersion: 1,
      patches: [
        {
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "Initial Title",
          afterText: "Agent Impersonation",
        },
      ],
    };

    // Full write-capable PAT -> 403 human_session_required
    const patRes = await sendReq(ON_ENV, R.inlineEdit(id), ownerFullPat, {
      method: "POST",
      body: payload,
    });
    expect(patRes.status).toBe(403);
    expect(
      ((await patRes.json()) as { error: { code: string } }).error.code,
    ).toBe("human_session_required");

    // OAuth agent bearer token -> rejected with 403 human_session_required (or 401 if MCP-scoped)
    const oauthOnEnv = mcpEnv({
      ENVIRONMENT: "dev",
      FLAG_OVERRIDES: `${INLINE_EDIT_FLAG}=true`,
    });
    const oauth = await oauthToken(
      owner.email,
      `InlineEditAgent-${tag}`,
      owner,
      oauthOnEnv,
    );
    const oauthRes = await sendReq(
      oauthOnEnv,
      R.inlineEdit(id),
      `Bearer ${oauth.accessToken}`,
      {
        method: "POST",
        body: payload,
      },
    );
    expect([401, 403]).toContain(oauthRes.status);
    if (oauthRes.status === 403) {
      expect(
        ((await oauthRes.json()) as { error: { code: string } }).error.code,
      ).toBe("human_session_required");
    }

    // Browser cookie + Authorization header together -> still 403 human_session_required
    const mixedRes = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.inlineEdit(id)}`, {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          "x-oa-request": "1",
          authorization: `Bearer ${ownerFullPat}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      }),
      ON_ENV,
    );
    expect(mixedRes.status).toBe(403);
    expect(
      ((await mixedRes.json()) as { error: { code: string } }).error.code,
    ).toBe("human_session_required");

    // Verify artifact version stayed untouched at v1.
    const versionsRes = await sendReq(ON_ENV, R.versions(id), owner.cookie);
    const versions = (await versionsRes.json()) as VersionInfo[];
    expect(versions.map((v) => v.version)).toEqual([1]);
  });

  it("returns 404 (not 403) to a read-only token when artifacts.inline_edit is off, and 403 when on (#4143 finding #11)", async () => {
    const id = await createHtmlArtifact();
    const payload = {
      editSessionId: "sess-ro-flag-off-1",
      expectedVersion: 1,
      patches: [
        {
          locator: { kind: "oa_id", oaId: "h1" },
          beforeText: "Initial Title",
          afterText: "Nope",
        },
      ],
    };

    const offRes = await sendReq(OFF_ENV, R.inlineEdit(id), ownerReadOnlyPat, {
      method: "POST",
      body: payload,
    });
    expect(offRes.status).toBe(404);
    expect(
      ((await offRes.json()) as { error: { code: string } }).error.code,
    ).toBe("not_found");

    const onRes = await sendReq(ON_ENV, R.inlineEdit(id), ownerReadOnlyPat, {
      method: "POST",
      body: payload,
    });
    expect(onRes.status).toBe(403);
    expect(
      ((await onRes.json()) as { error: { code: string } }).error.code,
    ).toBe("insufficient_scope");
  });

  it("prevents e-signing TOCTOU: aborts signature request if vN coalesces mid-flight and clears edit_session_id atomically (#4143 finding #1)", async () => {
    const id = await createHtmlArtifact();
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");

    // Create coalescable v2 under sess-esign-race.
    const r1 = await sendReq(
      ON_WITH_ESIGN_ENV,
      R.inlineEdit(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-esign-race",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "h1" },
              beforeText: "Initial Title",
              afterText: "Before Race",
            },
          ],
        },
      },
    );
    expect(r1.status).toBe(201);

    // Simulate TOCTOU: during createSignatureRequest (after hashing v2, before
    // DB batch commits), a coalesced inline edit mutates v2!
    await expect(
      createSignatureRequest(
        ON_WITH_ESIGN_ENV,
        member as never,
        id,
        {
          version: 2,
          title: "Raced Sign Request",
          parties: [
            {
              name: "Signer Race",
              email: `race-${tag}@example.com`,
              role: "Counterparty",
            },
          ],
        },
        async () => {
          const raceEdit = await sendReq(
            ON_WITH_ESIGN_ENV,
            R.inlineEdit(id),
            owner.cookie,
            {
              method: "POST",
              body: {
                editSessionId: "sess-esign-race",
                expectedVersion: 2,
                patches: [
                  {
                    locator: { kind: "oa_id", oaId: "p1" },
                    beforeText: "Initial body copy.",
                    afterText: "Mutated mid-signing!",
                  },
                ],
              },
            },
          );
          expect(raceEdit.status).toBe(200);
          return { threadId: "th-race", commentId: newId() };
        },
      ),
    ).rejects.toThrow(/changed while creating the signature request/i);

    // Zero signature_requests were inserted with the stale hash!
    const staleReqs = await env.DB.prepare(
      "select count(*) as n from signature_requests where artifact_id = ?1 and version = 2",
    )
      .bind(id)
      .first<{ n: number }>();
    expect(staleReqs?.n).toBe(0);

    // Now create signature request cleanly without race -> succeeds AND
    // atomically clears versions.edit_session_id = NULL on v2!
    const created = await createSignatureRequest(
      ON_WITH_ESIGN_ENV,
      member as never,
      id,
      {
        version: 2,
        title: "Clean Sign Request",
        parties: [
          {
            name: "Signer Clean",
            email: `clean-${tag}@example.com`,
            role: "Counterparty",
          },
        ],
      },
    );
    expect(created.version).toBe(2);

    const v2Row = await env.DB.prepare(
      "select edit_session_id from versions where artifact_id = ?1 and version = 2",
    )
      .bind(id)
      .first<{ edit_session_id: string | null }>();
    expect(v2Row?.edit_session_id).toBeNull();
  });

  it("prevents concurrent stale-manifest lost updates on both coalesce and new-version paths and deletes orphan R2 objects immediately (#4143 finding #2)", async () => {
    const id = await createHtmlArtifact();

    // Allocate v2 under sess-cas-01.
    const r1 = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-cas-01",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Initial Title",
            afterText: "CAS v2",
          },
        ],
      },
    });
    expect(r1.status).toBe(201);

    // Helper: wrap env.FILES.put to intercept the upload right after the
    // request has read v2's manifest and right before its DB CAS batch runs,
    // and execute a winning coalesced edit in between!
    const runStaleRace = async (
      staleSessionId: string,
      winnerAfter: string,
      staleBefore: string,
      staleAfter: string,
    ) => {
      const uploadedKeys: string[] = [];
      let injected = false;
      const wrappedFiles = new Proxy(env.FILES, {
        get(target, prop, receiver) {
          if (prop === "put") {
            return async (key: string, value: unknown, opts?: unknown) => {
              const res = await target.put(key, value as never, opts as never);
              uploadedKeys.push(key);
              if (!injected) {
                injected = true;
                // Winning concurrent coalesced edit on v2 before the raced
                // request runs its DB CAS batch!
                const win = await sendReq(
                  ON_ENV,
                  R.inlineEdit(id),
                  owner.cookie,
                  {
                    method: "POST",
                    body: {
                      editSessionId: "sess-cas-01",
                      expectedVersion: 2,
                      patches: [
                        {
                          locator: { kind: "oa_id", oaId: "p1" },
                          beforeText: "Initial body copy.",
                          afterText: winnerAfter,
                        },
                      ],
                    },
                  },
                );
                expect(win.status).toBe(200);
              }
              return res;
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const raceEnv: Env = { ...ON_ENV, FILES: wrappedFiles };
      const staleRes = await sendReq(raceEnv, R.inlineEdit(id), owner.cookie, {
        method: "POST",
        body: {
          editSessionId: staleSessionId,
          expectedVersion: 2,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "h1" },
              beforeText: staleBefore,
              afterText: staleAfter,
            },
          ],
        },
      });
      return { staleRes, uploadedKeys };
    };

    // Case 1: Stale Path A (same editSessionId trying to coalesce onto stale manifest).
    const pathARace = await runStaleRace(
      "sess-cas-01",
      "Winner A edit",
      "CAS v2",
      "Stale Path A edit",
    );
    expect(pathARace.staleRes.status).toBe(409);
    expect(
      ((await pathARace.staleRes.json()) as { error: { code: string } }).error
        .code,
    ).toBe("version_conflict");
    // Orphan R2 object from the rejected Path A write was deleted immediately!
    expect(pathARace.uploadedKeys.length).toBe(1);
    expect(await env.FILES.get(pathARace.uploadedKeys[0] as string)).toBeNull();

    // Verify Winner A's edit survived intact.
    const afterA = await (
      await sendReq(ON_ENV, R.versionFile(id, 2, "index.html"), owner.cookie)
    ).text();
    expect(afterA).toContain("Winner A edit");
    expect(afterA).not.toContain("Stale Path A edit");

    // Case 2: Stale Path B (different editSessionId trying to allocate v3 from stale v2 manifest).
    // Reset p1 text via a clean coalesce so runStaleRace's winner matches cleanly.
    const prepB = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-cas-01",
        expectedVersion: 2,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "p1" },
            beforeText: "Winner A edit",
            afterText: "Initial body copy.",
          },
        ],
      },
    });
    expect(prepB.status).toBe(200);

    const pathBRace = await runStaleRace(
      "sess-cas-02",
      "Winner B edit",
      "CAS v2",
      "Stale Path B edit",
    );
    expect(pathBRace.staleRes.status).toBe(409);
    expect(
      ((await pathBRace.staleRes.json()) as { error: { code: string } }).error
        .code,
    ).toBe("version_conflict");
    // Orphan R2 object from the rejected Path B write was deleted immediately!
    expect(pathBRace.uploadedKeys.length).toBe(1);
    expect(await env.FILES.get(pathBRace.uploadedKeys[0] as string)).toBeNull();

    // Verify v2 kept Winner B and v3 was NOT created from the stale manifest.
    const versionsRes = await sendReq(ON_ENV, R.versions(id), owner.cookie);
    const versions = (await versionsRes.json()) as VersionInfo[];
    expect(versions.map((v) => v.version)).toEqual([2, 1]);
    const afterB = await (
      await sendReq(ON_ENV, R.versionFile(id, 2, "index.html"), owner.cookie)
    ).text();
    expect(afterB).toContain("Winner B edit");
    expect(afterB).not.toContain("Stale Path B edit");
  });

  it("keeps warm content-server viewers serving fresh 200s, preserves superseded R2 keys for concurrent restore, and GCs unreferenced keys after grace window (#4143 findings #3 & #4)", async () => {
    const id = await createHtmlArtifact();
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");

    // Pause 1: allocate v2 (session-coalescable).
    const r1 = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-cache-gc-1",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Initial Title",
            afterText: "Warm Cache v2.1",
          },
        ],
      },
    });
    expect(r1.status).toBe(201);

    // Record v2's initial R2 key before coalescing.
    const v2Before = await env.DB.prepare(
      "select manifest from versions where artifact_id = ?1 and version = 2",
    )
      .bind(id)
      .first<{ manifest: string }>();
    const oldManifest = v2Before?.manifest as string;
    const oldKey = (JSON.parse(oldManifest) as Array<{ key: string }>)[0]
      ?.key as string;
    expect(oldKey).toBeTruthy();

    // Warm contentApp by serving v2 via a signed content URL BEFORE coalesce!
    const signed = await signContent(ON_ENV, id, 2);
    const warmBefore = await contentApp.fetch(
      new Request(`http://content.localhost${signed.prefix}__view`, {
        headers: { "Sec-Fetch-Dest": "iframe" },
      }),
      ON_ENV,
    );
    expect(warmBefore.status).toBe(200);
    expect(await warmBefore.text()).toContain("Warm Cache v2.1");

    // Pause 2: coalesce into v2 -> supersedes oldKey with newKey!
    const r2 = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-cache-gc-1",
        expectedVersion: 2,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Warm Cache v2.1",
            afterText: "Warm Cache v2.2",
          },
        ],
      },
    });
    expect(r2.status).toBe(200);

    // Warm contentApp MUST immediately return 200 with the UPDATED bytes (never 404, never stale)!
    const warmAfter = await contentApp.fetch(
      new Request(`http://content.localhost${signed.prefix}__view`, {
        headers: { "Sec-Fetch-Dest": "iframe" },
      }),
      ON_ENV,
    );
    expect(warmAfter.status).toBe(200);
    expect(await warmAfter.text()).toContain("Warm Cache v2.2");

    // Superseded oldKey is NOT synchronously deleted (safe for in-flight readers
    // & concurrent restoreVersion) and is queued for deferred GC!
    expect(await env.FILES.get(oldKey)).not.toBeNull();
    const gcRow = await env.DB.prepare(
      "select r2_key, superseded_at from inline_edit_superseded_keys where r2_key = ?1",
    )
      .bind(oldKey)
      .first<{ r2_key: string; superseded_at: number }>();
    expect(gcRow?.r2_key).toBe(oldKey);

    // Running deferred GC BEFORE this key's grace window leaves oldKey untouched.
    await sweepSupersededInlineEditKeys(
      ON_ENV,
      (gcRow?.superseded_at ?? Date.now()) + INLINE_EDIT_GC_GRACE_MS - 1000,
    );
    expect(await env.FILES.get(oldKey)).not.toBeNull();
    const stillQueued = await env.DB.prepare(
      "select r2_key from inline_edit_superseded_keys where r2_key = ?1",
    )
      .bind(oldKey)
      .first<{ r2_key: string }>();
    expect(stillQueued?.r2_key).toBe(oldKey);

    // Pause 3: coalesce again to create a SECOND superseded key (secondKey)
    // that NO version will reference, while simulating a concurrent restore
    // that copied `oldManifest` (referencing `oldKey`) into v3!
    const v2Mid = await env.DB.prepare(
      "select manifest from versions where artifact_id = ?1 and version = 2",
    )
      .bind(id)
      .first<{ manifest: string }>();
    const secondKey = (
      JSON.parse(v2Mid?.manifest ?? "[]") as Array<{ key: string }>
    )[0]?.key as string;
    const r3 = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-cache-gc-1",
        expectedVersion: 2,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Warm Cache v2.2",
            afterText: "Warm Cache v2.3",
          },
        ],
      },
    });
    expect(r3.status).toBe(200);

    // Simulate concurrent restoreVersion that read oldManifest before coalesce
    // and commits v3 pointing at oldKey.
    const restored = await restoreVersion(
      ON_ENV,
      requestCallerFor(callerOf(member)),
      id,
      2,
      null,
    );
    expect(restored.version).toBe(3);
    await env.DB.prepare(
      "update versions set manifest = ?1 where artifact_id = ?2 and version = 3",
    )
      .bind(oldManifest, id)
      .run();

    // Now run deferred GC AFTER grace window:
    // - `oldKey` IS referenced by restored v3 -> MUST be kept in R2!
    // - `secondKey` is NOT referenced by any version -> MUST be deleted from R2!
    const lateSweep = await sweepSupersededInlineEditKeys(
      ON_ENV,
      Date.now() + INLINE_EDIT_GC_GRACE_MS + 10_000,
    );
    expect(lateSweep.deleted).toBeGreaterThanOrEqual(1);
    expect(lateSweep.kept).toBeGreaterThanOrEqual(1);
    expect(await env.FILES.get(oldKey)).not.toBeNull();
    expect(await env.FILES.get(secondKey)).toBeNull();

    // Restored v3 still serves 200 with Warm Cache v2.1 bytes!
    const v3File = await sendReq(
      ON_ENV,
      R.versionFile(id, 3, "index.html"),
      owner.cookie,
    );
    expect(v3File.status).toBe(200);
    expect(await v3File.text()).toContain("Warm Cache v2.1");
  });

  it("preserves committed R2 bytes on uncertain D1 batch errors (enqueues for safe GC) and cleans up newKey when conflict reread fails after confirmed CAS miss (#4143 v2 #1)", async () => {
    // --- Case A: D1 batch commits but throws (simulated lost response after commit).
    // Neither Path B (new version) nor Path A (coalesce) may synchronously delete newKey!
    const idCommitErr = await createHtmlArtifact();
    const capturedA: { key: string | null } = { key: null };
    const filesSpyA = new Proxy(env.FILES, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            capturedA.key = key;
            return await (target.put as (...a: unknown[]) => unknown)(
              key,
              ...args,
            );
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    let failNextBatchAfterCommit = true;
    const dbLostResponse = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            const res = await target.batch(stmts);
            if (failNextBatchAfterCommit) {
              failNextBatchAfterCommit = false;
              throw new Error("D1_NETWORK_ERROR: response lost after commit");
            }
            return res;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const errRes = await sendReq(
      { ...ON_ENV, DB: dbLostResponse, FILES: filesSpyA },
      R.inlineEdit(idCommitErr),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-lost-resp-1",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "h1" },
              beforeText: "Initial Title",
              afterText: "Committed Despite Lost Response",
            },
          ],
        },
      },
    );
    expect(errRes.status).toBe(500);
    expect(capturedA.key).toBeTruthy();
    const lostNewVersionKey = capturedA.key ?? "";
    // Live v2 manifest MUST still resolve to intact R2 bytes!
    expect(await env.FILES.get(lostNewVersionKey)).not.toBeNull();
    // And even after deferred GC runs past the grace window, the referenced key is KEPT!
    const queuedRow = await env.DB.prepare(
      "select r2_key from inline_edit_superseded_keys where r2_key = ?1",
    )
      .bind(lostNewVersionKey)
      .first<{ r2_key: string }>();
    expect(queuedRow?.r2_key).toBe(lostNewVersionKey);
    await sweepSupersededInlineEditKeys(
      ON_ENV,
      Date.now() + INLINE_EDIT_GC_GRACE_MS + 10_000,
    );
    expect(await env.FILES.get(lostNewVersionKey)).not.toBeNull();
    const v2Read = await sendReq(
      ON_ENV,
      R.versionFile(idCommitErr, 2, "index.html"),
      owner.cookie,
    );
    expect(v2Read.status).toBe(200);
    expect(await v2Read.text()).toContain("Committed Despite Lost Response");

    // --- Case B: Confirmed CAS miss on Path A (coalesce) where conflict reread throws!
    // newKey MUST be synchronously cleaned up (never stranded in R2).
    const idRereadFail = await createHtmlArtifact();
    const setupV2 = await sendReq(
      ON_ENV,
      R.inlineEdit(idRereadFail),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-reread-fail",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "h1" },
              beforeText: "Initial Title",
              afterText: "V2 Base",
            },
          ],
        },
      },
    );
    expect(setupV2.status).toBe(201);

    const capturedB: { key: string | null } = { key: null };
    const filesSpyB = new Proxy(env.FILES, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            capturedB.key = key;
            return await (target.put as (...a: unknown[]) => unknown)(
              key,
              ...args,
            );
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    let injectedRace = false;
    let failConflictReread = false;
    const dbRereadFail = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!injectedRace) {
              injectedRace = true;
              // Mutate v2's manifest before the coalesce CAS batch executes so
              // batch[0] returns 0 rows (confirmed CAS miss).
              await target
                .prepare(
                  "update versions set manifest = manifest || ' ' where artifact_id = ?1 and version = 2",
                )
                .bind(idRereadFail)
                .run();
              failConflictReread = true;
            }
            return await target.batch(stmts);
          };
        }
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (
              failConflictReread &&
              sql.includes("select a.current_version as v")
            ) {
              failConflictReread = false;
              return new Proxy(stmt, {
                get(st, p, r) {
                  if (p === "bind") {
                    return (...args: unknown[]) => {
                      const bound = st.bind(...args);
                      return new Proxy(bound, {
                        get(bs, bp, br) {
                          if (bp === "first") {
                            return async () => {
                              throw new Error("D1_CONFLICT_REREAD_ERROR");
                            };
                          }
                          const bv = Reflect.get(bs, bp, br);
                          return typeof bv === "function" ? bv.bind(bs) : bv;
                        },
                      });
                    };
                  }
                  const sv = Reflect.get(st, p, r);
                  return typeof sv === "function" ? sv.bind(st) : sv;
                },
              });
            }
            return stmt;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const rereadErrRes = await sendReq(
      { ...ON_ENV, DB: dbRereadFail, FILES: filesSpyB },
      R.inlineEdit(idRereadFail),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-reread-fail",
          expectedVersion: 2,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "h1" },
              beforeText: "V2 Base",
              afterText: "V2 Lost CAS",
            },
          ],
        },
      },
    );
    expect(rereadErrRes.status).toBe(500);
    expect(capturedB.key).toBeTruthy();
    // Despite the conflict-reread error, newKey was cleaned up immediately!
    expect(await env.FILES.get(capturedB.key ?? "")).toBeNull();
  });

  it("caches historical edit-session versions in content-server LRU while bypassing LRU for the active current session version (#4143 v2 #7)", async () => {
    const id = await createHtmlArtifact();
    // Allocate v2 (edit_session_id = "sess-lru-1").
    const r2 = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-lru-1",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Initial Title",
            afterText: "Session V2",
          },
        ],
      },
    });
    expect(r2.status).toBe(201);

    // Allocate v3 (new session "sess-lru-2"), making v2 a HISTORICAL version
    // that still retains non-null edit_session_id = "sess-lru-1", while v3 is
    // the ACTIVE current session version.
    const r3 = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-lru-2",
        expectedVersion: 2,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Session V2",
            afterText: "Session V3",
          },
        ],
      },
    });
    expect(r3.status).toBe(201);

    const v2Row = await env.DB.prepare(
      "select edit_session_id from versions where artifact_id = ?1 and version = 2",
    )
      .bind(id)
      .first<{ edit_session_id: string | null }>();
    expect(v2Row?.edit_session_id).toBe("sess-lru-1");

    const versionJoins: string[] = [];
    const countingDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("join versions v")) versionJoins.push(sql);
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const countedEnv: Env = { ...ON_ENV, DB: countingDb };

    // 1. Historical v2 (edit_session_id != null, v !== current_version):
    //    First fetch misses LRU (1 versions join) and populates LRU; second
    //    fetch hits LRU (0 additional versions joins!).
    const signedV2 = await signContent(ON_ENV, id, 2);
    versionJoins.length = 0;
    const h1 = await contentApp.fetch(
      new Request(`http://content.localhost${signedV2.prefix}__view`, {
        headers: { "Sec-Fetch-Dest": "iframe" },
      }),
      countedEnv,
    );
    expect(h1.status).toBe(200);
    expect(await h1.text()).toContain("Session V2");
    expect(versionJoins.length).toBe(1);

    const h2 = await contentApp.fetch(
      new Request(`http://content.localhost${signedV2.prefix}__view`, {
        headers: { "Sec-Fetch-Dest": "iframe" },
      }),
      countedEnv,
    );
    expect(h2.status).toBe(200);
    expect(await h2.text()).toContain("Session V2");
    expect(versionJoins.length).toBe(1); // LRU hit!

    // 2. Active current v3 (edit_session_id != null, v === current_version):
    //    Must bypass LRU on every fetch (2 fetches -> 2 versions joins).
    const signedV3 = await signContent(ON_ENV, id, 3);
    versionJoins.length = 0;
    const c1 = await contentApp.fetch(
      new Request(`http://content.localhost${signedV3.prefix}__view`, {
        headers: { "Sec-Fetch-Dest": "iframe" },
      }),
      countedEnv,
    );
    expect(c1.status).toBe(200);
    expect(await c1.text()).toContain("Session V3");
    expect(versionJoins.length).toBe(1);

    const c2 = await contentApp.fetch(
      new Request(`http://content.localhost${signedV3.prefix}__view`, {
        headers: { "Sec-Fetch-Dest": "iframe" },
      }),
      countedEnv,
    );
    expect(c2.status).toBe(200);
    expect(await c2.text()).toContain("Session V3");
    expect(versionJoins.length).toBe(2); // Bypassed LRU!
  });

  it("never synchronously deletes newKey when CAS batch returns absent RETURNING row with ambiguous meta.changes (#4143 v3 #1)", async () => {
    // --- Path B (new version): D1 commits the update, but the driver response
    // omits the RETURNING row while reporting `meta.changes: 1` (ambiguous).
    const idPathB = await createHtmlArtifact();
    const capturedPathB: { key: string | null; deleted: string[] } = {
      key: null,
      deleted: [],
    };
    const filesSpyPathB = new Proxy(env.FILES, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            capturedPathB.key = key;
            return await (target.put as (...a: unknown[]) => unknown)(
              key,
              ...args,
            );
          };
        }
        if (prop === "delete") {
          return async (keys: string | string[]) => {
            capturedPathB.deleted.push(
              ...(Array.isArray(keys) ? keys : [keys]),
            );
            return await target.delete(keys);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    let interceptPathB = true;
    const dbAmbiguousPathB = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            const res = await target.batch(stmts);
            if (interceptPathB && res[0]) {
              interceptPathB = false;
              return [
                {
                  ...res[0],
                  results: [],
                  meta: { ...res[0].meta, changes: 1 },
                },
                ...res.slice(1),
              ];
            }
            return res;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const pathBRes = await sendReq(
      { ...ON_ENV, DB: dbAmbiguousPathB, FILES: filesSpyPathB },
      R.inlineEdit(idPathB),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-ambiguous-b",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "h1" },
              beforeText: "Initial Title",
              afterText: "Ambiguous Path B",
            },
          ],
        },
      },
    );
    expect(pathBRes.status).toBe(409);
    expect(capturedPathB.key).toBeTruthy();
    const keyB = capturedPathB.key ?? "";
    expect(capturedPathB.deleted).not.toContain(keyB);
    expect(await env.FILES.get(keyB)).not.toBeNull();
    const queuedB = await env.DB.prepare(
      "select r2_key from inline_edit_superseded_keys where r2_key = ?1",
    )
      .bind(keyB)
      .first<{ r2_key: string }>();
    expect(queuedB?.r2_key).toBe(keyB);

    // --- Path A (coalesce): D1 omits RETURNING row and returns missing `meta`.
    const idPathA = await createHtmlArtifact();
    const setupV2 = await sendReq(ON_ENV, R.inlineEdit(idPathA), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-ambiguous-a",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Initial Title",
            afterText: "V2 Seed",
          },
        ],
      },
    });
    expect(setupV2.status).toBe(201);

    const capturedPathA: { key: string | null; deleted: string[] } = {
      key: null,
      deleted: [],
    };
    const filesSpyPathA = new Proxy(env.FILES, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            capturedPathA.key = key;
            return await (target.put as (...a: unknown[]) => unknown)(
              key,
              ...args,
            );
          };
        }
        if (prop === "delete") {
          return async (keys: string | string[]) => {
            capturedPathA.deleted.push(
              ...(Array.isArray(keys) ? keys : [keys]),
            );
            return await target.delete(keys);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    let interceptPathA = true;
    const dbAmbiguousPathA = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            const res = await target.batch(stmts);
            if (interceptPathA && res[0]) {
              interceptPathA = false;
              return [
                {
                  ...res[0],
                  results: [],
                  meta: undefined,
                } as unknown as D1Result,
                ...res.slice(1),
              ];
            }
            return res;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const pathARes = await sendReq(
      { ...ON_ENV, DB: dbAmbiguousPathA, FILES: filesSpyPathA },
      R.inlineEdit(idPathA),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-ambiguous-a",
          expectedVersion: 2,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "h1" },
              beforeText: "V2 Seed",
              afterText: "Ambiguous Path A",
            },
          ],
        },
      },
    );
    expect(pathARes.status).toBe(409);
    expect(capturedPathA.key).toBeTruthy();
    const keyA = capturedPathA.key ?? "";
    expect(capturedPathA.deleted).not.toContain(keyA);
    expect(await env.FILES.get(keyA)).not.toBeNull();
    const queuedA = await env.DB.prepare(
      "select r2_key from inline_edit_superseded_keys where r2_key = ?1",
    )
      .bind(keyA)
      .first<{ r2_key: string }>();
    expect(queuedA?.r2_key).toBe(keyA);
  });

  it("refuses to buffer large R2 objects via arrayBuffer() during signing when obj.body is absent (#4143 v3 #2)", async () => {
    const id = await createHtmlArtifact();
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");

    let arrayBufferCalled = false;
    const oversizedNoStreamFiles = new Proxy(env.FILES, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return async () => ({
            body: null,
            size: 100 * 1024 * 1024, // 100 MiB
            arrayBuffer: async () => {
              arrayBufferCalled = true;
              return new ArrayBuffer(0);
            },
          });
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    await expect(
      readVersionSnapshotForSigning(
        { ...ON_ENV, FILES: oversizedNoStreamFiles },
        { kind: "user", user: member as never },
        id,
        1,
      ),
    ).rejects.toThrow(/cannot be hashed without a readable stream/i);
    expect(arrayBufferCalled).toBe(false);
  });

  it("never synchronously deletes newKey when CAS batch returns a present RETURNING row ({}) alongside meta.changes === 0 (#4143 v4 #1)", async () => {
    // --- Path B (new version): results: [{}] + meta: { changes: 0 }
    const idPathB = await createHtmlArtifact();
    const capturedB: { key: string | null; deleted: string[] } = {
      key: null,
      deleted: [],
    };
    const filesSpyB = new Proxy(env.FILES, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            capturedB.key = key;
            return await (target.put as (...a: unknown[]) => unknown)(
              key,
              ...args,
            );
          };
        }
        if (prop === "delete") {
          return async (keys: string | string[]) => {
            capturedB.deleted.push(...(Array.isArray(keys) ? keys : [keys]));
            return await target.delete(keys);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    let interceptB = true;
    const dbEmptyObjRowB = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            const res = await target.batch(stmts);
            if (interceptB && res[0]) {
              interceptB = false;
              return [
                {
                  ...res[0],
                  results: [{}],
                  meta: { ...res[0].meta, changes: 0 },
                },
                ...res.slice(1),
              ];
            }
            return res;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const resB = await sendReq(
      { ...ON_ENV, DB: dbEmptyObjRowB, FILES: filesSpyB },
      R.inlineEdit(idPathB),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-empty-obj-row-b",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "h1" },
              beforeText: "Initial Title",
              afterText: "Empty Obj Row Path B",
            },
          ],
        },
      },
    );
    expect(resB.status).toBe(409);
    expect(capturedB.key).toBeTruthy();
    const keyB = capturedB.key ?? "";
    expect(capturedB.deleted).not.toContain(keyB);
    expect(await env.FILES.get(keyB)).not.toBeNull();
    const queuedB = await env.DB.prepare(
      "select r2_key from inline_edit_superseded_keys where r2_key = ?1",
    )
      .bind(keyB)
      .first<{ r2_key: string }>();
    expect(queuedB?.r2_key).toBe(keyB);

    // --- Path A (coalesce): results: [{}] + meta: { changes: 0 }
    const idPathA = await createHtmlArtifact();
    const seedV2 = await sendReq(ON_ENV, R.inlineEdit(idPathA), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-empty-obj-row-a",
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "oa_id", oaId: "h1" },
            beforeText: "Initial Title",
            afterText: "Seed V2",
          },
        ],
      },
    });
    expect(seedV2.status).toBe(201);

    const capturedA: { key: string | null; deleted: string[] } = {
      key: null,
      deleted: [],
    };
    const filesSpyA = new Proxy(env.FILES, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            capturedA.key = key;
            return await (target.put as (...a: unknown[]) => unknown)(
              key,
              ...args,
            );
          };
        }
        if (prop === "delete") {
          return async (keys: string | string[]) => {
            capturedA.deleted.push(...(Array.isArray(keys) ? keys : [keys]));
            return await target.delete(keys);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    let interceptA = true;
    const dbEmptyObjRowA = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            const res = await target.batch(stmts);
            if (interceptA && res[0]) {
              interceptA = false;
              return [
                {
                  ...res[0],
                  results: [{}],
                  meta: { ...res[0].meta, changes: 0 },
                },
                ...res.slice(1),
              ];
            }
            return res;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const resA = await sendReq(
      { ...ON_ENV, DB: dbEmptyObjRowA, FILES: filesSpyA },
      R.inlineEdit(idPathA),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-empty-obj-row-a",
          expectedVersion: 2,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "h1" },
              beforeText: "Seed V2",
              afterText: "Empty Obj Row Path A",
            },
          ],
        },
      },
    );
    expect(resA.status).toBe(409);
    expect(capturedA.key).toBeTruthy();
    const keyA = capturedA.key ?? "";
    expect(capturedA.deleted).not.toContain(keyA);
    expect(await env.FILES.get(keyA)).not.toBeNull();
    const queuedA = await env.DB.prepare(
      "select r2_key from inline_edit_superseded_keys where r2_key = ?1",
    )
      .bind(keyA)
      .first<{ r2_key: string }>();
    expect(queuedA?.r2_key).toBe(keyA);
  });

  it("refuses arrayBuffer() during signing when obj.body and obj.size are absent even if manifest entry.size is small (#4143 v4 #2)", async () => {
    const id = await createHtmlArtifact();
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");

    // Set manifest entry.size to a small number (10) to prove we never fall back to it.
    const v1 = await env.DB.prepare(
      "select manifest from versions where artifact_id = ?1 and version = 1",
    )
      .bind(id)
      .first<{ manifest: string }>();
    const manifestEntries = JSON.parse(v1?.manifest ?? "[]") as Array<
      Record<string, unknown>
    >;
    for (const entry of manifestEntries) entry.size = 10;
    await env.DB.prepare(
      "update versions set manifest = ?1 where artifact_id = ?2 and version = 1",
    )
      .bind(JSON.stringify(manifestEntries), id)
      .run();

    let arrayBufferCalled = false;
    const unknownSizeNoStreamFiles = new Proxy(env.FILES, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return async () => ({
            body: null,
            // `size` intentionally absent (undefined)
            arrayBuffer: async () => {
              arrayBufferCalled = true;
              return new ArrayBuffer(0);
            },
          });
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    await expect(
      readVersionSnapshotForSigning(
        { ...ON_ENV, FILES: unknownSizeNoStreamFiles },
        { kind: "user", user: member as never },
        id,
        1,
      ),
    ).rejects.toMatchObject({
      code: "too_large",
    });
    expect(arrayBufferCalled).toBe(false);
  });

  it("round-trips emptying a Markdown leaf and refilling it via REST (Hello -> '' -> Replacement) (#4143 slice 2)", async () => {
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");
    const mdContent = [
      "---",
      "title: Empty Roundtrip",
      "---",
      "",
      "# Title",
      "",
      "Hello",
      "",
      "Footer",
      "",
    ].join("\n");
    const pub = await publish(
      env,
      member as never,
      {
        title: `Inline MD Empty ${tag}`,
        format: "markdown",
        entry: "README.md",
        content: mdContent,
      } as never,
      null,
      undefined,
      "create",
    );

    const loc = {
      kind: "markdown_block" as const,
      line: 7,
      blockKind: "paragraph" as const,
    };

    // Save 1: Hello -> "" (creates v2 -> 201)
    const res1 = await sendReq(ON_ENV, R.inlineEdit(pub.id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-md-empty-rt-1",
        expectedVersion: 1,
        patches: [{ locator: loc, beforeText: "Hello", afterText: "" }],
      },
    });
    expect(res1.status).toBe(201);
    const body1 = InlineEditResultSchema.parse(await res1.json());
    expect(body1.version).toBe(2);

    // Save 2: "" -> "Replacement"
    const res2 = await sendReq(ON_ENV, R.inlineEdit(pub.id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "sess-md-empty-rt-1",
        expectedVersion: body1.version,
        patches: [{ locator: loc, beforeText: "", afterText: "Replacement" }],
      },
    });
    expect(res2.status).toBe(200);
    const body2 = InlineEditResultSchema.parse(await res2.json());
    expect(body2.coalesced).toBe(true);

    // Verify stored Markdown content matches verbatim with "Replacement" restored!
    const fileRes = await sendReq(
      ON_ENV,
      R.versionFile(pub.id, body2.version, "README.md"),
      owner.cookie,
    );
    expect(fileRes.status).toBe(200);
    const stored = await fileRes.text();
    expect(stored).toBe(mdContent.replace("\nHello\n", "\nReplacement\n"));
  });

  it("patches slides entry HTML surgically, syncs slides.json, preserves presenter_notes, coalesces, and enforces viewer 403 (#5250 Phase 1)", async () => {
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");
    const deckHtml = `<!doctype html>
<html>
<head><style>.s-cobalt{background:linear-gradient(225deg,#8caaff,#2350d0);color:#fff}</style></head>
<body>
  <div id="os-frame" class="os-frame" data-osd-canvas>
    <div class="os-page" data-idx="0">
      <section data-slide-id="intro" class="slide s-cobalt">
        <h1 data-oa-id="s1h">Original Deck Title</h1>
        <p data-oa-id="s1p">Original subtitle copy.</p>
        <svg class="mark" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>
      </section>
    </div>
    <div class="os-page" data-idx="1" hidden>
      <section data-slide-id="summary" class="slide">
        <h2 data-oa-id="s2h">Untouched Slide</h2>
        <p>Untouched body.</p>
      </section>
    </div>
  </div>
</body>
</html>`;
    const initialManifest = {
      schemaVersion: 1,
      assets: [],
      slides: [
        {
          id: "intro",
          title: "Original Deck Title",
          text: "Original subtitle copy.",
          alt: [],
        },
        {
          id: "summary",
          title: "Untouched Slide",
          text: "Untouched body.",
          alt: [],
        },
      ],
    };

    const slidesArt = await publish(
      ON_WITH_SLIDES_MANUAL_ENV,
      member as never,
      {
        title: `Slides Inline ${tag}`,
        format: "slides",
        entry: "index.html",
        presenterNotes: { intro: "Keep these speaker notes!" },
        files: {
          "index.html": deckHtml,
          "slides.json": JSON.stringify(initialManifest),
        },
      } as never,
      null,
      undefined,
      "create",
    );

    // Grant viewer-only access to the second user.
    await putShare(ON_WITH_SLIDES_MANUAL_ENV, member as never, slidesArt.id, {
      email: viewer.email,
      role: "viewer",
    });

    // Viewer refused with 403.
    const viewerRes = await sendReq(
      ON_WITH_SLIDES_MANUAL_ENV,
      R.inlineEdit(slidesArt.id),
      viewer.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-slides-edit-1",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "s1h" },
              beforeText: "Original Deck Title",
              afterText: "Viewer Should Fail",
            },
          ],
        },
      },
    );
    expect(viewerRes.status).toBe(403);

    // First owner edit -> 201 (new version v2).
    const res1 = await sendReq(
      ON_WITH_SLIDES_MANUAL_ENV,
      R.inlineEdit(slidesArt.id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-slides-edit-1",
          expectedVersion: 1,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "s1h" },
              beforeText: "Original Deck Title",
              afterText: "Updated Deck Title",
            },
          ],
        },
      },
    );
    expect(res1.status).toBe(201);
    const body1 = InlineEditResultSchema.parse(await res1.json());
    expect(body1.version).toBe(2);
    expect(body1.coalesced).toBe(false);

    // Second edit in same session -> 200 coalesced into v2!
    const res2 = await sendReq(
      ON_WITH_SLIDES_MANUAL_ENV,
      R.inlineEdit(slidesArt.id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "sess-slides-edit-1",
          expectedVersion: body1.version,
          patches: [
            {
              locator: { kind: "oa_id", oaId: "s1p" },
              beforeText: "Original subtitle copy.",
              afterText: "Updated subtitle copy.",
            },
          ],
        },
      },
    );
    expect(res2.status).toBe(200);
    const body2 = InlineEditResultSchema.parse(await res2.json());
    expect(body2.version).toBe(2);
    expect(body2.coalesced).toBe(true);

    // Verify patched HTML preserves <style>, SVG, and untouched slide byte-for-byte.
    const htmlRes = await sendReq(
      ON_WITH_SLIDES_MANUAL_ENV,
      R.versionFile(slidesArt.id, 2, "index.html"),
      owner.cookie,
    );
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toBe(
      deckHtml
        .replace("Original Deck Title", "Updated Deck Title")
        .replace("Original subtitle copy.", "Updated subtitle copy."),
    );

    // Verify slides.json synced title/text in the same saved version.
    const manifestRes = await sendReq(
      ON_WITH_SLIDES_MANUAL_ENV,
      R.versionFile(slidesArt.id, 2, "slides.json"),
      owner.cookie,
    );
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as typeof initialManifest;
    expect(manifest.slides[0]).toEqual({
      id: "intro",
      title: "Updated Deck Title",
      text: "Updated subtitle copy.",
      alt: [],
    });
    expect(manifest.slides[1]).toEqual(initialManifest.slides[1]);

    // Verify private presenterNotes preserved on v2 and version stays slides=1.
    const v2Row = await env.DB.prepare(
      "select slides, presenter_notes from versions where artifact_id = ? and version = 2",
    )
      .bind(slidesArt.id)
      .first<{ slides: number; presenter_notes: string | null }>();
    expect(v2Row?.slides).toBe(1);
    expect(JSON.parse(v2Row?.presenter_notes ?? "{}")).toEqual({
      intro: "Keep these speaker notes!",
    });

    // Verify flag-off WS fails closed with 404.
    const wsOffRes = await sendReq(
      ON_WITH_SLIDES_ENV,
      R.inlineEditWs(slidesArt.id),
      owner.cookie,
      { method: "GET" },
    );
    expect(wsOffRes.status).toBe(404);
  });
});
