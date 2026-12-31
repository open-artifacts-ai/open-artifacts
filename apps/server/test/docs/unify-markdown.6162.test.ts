// #6162: Retire Markdown format in UI, transparently alias format: "markdown"
// and .md uploads to Collaborative Docs, route publish_artifact revisions on
// Docs through DocRoom, serve oversized (>1.5 MB) or non-image multi-file
// legacy Markdown in read-only backup mode, and auto-migrate eligible existing
// Markdown artifacts with lazy DocRoom.seedOnce behind `docs.unify_markdown`.
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import {
  DOC_UNIFY_MAX_MD_BYTES,
  DOCS_IMAGES_FLAG,
  DOCS_UNIFY_MARKDOWN_FLAG,
  newId,
  R,
  REACT_RUNTIME_FLAG,
} from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { resetFlagsMemoryCache } from "../../src/flags/index.js";
import { INSTRUCTIONS, RUNTIME_DOC } from "../../src/mcp/instructions.js";
import { SKILL_PART_HASHES } from "../../src/mcp/skill.generated.js";
import {
  formatFeaturesOf,
  renderSkill,
  renderSkillPart,
  skillEtag,
  skillPartEtag,
} from "../../src/mcp/skill.js";
import { toolConfig } from "../../src/mcp/tool-defs.js";
import { migrateEligibleMarkdownBatch } from "../../src/page-reads/index.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { saveMemory } from "../../src/services/memory.js";
import { getUser } from "../../src/services/users.js";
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

function setFlags(unify: boolean, images = true) {
  (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES = [
    "docs.enabled=true",
    `${DOCS_IMAGES_FLAG}=${images}`,
    `${DOCS_UNIFY_MARKDOWN_FLAG}=${unify}`,
    `${REACT_RUNTIME_FLAG}=true`,
  ].join(",");
  resetFlagsMemoryCache();
}

const PNG_BYTES = greyPng(2, 2);
const PNG_B64 = btoa(String.fromCharCode(...PNG_BYTES));

const post = (path: string, body: unknown) =>
  api(app, path, owner.cookie, { method: "POST", body });
const get = (path: string) => api(app, path, owner.cookie);

/** Minimal STORE ZIP reader to verify exact uncompressed bytes in archives. */
function parseStoreZip(buf: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const dec = new TextDecoder();
  const entries = new Map<string, Uint8Array>();
  let pos = 0;
  while (
    pos + 30 <= buf.byteLength &&
    view.getUint32(pos, true) === 0x04034b50
  ) {
    const compSize = view.getUint32(pos + 18, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    const nameStart = pos + 30;
    const name = dec.decode(buf.subarray(nameStart, nameStart + nameLen));
    const dataStart = nameStart + nameLen + extraLen;
    entries.set(name, buf.slice(dataStart, dataStart + compSize));
    pos = dataStart + compSize;
  }
  return entries;
}

async function uploadAndPublish(
  files: Array<{ path: string; bytes: Uint8Array; contentType: string }>,
  opts: { title: string; entry?: string; format?: "markdown" | "doc" },
) {
  let artifactId: string | undefined;
  const fileMap: Record<string, { uploadId: string }> = {};
  for (const f of files) {
    const upRes = await post(R.uploads, {
      ...(artifactId ? { artifactId } : {}),
      path: f.path,
      size: f.bytes.byteLength,
      contentType: f.contentType,
    });
    expect(upRes.status, await upRes.clone().text()).toBe(201);
    const up = (await upRes.json()) as {
      uploadId: string;
      artifactId: string;
      url: string;
    };
    artifactId ??= up.artifactId;
    const putUrl = new URL(up.url);
    const putRes = await app.fetch(
      new Request(putUrl.toString(), {
        method: "PUT",
        headers: {
          "Content-Type": f.contentType,
          "Content-Length": String(f.bytes.byteLength),
        },
        body: new Uint8Array(f.bytes),
      }),
      env,
    );
    expect(putRes.status).toBe(204);
    fileMap[f.path] = { uploadId: up.uploadId };
  }
  const pubRes = await post(R.artifacts, {
    id: artifactId,
    title: opts.title,
    ...(opts.format ? { format: opts.format } : {}),
    entry: opts.entry ?? files[0]?.path ?? "index.md",
    files: fileMap,
  });
  return pubRes;
}

beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  setFlags(false, true);
  owner = await login(`unify-6162-${tag}@x.com`);
  client = await connect(
    (await createPat(env, owner.userId, "unify-6162")).token,
  );
});

afterAll(async () => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES = savedFlags;
  resetFlagsMemoryCache();
  DOC_SWITCH.creation = savedDocSwitch;
  await close(client);
});

