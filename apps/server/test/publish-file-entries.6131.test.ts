import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import {
  HOSTED_AI_DEFAULT_MODEL,
  INLINE_TOO_LARGE_MESSAGE,
  LIMITS,
  newId,
  R,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { executePublish } from "../src/ai/mcp-publish.js";
import { turnCatalog } from "../src/ai/tool-routing.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { createPat } from "../src/auth/pat.js";
import { runtimeFlags } from "../src/flags/index.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { isSettingsOnly } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import {
  APP,
  callWorker,
  close,
  connect,
  E,
  type ToolResult,
  textOf,
  tool,
} from "./mcp-helpers.js";

const tag = newId().slice(0, 6).toLowerCase();
const app = createApp();

let owner: { userId: string; cookie: string };
let other: { userId: string; cookie: string };
let client: Client;
let otherClient: Client;

const sc = <T = Record<string, unknown>>(r: ToolResult) => {
  expect(r.isError, textOf(r)).toBeFalsy();
  return r.structuredContent as T;
};

async function putUploadBytes(url: string, body: string) {
  const u = new URL(url);
  const bytes = new TextEncoder().encode(body);
  const res = await callWorker(
    new Request(`${APP}${u.pathname}${u.search}`, {
      method: "PUT",
      body,
      headers: { "content-length": String(bytes.byteLength) },
    }),
  );
  expect(res.status).toBe(204);
}

beforeAll(async () => {
  owner = await login(`p6131-owner-${tag}@x.com`, "member");
  other = await login(`p6131-other-${tag}@x.com`, "member");
  const ownerPat = (await createPat(env, owner.userId, `p6131-${tag}`)).token;
  const otherPat = (await createPat(env, other.userId, `p6131-o-${tag}`)).token;
  client = await connect(ownerPat);
  otherClient = await connect(otherPat);
});

afterAll(async () => {
  await close(client);
  await close(otherClient);
});

describe("#6131: isSettingsOnly guard", () => {
  const id = newId();

  it("never misclassifies fileEntries or uploadId as settings-only", () => {
    expect(
      isSettingsOnly({
        id,
        fileEntries: [{ path: "index.html", content: "<h1>v2</h1>" }],
      }),
    ).toBe(false);
    expect(isSettingsOnly({ id, uploadId: "up_123" })).toBe(false);
    expect(
      isSettingsOnly({ id, title: "Still settings only", visibility: "team" }),
    ).toBe(true);
  });
});

