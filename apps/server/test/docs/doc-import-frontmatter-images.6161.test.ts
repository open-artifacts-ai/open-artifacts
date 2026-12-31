// #6161: Preserve Markdown images (external https://, relative bundle images,
// raster data:image/* URIs) and YAML frontmatter (hidden in Doc body, fallback
// title/description, lossless .md export round-trip) on Doc import & migration.
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { DOCS_IMAGES_FLAG, newId, R, REACT_RUNTIME_FLAG } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { resetFlagsMemoryCache } from "../../src/flags/index.js";
import { ingestMarkdownImagesForDoc } from "../../src/page-reads/doc-import.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { api, errOf, login } from "../helpers.js";
import { close, connect, textOf, tool } from "../mcp-helpers.js";
import { greyPng } from "../pixel-png.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

let owner: { cookie: string; userId: string };
let client: Client;

const savedPlan = (env as { PLAN?: string }).PLAN;
const savedFlags = (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES;
const savedDocSwitch = DOC_SWITCH.creation;
DOC_SWITCH.creation = true;

function setImagesFlag(on: boolean) {
  (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES = on
    ? `docs.enabled,${DOCS_IMAGES_FLAG},${REACT_RUNTIME_FLAG}`
    : `docs.enabled,${DOCS_IMAGES_FLAG}=false,${REACT_RUNTIME_FLAG}`;
  resetFlagsMemoryCache();
}

const PNG_BYTES = greyPng(2, 2);
const PNG_B64 = btoa(String.fromCharCode(...PNG_BYTES));
// Minimal 1x1 GIF89a header bytes (valid magic bytes for detectMime).
const GIF_BYTES = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
  0x3b,
]);
const GIF_B64 = btoa(String.fromCharCode(...GIF_BYTES));
// Minimal JPEG magic bytes.
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const JPEG_B64 = btoa(String.fromCharCode(...JPEG_BYTES));
// Minimal WebP magic bytes (RIFF....WEBP).
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x0c, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const WEBP_B64 = btoa(String.fromCharCode(...WEBP_BYTES));

beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  setImagesFlag(true);
  owner = await login(`doc-6161-${tag}@x.com`);
  client = await connect(
    (await createPat(env, owner.userId, "doc-6161")).token,
  );
});

afterAll(async () => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES = savedFlags;
  resetFlagsMemoryCache();
  DOC_SWITCH.creation = savedDocSwitch;
  await close(client);
});

const post = (path: string, body: unknown) =>
  api(app, path, owner.cookie, { method: "POST", body });
const get = (path: string) => api(app, path, owner.cookie);

async function listDocImageKeys(artifactId: string): Promise<string[]> {
  const listed = await env.FILES.list({ prefix: `doc-images/${artifactId}/` });
  return listed.objects.map((o) => o.key);
}