describe("flag-OFF parity (docs.unify_markdown = false)", () => {
  it("preserves legacy Markdown creation, use_edit_doc refusal on Docs, 404 on archive route, and separate filters", async () => {
    setFlags(false, true);

    // 1. format: "markdown" creates a legacy markdown artifact (doc = 0).
    const mdRes = await post(R.artifacts, {
      title: `Legacy Off ${tag}`,
      format: "markdown",
      content: "# Off\n\nPlain markdown.",
    });
    expect(mdRes.status).toBe(201);
    const { id: mdId } = (await mdRes.json()) as { id: string };
    const mdSummary = (await (await get(R.artifact(mdId))).json()) as {
      format: string;
      markdownReadOnly?: string;
    };
    expect(mdSummary.format).toBe("markdown");
    expect(mdSummary.markdownReadOnly).toBeUndefined();

    // 2. Archive route fails closed with 404 when flag is OFF.
    const archRes = await get(R.versionArchive(mdId, 1));
    expect(archRes.status).toBe(404);

    // 3. format=doc filter does NOT include legacy markdown when flag is OFF.
    const docList = (await (await get(`${R.artifacts}?format=doc`)).json()) as {
      items: Array<{ id: string }>;
    };
    expect(docList.items.some((a) => a.id === mdId)).toBe(false);

    // 4. publish_artifact({ id, edits }) on an existing Doc still refuses with use_edit_doc.
    const docRes = await post(R.artifacts, {
      title: `Doc Off ${tag}`,
      format: "doc",
      content: "# Doc\n\nHello world.",
    });
    expect(docRes.status).toBe(201);
    const { id: docId } = (await docRes.json()) as { id: string };
    const editRes = await post(R.versions(docId), {
      expectedVersion: 1,
      edits: [{ old: "Hello world.", new: "Hi world." }],
    });
    expect(editRes.status).toBe(400);
    expect((await errOf(editRes)).code).toBe("use_edit_doc");
  });
});

