// #4400 Slice 1: doc image upload and fetch behind the `docs.images` flag.
// Flag off: every doc-image route 404s. Flag on: editors upload images
// (magic-byte validated), viewers read them, SVG and oversized uploads are
// rejected.
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import { api, errOf, fetchAndWait, login } from "./helpers.js";
import { greyPng } from "./pixel-png.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

const E = (flags: string): Env =>
  ({
    ...(env as object),
    FEATURES: undefined,
    QUONFIG_SDK_KEY: undefined,
    QUONFIG_ENV: undefined,
    FLAG_OVERRIDES: flags,
  }) as unknown as Env;
const ON = E("docs.images=true");
const OFF = E("");

type Who = { cookie: string; userId: string };
const person = async (name: string): Promise<Who> => {
  const email = `di-${name}-${tag}@x.com`;
  return login(email, "member");
};

let owner: Who;
let viewer: Who;
let artId: string;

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

beforeAll(async () => {
  resetFlagsMemoryCache();
  owner = await person("own");
  viewer = await person("view");
  const r = await api(app, R.artifacts, owner.cookie, {
    method: "POST",
    body: {
      title: "doc-img-test",
      format: "markdown",
      content: "# test",
      comments: "everyone",
    },
  });
  expect(r.status, await r.clone().text()).toBe(201);
  artId = ((await r.json()) as { id: string }).id;

  const sr = await api(app, R.shares(artId), owner.cookie, {
    method: "PUT",
    body: { email: `di-view-${tag}@x.com`, role: "viewer" },
  });
  expect(sr.status, await sr.clone().text()).toBe(200);
});

describe("docs.images off: fail closed", () => {
  it("POST upload returns 404", async () => {
    resetFlagsMemoryCache();
    const png = greyPng(2, 2);
    const r = await rawUpload(
      owner,
      artId,
      png,
      "application/octet-stream",
      OFF,
    );
    expect(r.status).toBe(404);
  });

  it("GET image returns 404", async () => {
    resetFlagsMemoryCache();
    const r = await api(
      app,
      docImageUrl(artId, newId()),
      owner.cookie,
      {},
      OFF,
    );
    expect(r.status).toBe(404);
  });
});

describe("docs.images on: upload and fetch", () => {
  let imageId: string;

  it("uploads a valid PNG", async () => {
    resetFlagsMemoryCache();
    const png = greyPng(4, 4);
    const r = await rawUpload(owner, artId, png);
    expect(r.status).toBe(201);
    const body = (await r.json()) as {
      imageId: string;
      mime: string;
      size: number;
    };
    expect(body.mime).toBe("image/png");
    expect(body.size).toBe(png.length);
    expect(body.imageId).toBeTruthy();
    imageId = body.imageId;
  });

  it("fetches the uploaded image with safe headers", async () => {
    resetFlagsMemoryCache();
    const r = await api(app, docImageUrl(artId, imageId), owner.cookie, {}, ON);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("content-disposition")).toBe("inline");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(r.headers.get("cache-control")).toContain("private");
    expect(r.headers.get("cache-control")).toContain("immutable");
    expect(r.headers.get("cache-control")).not.toContain("public");
  });

  it("viewer can read the image", async () => {
    resetFlagsMemoryCache();
    const r = await api(
      app,
      docImageUrl(artId, imageId),
      viewer.cookie,
      {},
      ON,
    );
    expect(r.status).toBe(200);
  });

  it("viewer cannot upload", async () => {
    resetFlagsMemoryCache();
    const png = greyPng(2, 2);
    const r = await rawUpload(viewer, artId, png);
    expect([403, 404]).toContain(r.status);
  });

  it("anonymous cannot read", async () => {
    resetFlagsMemoryCache();
    const r = await api(app, docImageUrl(artId, imageId), null, {}, ON);
    expect(r.status).toBe(404);
  });
});

describe("validation", () => {
  it("rejects SVG upload", async () => {
    resetFlagsMemoryCache();
    const svg = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
    );
    const r = await rawUpload(owner, artId, svg);
    expect(r.status).toBe(400);
    const e = await errOf(r);
    expect(e.message).toContain("SVG");
  });

  it("rejects unknown format", async () => {
    resetFlagsMemoryCache();
    const r = await rawUpload(owner, artId, new Uint8Array([0, 1, 2, 3]));
    expect(r.status).toBe(400);
    const e = await errOf(r);
    expect(e.message).toContain("Unsupported");
  });

  it("rejects empty body", async () => {
    resetFlagsMemoryCache();
    const r = await rawUpload(owner, artId, new Uint8Array(0));
    expect(r.status).toBe(400);
  });

  it("rejects oversized image via content-length", async () => {
    resetFlagsMemoryCache();
    const r = await fetchAndWait(
      app,
      new Request(`http://app.localhost${docImagesUrl(artId)}`, {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          "x-oa-request": "1",
          "content-type": "application/octet-stream",
          "content-length": String(11 * 1024 * 1024),
        },
        body: new Uint8Array(32) as BodyInit,
      }),
      ON,
    );
    expect(r.status).toBe(413);
  });

  it("returns 404 for non-existent imageId", async () => {
    resetFlagsMemoryCache();
    const r = await api(app, docImageUrl(artId, newId()), owner.cookie, {}, ON);
    expect(r.status).toBe(404);
  });
});