describe("#6131: MCP publish_artifact with fileEntries", () => {
  it("publishes mixed inline content, base64, and uploadId in one multi-file bundle and updates by id", async () => {
    const upRes = await tool(client, "create_upload", {
      path: "assets/note.txt",
      contentType: "text/plain",
    });
    expect(textOf(upRes)).toContain("uploadId");
    const up = sc<{ uploadId: string; artifactId: string; url: string }>(upRes);
    await putUploadBytes(up.url, "uploaded text body");

    const pngB64 = btoa(
      String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    );
    const pub = sc<{ id: string; version: number }>(
      await tool(client, "publish_artifact", {
        id: up.artifactId,
        title: `Multi-file ${tag}`,
        entry: "index.html",
        fileEntries: [
          { path: "index.html", content: "<h1>Hello bundle</h1>" },
          { path: "img/dot.png", base64: pngB64 },
          { path: "assets/note.txt", uploadId: up.uploadId },
        ],
      }),
    );
    expect(pub.id).toBe(up.artifactId);
    expect(pub.version).toBe(1);

    const g1 = sc<{
      artifact: { format: string };
      version: { entry: string; files: { path: string }[] };
      content: string;
    }>(await tool(client, "get_artifact", { id: pub.id }));
    expect(g1.artifact.format).toBe("html");
    expect(g1.version.entry).toBe("index.html");
    expect(g1.version.files.map((f) => f.path).sort()).toEqual([
      "assets/note.txt",
      "img/dot.png",
      "index.html",
    ]);
    expect(g1.content).toBe("<h1>Hello bundle</h1>");

    const note = sc<{ content: string }>(
      await tool(client, "get_artifact", {
        id: pub.id,
        path: "assets/note.txt",
      }),
    );
    expect(note.content).toBe("uploaded text body");

    // Updating by id + fileEntries creates v2 (not settings-only)
    const v2 = sc<{ id: string; version: number }>(
      await tool(client, "publish_artifact", {
        id: pub.id,
        fileEntries: [{ path: "index.html", content: "<h1>Version 2</h1>" }],
      }),
    );
    expect(v2.version).toBe(2);
    const g2 = sc<{ content: string }>(
      await tool(client, "get_artifact", { id: pub.id }),
    );
    expect(g2.content).toBe("<h1>Version 2</h1>");
  });

  it("enforces inline size cap, reserved names, and rejects invalid doc fileEntries", async () => {
    const half = "x".repeat(LIMITS.inlineBytes / 2);
    const big = await tool(client, "publish_artifact", {
      title: "Too big",
      fileEntries: [
        { path: "a.txt", content: half },
        { path: "b.txt", content: half },
        { path: "c.txt", content: "y" },
      ],
    });
    expect(big.isError).toBe(true);
    expect(textOf(big)).toBe(`too_large: ${INLINE_TOO_LARGE_MESSAGE}`);

    const reserved = await tool(client, "publish_artifact", {
      title: "Reserved",
      fileEntries: [{ path: "__proto__", content: "nope" }],
    });
    expect(reserved.isError).toBe(true);
    expect(textOf(reserved)).toContain("reserved");

    // Reserved names after normalization (e.g. ./constructor, ././constructor, ./__proto__, ./prototype)
    // are refused as reserved_name in both fileEntries and legacy files; traversal forms fail earlier.
    for (const badPath of [
      "./constructor",
      "././constructor",
      "./__proto__",
      "./prototype",
    ]) {
      const rEntries = await tool(client, "publish_artifact", {
        title: "Normalized reserved",
        fileEntries: [{ path: badPath, content: "nope" }],
      });
      expect(rEntries.isError, `fileEntries ${badPath}`).toBe(true);
      expect(textOf(rEntries), `fileEntries ${badPath}`).toContain("reserved");

      const rFiles = await tool(client, "publish_artifact", {
        title: "Normalized reserved legacy",
        files: { [badPath]: "nope" },
      });
      expect(rFiles.isError, `files ${badPath}`).toBe(true);
      expect(textOf(rFiles), `files ${badPath}`).toContain("reserved");
    }
    const travEntries = await tool(client, "publish_artifact", {
      title: "Traversal reserved",
      fileEntries: [{ path: "a/../constructor", content: "nope" }],
    });
    expect(travEntries.isError).toBe(true);
    expect(textOf(travEntries)).toContain("traversal");

    // #6161: format "doc" accepts a single Markdown entry (+ optional raster
    // images) via fileEntries, and strictly rejects non-Markdown entries or
    // non-image extra files.
    const badDocEntry = await tool(client, "publish_artifact", {
      title: "Bad doc non-md",
      format: "doc",
      fileEntries: [{ path: "index.html", content: "<p>hi</p>" }],
    });
    expect(badDocEntry.isError).toBe(true);
    expect(textOf(badDocEntry)).toMatch(/A doc is one Markdown file/);

    const badDocExtra = await tool(client, "publish_artifact", {
      title: "Bad doc extra file",
      format: "doc",
      fileEntries: [
        { path: "doc.md", content: "# hi" },
        { path: "extra.js", content: "console.log(1)" },
      ],
    });
    expect(badDocExtra.isError).toBe(true);
    expect(textOf(badDocExtra)).toMatch(/A doc is one Markdown file/);

    const okDoc = await tool(client, "publish_artifact", {
      title: "Valid doc fileEntries",
      format: "doc",
      fileEntries: [{ path: "doc.md", content: "# hi" }],
    });
    expect(okDoc.isError, textOf(okDoc)).toBeFalsy();
  });
});