describe("Phase 2 — transparent alias, Doc revisions, read-only backup fallback, and Skill/MCP docs (flag ON)", () => {
  it("aliases format: markdown and .md uploads to Collaborative Docs while preserving YAML frontmatter and images", async () => {
    setFlags(true, true);

    const mdWithMeta = [
      "---",
      "title: Aliased Spec",
      "description: Frontmatter preserved on alias",
      "author: Leo",
      "---",
      "",
      "# Aliased Spec",
      "",
      `![Chart](data:image/png;base64,${PNG_B64})`,
      "",
      "Body text.",
      "",
    ].join("\n");

    // 1. MCP publish_artifact({ format: "markdown" }) transparently creates a Doc.
    const pub = await tool(client, "publish_artifact", {
      format: "markdown",
      content: mdWithMeta,
    });
    expect(pub.isError, textOf(pub)).toBeFalsy();
    const { id: aliasedId } = pub.structuredContent as { id: string };

    const summary = (await (await get(R.artifact(aliasedId))).json()) as {
      format: string;
      title: string;
      description: string | null;
      markdownReadOnly?: string;
    };
    expect(summary).toMatchObject({
      format: "doc",
      title: "Aliased Spec",
      description: "Frontmatter preserved on alias",
    });
    expect(summary.markdownReadOnly).toBeUndefined();

    // Verify image was ingested to R2 and frontmatter round-trips via DocRoom.
    const docGet = await tool(client, "get_artifact", { id: aliasedId });
    expect(docGet.isError, textOf(docGet)).toBeFalsy();
    const content = (docGet.structuredContent as { content: string }).content;
    expect(content).toContain("author: Leo");
    expect(content).toMatch(/oa-doc-image:\/\//);

    // 2. Browser-style .md file upload (no format field) silently routes to Doc.
    const upRes = await uploadAndPublish(
      [
        {
          path: "notes.md",
          bytes: new TextEncoder().encode("# Uploaded\n\nRouted to Doc.\n"),
          contentType: "text/markdown",
        },
      ],
      { title: `Uploaded MD ${tag}` },
    );
    expect(upRes.status, await upRes.clone().text()).toBe(201);
    const { id: upId } = (await upRes.json()) as { id: string };
    const upSummary = (await (await get(R.artifact(upId))).json()) as {
      format: string;
    };
    expect(upSummary.format).toBe("doc");
  });

  it("falls back safely to read-only backup mode for oversized (>1.5 MB) and non-image multi-file Markdown bundles with exact original bytes", async () => {
    setFlags(true, true);

    // 1. Oversized (> 1.5 MiB) Markdown upload stays read-only backup without truncation.
    const line = "Oversized markdown line 0123456789abcdef.\n";
    const repeat = Math.ceil((DOC_UNIFY_MAX_MD_BYTES + 4096) / line.length);
    const bigText = `# Big File ${tag}\n\n` + line.repeat(repeat);
    const bigBytes = new TextEncoder().encode(bigText);
    expect(bigBytes.byteLength).toBeGreaterThan(DOC_UNIFY_MAX_MD_BYTES);

    const bigRes = await uploadAndPublish(
      [
        {
          path: "big.md",
          bytes: bigBytes,
          contentType: "text/markdown",
        },
      ],
      { title: `Oversized Backup ${tag}`, format: "markdown" },
    );
    expect(bigRes.status, await bigRes.clone().text()).toBe(201);
    const { id: bigId } = (await bigRes.json()) as { id: string };

    const bigSummary = (await (await get(R.artifact(bigId))).json()) as {
      format: string;
      markdownReadOnly?: string;
    };
    expect(bigSummary.format).toBe("markdown");
    expect(bigSummary.markdownReadOnly).toBe("oversized");

    // Identical original bytes on download.
    const dlRes = await get(R.versionFile(bigId, 1, "big.md"));
    expect(dlRes.status).toBe(200);
    const dlBytes = new Uint8Array(await dlRes.arrayBuffer());
    expect(dlBytes.byteLength).toBe(bigBytes.byteLength);
    expect(dlBytes).toEqual(bigBytes);

    // Explicit read-only refusal on publish_artifact revisions.
    const revBig = await post(R.versions(bigId), {
      expectedVersion: 1,
      format: "markdown",
      content: "cropped preview",
    });
    expect(revBig.status).toBe(403);
    expect((await errOf(revBig)).details).toMatchObject({
      reason: "markdown_read_only",
    });

    // 2. Non-image multi-file bundle (.md + .csv) stays read-only backup with exact ZIP archive.
    const mdBytes = new TextEncoder().encode("# Report\n\nSee data.csv.\n");
    const csvBytes = new TextEncoder().encode("metric,value\nrevenue,4200\n");
    const bundleRes = await uploadAndPublish(
      [
        { path: "README.md", bytes: mdBytes, contentType: "text/markdown" },
        { path: "data.csv", bytes: csvBytes, contentType: "text/csv" },
      ],
      {
        title: `Companion Bundle ${tag}`,
        entry: "README.md",
        format: "markdown",
      },
    );
    expect(bundleRes.status, await bundleRes.clone().text()).toBe(201);
    const { id: bundleId } = (await bundleRes.json()) as { id: string };

    const bundleSummary = (await (await get(R.artifact(bundleId))).json()) as {
      format: string;
      markdownReadOnly?: string;
    };
    expect(bundleSummary.format).toBe("markdown");
    expect(bundleSummary.markdownReadOnly).toBe("companion_files");

    // Archive endpoint returns valid ZIP with identical original bytes.
    const zipRes = await get(R.versionArchive(bundleId, 1));
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
    const zipMap = parseStoreZip(new Uint8Array(await zipRes.arrayBuffer()));
    expect(zipMap.get("README.md")).toEqual(mdBytes);
    expect(zipMap.get("data.csv")).toEqual(csvBytes);

    // Explicit read-only refusal on publish & inline-edit.
    const revBundle = await post(R.versions(bundleId), {
      expectedVersion: 1,
      edits: [{ old: "See data.csv.", new: "Edited." }],
    });
    expect(revBundle.status).toBe(403);
    expect((await errOf(revBundle)).details).toMatchObject({
      reason: "markdown_read_only",
    });

    // Unified Docs filter includes both Docs AND read-only Markdown backups.
    const unifiedList = (await (
      await get(`${R.artifacts}?format=doc`)
    ).json()) as { items: Array<{ id: string }> };
    const listedIds = new Set(unifiedList.items.map((a) => a.id));
    expect(listedIds.has(bigId)).toBe(true);
    expect(listedIds.has(bundleId)).toBe(true);
  });

  it("routes publish_artifact({ id, edits | content }) on Docs through DocRoom, preserving concurrent human edits and surfacing conflicts", async () => {
    setFlags(true, true);

    const created = await tool(client, "publish_artifact", {
      title: `Revise Doc ${tag}`,
      format: "markdown",
      content: "# Plan\n\nSection A original.\n\nSection B original.\n",
    });
    expect(created.isError, textOf(created)).toBeFalsy();
    const { id } = created.structuredContent as { id: string };

    // Simulate concurrent unsaved human edit in DocRoom on Section B.
    if (!env.DOC_ROOM) throw new Error("DOC_ROOM binding missing");
    const room = env.DOC_ROOM.get(env.DOC_ROOM.idFromName(id));
    const humanEdit = await room.applyOps({
      ops: [
        {
          op: "replace",
          quote: "Section B original.",
          with: "Section B human unsaved edit.",
        },
      ],
      by: { kind: "person", key: owner.userId, userId: owner.userId },
    });
    expect(humanEdit.ok).toBe(true);

    // 1. Surgical edits via publish_artifact preserve human's unsaved work on Section B!
    const editPub = await tool(client, "publish_artifact", {
      id,
      expectedVersion: 1,
      edits: [{ old: "Section A original.", new: "Section A updated." }],
      message: "Agent surgical edit",
    });
    expect(editPub.isError, textOf(editPub)).toBeFalsy();
    const liveAfterEdit = await room.markdown();
    expect(liveAfterEdit).toContain("Section A updated.");
    expect(liveAfterEdit).toContain("Section B human unsaved edit.");

    // 2. Stale expectedVersion returns readable version_conflict.
    const staleRes = await post(R.versions(id), {
      expectedVersion: 1,
      edits: [{ old: "Section A updated.", new: "Stale." }],
    });
    expect(staleRes.status).toBe(409);
    expect((await errOf(staleRes)).code).toBe("version_conflict");

    // 3. Unmatched edit returns readable edit_failed without mutating Doc.
    const curVer = (editPub.structuredContent as { version: number }).version;
    const unmatchedRes = await post(R.versions(id), {
      expectedVersion: curVer,
      edits: [{ old: "Nonexistent sentence.", new: "Nope." }],
    });
    expect(unmatchedRes.status).toBe(400);
    expect((await errOf(unmatchedRes)).code).toBe("edit_failed");

    // 4. Full-content update when human has NEW unsaved edits refuses with version_conflict and preserves human work!
    const humanEdit2 = await room.applyOps({
      ops: [
        {
          op: "replace",
          quote: "Section B human unsaved edit.",
          with: "Section B second unsaved human edit.",
        },
      ],
      by: { kind: "person", key: owner.userId, userId: owner.userId },
    });
    expect(humanEdit2.ok).toBe(true);

    const overwriteConflict = await post(R.versions(id), {
      expectedVersion: curVer,
      format: "markdown",
      content: "# Overwritten\n\nShould not clobber human work.\n",
    });
    expect(overwriteConflict.status).toBe(409);
    expect((await errOf(overwriteConflict)).code).toBe("version_conflict");
    expect(await room.markdown()).toContain(
      "Section B second unsaved human edit.",
    );

    // 5. After reading the updated version (now clean), full-content publish succeeds!
    const latestSummary = (await (await get(R.artifact(id))).json()) as {
      currentVersion: number;
    };
    const fullPub = await tool(client, "publish_artifact", {
      id,
      expectedVersion: latestSummary.currentVersion,
      format: "markdown",
      content: "# Final Plan\n\nMerged content.\n",
      message: "Full content merge",
    });
    expect(fullPub.isError, textOf(fullPub)).toBeFalsy();
    expect(await room.markdown()).toContain("Merged content.");

    // 6. Codex R1 regression: frontmatter vs inline-formatted body collision!
    // Input `---\ntitle: Alpha\n---\n\nAl**ph**a` with `Alpha -> Beta` MUST
    // update frontmatter `title: Beta` and leave body `Al**ph**a` intact!
    const fmCreated = await tool(client, "publish_artifact", {
      format: "markdown",
      content: "---\ntitle: Alpha\n---\n\nAl**ph**a\n",
    });
    expect(fmCreated.isError, textOf(fmCreated)).toBeFalsy();
    const { id: fmId } = fmCreated.structuredContent as { id: string };
    const fmEdit = await tool(client, "publish_artifact", {
      id: fmId,
      expectedVersion: 1,
      edits: [{ old: "Alpha", new: "Beta" }],
    });
    expect(fmEdit.isError, textOf(fmEdit)).toBeFalsy();
    const fmRoom = env.DOC_ROOM.get(env.DOC_ROOM.idFromName(fmId));
    const fmAfter = await fmRoom.markdown();
    expect(fmAfter).toContain("title: Beta");
    expect(fmAfter).toContain("Al**ph**a");
    expect(fmAfter).not.toContain("\nBeta");
  });

  it("gates Skill, Instructions, RUNTIME_DOC, and tool descriptions on docs.unify_markdown with exact flag-OFF parity", async () => {
    const offFlags = {
      "docs.enabled": true,
      [DOCS_UNIFY_MARKDOWN_FLAG]: false,
    };
    const onFlags = { "docs.enabled": true, [DOCS_UNIFY_MARKDOWN_FLAG]: true };

    // Exact template hash parity with origin/main when docs.unify_markdown is OFF.
    expect(SKILL_PART_HASHES.files).toBe("cd7f03fe");
    expect(SKILL_PART_HASHES.import).toBe("8c6ef1f4");

    const offSkill = await renderSkill(env, undefined, offFlags);
    const onSkill = await renderSkill(env, undefined, onFlags);
    expect(onSkill).not.toBe(offSkill);
    expect(skillEtag(env, undefined, onFlags)).not.toBe(
      skillEtag(env, undefined, offFlags),
    );
    expect(onSkill).toContain('format: "markdown"` aliases to `doc`');

    const offFiles = await renderSkillPart("files", env, offFlags);
    const onFiles = await renderSkillPart("files", env, onFlags);
    expect(offFiles).toContain("- markdown: rendered with code highlighting");
    expect(onFiles).not.toContain(
      "- markdown: rendered with code highlighting",
    );
    expect(onFiles).toContain("single collaborative prose format");
    expect(skillPartEtag("files", env, onFlags)).not.toBe(
      skillPartEtag("files", env, offFlags),
    );

    const offImport = await renderSkillPart("import", env, offFlags);
    expect(offImport).toContain(
      '- **Mermaid**: `format: "markdown"` inside a fenced ```mermaid block.\n- **Interactive React / JSX**',
    );
    const onImport = await renderSkillPart("import", env, onFlags);
    expect(onImport).toContain('`format: "doc"`');
    expect(onImport).toContain(
      '- **Mermaid**: `format: "doc"` inside a fenced ```mermaid block.\n- **Interactive React / JSX**',
    );
    expect(skillPartEtag("import", env, onFlags)).not.toBe(
      skillPartEtag("import", env, offFlags),
    );

    const onInstr = INSTRUCTIONS(
      "paid",
      "https://app.example/skill.md",
      undefined,
      true,
      formatFeaturesOf(env, onFlags),
    );
    expect(onInstr).toContain('"markdown" aliases to "doc"');

    const onDoc = RUNTIME_DOC(
      "paid",
      undefined,
      undefined,
      true,
      formatFeaturesOf(env, onFlags),
    );
    expect(onDoc).not.toContain("- markdown: rendered with code highlighting");
    expect(onDoc).toContain("single collaborative prose format");

    const onTool = toolConfig("publish_artifact", true, true, true);
    const offTool = toolConfig("publish_artifact", true, true, false);
    expect(onTool.description).toContain('format: "doc"');
    expect(onTool.description).not.toBe(offTool.description);
  });
});

describe("Phase 3 — lossless auto-migration with lazy DocRoom.seedOnce", () => {
  it("auto-migrates eligible legacy Markdown with images & frontmatter, preserves v1 rollback, and leaves sealed Memory & read-only backups untouched", async () => {
    // Step 1: Seed legacy artifacts while docs.unify_markdown is OFF.
    setFlags(false, true);

    // 1a. Eligible multi-version legacy Markdown where v1 ALSO has a bundle image
    // (to verify historical image-bearing v1 restores cleanly with ingested images!).
    const v1Md =
      "# Legacy V1\n\nOriginal v1 body.\n\n![V1 Chart](./assets/v1-chart.png)\n";
    const legacyCreate = await uploadAndPublish(
      [
        {
          path: "README.md",
          bytes: new TextEncoder().encode(v1Md),
          contentType: "text/markdown",
        },
        {
          path: "assets/v1-chart.png",
          bytes: PNG_BYTES,
          contentType: "image/png",
        },
      ],
      { title: `Legacy Mig ${tag}`, format: "markdown", entry: "README.md" },
    );
    expect(legacyCreate.status).toBe(201);
    const { id: legacyId } = (await legacyCreate.json()) as { id: string };

    // 1a-single. Single-version image-bearing Markdown bundle (v1 ONLY) —
    // Codex R1 regression: migration MUST preserve v1's original manifest & archive!
    const singleV1Md = "# Single V1\n\n![Solo Chart](./assets/chart.png)\n";
    const singleCreate = await uploadAndPublish(
      [
        {
          path: "README.md",
          bytes: new TextEncoder().encode(singleV1Md),
          contentType: "text/markdown",
        },
        {
          path: "assets/chart.png",
          bytes: PNG_BYTES,
          contentType: "image/png",
        },
      ],
      { title: `Single V1 Mig ${tag}`, format: "markdown", entry: "README.md" },
    );
    expect(singleCreate.status).toBe(201);
    const { id: singleId } = (await singleCreate.json()) as { id: string };
    const singleV1Before = await env.DB.prepare(
      "select entry, manifest from versions where artifact_id = ? and version = 1",
    )
      .bind(singleId)
      .first<{ entry: string; manifest: string }>();
    expect(singleV1Before?.entry).toBe("README.md");

    const v2Md = [
      "---",
      "title: Legacy Mig V2",
      "owner: team-docs",
      "---",
      "",
      "# Legacy V2",
      "",
      "![BundleChart](./assets/chart.png)",
      "",
      `![InlineChart](data:image/png;base64,${PNG_B64})`,
      "",
      "Migrated prose.",
      "",
    ].join("\n");
    const v2Res = await post(R.versions(legacyId), {
      format: "markdown",
      entry: "README.md",
      files: {
        "README.md": v2Md,
        "assets/chart.png": { base64: PNG_B64 },
      },
      message: "Add frontmatter and images",
    });
    expect(v2Res.status, await v2Res.clone().text()).toBe(201);

    // Record pre-migration v1 manifest & R2 key to prove it stays 100% untouched.
    const v1RowBefore = await env.DB.prepare(
      "select entry, manifest from versions where artifact_id = ? and version = 1",
    )
      .bind(legacyId)
      .first<{ entry: string; manifest: string }>();
    expect(v1RowBefore).toBeTruthy();

    // 1b. Sealed Private Memory note (must NEVER be migrated or touched!).
    const member = await getUser(env, owner.userId);
    expect(member).toBeTruthy();
    if (!member) throw new Error("Expected member");
    const memSaved = await saveMemory(
      env,
      member,
      {
        title: `Memory Guard ${tag}`,
        summary: "Guard against markdown unification",
        body: "# Private Memory\n\nNever touch this note.",
      },
      null,
    );
    const memId = memSaved.id;

    // 1c. Non-image companion bundle created while flag OFF.
    const compRes = await post(R.artifacts, {
      title: `Legacy Companion ${tag}`,
      format: "markdown",
      entry: "README.md",
      files: {
        "README.md": "# Legacy Bundle\n\nWith CSV.",
        "table.csv": "a,b\n1,2\n",
      },
    });
    expect(compRes.status).toBe(201);
    const { id: compId } = (await compRes.json()) as { id: string };

    // Verify legacy rows have doc = 0 before turning flag ON.
    const beforeDocFlag = await env.DB.prepare(
      "select doc from artifacts where id = ?",
    )
      .bind(legacyId)
      .first<{ doc: number }>();
    expect(beforeDocFlag?.doc).toBe(0);

    // Step 2: Turn docs.unify_markdown ON and run batch migration (zero DocRoom calls!).
    setFlags(true, true);
    const batch = await migrateEligibleMarkdownBatch(env, {
      limit: 50,
      imagesOn: true,
    });
    expect(batch.migrated).toBeGreaterThanOrEqual(1);

    // Eligible legacy row is now doc = 1, entry = doc.md, current_version preserved (2).
    const afterRow = await env.DB.prepare(
      "select doc, current_version as v from artifacts where id = ?",
    )
      .bind(legacyId)
      .first<{ doc: number; v: number }>();
    expect(afterRow).toEqual({ doc: 1, v: 2 });

    // Prior v1 version row & its R2 snapshot are 100% untouched.
    const v1RowAfter = await env.DB.prepare(
      "select entry, manifest from versions where artifact_id = ? and version = 1",
    )
      .bind(legacyId)
      .first<{ entry: string; manifest: string }>();
    expect(v1RowAfter).toEqual(v1RowBefore);

    // Lazy DocRoom.seedOnce hydrates cleanly on first open with both migrated images & YAML frontmatter!
    if (!env.DOC_ROOM) throw new Error("DOC_ROOM binding missing");
    const room = env.DOC_ROOM.get(env.DOC_ROOM.idFromName(legacyId));
    const seededMd = await room.markdown();
    expect(seededMd).toContain("owner: team-docs");
    expect(seededMd).toContain("Migrated prose.");
    const imageMatches = seededMd.match(/oa-doc-image:\/\//g) ?? [];
    expect(imageMatches.length).toBe(2);

    // Rollback to pre-migration v1 (whose entry is README.md + assets/v1-chart.png)
    // MUST ingest v1's image into doc-images and NOT leave literal `![V1 Chart](./assets/v1-chart.png)`!
    const restoreRes = await post(R.docRestore(legacyId, 1), {});
    expect(restoreRes.status, await restoreRes.clone().text()).toBe(201);
    const restoredMd = await room.markdown();
    expect(restoredMd).toContain("Original v1 body.");
    expect(restoredMd).not.toContain("./assets/v1-chart.png");
    const restoredImgMatch = restoredMd.match(
      /oa-doc-image:\/\/([A-Za-z0-9_-]+)/,
    );
    expect(restoredImgMatch?.[1]).toBeTruthy();
    const restoredImgRes = await get(
      `/api/v1/artifacts/${legacyId}/doc/images/${restoredImgMatch?.[1] ?? ""}`,
    );
    expect(restoredImgRes.status).toBe(200);
    expect(new Uint8Array(await restoredImgRes.arrayBuffer())).toEqual(
      PNG_BYTES,
    );

    // Single-version image-bearing v1: migrated to doc = 1 while preserving
    // v1's EXACT original manifest (README.md + assets/chart.png) AND archive!
    const singleV1After = await env.DB.prepare(
      "select entry, manifest from versions where artifact_id = ? and version = 1",
    )
      .bind(singleId)
      .first<{ entry: string; manifest: string }>();
    expect(singleV1After).toEqual(singleV1Before);
    const singleZipRes = await get(R.versionArchive(singleId, 1));
    expect(singleZipRes.status).toBe(200);
    const singleZipText = new TextDecoder("latin1").decode(
      new Uint8Array(await singleZipRes.arrayBuffer()),
    );
    expect(singleZipText).toContain("README.md");
    expect(singleZipText).toContain("assets/chart.png");
    const singleRoom = env.DOC_ROOM.get(env.DOC_ROOM.idFromName(singleId));
    const singleSeededMd = await singleRoom.markdown();
    const singleImgMatch = singleSeededMd.match(
      /oa-doc-image:\/\/([A-Za-z0-9_-]+)/,
    );
    expect(singleImgMatch?.[1]).toBeTruthy();
    const singleImgRes = await get(
      `/api/v1/artifacts/${singleId}/doc/images/${singleImgMatch?.[1] ?? ""}`,
    );
    expect(singleImgRes.status).toBe(200);
    expect(new Uint8Array(await singleImgRes.arrayBuffer())).toEqual(PNG_BYTES);

    // Sealed Private Memory note is 100% untouched (doc = 0, format = markdown, memory.md intact).
    const memRow = await env.DB.prepare(
      "select a.doc, a.format, v.entry from artifacts a join versions v on v.artifact_id = a.id and v.version = a.current_version where a.id = ?",
    )
      .bind(memId)
      .first<{ doc: number; format: string; entry: string }>();
    expect(memRow).toEqual({ doc: 0, format: "markdown", entry: "memory.md" });

    // Companion-file legacy Markdown stayed doc = 0 and reports markdownReadOnly: "companion_files".
    const compSummary = (await (await get(R.artifact(compId))).json()) as {
      format: string;
      markdownReadOnly?: string;
    };
    expect(compSummary.format).toBe("markdown");
    expect(compSummary.markdownReadOnly).toBe("companion_files");
  });

  it("Codex R2 regression: legacy Markdown with entry named `doc.md` + images ingests images on both first open and historical v1 restore, without exposing internal seed key", async () => {
    setFlags(false, true);

    // 1. Single-version legacy Markdown whose entry is literally `doc.md` + `./assets/chart.png`.
    const singleDocMd = "# Single DocMd\n\n![Chart](./assets/chart.png)\n";
    const singleCreate = await uploadAndPublish(
      [
        {
          path: "doc.md",
          bytes: new TextEncoder().encode(singleDocMd),
          contentType: "text/markdown",
        },
        {
          path: "assets/chart.png",
          bytes: PNG_BYTES,
          contentType: "image/png",
        },
      ],
      { title: `DocMd Solo ${tag}`, format: "markdown", entry: "doc.md" },
    );
    expect(singleCreate.status).toBe(201);
    const { id: singleId } = (await singleCreate.json()) as { id: string };
    const singleBefore = await env.DB.prepare(
      "select entry, manifest from versions where artifact_id = ? and version = 1",
    )
      .bind(singleId)
      .first<{ entry: string; manifest: string }>();

    // 2. Multi-version legacy Markdown where v1 ALSO has entry `doc.md` + `./assets/v1-chart.png`.
    const v1DocMd = "# Hist V1 DocMd\n\n![V1](./assets/v1-chart.png)\n";
    const histCreate = await uploadAndPublish(
      [
        {
          path: "doc.md",
          bytes: new TextEncoder().encode(v1DocMd),
          contentType: "text/markdown",
        },
        {
          path: "assets/v1-chart.png",
          bytes: PNG_BYTES,
          contentType: "image/png",
        },
      ],
      { title: `DocMd Hist ${tag}`, format: "markdown", entry: "doc.md" },
    );
    expect(histCreate.status).toBe(201);
    const { id: histId } = (await histCreate.json()) as { id: string };

    // Push v2 (also entry `doc.md`, plain prose) while flag OFF.
    const v2Res = await post(R.versions(histId), {
      format: "markdown",
      entry: "doc.md",
      files: { "doc.md": "# Hist V2 DocMd\n\nUpdated text.\n" },
    });
    expect(v2Res.status).toBe(201);

    // Flip flag ON & migrate both artifacts.
    setFlags(true, true);
    const batch = await migrateEligibleMarkdownBatch(env, {
      limit: 50,
      imagesOn: true,
    });
    expect(batch.migrated).toBeGreaterThanOrEqual(2);

    if (!env.DOC_ROOM) throw new Error("DOC_ROOM binding missing");

    // 1a. Single-version `doc.md` + `assets/chart.png`: manifest untouched, internal seed unservable,
    // and first open hydrates `oa-doc-image://` (NOT literal `./assets/chart.png`)!
    const singleAfter = await env.DB.prepare(
      "select entry, manifest from versions where artifact_id = ? and version = 1",
    )
      .bind(singleId)
      .first<{ entry: string; manifest: string }>();
    expect(singleAfter).toEqual(singleBefore);
    const leakRes = await get(
      R.versionFile(singleId, 1, "__oa_internal/doc-seed-v1.md"),
    );
    expect(leakRes.status).toBe(404);

    const singleRoom = env.DOC_ROOM.get(env.DOC_ROOM.idFromName(singleId));
    const singleOpenMd = await singleRoom.markdown();
    expect(singleOpenMd).not.toContain("./assets/chart.png");
    const singleImg = singleOpenMd.match(/oa-doc-image:\/\/([A-Za-z0-9_-]+)/);
    expect(singleImg?.[1]).toBeTruthy();
    const singleImgRes = await get(
      `/api/v1/artifacts/${singleId}/doc/images/${singleImg?.[1] ?? ""}`,
    );
    expect(singleImgRes.status).toBe(200);
    expect(new Uint8Array(await singleImgRes.arrayBuffer())).toEqual(PNG_BYTES);

    // 2a. Multi-version `doc.md`: restore historical v1 (`doc.md` + `assets/v1-chart.png`)
    // MUST ingest v1's image and serve real PNG bytes!
    const histRoom = env.DOC_ROOM.get(env.DOC_ROOM.idFromName(histId));
    expect(await histRoom.markdown()).toContain("Updated text.");
    const restoreRes = await post(R.docRestore(histId, 1), {});
    expect(restoreRes.status, await restoreRes.clone().text()).toBe(201);
    const restoredMd = await histRoom.markdown();
    expect(restoredMd).toContain("Hist V1 DocMd");
    expect(restoredMd).not.toContain("./assets/v1-chart.png");
    const histImg = restoredMd.match(/oa-doc-image:\/\/([A-Za-z0-9_-]+)/);
    expect(histImg?.[1]).toBeTruthy();
    const histImgRes = await get(
      `/api/v1/artifacts/${histId}/doc/images/${histImg?.[1] ?? ""}`,
    );
    expect(histImgRes.status).toBe(200);
    expect(new Uint8Array(await histImgRes.arrayBuffer())).toEqual(PNG_BYTES);
  });

  it("Codex R3 regression: restoring historical v1 with entry README.md + companion doc.md/doc.json restores declared README.md, never companion doc.md/doc.json", async () => {
    setFlags(false, true);

    // v1: declared entry is README.md, alongside companion files named doc.md and doc.json.
    const v1Res = await post(R.artifacts, {
      title: `Mixed Manifest ${tag}`,
      format: "markdown",
      entry: "README.md",
      files: {
        "README.md": "# Declared Entry\n\nRestored from README.md.\n",
        "doc.md": "# Wrong Companion Doc\n\nMust NOT be restored.\n",
        "doc.json": JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "Wrong companion JSON" }],
            },
          ],
        }),
      },
    });
    expect(v1Res.status).toBe(201);
    const { id } = (await v1Res.json()) as { id: string };

    // v2: eligible README-only Markdown version (triggers auto-migration).
    const v2Res = await post(R.versions(id), {
      format: "markdown",
      entry: "README.md",
      files: {
        "README.md": "# V2 Eligible\n\nClean README-only version.\n",
      },
    });
    expect(v2Res.status).toBe(201);

    // Flip flag ON, auto-migrate v2 to Doc, open room, then restore historical v1!
    setFlags(true, true);
    const batch = await migrateEligibleMarkdownBatch(env, {
      limit: 50,
      imagesOn: true,
    });
    expect(batch.migrated).toBeGreaterThanOrEqual(1);

    if (!env.DOC_ROOM) throw new Error("DOC_ROOM binding missing");
    const room = env.DOC_ROOM.get(env.DOC_ROOM.idFromName(id));
    expect(await room.markdown()).toContain("Clean README-only version.");

    const restoreRes = await post(R.docRestore(id, 1), {});
    expect(restoreRes.status, await restoreRes.clone().text()).toBe(201);
    const restoredMd = await room.markdown();
    expect(restoredMd).toContain("Declared Entry");
    expect(restoredMd).toContain("Restored from README.md.");
    expect(restoredMd).not.toContain("Wrong Companion Doc");
    expect(restoredMd).not.toContain("Wrong companion JSON");
  });

  it("Codex R4 regression: restoring legacy entry `doc.md` + `docSave == null` + `[doc.md, doc.json]` restores `doc.md` for both valid ProseMirror and `{}` `doc.json`", async () => {
    setFlags(false, true);

    const cases: Array<{ label: string; docJson: string }> = [
      {
        label: "valid-pm",
        docJson: JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "Companion ProseMirror JSON" }],
            },
          ],
        }),
      },
      {
        label: "empty-obj",
        docJson: "{}",
      },
    ];

    for (const tc of cases) {
      setFlags(false, true);
      const v1Res = await post(R.artifacts, {
        title: `DocMd CompanionJson ${tc.label} ${tag}`,
        format: "markdown",
        entry: "doc.md",
        files: {
          "doc.md": `# Declared DocMd ${tc.label}\n\nRestored from doc.md.\n`,
          "doc.json": tc.docJson,
        },
      });
      expect(v1Res.status).toBe(201);
      const { id } = (await v1Res.json()) as { id: string };

      const v2Res = await post(R.versions(id), {
        format: "markdown",
        entry: "doc.md",
        files: {
          "doc.md": `# V2 Clean ${tc.label}\n\nSingle-file doc.md.\n`,
        },
      });
      expect(v2Res.status).toBe(201);

      setFlags(true, true);
      const batch = await migrateEligibleMarkdownBatch(env, {
        limit: 50,
        imagesOn: true,
      });
      expect(batch.migrated).toBeGreaterThanOrEqual(1);

      if (!env.DOC_ROOM) throw new Error("DOC_ROOM binding missing");
      const room = env.DOC_ROOM.get(env.DOC_ROOM.idFromName(id));
      expect(await room.markdown()).toContain(`Single-file doc.md.`);

      const restoreRes = await post(R.docRestore(id, 1), {});
      expect(restoreRes.status, await restoreRes.clone().text()).toBe(201);
      const restoredMd = await room.markdown();
      expect(restoredMd).toContain(`Declared DocMd ${tc.label}`);
      expect(restoredMd).toContain("Restored from doc.md.");
      expect(restoredMd).not.toContain("Companion ProseMirror JSON");
    }
  });
});