describe("YAML frontmatter on Doc import (#6161, strip_preserve_meta)", () => {
  it("hides frontmatter from Doc body, maps fallback title & description, and restores frontmatter losslessly on export and save", async () => {
    const md = [
      "---",
      "title: Roadmap Spec",
      "description: Phase 1 goals and milestones",
      "tags:",
      "  - docs",
      "  - phase1",
      "---",
      "",
      "# Roadmap",
      "",
      "Initial body paragraph.",
      "",
    ].join("\n");

    // Caller omits title and description -> mapped from frontmatter.
    const res = await post(R.artifacts, {
      format: "doc",
      content: md,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const { id } = (await res.json()) as { id: string; version: number };

    const summary = (await (await get(R.artifact(id))).json()) as {
      title: string;
      description: string | null;
      format: string;
    };
    expect(summary).toMatchObject({
      format: "doc",
      title: "Roadmap Spec",
      description: "Phase 1 goals and milestones",
    });

    // Live Doc JSON hides frontmatter from visible content (no hr, no key:value paragraphs)
    // and stores raw frontmatter in root attrs.
    const jsonTool = await tool(client, "get_artifact", {
      id,
      path: "doc.json",
    });
    expect(jsonTool.isError, textOf(jsonTool)).toBeFalsy();
    const docJson = JSON.parse(
      (jsonTool.structuredContent as { content: string }).content,
    ) as {
      type: string;
      attrs?: { frontmatter?: string | null };
      content?: Array<{ type: string }>;
    };
    expect(docJson.attrs?.frontmatter).toBe(
      [
        "---",
        "title: Roadmap Spec",
        "description: Phase 1 goals and milestones",
        "tags:",
        "  - docs",
        "  - phase1",
        "---",
      ].join("\n"),
    );
    expect(docJson.content?.map((n) => n.type)).toEqual([
      "heading",
      "paragraph",
    ]);

    // Edit the Doc body via edit_doc -> frontmatter must survive untouched!
    const edited = await tool(client, "edit_doc", {
      id,
      ops: [
        {
          op: "replace",
          quote: "Initial body paragraph.",
          with: "Updated body paragraph.",
        },
      ],
    });
    expect(edited.isError, textOf(edited)).toBeFalsy();

    // Live room Markdown export restores original frontmatter losslessly.
    const mdTool = await tool(client, "get_artifact", { id });
    expect(mdTool.isError, textOf(mdTool)).toBeFalsy();
    expect((mdTool.structuredContent as { content: string }).content).toBe(
      md.replace("Initial body paragraph.", "Updated body paragraph."),
    );

    // Save a named version -> v2 doc.md has frontmatter, v2 index.html hides it!
    const saveRes = await post(R.docSaveVersion(id), {
      name: "After edit",
    });
    expect(saveRes.status, await saveRes.clone().text()).toBe(201);
    const { version: v2 } = (await saveRes.json()) as { version: number };
    const savedMd = await (await get(R.versionFile(id, v2, "doc.md"))).text();
    expect(savedMd).toBe(
      md.replace("Initial body paragraph.", "Updated body paragraph."),
    );
    const savedHtml = await (
      await get(R.versionFile(id, v2, "index.html"))
    ).text();
    expect(savedHtml).not.toContain("<hr>");
    expect(savedHtml).not.toContain("tags:");
    expect(savedHtml).toContain("Updated body paragraph.");
  });

  it("prefers explicit caller title/description over frontmatter and rejects missing title when frontmatter has none", async () => {
    const md = "---\ntitle: From FM\ndescription: FM desc\n...\n\nHello.\n";
    const r = await tool(client, "publish_artifact", {
      format: "doc",
      title: "Explicit Title",
      description: "Explicit Desc",
      content: md,
    });
    expect(r.isError, textOf(r)).toBeFalsy();
    const { id } = r.structuredContent as { id: string };
    const summary = (await (await get(R.artifact(id))).json()) as {
      title: string;
      description: string | null;
    };
    expect(summary.title).toBe("Explicit Title");
    expect(summary.description).toBe("Explicit Desc");

    // No caller title and no frontmatter title -> 400 bad_request.
    const missing = await post(R.artifacts, {
      format: "doc",
      content: "---\nauthor: Leo\n---\n\nBody.\n",
    });
    expect(missing.status).toBe(400);
    expect((await errOf(missing)).details).toMatchObject({
      path: "title",
      reason: "missing",
    });
  });

  it("supports YAML keys with spaces and Unicode (hidden body, title fallback, lossless export)", async () => {
    for (const md of [
      "---\ntitle: Plan\nlast edited: yesterday\n---\n\nBody\n",
      "---\ntitle: Plan\n作者: 太郎\n---\n\nBody\n",
    ]) {
      const res = await post(R.artifacts, { format: "doc", content: md });
      expect(res.status, await res.clone().text()).toBe(201);
      const { id } = (await res.json()) as { id: string };
      const summary = (await (await get(R.artifact(id))).json()) as {
        title: string;
      };
      expect(summary.title).toBe("Plan");

      const jsonTool = await tool(client, "get_artifact", {
        id,
        path: "doc.json",
      });
      expect(jsonTool.isError, textOf(jsonTool)).toBeFalsy();
      const docJson = JSON.parse(
        (jsonTool.structuredContent as { content: string }).content,
      ) as {
        attrs?: { frontmatter?: string | null };
        content?: Array<{ type: string }>;
      };
      expect(docJson.attrs?.frontmatter).toContain("title: Plan");
      expect(docJson.content?.map((n) => n.type)).toEqual(["paragraph"]);

      const mdTool = await tool(client, "get_artifact", { id });
      expect(mdTool.isError, textOf(mdTool)).toBeFalsy();
      expect((mdTool.structuredContent as { content: string }).content).toBe(
        md,
      );
    }
  });

  it("enforces exclusive 64 KiB UTF-8 byte boundary (just below accepted, at 65,536 bytes and multi-byte UTF-8 rejected)", async () => {
    // 65,535 UTF-8 bytes including fences -> accepted cleanly and preserved hidden from body.
    const justBelow = `---\nnotes: ${"a".repeat(65_520)}\n---\n\n# Body\n`;
    const rOk = await post(R.artifacts, {
      title: "Just Below FM Cap",
      format: "doc",
      content: justBelow,
    });
    expect(rOk.status, await rOk.clone().text()).toBe(201);
    const { id } = (await rOk.json()) as { id: string };
    expect(await (await get(R.versionFile(id, 1, "doc.md"))).text()).toBe(
      justBelow,
    );
    // Seed live DocRoom via edit_doc, then save v2 to verify full 65,535-byte
    // frontmatter survives Yjs seeding, live editing, and snapshot export hidden from HTML.
    const editOk = await tool(client, "edit_doc", {
      id,
      ops: [{ op: "replace", quote: "Body", with: "Body updated" }],
    });
    expect(editOk.isError, textOf(editOk)).toBeFalsy();
    const saveOk = await post(R.docSaveVersion(id), { name: "near-limit" });
    expect(saveOk.status, await saveOk.clone().text()).toBe(201);
    const { version: v2 } = (await saveOk.json()) as { version: number };
    expect(await (await get(R.versionFile(id, v2, "doc.md"))).text()).toBe(
      justBelow.replace("# Body", "# Body updated"),
    );
    const v2Html = await (
      await get(R.versionFile(id, v2, "index.html"))
    ).text();
    expect(v2Html).toContain("<h1>Body updated</h1>");
    expect(v2Html).not.toContain("notes:");

    // Exactly 65,536 UTF-8 bytes ASCII inclusive of fences -> 400 frontmatter_too_large.
    const atBoundary = `---\nnotes: ${"a".repeat(65_521)}\n---\n\n# Body\n`;
    const rAt = await post(R.artifacts, {
      title: "At FM Cap",
      format: "doc",
      content: atBoundary,
    });
    expect(rAt.status).toBe(400);
    expect((await errOf(rAt)).details).toMatchObject({
      path: "content",
      reason: "frontmatter_too_large",
    });

    // Multi-byte UTF-8: 34,000 'é' = 68,015 UTF-8 bytes (34,015 UTF-16 length) -> 400 frontmatter_too_large.
    const multiByte = `---\nnotes: ${"é".repeat(34_000)}\n---\n\n# Body\n`;
    const rMb = await post(R.artifacts, {
      title: "Multi-byte FM Cap",
      format: "doc",
      content: multiByte,
    });
    expect(rMb.status).toBe(400);
    expect((await errOf(rMb)).details).toMatchObject({
      path: "content",
      reason: "frontmatter_too_large",
    });
  });
});

describe("Markdown image preservation and R2 ingestion on Doc import (#6161)", () => {
  it("preserves safe external https:// images and rejects unsafe schemes without R2 writes", async () => {
    const md = [
      "![Logo](https://cdn.example.com/logo.png)",
      "*Company logo*",
      "",
      "![JS](javascript:alert(1))",
      "",
      "![SVG](data:image/svg+xml;base64,PHN2Zy8+)",
      "",
      "![HTML](data:text/html,<script>alert(1)</script>)",
      "",
      "![HTTP](http://insecure.example/a.png)",
      "",
      "![File](file:///etc/passwd)",
      "",
    ].join("\n");

    const res = await post(R.artifacts, {
      title: "External and Unsafe",
      format: "doc",
      content: md,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const { id } = (await res.json()) as { id: string };

    // Zero R2 doc-images written for external https:// or unsafe schemes.
    expect(await listDocImageKeys(id)).toEqual([]);

    const jsonTool = await tool(client, "get_artifact", {
      id,
      path: "doc.json",
    });
    expect(jsonTool.isError, textOf(jsonTool)).toBeFalsy();
    const docJson = JSON.parse(
      (jsonTool.structuredContent as { content: string }).content,
    ) as {
      content?: Array<{ type: string; attrs?: Record<string, unknown> }>;
    };
    const imgNodes = (docJson.content ?? []).filter(
      (n) => n.type === "docImage",
    );
    expect(imgNodes).toHaveLength(1);
    expect(imgNodes[0]?.attrs).toMatchObject({
      imageId: null,
      src: "https://cdn.example.com/logo.png",
      alt: "Logo",
      caption: "Company logo",
    });

    // Save snapshot -> index.html renders only the safe https:// image with no-referrer.
    const saveRes = await post(R.docSaveVersion(id), {
      name: "snap",
    });
    expect(saveRes.status).toBe(201);
    const { version: v2 } = (await saveRes.json()) as { version: number };
    const html = await (await get(R.versionFile(id, v2, "index.html"))).text();
    expect(html).toContain(
      '<img src="https://cdn.example.com/logo.png" alt="Logo" referrerpolicy="no-referrer">',
    );
    expect(html).not.toContain('src="javascript:');
    expect(html).not.toContain('src="data:image/svg');
    expect(html).not.toContain('src="data:text/html');
    expect(html).not.toContain('src="http://insecure.example');
    expect(html).not.toContain('src="file://');
  });

  it("ingests raster data:image/(png|jpeg|gif|webp);base64,... URIs into R2 and deduplicates repeats", async () => {
    const pngUri = `data:image/png;base64,${PNG_B64}`;
    const gifUri = `data:image/gif;base64,${GIF_B64}`;
    const jpgUri = `data:image/jpeg;base64,${JPEG_B64}`;
    const webpUri = `data:image/webp;base64,${WEBP_B64}`;

    const md = [
      "---",
      "title: Data URIs Doc",
      "---",
      "",
      `![First PNG](${pngUri})`,
      "",
      `![Repeat PNG](${pngUri})`,
      "",
      `![GIF](${gifUri})`,
      "",
      `![JPEG](${jpgUri})`,
      "",
      `![WebP](${webpUri})`,
      "",
    ].join("\n");

    const res = await post(R.artifacts, { format: "doc", content: md });
    expect(res.status, await res.clone().text()).toBe(201);
    const { id } = (await res.json()) as { id: string };

    // 4 distinct raster images uploaded to R2 (repeated PNG deduplicated).
    const keys = await listDocImageKeys(id);
    expect(keys).toHaveLength(4);

    const storedMd = await (await get(R.versionFile(id, 1, "doc.md"))).text();
    expect(storedMd).toContain("---\ntitle: Data URIs Doc\n---");
    expect(storedMd).not.toContain("data:image/");
    const matches = [...storedMd.matchAll(/oa-doc-image:\/\/([\w-]+)/g)].map(
      (m) => m[1],
    );
    expect(matches).toHaveLength(5);
    expect(matches[0]).toBe(matches[1]); // deduplicated PNG

    // Every ingested image is served by the doc image endpoint with verified MIME.
    const pngResp = await get(
      `/api/v1/artifacts/${id}/doc/images/${matches[0]}`,
    );
    expect(pngResp.status).toBe(200);
    expect(pngResp.headers.get("content-type")).toBe("image/png");
    const gifResp = await get(
      `/api/v1/artifacts/${id}/doc/images/${matches[2]}`,
    );
    expect(gifResp.status).toBe(200);
    expect(gifResp.headers.get("content-type")).toBe("image/gif");
  });

  it("ingests relative bundle images via files/fileEntries and uploadId while skipping code blocks", async () => {
    const md = [
      "---",
      "title: Obsidian Export",
      "description: Imported notes with images",
      "---",
      "",
      "```md",
      "![Example in code](./images/chart.png)",
      "```",
      "",
      "![Chart](./images/chart.png)",
      "",
      "![Spaced](<./images/my chart.gif>)",
      "",
      "![External](https://cdn.example.com/ext.png)",
      "",
    ].join("\n");

    const res = await tool(client, "publish_artifact", {
      format: "doc",
      entry: "notes/guide.md",
      fileEntries: [
        { path: "notes/guide.md", content: md },
        { path: "notes/images/chart.png", base64: PNG_B64 },
        { path: "notes/images/my chart.gif", base64: GIF_B64 },
      ],
    });
    expect(res.isError, textOf(res)).toBeFalsy();
    const { id } = res.structuredContent as { id: string };

    // Stored version has clean single-file doc.md manifest; images live in R2 doc-images/.
    const versions = (await (await get(R.versions(id))).json()) as Array<{
      files: Array<{ path: string }>;
    }>;
    expect(versions[0]?.files.map((f) => f.path)).toEqual(["doc.md"]);
    expect(await listDocImageKeys(id)).toHaveLength(2);

    const docMd = await (await get(R.versionFile(id, 1, "doc.md"))).text();
    // Fenced code block was NOT rewritten!
    expect(docMd).toContain(
      "```md\n![Example in code](./images/chart.png)\n```",
    );
    // External https:// image stayed untouched.
    expect(docMd).toContain("![External](https://cdn.example.com/ext.png)");
    // Both relative bundle images became oa-doc-image://<id>.
    const ids = [...docMd.matchAll(/oa-doc-image:\/\/([\w-]+)/g)].map(
      (m) => m[1],
    );
    expect(ids).toHaveLength(2);

    const imgRes = await get(`/api/v1/artifacts/${id}/doc/images/${ids[0]}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/png");
  });

  it("supports single .md uploadId import with frontmatter and raster data URI", async () => {
    const md = `---\ntitle: Uploaded MD Doc\n---\n\n![Inline](data:image/png;base64,${PNG_B64})\n`;
    const mdBytes = new TextEncoder().encode(md);
    const up = await post(R.uploads, {
      path: "guide.md",
      size: mdBytes.byteLength,
      contentType: "text/markdown",
    });
    expect(up.status).toBe(201);
    const { artifactId, uploadId, url } = (await up.json()) as {
      artifactId: string;
      uploadId: string;
      url: string;
    };
    const put = await app.fetch(
      new Request(url, {
        method: "PUT",
        headers: {
          "Content-Type": "text/markdown",
          "Content-Length": String(mdBytes.byteLength),
        },
        body: md,
      }),
      env,
    );
    expect(put.status).toBe(204);

    // Publish with uploadId and omitted title (comes from frontmatter).
    const pub = await post(R.artifacts, {
      format: "doc",
      uploadId,
    });
    expect(pub.status, await pub.clone().text()).toBe(201);
    const created = (await pub.json()) as { id: string; title?: string };
    expect(created.id).toBe(artifactId);
    expect(created.title).toBe("Uploaded MD Doc");
    expect(await listDocImageKeys(artifactId)).toHaveLength(1);
  });

  it("enforces SVG blocking, MIME magic-byte checks, and leaves zero orphaned R2 objects on failed writes", async () => {
    // 1. Disguised SVG inside data:image/png;base64,... -> rejected with 400 svg_blocked & 0 orphans.
    const svgB64 = btoa("<svg xmlns='http://www.w3.org/2000/svg'/>");
    const rSvgData = await post(R.artifacts, {
      title: "Spoofed SVG",
      format: "doc",
      content: `![Good](data:image/png;base64,${PNG_B64})\n\n![Evil](data:image/png;base64,${svgB64})\n`,
    });
    expect(rSvgData.status).toBe(400);
    expect((await errOf(rSvgData)).details).toMatchObject({
      reason: "svg_blocked",
    });

    // 2. Bundle with .svg file -> rejected with 400 svg_blocked.
    const rSvgBundle = await post(R.artifacts, {
      title: "SVG Bundle",
      format: "doc",
      entry: "doc.md",
      files: {
        "doc.md": "![Bad](./evil.svg)\n",
        "evil.svg": "<svg/>",
      },
    });
    expect(rSvgBundle.status).toBe(400);
    expect((await errOf(rSvgBundle)).details).toMatchObject({
      reason: "svg_blocked",
    });

    // 3. Bundle where 1st image is valid PNG and 2nd image has non-image bytes -> atomic R2 cleanup!
    const up = await post(R.uploads, {
      path: "good.png",
      size: PNG_BYTES.byteLength,
      contentType: "image/png",
    });
    expect(up.status).toBe(201);
    const {
      artifactId: reservedId,
      uploadId,
      url,
    } = (await up.json()) as {
      artifactId: string;
      uploadId: string;
      url: string;
    };
    const put = await app.fetch(
      new Request(url, {
        method: "PUT",
        headers: {
          "Content-Type": "image/png",
          "Content-Length": String(PNG_BYTES.byteLength),
        },
        body: new Uint8Array(PNG_BYTES),
      }),
      env,
    );
    expect(put.status).toBe(204);

    const failBundle = await post(R.artifacts, {
      id: reservedId,
      title: "Partial Fail",
      format: "doc",
      entry: "doc.md",
      files: {
        "doc.md": "![Good](./good.png)\n\n![Bad](./fake.png)\n",
        "good.png": { uploadId },
        "fake.png": { base64: btoa("this is definitely not a png") },
      },
    });
    expect(failBundle.status).toBe(400);
    expect((await errOf(failBundle)).details).toMatchObject({
      reason: "unsupported_format",
    });
    // Zero orphaned R2 objects left under doc-images/<reservedId>/!
    expect(await listDocImageKeys(reservedId)).toEqual([]);
  });

  it("fails closed when docs.images flag is off (no R2 writes, refuses image bundles)", async () => {
    setImagesFlag(false);
    try {
      const rBundle = await post(R.artifacts, {
        title: "Flag Off Bundle",
        format: "doc",
        entry: "doc.md",
        files: {
          "doc.md": "![Chart](./chart.png)\n",
          "chart.png": { base64: PNG_B64 },
        },
      });
      expect(rBundle.status).toBe(400);
      expect((await errOf(rBundle)).details).toMatchObject({
        reason: "images_disabled",
      });

      // Content with data URI when flag is off writes zero R2 objects.
      const rData = await post(R.artifacts, {
        title: "Flag Off Data",
        format: "doc",
        content: `![Px](data:image/png;base64,${PNG_B64})\n`,
      });
      expect(rData.status).toBe(201);
      const { id } = (await rData.json()) as { id: string };
      expect(await listDocImageKeys(id)).toEqual([]);
    } finally {
      setImagesFlag(true);
    }
  });

  it("standalone migration helper ingestMarkdownImagesForDoc ingests images and rolls back on failure", async () => {
    const okId = newId();
    const res = await ingestMarkdownImagesForDoc(
      env,
      okId,
      `![Bundle](./pic.png)\n\n![Data](data:image/webp;base64,${WEBP_B64})\n\n![Ext](https://cdn.example.com/a.png)\n`,
      {
        entryPath: "doc.md",
        bundleFiles: new Map([["pic.png", PNG_BYTES]]),
      },
    );
    expect(res.imageIds).toHaveLength(2);
    expect(res.writtenKeys).toHaveLength(2);
    expect(res.markdown).toContain(`oa-doc-image://${res.imageIds[0]}`);
    expect(res.markdown).toContain(`oa-doc-image://${res.imageIds[1]}`);
    expect(res.markdown).toContain("https://cdn.example.com/a.png");
    expect(await listDocImageKeys(okId)).toHaveLength(2);

    // Rollback on 2nd image failure leaves 0 keys in R2.
    const failId = newId();
    await expect(
      ingestMarkdownImagesForDoc(
        env,
        failId,
        `![Good](./good.png)\n\n![Bad](./bad.png)\n`,
        {
          entryPath: "doc.md",
          bundleFiles: new Map([
            ["good.png", PNG_BYTES],
            ["bad.png", new TextEncoder().encode("<svg></svg>")],
          ]),
        },
      ),
    ).rejects.toThrow(/SVG files are blocked/);
    expect(await listDocImageKeys(failId)).toEqual([]);

    // Enforces 10 MB Doc image size cap and leaves 0 orphaned R2 keys.
    const oversizeId = newId();
    const oversized = new Uint8Array(10 * 1024 * 1024 + 1);
    oversized.set([0x89, 0x50, 0x4e, 0x47], 0);
    await expect(
      ingestMarkdownImagesForDoc(
        env,
        oversizeId,
        "![Good](./good.png)\n\n![Huge](./huge.png)\n",
        {
          entryPath: "doc.md",
          bundleFiles: new Map([
            ["good.png", PNG_BYTES],
            ["huge.png", oversized],
          ]),
        },
      ),
    ).rejects.toThrow(/under 10 MB/);
    expect(await listDocImageKeys(oversizeId)).toEqual([]);
  });

  it("runs real #4263 Notion/Obsidian chunked upload + importKey Doc import with inline and list images end-to-end", async () => {
    const md = [
      "---",
      "title: Obsidian Vault Note",
      'description: "Imported via #4263 chunked upload and importKey"',
      "tags:",
      "  - obsidian",
      "  - migration",
      "---",
      "",
      "See ![Chart](./assets/chart.png) inline in prose.",
      "",
      `- ![Badge](data:image/png;base64,${PNG_B64})`,
      "",
      "![External](https://cdn.example.com/ext.png)",
      "",
      "```md",
      "![CodeExample](./assets/chart.png)",
      "```",
      "",
    ].join("\n");
    const mdBytes = new TextEncoder().encode(md);

    // 1. Reserve + chunk-upload vault/spec.md via MCP create_upload + append_upload_chunk (#4263).
    const upMd = await tool(client, "create_upload", {
      path: "vault/spec.md",
      size: mdBytes.byteLength,
      contentType: "text/markdown",
    });
    expect(upMd.isError, textOf(upMd)).toBeFalsy();
    const { artifactId, uploadId: mdUploadId } = upMd.structuredContent as {
      artifactId: string;
      uploadId: string;
    };
    const chunkMd = await tool(client, "append_upload_chunk", {
      uploadId: mdUploadId,
      index: 0,
      data: btoa(String.fromCharCode(...mdBytes)),
      encoding: "base64",
      final: true,
    });
    expect(chunkMd.isError, textOf(chunkMd)).toBeFalsy();

    // 2. Upload sibling bundle image vault/assets/chart.png under the same reserved artifactId.
    const upImg = await tool(client, "create_upload", {
      artifactId,
      path: "vault/assets/chart.png",
      size: PNG_BYTES.byteLength,
      contentType: "image/png",
    });
    expect(upImg.isError, textOf(upImg)).toBeFalsy();
    const { uploadId: imgUploadId } = upImg.structuredContent as {
      uploadId: string;
    };
    const chunkImg = await tool(client, "append_upload_chunk", {
      uploadId: imgUploadId,
      index: 0,
      data: PNG_B64,
      encoding: "base64",
      final: true,
    });
    expect(chunkImg.isError, textOf(chunkImg)).toBeFalsy();

    // 3. Publish as a collaborative Doc with #4263 importKey and omitted title/description.
    const importKey = `local:obsidian-${tag}/vault/spec.md`;
    const pub = await tool(client, "publish_artifact", {
      id: artifactId,
      format: "doc",
      importKey,
      entry: "vault/spec.md",
      fileEntries: [
        { path: "vault/spec.md", uploadId: mdUploadId },
        { path: "vault/assets/chart.png", uploadId: imgUploadId },
      ],
    });
    expect(pub.isError, textOf(pub)).toBeFalsy();
    const { id } = pub.structuredContent as { id: string };
    expect(id).toBe(artifactId);

    // 4. Verify artifact metadata (title/description from frontmatter + importKey bound).
    const summary = (await (await get(R.artifact(id))).json()) as {
      title: string;
      description: string | null;
      format: string;
      importKey?: string | null;
    };
    expect(summary).toMatchObject({
      format: "doc",
      title: "Obsidian Vault Note",
      description: "Imported via #4263 chunked upload and importKey",
      importKey,
    });

    // 5. Verify both bundle image and raster data URI were ingested into R2.
    expect(await listDocImageKeys(id)).toHaveLength(2);

    // 6. Verify live doc.json has 3 real docImage nodes (inline, list item, external) and hidden frontmatter.
    const jsonTool = await tool(client, "get_artifact", {
      id,
      path: "doc.json",
    });
    expect(jsonTool.isError, textOf(jsonTool)).toBeFalsy();
    const docJson = JSON.parse(
      (jsonTool.structuredContent as { content: string }).content,
    ) as {
      attrs?: { frontmatter?: string | null };
      content?: Array<Record<string, unknown>>;
    };
    expect(docJson.attrs?.frontmatter).toContain("title: Obsidian Vault Note");

    const collectImages = (
      nodes: Array<Record<string, unknown>>,
    ): Array<Record<string, unknown>> => {
      const found: Array<Record<string, unknown>> = [];
      for (const n of nodes) {
        if (n.type === "docImage") {
          found.push((n.attrs as Record<string, unknown>) ?? {});
        }
        if (Array.isArray(n.content)) {
          found.push(
            ...collectImages(n.content as Array<Record<string, unknown>>),
          );
        }
      }
      return found;
    };
    const allImages = collectImages(docJson.content ?? []);
    expect(allImages).toHaveLength(3);
    expect(allImages[0]).toMatchObject({ alt: "Chart", src: null });
    expect(typeof allImages[0]?.imageId).toBe("string");
    expect(allImages[1]).toMatchObject({ alt: "Badge", src: null });
    expect(typeof allImages[1]?.imageId).toBe("string");
    expect(allImages[2]).toMatchObject({
      alt: "External",
      imageId: null,
      src: "https://cdn.example.com/ext.png",
    });

    // 7. Verify exported doc.md restores frontmatter, keeps code block untouched, and has zero escaped image brackets.
    const mdTool = await tool(client, "get_artifact", { id });
    expect(mdTool.isError, textOf(mdTool)).toBeFalsy();
    const exportedMd = (mdTool.structuredContent as { content: string })
      .content;
    expect(exportedMd).toContain("title: Obsidian Vault Note");
    expect(exportedMd).toContain("![Chart](oa-doc-image://");
    expect(exportedMd).toContain("![Badge](oa-doc-image://");
    expect(exportedMd).toContain(
      "![External](https://cdn.example.com/ext.png)",
    );
    expect(exportedMd).toContain(
      "```md\n![CodeExample](./assets/chart.png)\n```",
    );
    expect(exportedMd).not.toContain("\\[Chart\\]");
    expect(exportedMd).not.toContain("\\[Badge\\]");

    // 8. Verify served R2 image bytes are accessible with verified MIME.
    const servedChart = await get(
      `/api/v1/artifacts/${id}/doc/images/${String(allImages[0]?.imageId)}`,
    );
    expect(servedChart.status).toBe(200);
    expect(servedChart.headers.get("content-type")).toBe("image/png");
  });
});