describe("#6131: MCP publish_artifact with top-level uploadId", () => {
  it("publishes single-file upload with id and omitted entry (resolves stored path & infers format)", async () => {
    const up = sc<{ uploadId: string; artifactId: string; url: string }>(
      await tool(client, "create_upload", {
        path: "report.pdf",
        contentType: "application/pdf",
      }),
    );
    await putUploadBytes(up.url, "%PDF-1.7\nhello pdf\n%%EOF");

    const pub = sc<{ id: string; version: number }>(
      await tool(client, "publish_artifact", {
        id: up.artifactId,
        title: `PDF ${tag}`,
        uploadId: up.uploadId,
      }),
    );
    expect(pub.id).toBe(up.artifactId);
    expect(pub.version).toBe(1);

    const got = sc<{
      artifact: { format: string };
      version: { entry: string; files: { path: string }[] };
    }>(await tool(client, "get_artifact", { id: pub.id }));
    expect(got.artifact.format).toBe("pdf");
    expect(got.version.entry).toBe("report.pdf");
    expect(got.version.files.map((f) => f.path)).toEqual(["report.pdf"]);
  });

  it("publishes single-file upload without id or entry by adopting the fresh reservation", async () => {
    const up = sc<{ uploadId: string; artifactId: string; url: string }>(
      await tool(client, "create_upload", {
        path: "index.html",
        contentType: "text/html",
      }),
    );
    await putUploadBytes(up.url, "<h1>One-call upload</h1>");

    const pub = sc<{ id: string; version: number }>(
      await tool(client, "publish_artifact", {
        title: `One-call ${tag}`,
        format: "html",
        uploadId: up.uploadId,
      }),
    );
    expect(pub.id).toBe(up.artifactId);
    expect(pub.version).toBe(1);

    const got = sc<{ content: string; version: { entry: string } }>(
      await tool(client, "get_artifact", { id: pub.id }),
    );
    expect(got.version.entry).toBe("index.html");
    expect(got.content).toBe("<h1>One-call upload</h1>");
  });

  it("honors explicit entry alongside uploadId and updates an existing artifact by id + uploadId", async () => {
    const up1 = sc<{ uploadId: string; artifactId: string; url: string }>(
      await tool(client, "create_upload", {
        path: "notes.md",
        contentType: "text/markdown",
      }),
    );
    await putUploadBytes(up1.url, "# Version 1");

    // Mismatched entry is refused identically to files: { "other.md": { uploadId } }
    const mismatch = await tool(client, "publish_artifact", {
      id: up1.artifactId,
      title: `Mismatch ${tag}`,
      entry: "other.md",
      uploadId: up1.uploadId,
    });
    expect(mismatch.isError).toBe(true);
    expect(textOf(mismatch)).toContain("already used or has expired");

    // Matching explicit entry succeeds
    const v1 = sc<{ id: string; version: number }>(
      await tool(client, "publish_artifact", {
        id: up1.artifactId,
        title: `Notes ${tag}`,
        entry: "./notes.md",
        uploadId: up1.uploadId,
      }),
    );
    expect(v1.version).toBe(1);

    // Update existing artifact via id + uploadId (no title, no entry -> v2, not settings-only!)
    const up2 = sc<{ uploadId: string; artifactId: string; url: string }>(
      await tool(client, "create_upload", {
        artifactId: v1.id,
        path: "notes.md",
        contentType: "text/markdown",
      }),
    );
    await putUploadBytes(up2.url, "# Version 2 via uploadId");

    // Cannot publish an upload belonging to an existing artifact without passing id
    const noId = await tool(client, "publish_artifact", {
      title: "Oops omitted id",
      uploadId: up2.uploadId,
    });
    expect(noId.isError).toBe(true);
    expect(textOf(noId)).toContain("already used or has expired");

    const v2 = sc<{ id: string; version: number }>(
      await tool(client, "publish_artifact", {
        id: v1.id,
        uploadId: up2.uploadId,
      }),
    );
    expect(v2.version).toBe(2);
    const got = sc<{ content: string }>(
      await tool(client, "get_artifact", { id: v1.id }),
    );
    expect(got.content).toBe("# Version 2 via uploadId");

    // Reusing an already-consumed uploadId fails cleanly
    const reused = await tool(client, "publish_artifact", {
      id: v1.id,
      uploadId: up2.uploadId,
    });
    expect(reused.isError).toBe(true);
    expect(textOf(reused)).toContain("already used or has expired");
  });

  it("refuses unknown, unowned, and unfinalized uploadId with identical semantics to files", async () => {
    // Unknown uploadId
    const unknown = await tool(client, "publish_artifact", {
      title: "Missing upload",
      uploadId: newId(),
    });
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain("already used or has expired");

    // Unfinalized (never PUT) uploadId -> upload_incomplete
    const unput = sc<{ uploadId: string; artifactId: string; url: string }>(
      await tool(client, "create_upload", {
        path: "pending.txt",
        contentType: "text/plain",
      }),
    );
    const incomplete = await tool(client, "publish_artifact", {
      id: unput.artifactId,
      title: "Pending",
      uploadId: unput.uploadId,
    });
    expect(incomplete.isError).toBe(true);
    expect(textOf(incomplete)).toContain("have not arrived");

    // Another user's uploadId -> invalid_upload (no leak)
    await putUploadBytes(unput.url, "owner secret");
    const stolenNoId = await tool(otherClient, "publish_artifact", {
      title: "Stolen",
      uploadId: unput.uploadId,
    });
    expect(stolenNoId.isError).toBe(true);
    expect(textOf(stolenNoId)).toContain("already used or has expired");

    const stolenWithId = await tool(otherClient, "publish_artifact", {
      id: unput.artifactId,
      title: "Stolen",
      uploadId: unput.uploadId,
    });
    expect(stolenWithId.isError).toBe(true);
    expect(textOf(stolenWithId)).toContain("not_found");
  });

  it("enforces 24-hour upload TTL at publish before cleanup sweep runs", async () => {
    const expiredAt = Date.now() - (LIMITS.uploadTtlHours + 1) * 3600 * 1000;
    const makeExpiredUpload = async (path: string) => {
      const up = sc<{ uploadId: string; artifactId: string; url: string }>(
        await tool(client, "create_upload", {
          path,
          contentType: "text/plain",
        }),
      );
      // Finalize PUT before aging created_at to 25h ago (distinct from PUT URL expiry).
      await putUploadBytes(up.url, "aged but finalized bytes");
      await env.DB.prepare("update uploads set created_at = ? where id = ?")
        .bind(expiredAt, up.uploadId)
        .run();
      return up;
    };

    // 1. Top-level uploadId with id (omitted entry)
    const up1 = await makeExpiredUpload("aged1.txt");
    const r1 = await tool(client, "publish_artifact", {
      id: up1.artifactId,
      title: "Expired 1",
      uploadId: up1.uploadId,
    });
    expect(r1.isError).toBe(true);
    expect(textOf(r1)).toContain("already used or has expired");

    // 2. Top-level uploadId without id (fresh reservation adoption)
    const r1NoId = await tool(client, "publish_artifact", {
      title: "Expired 1 no id",
      uploadId: up1.uploadId,
    });
    expect(r1NoId.isError).toBe(true);
    expect(textOf(r1NoId)).toContain("already used or has expired");

    // 3. fileEntries with expired uploadId
    const up2 = await makeExpiredUpload("aged2.txt");
    const r2 = await tool(client, "publish_artifact", {
      id: up2.artifactId,
      title: "Expired 2",
      fileEntries: [{ path: "aged2.txt", uploadId: up2.uploadId }],
    });
    expect(r2.isError).toBe(true);
    expect(textOf(r2)).toContain("already used or has expired");

    // 4. Legacy files map with expired uploadId
    const up3 = await makeExpiredUpload("aged3.txt");
    const r3 = await tool(client, "publish_artifact", {
      id: up3.artifactId,
      title: "Expired 3",
      files: { "aged3.txt": { uploadId: up3.uploadId } },
    });
    expect(r3.isError).toBe(true);
    expect(textOf(r3)).toContain("already used or has expired");
  });
});

