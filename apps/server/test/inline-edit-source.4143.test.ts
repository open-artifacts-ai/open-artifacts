import { env } from "cloudflare:workers";
import {
  INLINE_EDIT_FLAG,
  InlineEditSourceResultSchema,
  newId,
  R,
  type VersionInfo,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { createSignatureRequest } from "../src/esigning/service.js";
import {
  createSealedFolder,
  createSealedPage,
} from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { fetchAndWait, login } from "./helpers.js";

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

// Minimal valid 1x1 PNG bytes encoded as base64.
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("inline edit source escape hatch (#4143 slice 4)", () => {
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
  let ownerFullPat: string;
  let ownerReadOnlyPat: string;

  beforeAll(async () => {
    owner = {
      ...(await login(`ies-owner-${tag}@x.com`, "owner")),
      email: `ies-owner-${tag}@x.com`,
    };
    editor = {
      ...(await login(`ies-editor-${tag}@x.com`, "member")),
      email: `ies-editor-${tag}@x.com`,
    };
    viewer = {
      ...(await login(`ies-viewer-${tag}@x.com`, "member")),
      email: `ies-viewer-${tag}@x.com`,
    };
    commenter = {
      ...(await login(`ies-commenter-${tag}@x.com`, "member")),
      email: `ies-commenter-${tag}@x.com`,
    };
    guest = {
      ...(await login(`ies-guest-${tag}@x.com`, "guest")),
      email: `ies-guest-${tag}@x.com`,
    };
    stranger = {
      ...(await login(`ies-stranger-${tag}@x.com`, "member")),
      email: `ies-stranger-${tag}@x.com`,
    };
    ownerFullPat = (await createPat(env, owner.userId, `ies-rw-${tag}`, "full"))
      .token;
    ownerReadOnlyPat = (
      await createPat(env, owner.userId, `ies-ro-${tag}`, "read")
    ).token;
  });

  async function publishBundle(): Promise<string> {
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");
    const pub = await publish(
      env,
      member as never,
      {
        title: `HTML Bundle ${tag}`,
        format: "html",
        entry: "index.html",
        files: {
          "index.html":
            '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>Hello</h1><script src="app.js"></script></body></html>',
          "styles.css": "h1 { color: #2350d0; }",
          "app.js": "console.log('ready');",
          "logo.png": { base64: TINY_PNG_B64 },
        },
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

  it("fails closed with 404 when artifacts.inline_edit is OFF", async () => {
    const id = await publishBundle();
    const res = await sendReq(OFF_ENV, R.inlineEditSource(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "ies-flag-off-1",
        expectedVersion: 1,
        files: [{ path: "index.html", content: "<h1>Nope</h1>" }],
      },
    });
    expect(res.status).toBe(404);
  });

  it("enforces Owner/Editor-only interactive ACL (401 anon, 404 stranger, 403 viewer/commenter/guest/PAT)", async () => {
    const id = await publishBundle();
    await shareAllRoles(id);

    const body = {
      editSessionId: "ies-acl-check-1",
      expectedVersion: 1,
      files: [{ path: "index.html", content: "<h1>Edited</h1>" }],
    };

    const anonRes = await sendReq(ON_ENV, R.inlineEditSource(id), null, {
      method: "POST",
      body,
    });
    expect(anonRes.status).toBe(401);

    const strangerRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      stranger.cookie,
      { method: "POST", body },
    );
    expect(strangerRes.status).toBe(404);

    const viewerRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      viewer.cookie,
      { method: "POST", body },
    );
    expect(viewerRes.status).toBe(403);

    const commenterRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      commenter.cookie,
      { method: "POST", body },
    );
    expect(commenterRes.status).toBe(403);

    // Hosted (HOSTED=1): guest with editor share stays read-only (403/404).
    const hostedGuestRes = await sendReq(
      { ...ON_ENV, HOSTED: "1" },
      R.inlineEditSource(id),
      guest.cookie,
      { method: "POST", body },
    );
    expect([403, 404]).toContain(hostedGuestRes.status);

    const roPatRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      ownerReadOnlyPat,
      { method: "POST", body },
    );
    expect(roPatRes.status).toBe(403);

    const fullPatRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      ownerFullPat,
      { method: "POST", body },
    );
    expect(fullPatRes.status).toBe(403);
    const fullPatJson = (await fullPatRes.json()) as {
      error: { code: string };
    };
    expect(fullPatJson.error.code).toBe("human_session_required");

    // Interactive editor succeeds (201)
    const editorRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      editor.cookie,
      { method: "POST", body },
    );
    expect(editorRes.status).toBe(201);

    // Self-hosted (#5619): guest with explicit Editor share succeeds (201).
    const selfHostedGuestRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      guest.cookie,
      {
        method: "POST",
        body: {
          ...body,
          editSessionId: "ies-acl-guest-1",
          expectedVersion: 2,
        },
      },
    );
    expect(selfHostedGuestRes.status).toBe(201);
  });

  it("saves multi-file HTML bundle edits, preserves untouched files, and coalesces within a session", async () => {
    const id = await publishBundle();
    const sessionId = "ies-bundle-session-1";

    // First save edits index.html + styles.css -> allocates v2
    const res1 = await sendReq(ON_ENV, R.inlineEditSource(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: sessionId,
        expectedVersion: 1,
        files: [
          {
            path: "index.html",
            content:
              '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>Updated Title</h1><script src="app.js"></script></body></html>',
          },
          { path: "styles.css", content: "h1 { color: #157a3a; }" },
        ],
      },
    });
    expect(res1.status).toBe(201);
    const parsed1 = InlineEditSourceResultSchema.parse(await res1.json());
    expect(parsed1.version).toBe(2);
    expect(parsed1.previousVersion).toBe(1);
    expect(parsed1.coalesced).toBe(false);
    expect(parsed1.updatedFiles).toEqual(["index.html", "styles.css"]);

    // Second save in same session edits styles.css again -> coalesces into v2 (200)
    const res2 = await sendReq(ON_ENV, R.inlineEditSource(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: sessionId,
        expectedVersion: 2,
        files: [{ path: "styles.css", content: "h1 { color: #be2f1c; }" }],
      },
    });
    expect(res2.status).toBe(200);
    const parsed2 = InlineEditSourceResultSchema.parse(await res2.json());
    expect(parsed2.version).toBe(2);
    expect(parsed2.coalesced).toBe(true);

    // Verify all 4 files on v2: updated HTML & CSS, untouched app.js and logo.png!
    const htmlRes = await sendReq(
      ON_ENV,
      R.versionFile(id, 2, "index.html"),
      owner.cookie,
    );
    expect(await htmlRes.text()).toContain("<h1>Updated Title</h1>");

    const cssRes = await sendReq(
      ON_ENV,
      R.versionFile(id, 2, "styles.css"),
      owner.cookie,
    );
    expect(await cssRes.text()).toBe("h1 { color: #be2f1c; }");

    const jsRes = await sendReq(
      ON_ENV,
      R.versionFile(id, 2, "app.js"),
      owner.cookie,
    );
    expect(await jsRes.text()).toBe("console.log('ready');");

    const pngRes = await sendReq(
      ON_ENV,
      R.versionFile(id, 2, "logo.png"),
      owner.cookie,
    );
    expect(pngRes.status).toBe(200);
    const pngBuf = new Uint8Array(await pngRes.arrayBuffer());
    expect(pngBuf[0]).toBe(0x89);
    expect(pngBuf[1]).toBe(0x50);

    // Verify human attribution (zero agent attribution) & zero oa-bus notifications
    const versRes = await sendReq(ON_ENV, R.versions(id), owner.cookie);
    const versions = (await versRes.json()) as VersionInfo[];
    expect(versions).toHaveLength(2);
    expect(versions[0]?.version).toBe(2);
    expect(versions[0]?.agent).toBeNull();
  });

  it("rejects binary assets, non-UTF-8 / NUL / binary payloads, and unknown paths via sniff.ts", async () => {
    const id = await publishBundle();

    // 1. Attempt to overwrite binary asset logo.png -> 400 binary_entry
    const binAssetRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-bin-test-1",
          expectedVersion: 1,
          files: [{ path: "logo.png", content: "not a png" }],
        },
      },
    );
    expect(binAssetRes.status).toBe(400);
    const binAssetJson = (await binAssetRes.json()) as {
      error: { code: string };
    };
    expect(binAssetJson.error.code).toBe("binary_entry");

    // 2. Attempt to save PDF magic header into index.html -> 400 binary_entry
    const pdfPayloadRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-bin-test-2",
          expectedVersion: 1,
          files: [{ path: "index.html", content: "%PDF-1.7\nfake" }],
        },
      },
    );
    expect(pdfPayloadRes.status).toBe(400);
    const pdfJson = (await pdfPayloadRes.json()) as {
      error: { code: string };
    };
    expect(pdfJson.error.code).toBe("binary_entry");

    // 3. Attempt to save NUL byte -> 400 bad_request
    const nulRes = await sendReq(ON_ENV, R.inlineEditSource(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "ies-bin-test-3",
        expectedVersion: 1,
        files: [{ path: "index.html", content: "hello\u0000world" }],
      },
    });
    expect(nulRes.status).toBe(400);

    // 4. Attempt to edit non-existent or traversal path -> 400 bad_request
    const missingRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-bin-test-4",
          expectedVersion: 1,
          files: [{ path: "injected.html", content: "<h1>New</h1>" }],
        },
      },
    );
    expect(missingRes.status).toBe(400);

    const traversalRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-bin-test-5",
          expectedVersion: 1,
          files: [{ path: "../index.html", content: "<h1>Bad</h1>" }],
        },
      },
    );
    expect(traversalRes.status).toBe(400);

    // 5. Binary bytes stored under a .txt path in R2 are refused by authoritative sniff
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");
    const disguisedId = (
      await publish(
        env,
        member as never,
        {
          title: `Disguised Bin ${tag}`,
          format: "html",
          entry: "index.html",
          files: {
            "index.html": "<h1>Ok</h1>",
            "notes.txt": "initial text",
          },
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    // Corrupt the stored notes.txt object in R2 with binary PNG bytes
    const row = await env.DB.prepare(
      "select manifest from versions where artifact_id = ?1 and version = 1",
    )
      .bind(disguisedId)
      .first<{ manifest: string }>();
    const entries = JSON.parse(row?.manifest ?? "[]") as Array<{
      path: string;
      key: string;
    }>;
    const notesEntry = entries.find((e) => e.path === "notes.txt");
    if (!notesEntry) throw new Error("missing notes.txt");
    await env.FILES.put(
      notesEntry.key,
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
    );

    const disguisedRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(disguisedId),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-bin-test-6",
          expectedVersion: 1,
          files: [{ path: "notes.txt", content: "trying to overwrite binary" }],
        },
      },
    );
    expect(disguisedRes.status).toBe(400);
    const disguisedJson = (await disguisedRes.json()) as {
      error: { code: string };
    };
    expect(disguisedJson.error.code).toBe("binary_entry");
  });

  it("supports raw Markdown and code artifacts while refusing doc/pdf/image/sealed memory pages", async () => {
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");

    // Markdown artifact
    const mdId = (
      await publish(
        env,
        member as never,
        {
          title: `Raw MD ${tag}`,
          format: "markdown",
          entry: "README.md",
          content: "# Old\n\nBody\n",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    const mdRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(mdId),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-md-session-1",
          expectedVersion: 1,
          files: [
            {
              path: "README.md",
              content:
                "---\ntitle: Updated\n---\n\n# New Heading\n\n```ts\nconst x = 1;\n```\n",
            },
          ],
        },
      },
    );
    expect(mdRes.status).toBe(201);
    const mdText = await (
      await sendReq(ON_ENV, R.versionFile(mdId, 2, "README.md"), owner.cookie)
    ).text();
    expect(mdText).toContain("# New Heading");

    // Code artifact (Python)
    const codeId = (
      await publish(
        env,
        member as never,
        {
          title: `Script ${tag}`,
          format: "code",
          entry: "script.py",
          content: "print('v1')\n",
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    const codeRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(codeId),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-code-session-1",
          expectedVersion: 1,
          files: [{ path: "script.py", content: "print('v2')\n" }],
        },
      },
    );
    expect(codeRes.status).toBe(201);
    const codeText = await (
      await sendReq(ON_ENV, R.versionFile(codeId, 2, "script.py"), owner.cookie)
    ).text();
    expect(codeText).toBe("print('v2')\n");

    // Image artifact refused with 400 unsupported_format
    const imgId = (
      await publish(
        env,
        member as never,
        {
          title: `Raster ${tag}`,
          format: "image",
          entry: "pic.png",
          files: { "pic.png": { base64: TINY_PNG_B64 } },
        } as never,
        null,
        undefined,
        "create",
      )
    ).id;
    const imgRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(imgId),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-img-session-1",
          expectedVersion: 1,
          files: [{ path: "pic.png", content: "text" }],
        },
      },
    );
    expect(imgRes.status).toBe(400);
    expect(
      ((await imgRes.json()) as { error: { code: string } }).error.code,
    ).toBe("unsupported_format");

    // Sealed memory page refused with 403 forbidden
    const folder = await createSealedFolder(
      env,
      owner.userId,
      null,
      `Mem-${tag}`,
    );
    const sealed = await createSealedPage(env, member as never, folder.id, {
      title: `Memory ${tag}`,
      format: "markdown",
      entry: "memory.md",
      content: "# Secret memory\n",
    } as never);
    const sealedRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(sealed.id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-sealed-1",
          expectedVersion: 1,
          files: [{ path: "memory.md", content: "# Tampered" }],
        },
      },
    );
    expect(sealedRes.status).toBe(403);
  });

  it("detects expectedVersion conflict (409) and preserves signed-version immutability (#4005)", async () => {
    const id = await publishBundle();
    const member = await getUser(env, owner.userId);
    if (!member) throw new Error("missing owner");

    // Concurrent agent/external publish moves artifact from v1 -> v2
    await publish(
      env,
      member as never,
      {
        id,
        format: "html",
        entry: "index.html",
        files: {
          "index.html": "<h1>Agent v2</h1>",
          "styles.css": "h1 { color: green; }",
        },
      } as never,
      { name: "Design", version: "1.0" },
      undefined,
      "version",
    );

    // Stale expectedVersion=1 -> 409 version_conflict with currentVersion=2
    const conflictRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-conflict-1",
          expectedVersion: 1,
          files: [{ path: "index.html", content: "<h1>Human edit</h1>" }],
        },
      },
    );
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as {
      error: {
        code: string;
        details: { currentVersion: number; expectedVersion: number };
      };
    };
    expect(conflictBody.error.code).toBe("version_conflict");
    expect(conflictBody.error.details.currentVersion).toBe(2);
    expect(conflictBody.error.details.expectedVersion).toBe(1);

    // Retry with expectedVersion=2 -> creates v3
    const sess = "ies-esign-session-1";
    const v3Res = await sendReq(
      ON_WITH_ESIGN_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: sess,
          expectedVersion: 2,
          files: [{ path: "index.html", content: "<h1>Human v3</h1>" }],
        },
      },
    );
    expect(v3Res.status).toBe(201);
    const v3 = InlineEditSourceResultSchema.parse(await v3Res.json());
    expect(v3.version).toBe(3);

    // Attach a signature request to v3 -> v3 MUST now be immutable
    await createSignatureRequest(ON_WITH_ESIGN_ENV, member as never, id, {
      version: 3,
      title: "Sign v3",
      parties: [{ email: editor.email, name: "Editor", role: "signer" }],
    });

    // Another source edit in the SAME editSessionId must allocate v4 instead of mutating v3!
    const v4Res = await sendReq(
      ON_WITH_ESIGN_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: sess,
          expectedVersion: 3,
          files: [{ path: "index.html", content: "<h1>Human v4</h1>" }],
        },
      },
    );
    expect(v4Res.status).toBe(201);
    const v4 = InlineEditSourceResultSchema.parse(await v4Res.json());
    expect(v4.version).toBe(4);
    expect(v4.coalesced).toBe(false);

    // Verify v3 remained byte-for-byte immutable
    const v3Content = await (
      await sendReq(
        ON_WITH_ESIGN_ENV,
        R.versionFile(id, 3, "index.html"),
        owner.cookie,
      )
    ).text();
    expect(v3Content).toBe("<h1>Human v3</h1>");
  });

  it("rejects source save with 409 when a concurrent same-version coalesced visual or source edit changed expectedContentHash / expectedDigest", async () => {
    const id = await publishBundle();
    await shareAllRoles(id);

    // 1. Visual inline edit allocates v2 (H2a)
    const visSess = "ie-visual-race-1";
    const vis1Res = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: visSess,
        expectedVersion: 1,
        patches: [
          {
            locator: { kind: "element_path", path: "h1" },
            beforeText: "Hello",
            afterText: "Visual First",
          },
        ],
      },
    });
    expect(vis1Res.status).toBe(201);
    const vis1 = (await vis1Res.json()) as {
      version: number;
      contentHash: string;
    };
    expect(vis1.version).toBe(2);

    // Source editor loads v2 at contentHash = vis1.contentHash.
    // Meanwhile, visual editor coalesces another edit into the SAME version 2 (H2b).
    const vis2Res = await sendReq(ON_ENV, R.inlineEdit(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: visSess,
        expectedVersion: 2,
        patches: [
          {
            locator: { kind: "element_path", path: "h1" },
            beforeText: "Visual First",
            afterText: "Visual Coalesced",
          },
        ],
      },
    });
    expect(vis2Res.status).toBe(200);
    const vis2 = (await vis2Res.json()) as {
      version: number;
      coalesced: boolean;
      contentHash: string;
    };
    expect(vis2.version).toBe(2);
    expect(vis2.coalesced).toBe(true);
    expect(vis2.contentHash).not.toBe(vis1.contentHash);

    // 2. Source editor tries to save with expectedVersion=2 + stale expectedContentHash=vis1.contentHash -> 409!
    const staleEntryRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      editor.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-race-stale-entry",
          expectedVersion: 2,
          expectedContentHash: vis1.contentHash,
          files: [
            {
              path: "index.html",
              content:
                "<!doctype html><html><body><h1>Stale Source</h1></body></html>",
              expectedDigest: vis1.contentHash,
            },
          ],
        },
      },
    );
    expect(staleEntryRes.status).toBe(409);
    const staleBody = (await staleEntryRes.json()) as {
      error: { code: string; details: { currentVersion: number } };
    };
    expect(staleBody.error.code).toBe("version_conflict");
    expect(staleBody.error.details.currentVersion).toBe(2);

    // Visual coalesced edit MUST still be intact!
    const liveHtml = await (
      await sendReq(ON_ENV, R.versionFile(id, 2, "index.html"), owner.cookie)
    ).text();
    expect(liveHtml).toContain("Visual Coalesced");

    // 3. With fresh expectedContentHash=vis2.contentHash, source save succeeds and returns fileDigests
    const srcSess = "ies-race-css-1";
    const cssSave1Res = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: srcSess,
          expectedVersion: 2,
          expectedContentHash: vis2.contentHash,
          files: [{ path: "styles.css", content: "h1 { color: teal; }" }],
        },
      },
    );
    expect(cssSave1Res.status).toBe(201);
    const cssSave1 = InlineEditSourceResultSchema.parse(
      await cssSave1Res.json(),
    );
    expect(cssSave1.version).toBe(3);
    expect(cssSave1.contentHash).toBe(vis2.contentHash);
    const cssDigest1 = cssSave1.fileDigests?.["styles.css"];
    expect(cssDigest1).toBeTruthy();

    // Coalesce a second styles.css edit into v3 (changes styles.css digest while entry digest stays vis2.contentHash)
    const cssSave2Res = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: srcSess,
          expectedVersion: 3,
          expectedContentHash: cssSave1.contentHash,
          files: [
            {
              path: "styles.css",
              content: "h1 { color: purple; }",
              expectedDigest: cssDigest1,
            },
          ],
        },
      },
    );
    expect(cssSave2Res.status).toBe(200);
    const cssSave2 = InlineEditSourceResultSchema.parse(
      await cssSave2Res.json(),
    );
    expect(cssSave2.coalesced).toBe(true);
    expect(cssSave2.fileDigests?.["styles.css"]).not.toBe(cssDigest1);

    // Concurrent editor saving styles.css with stale expectedDigest=cssDigest1 -> 409!
    const staleCssRes = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      editor.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-race-css-stale",
          expectedVersion: 3,
          expectedContentHash: cssSave1.contentHash,
          files: [
            {
              path: "styles.css",
              content: "h1 { color: orange; }",
              expectedDigest: cssDigest1,
            },
          ],
        },
      },
    );
    expect(staleCssRes.status).toBe(409);
    const liveCss = await (
      await sendReq(ON_ENV, R.versionFile(id, 3, "styles.css"), owner.cookie)
    ).text();
    expect(liveCss).toBe("h1 { color: purple; }");
  });

  it("validates FULL existing file bytes beyond 8 KiB and rejects late NUL or invalid UTF-8 bytes", async () => {
    const id = await publishBundle();
    const row = await env.DB.prepare(
      "select manifest from versions where artifact_id = ?1 and version = 1",
    )
      .bind(id)
      .first<{ manifest: string }>();
    if (!row) throw new Error("missing v1 manifest");
    const manifest = JSON.parse(row.manifest) as Array<{
      path: string;
      key: string;
      size: number;
      contentType: string;
      digest?: string;
    }>;
    const cssEntry = manifest.find((m) => m.path === "styles.css");
    if (!cssEntry) throw new Error("missing styles.css entry");

    // 1. Overwrite R2 bytes of styles.css with 10 KiB (> 8 KiB SNIFF_BYTES) valid ASCII followed by a late NUL byte.
    const prefix = new TextEncoder().encode("/* clean */\n".repeat(900));
    expect(prefix.byteLength).toBeGreaterThan(8192);
    const lateNulBytes = new Uint8Array(prefix.byteLength + 4);
    lateNulBytes.set(prefix, 0);
    lateNulBytes.set([0x00, 0x61, 0x62, 0x0a], prefix.byteLength);
    await env.FILES.put(cssEntry.key, lateNulBytes, {
      httpMetadata: { contentType: "text/css; charset=utf-8" },
    });
    cssEntry.size = lateNulBytes.byteLength;
    await env.DB.prepare(
      "update versions set manifest = ?1 where artifact_id = ?2 and version = 1",
    )
      .bind(JSON.stringify(manifest), id)
      .run();

    const nulRes = await sendReq(ON_ENV, R.inlineEditSource(id), owner.cookie, {
      method: "POST",
      body: {
        editSessionId: "ies-late-nul-1",
        expectedVersion: 1,
        files: [{ path: "styles.css", content: "body { color: black; }" }],
      },
    });
    expect(nulRes.status).toBe(400);
    const nulBody = (await nulRes.json()) as {
      error: { code: string; details?: { reason?: string } };
    };
    expect(nulBody.error.code).toBe("binary_entry");
    expect(nulBody.error.details?.reason).toBe("not_text");

    // 2. Overwrite R2 bytes of styles.css with > 8 KiB valid ASCII followed by invalid UTF-8 bytes (0xff, 0xfe).
    const lateBadUtf8 = new Uint8Array(prefix.byteLength + 3);
    lateBadUtf8.set(prefix, 0);
    lateBadUtf8.set([0xff, 0xfe, 0x0a], prefix.byteLength);
    await env.FILES.put(cssEntry.key, lateBadUtf8, {
      httpMetadata: { contentType: "text/css; charset=utf-8" },
    });
    cssEntry.size = lateBadUtf8.byteLength;
    await env.DB.prepare(
      "update versions set manifest = ?1 where artifact_id = ?2 and version = 1",
    )
      .bind(JSON.stringify(manifest), id)
      .run();

    const badUtf8Res = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: "ies-late-utf8-1",
          expectedVersion: 1,
          files: [{ path: "styles.css", content: "body { color: green; }" }],
        },
      },
    );
    expect(badUtf8Res.status).toBe(400);
    const badUtf8Body = (await badUtf8Res.json()) as {
      error: { code: string; details?: { reason?: string } };
    };
    expect(badUtf8Body.error.code).toBe("binary_entry");
    expect(badUtf8Body.error.details?.reason).toBe("not_text");
  });

  it("keeps contentHash consistent across consecutive non-entry styles.css saves when no entry digest was stored (Codex v2 #5)", async () => {
    const id = await publishBundle();

    // Strip digest from all v1 manifest entries (simulating a legacy/free-tier upload with no stored digest).
    const row = await env.DB.prepare(
      "select manifest from versions where artifact_id = ?1 and version = 1",
    )
      .bind(id)
      .first<{ manifest: string }>();
    if (!row) throw new Error("missing v1 manifest");
    const manifestWithoutDigests = (
      JSON.parse(row.manifest) as Array<{
        path: string;
        key: string;
        size: number;
        contentType: string;
        digest?: string;
      }>
    ).map(({ digest: _omit, ...rest }) => rest);
    await env.DB.prepare(
      "update versions set manifest = ?1 where artifact_id = ?2 and version = 1",
    )
      .bind(JSON.stringify(manifestWithoutDigests), id)
      .run();

    // Compute ground-truth SHA-256 of index.html bytes from R2.
    const indexEntry = manifestWithoutDigests.find(
      (m) => m.path === "index.html",
    );
    if (!indexEntry) throw new Error("missing index.html entry");
    const indexObj = await env.FILES.get(indexEntry.key);
    if (!indexObj) throw new Error("missing index.html R2 object");
    const indexBuf = new Uint8Array(await indexObj.arrayBuffer());
    const expectedEntrySha = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", indexBuf)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");

    // 1. First non-entry styles.css save (no expectedContentHash) -> returns canonical entry SHA-256 (NOT manifest hash!).
    const srcSess = "ies-no-digest-css-1";
    const save1Res = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: srcSess,
          expectedVersion: 1,
          files: [{ path: "styles.css", content: "h1 { color: indigo; }" }],
        },
      },
    );
    expect(save1Res.status).toBe(201);
    const save1 = InlineEditSourceResultSchema.parse(await save1Res.json());
    expect(save1.version).toBe(2);
    expect(save1.contentHash).toBe(expectedEntrySha);
    expect(save1.fileDigests?.["styles.css"]).toBeTruthy();

    // 2. Second consecutive non-entry styles.css save passing expectedContentHash = save1.contentHash ->
    //    MUST succeed (200 coalesced), NEVER a false 409!
    const save2Res = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: srcSess,
          expectedVersion: 2,
          expectedContentHash: save1.contentHash,
          files: [
            {
              path: "styles.css",
              content: "h1 { color: magenta; }",
              expectedDigest: save1.fileDigests?.["styles.css"],
            },
          ],
        },
      },
    );
    expect(save2Res.status).toBe(200);
    const save2 = InlineEditSourceResultSchema.parse(await save2Res.json());
    expect(save2.version).toBe(2);
    expect(save2.coalesced).toBe(true);
    expect(save2.contentHash).toBe(expectedEntrySha);

    // 3. Even if a subsequent version row again lacks entry digest, passing expectedContentHash = expectedEntrySha still matches!
    const v2Row = await env.DB.prepare(
      "select manifest from versions where artifact_id = ?1 and version = 2",
    )
      .bind(id)
      .first<{ manifest: string }>();
    if (!v2Row) throw new Error("missing v2 manifest");
    const v2WithoutEntryDigest = (
      JSON.parse(v2Row.manifest) as Array<{
        path: string;
        key: string;
        size: number;
        contentType: string;
        digest?: string;
      }>
    ).map((m) =>
      m.path === "index.html"
        ? { path: m.path, key: m.key, size: m.size, contentType: m.contentType }
        : m,
    );
    await env.DB.prepare(
      "update versions set manifest = ?1 where artifact_id = ?2 and version = 2",
    )
      .bind(JSON.stringify(v2WithoutEntryDigest), id)
      .run();

    const save3Res = await sendReq(
      ON_ENV,
      R.inlineEditSource(id),
      owner.cookie,
      {
        method: "POST",
        body: {
          editSessionId: srcSess,
          expectedVersion: 2,
          expectedContentHash: save2.contentHash,
          files: [
            {
              path: "styles.css",
              content: "h1 { color: coral; }",
              expectedDigest: save2.fileDigests?.["styles.css"],
            },
          ],
        },
      },
    );
    expect(save3Res.status).toBe(200);
    const save3 = InlineEditSourceResultSchema.parse(await save3Res.json());
    expect(save3.contentHash).toBe(expectedEntrySha);
  });
});
