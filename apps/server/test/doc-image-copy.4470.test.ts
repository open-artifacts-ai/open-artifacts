// #4470: When a doc with images is copied/forked, copy the R2 image objects
// to the new artifact so images load for readers of the copy.
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import {
  copyDocImages,
  rewriteDocImageContent,
} from "../src/page-reads/doc-images.js";
import { DOC_SWITCH } from "../src/services/doc-switch.js";
import { api, fetchAndWait, login } from "./helpers.js";
import { greyPng } from "./pixel-png.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

const FILES = (env as unknown as { FILES: R2Bucket }).FILES;

const E = (flags: string, overrides?: Partial<Env>): Env =>
  ({
    ...(env as object),
    PLAN: "paid",
    FEATURES: undefined,
    QUONFIG_SDK_KEY: undefined,
    QUONFIG_ENV: undefined,
    FLAG_OVERRIDES: ["docs.enabled", flags].filter(Boolean).join(","),
    ...overrides,
  }) as unknown as Env;
const ON = E("docs.images=true");
// Force the R2-manifest path by unsetting DOC_ROOM, so the copy reads
// doc.md from R2 instead of from the live DOC_ROOM Yjs state.
const ON_NO_ROOM = E("docs.images=true", { DOC_ROOM: undefined });

type Who = { cookie: string; userId: string };
const person = async (name: string): Promise<Who> => {
  const email = `dic-${name}-${tag}@x.com`;
  return login(email, "member");
};

let owner: Who;
let artId: string;
let imageId1: string;
let imageId2: string;

const docImagesUrl = (id: string) => `/api/v1/artifacts/${id}/doc/images`;
const docImageUrl = (id: string, imageId: string) =>
  `/api/v1/artifacts/${id}/doc/images/${imageId}`;

const rawUpload = (
  who: Who,
  id: string,
  bytes: Uint8Array,
  contentType = "application/octet-stream",
  e: Env = ON,
) =>
  fetchAndWait(
    app,
    new Request(`http://app.localhost${docImagesUrl(id)}`, {
      method: "POST",
      headers: {
        cookie: who.cookie,
        "x-oa-request": "1",
        "content-type": contentType,
      },
      body: bytes as BodyInit,
    }),
    e,
  );

async function readCopyManifest(
  copyId: string,
): Promise<{ path: string; key: string }[]> {
  const row = await env.DB.prepare(
    "select manifest from versions where artifact_id = ? and version = 1",
  )
    .bind(copyId)
    .first<{ manifest: string }>();
  return JSON.parse(row!.manifest);
}

async function readCopyMd(copyId: string): Promise<string> {
  const manifest = await readCopyManifest(copyId);
  const mdEntry = manifest.find((m) => m.path === "doc.md");
  expect(mdEntry).toBeTruthy();
  const obj = await FILES.get(mdEntry!.key);
  expect(obj).toBeTruthy();
  return obj!.text();
}

const savedPlan = (env as { PLAN?: string }).PLAN;
const savedDocSwitch = DOC_SWITCH.creation;
DOC_SWITCH.creation = true;

beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  resetFlagsMemoryCache();
  owner = await person("own");
  await person("view");

  // Create a doc and upload two images.
  const r = await api(app, R.artifacts, owner.cookie, {
    method: "POST",
    body: {
      title: "doc-with-images",
      format: "doc",
      content: "# test",
      comments: "everyone",
    },
  });
  expect(r.status, await r.clone().text()).toBe(201);
  artId = ((await r.json()) as { id: string }).id;

  // Share with viewer.
  const sr = await api(app, R.shares(artId), owner.cookie, {
    method: "PUT",
    body: { email: `dic-view-${tag}@x.com`, role: "viewer" },
  });
  expect(sr.status, await sr.clone().text()).toBe(200);

  // Upload two images.
  resetFlagsMemoryCache();
  const png1 = greyPng(4, 4);
  const r1 = await rawUpload(owner, artId, png1);
  expect(r1.status).toBe(201);
  imageId1 = ((await r1.json()) as { imageId: string }).imageId;

  resetFlagsMemoryCache();
  const png2 = greyPng(8, 8, { seed: 999 });
  const r2 = await rawUpload(owner, artId, png2);
  expect(r2.status).toBe(201);
  imageId2 = ((await r2.json()) as { imageId: string }).imageId;

  // Update the doc's markdown to reference both images.
  const md = [
    "# test",
    `![first](/api/v1/artifacts/${artId}/doc/images/${imageId1})`,
    `![second](/api/v1/artifacts/${artId}/doc/images/${imageId2})`,
  ].join("\n");
  const mdBytes = new TextEncoder().encode(md);
  const mdKey = `files/${artId}/${newId()}`;
  await FILES.put(mdKey, mdBytes, {
    httpMetadata: { contentType: "text/markdown; charset=utf-8" },
  });
  const manifest = JSON.stringify([
    {
      path: "doc.md",
      key: mdKey,
      size: mdBytes.byteLength,
      contentType: "text/markdown; charset=utf-8",
    },
  ]);
  await env.DB.prepare(
    "update versions set manifest = ?, entry = 'doc.md' where artifact_id = ?",
  )
    .bind(manifest, artId)
    .run();
});