describe("#6131: Slides presenterNotesEntries + backward-compatible maps", () => {
  const manifest = JSON.stringify({
    schemaVersion: 1,
    assets: [],
    slides: [
      { id: "intro", title: "Intro", text: "Hello slides", alt: [] },
      { id: "closing", title: "Closing", text: "Thank you", alt: [] },
    ],
  });

  it("publishes Slides with fileEntries + presenterNotesEntries and normalizes notes", async () => {
    const pub = sc<{ id: string; version: number }>(
      await tool(client, "publish_artifact", {
        title: `Deck ${tag}`,
        format: "slides",
        entry: "index.html",
        fileEntries: [
          {
            path: "index.html",
            content: "<!doctype html><html><body>Deck</body></html>",
          },
          { path: "slides.json", content: manifest },
        ],
        presenterNotesEntries: [
          { slideId: "intro", notes: "Greet the room." },
          { slideId: "closing", notes: "Ask for questions." },
        ],
      }),
    );
    expect(pub.version).toBe(1);

    const notesRes = await api(app, R.presenterNotes(pub.id, 1), owner.cookie);
    expect(notesRes.status).toBe(200);
    expect(await notesRes.json()).toEqual({
      notes: {
        intro: "Greet the room.",
        closing: "Ask for questions.",
      },
    });

    // Unknown slideId in presenterNotesEntries is rejected cleanly
    const unknownSlide = await tool(client, "publish_artifact", {
      title: `Bad Deck ${tag}`,
      format: "slides",
      entry: "index.html",
      fileEntries: [
        { path: "index.html", content: "<!doctype html><html></html>" },
        { path: "slides.json", content: manifest },
      ],
      presenterNotesEntries: [{ slideId: "ghost", notes: "Nope" }],
    });
    expect(unknownSlide.isError).toBe(true);
    expect(textOf(unknownSlide)).toContain("ghost");
  });

  it("keeps legacy files and presenterNotes maps 100% backward-compatible", async () => {
    const pub = sc<{ id: string; version: number }>(
      await tool(client, "publish_artifact", {
        title: `Legacy Deck ${tag}`,
        format: "slides",
        entry: "index.html",
        files: {
          "index.html": "<!doctype html><html><body>Legacy</body></html>",
          "slides.json": manifest,
        },
        presenterNotes: { intro: "Legacy note." },
      }),
    );
    expect(pub.version).toBe(1);
    const notesRes = await api(app, R.presenterNotes(pub.id, 1), owner.cookie);
    expect(notesRes.status).toBe(200);
    expect(await notesRes.json()).toEqual({
      notes: { intro: "Legacy note." },
    });
  });
});

describe("#6131: REST API parity & MCP tools/list schema", () => {
  it("accepts fileEntries, uploadId, and presenterNotesEntries over REST create and version endpoints", async () => {
    // REST create with fileEntries
    const r1 = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: {
        title: `REST entries ${tag}`,
        entry: "index.html",
        fileEntries: [
          { path: "index.html", content: "<h1>REST v1</h1>" },
          { path: "style.css", content: "body{margin:0}" },
        ],
      },
    });
    expect(r1.status).toBe(201);
    const created = (await r1.json()) as { id: string; version: number };
    expect(created.version).toBe(1);

    // REST version update via uploadId
    const up = sc<{ uploadId: string; artifactId: string; url: string }>(
      await tool(client, "create_upload", {
        artifactId: created.id,
        path: "index.html",
        contentType: "text/html",
      }),
    );
    await putUploadBytes(up.url, "<h1>REST v2 via uploadId</h1>");

    const r2 = await api(app, R.versions(created.id), owner.cookie, {
      method: "POST",
      body: { uploadId: up.uploadId },
    });
    expect(r2.status).toBe(201);
    expect(((await r2.json()) as { version: number }).version).toBe(2);

    // REST create with top-level uploadId (no id)
    const upNew = sc<{ uploadId: string; artifactId: string; url: string }>(
      await tool(client, "create_upload", {
        path: "hello.md",
        contentType: "text/markdown",
      }),
    );
    await putUploadBytes(upNew.url, "# REST single upload");

    const r3 = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: { title: `REST upload ${tag}`, uploadId: upNew.uploadId },
    });
    expect(r3.status).toBe(201);
    expect(((await r3.json()) as { id: string }).id).toBe(upNew.artifactId);

    // REST reserved name in fileEntries returns reserved_name
    const badReserved = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: {
        title: "Reserved",
        fileEntries: [{ path: "__proto__", content: "x" }],
      },
    });
    expect(badReserved.status).toBe(400);
    expect(await badReserved.json()).toMatchObject({
      error: {
        code: "bad_request",
        details: { path: "__proto__", reason: "reserved_name" },
      },
    });

    // REST missing title with uploadId returns the schema issue cleanly
    const missingTitle = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: { uploadId: newId() },
    });
    expect(missingTitle.status).toBe(400);
    const missingJson = (await missingTitle.json()) as {
      error: { details: Array<{ path?: string[]; message?: string }> };
    };
    expect(
      missingJson.error.details.some((d) => d.message?.includes("title")),
    ).toBe(true);
  });

  it("exposes strictly-typed fileEntries, uploadId, and presenterNotesEntries in MCP tools/list", async () => {
    const { tools } = await client.listTools();
    const pub = tools.find((t) => t.name === "publish_artifact");
    expect(pub).toBeDefined();
    const props = (
      pub?.inputSchema as {
        properties?: Record<
          string,
          {
            type?: string;
            items?: {
              type?: string;
              properties?: Record<string, unknown>;
              additionalProperties?: unknown;
            };
          }
        >;
      }
    )?.properties;
    expect(props?.fileEntries?.type).toBe("array");
    expect(props?.fileEntries?.items?.additionalProperties).toBe(false);
    expect(
      Object.keys(props?.fileEntries?.items?.properties ?? {}).sort(),
    ).toEqual(["base64", "content", "path", "uploadId"]);
    expect(props?.uploadId?.type).toBe("string");
    expect(props?.presenterNotesEntries?.type).toBe("array");
    expect(props?.presenterNotesEntries?.items?.additionalProperties).toBe(
      false,
    );
    expect(
      Object.keys(props?.presenterNotesEntries?.items?.properties ?? {}).sort(),
    ).toEqual(["notes", "slideId"]);
    expect(pub?.description).toContain("fileEntries");
    expect(pub?.description).toContain("uploadId");
    expect(pub?.description).toContain("presenterNotesEntries");
  });

  it.each([true, false])(
    "excludes fileEntries, uploadId, and presenterNotesEntries from hosted Assistant schema and rejects them at runtime (hosted=%s)",
    async (hosted) => {
      const member = await getUser(env, owner.userId);
      expect(member).not.toBeNull();
      if (!member) return;
      const hostedEnv = E({
        HOSTED: hosted ? "1" : undefined,
        PLAN: "paid",
        TIER: hosted ? "team" : undefined,
        FLAG_OVERRIDES:
          "agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,slides.enabled=true",
      });
      const flags = await runtimeFlags(hostedEnv, member);
      const ctx: HostedAiToolContext = {
        env: hostedEnv,
        user: member,
        caller: mintRequestCaller(callerOf(member)),
        agent: hostedAiAgentAttr(),
        images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
        effects: {
          postedComments: [],
          published: [],
          editedDocs: [],
          savedMemories: 0,
        },
      };

      const catalog = turnCatalog(ctx, flags, []);
      const assistantPublish = catalog.tools.find(
        (t) => t.function.name === "publish_artifact",
      );
      expect(assistantPublish).toBeDefined();
      const props = assistantPublish?.function.parameters.properties as Record<
        string,
        unknown
      >;
      expect(Object.hasOwn(props, "fileEntries")).toBe(false);
      expect(Object.hasOwn(props, "uploadId")).toBe(false);
      expect(Object.hasOwn(props, "presenterNotesEntries")).toBe(false);
      expect(Object.hasOwn(props, "files")).toBe(true);

      // Runtime executePublish rejects all three aliases (including uploadId reservations)
      for (const args of [
        {
          title: "Blocked entries",
          fileEntries: [{ path: "index.html", content: "<p>no</p>" }],
        },
        {
          title: "Blocked uploadId",
          uploadId: newId(),
        },
        {
          title: "Blocked notes entries",
          format: "slides",
          entry: "index.html",
          files: { "index.html": "<p>no</p>" },
          presenterNotesEntries: [{ slideId: "s1", notes: "nope" }],
        },
      ]) {
        const outcome = await executePublish(ctx, args);
        expect(outcome.ok).toBe(false);
      }
    },
  );
});