afterAll(() => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  DOC_SWITCH.creation = savedDocSwitch;
});

describe("copyDocImages unit (#4470)", () => {
  it("copies R2 objects and returns id mapping", async () => {
    const newArt = newId();
    const md = `![img](/api/v1/artifacts/${artId}/doc/images/${imageId1})`;
    const { map, copiedKeys } = await copyDocImages(
      env as unknown as Env,
      artId,
      newArt,
      [md],
    );
    expect(map.size).toBe(1);
    expect(copiedKeys.length).toBe(1);

    const newImgId = map.get(imageId1)!;
    expect(newImgId).toBeTruthy();

    const obj = await FILES.get(`doc-images/${newArt}/${newImgId}`);
    expect(obj).toBeTruthy();
    expect(obj!.customMetadata?.artifactId).toBe(newArt);
    expect(obj!.httpMetadata?.contentType).toBe("image/png");
  });

  it("rewrites doc image URLs in content", () => {
    const oldId = "ABC123";
    const newArtId = "XYZ789";
    const map = new Map([["img1", "img2"]]);
    const content = `![alt](/api/v1/artifacts/ABC123/doc/images/img1)`;
    const result = rewriteDocImageContent(content, oldId, newArtId, map);
    expect(result).toBe(`![alt](/api/v1/artifacts/XYZ789/doc/images/img2)`);
  });

  it("handles missing R2 objects gracefully", async () => {
    const fakeId = newId();
    const md = `![img](/api/v1/artifacts/${artId}/doc/images/${fakeId})`;
    const { map, copiedKeys } = await copyDocImages(
      env as unknown as Env,
      artId,
      newId(),
      [md],
    );
    expect(map.size).toBe(0);
    expect(copiedKeys.length).toBe(0);
  });

  it("copies two images from one markdown string", async () => {
    const newArt = newId();
    const md = [
      `![first](/api/v1/artifacts/${artId}/doc/images/${imageId1})`,
      `![second](/api/v1/artifacts/${artId}/doc/images/${imageId2})`,
    ].join("\n");
    const { map, copiedKeys } = await copyDocImages(
      env as unknown as Env,
      artId,
      newArt,
      [md],
    );
    expect(map.size).toBe(2);
    expect(copiedKeys.length).toBe(2);

    // Both should be fetchable from the new artifact.
    for (const [, newImgId] of map) {
      const obj = await FILES.get(`doc-images/${newArt}/${newImgId}`);
      expect(obj).toBeTruthy();
      expect(obj!.customMetadata?.artifactId).toBe(newArt);
    }
  });

  it("copies images referenced via oa-doc-image:// scheme and doc.json docImage nodes", async () => {
    const newArt = newId();
    const md = `![scheme](oa-doc-image://${imageId1})`;
    const docJson = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "docImage",
          attrs: { imageId: imageId2, src: null, alt: "json" },
        },
      ],
    });
    const { map, copiedKeys, copiedBytes } = await copyDocImages(
      env as unknown as Env,
      artId,
      newArt,
      [md, docJson],
    );
    expect(map.get(imageId1)).toBe(imageId1);
    expect(map.get(imageId2)).toBe(imageId2);
    expect(copiedKeys.length).toBe(2);
    expect(copiedBytes).toBeGreaterThan(0);

    for (const id of [imageId1, imageId2]) {
      const obj = await FILES.get(`doc-images/${newArt}/${id}`);
      expect(obj).toBeTruthy();
      expect(obj!.customMetadata?.artifactId).toBe(newArt);
    }
  });
});

describe("doc image copy via HTTP copy (#4470): flag on", () => {
  let copyId: string;
  let newImgId1: string;
  let newImgId2: string;

  it("copies a doc with two images and both load on the copy", async () => {
    resetFlagsMemoryCache();
    const r = await api(
      app,
      `/api/v1/artifacts/${artId}/copy`,
      owner.cookie,
      { method: "POST", body: { title: "copy-with-images" } },
      ON_NO_ROOM,
    );
    expect(r.status, await r.clone().text()).toBe(201);
    const body = (await r.json()) as { id: string };
    copyId = body.id;
    expect(copyId).toBeTruthy();

    // Read the copy's markdown and verify image URLs were rewritten.
    const mdText = await readCopyMd(copyId);
    expect(mdText).not.toContain(artId);
    expect(mdText).toContain(copyId);

    // Extract the new imageIds from the rewritten URLs.
    const urlRe = new RegExp(
      `/api/v1/artifacts/${copyId}/doc/images/([\\w-]+)`,
      "g",
    );
    const matches = [...mdText.matchAll(urlRe)];
    expect(matches.length).toBe(2);
    newImgId1 = matches[0]![1]!;
    newImgId2 = matches[1]![1]!;

    // Fetch both images from the copy via the HTTP route.
    resetFlagsMemoryCache();
    const imgR1 = await api(
      app,
      docImageUrl(copyId, newImgId1),
      owner.cookie,
      {},
      ON,
    );
    expect(imgR1.status).toBe(200);
    expect(imgR1.headers.get("content-type")).toBe("image/png");

    resetFlagsMemoryCache();
    const imgR2 = await api(
      app,
      docImageUrl(copyId, newImgId2),
      owner.cookie,
      {},
      ON,
    );
    expect(imgR2.status).toBe(200);
    expect(imgR2.headers.get("content-type")).toBe("image/png");
  });

  it("viewer who can read only the copy can load both images and cannot load the source images", async () => {
    const copyOnly = await person("copyonly");
    resetFlagsMemoryCache();
    const sr = await api(app, R.shares(copyId), owner.cookie, {
      method: "PUT",
      body: { email: `dic-copyonly-${tag}@x.com`, role: "viewer" },
    });
    expect(sr.status, await sr.clone().text()).toBe(200);

    // Copy-only viewer CANNOT read either image from the source artifact.
    resetFlagsMemoryCache();
    const srcR = await api(
      app,
      docImageUrl(artId, imageId1),
      copyOnly.cookie,
      {},
      ON,
    );
    expect(srcR.status).toBe(404);

    // Copy-only viewer CAN read BOTH images from the copy.
    for (const imgId of [newImgId1, newImgId2]) {
      resetFlagsMemoryCache();
      const imgR = await api(
        app,
        docImageUrl(copyId, imgId),
        copyOnly.cookie,
        {},
        ON,
      );
      expect(imgR.status).toBe(200);
      expect(imgR.headers.get("content-type")).toBe("image/png");
    }
  });

  it("original images are independent of the copy", async () => {
    resetFlagsMemoryCache();
    const imgR = await api(
      app,
      docImageUrl(artId, imageId1),
      owner.cookie,
      {},
      ON,
    );
    expect(imgR.status).toBe(200);
  });

  it("R2 objects are properly scoped to the new artifact", async () => {
    const obj = await FILES.get(`doc-images/${copyId}/${newImgId1}`);
    expect(obj).toBeTruthy();
    expect(obj!.customMetadata?.artifactId).toBe(copyId);
  });
});

describe("doc image copy (#4470): flag off", () => {
  it("copy succeeds without copying images when flag is off", async () => {
    resetFlagsMemoryCache();
    const OFF_NO_ROOM = E("", { DOC_ROOM: undefined });
    const r = await api(
      app,
      `/api/v1/artifacts/${artId}/copy`,
      owner.cookie,
      { method: "POST", body: { title: "copy-flag-off" } },
      OFF_NO_ROOM,
    );
    expect(r.status, await r.clone().text()).toBe(201);
    const body = (await r.json()) as { id: string };

    // The copy's markdown should still reference the ORIGINAL artifact.
    const mdText = await readCopyMd(body.id);
    expect(mdText).toContain(artId);
  });
});

describe("doc image copy (#4470): missing R2 resilience", () => {
  it("copy succeeds even when an image R2 object is missing", async () => {
    resetFlagsMemoryCache();
    const fakeImageId = newId();
    const artR = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: {
        title: "doc-missing-image",
        format: "doc",
        content: "# placeholder",
        comments: "everyone",
      },
    });
    expect(artR.status).toBe(201);
    const missingArtId = ((await artR.json()) as { id: string }).id;

    const md = `# test\n![missing](/api/v1/artifacts/${missingArtId}/doc/images/${fakeImageId})`;
    const mdBytes = new TextEncoder().encode(md);
    const mdKey = `files/${missingArtId}/${newId()}`;
    await FILES.put(mdKey, mdBytes, {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
    });
    const manifest = JSON.stringify([
      {
        path: "doc.md",
        key: mdKey,
        size: mdBytes.byteLength,
        contentType: "text/markdown; charset=utf-8",
      },
    ]);
    await env.DB.prepare(
      "update versions set manifest = ?, entry = 'doc.md' where artifact_id = ?",
    )
      .bind(manifest, missingArtId)
      .run();

    resetFlagsMemoryCache();
    const r = await api(
      app,
      `/api/v1/artifacts/${missingArtId}/copy`,
      owner.cookie,
      { method: "POST", body: { title: "copy-missing-ok" } },
      ON_NO_ROOM,
    );
    expect(r.status, await r.clone().text()).toBe(201);
    const body = (await r.json()) as { id: string };
    expect(body.id).toBeTruthy();

    const mdText = await readCopyMd(body.id);
    expect(mdText).toContain(missingArtId);
  });
});
