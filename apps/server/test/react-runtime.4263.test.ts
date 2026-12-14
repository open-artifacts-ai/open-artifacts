import { REACT_RUNTIME_FLAG } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { contentCall, DEFAULT_FILES, fakeAssets } from "./assets-stub.js";
import { callWorker, E } from "./mcp-helpers.js";

// #4263 Slice 1: /_oa/react-v1/* (packages/react-runtime) is served from ASSETS
// on the content host and on custom-domain sites, only while
// artifacts.react_runtime is on. Off, every path is a plain 404.

const CHUNK = "core-abc123.js";
const files = {
  ...DEFAULT_FILES,
  "/_oa/react-v1/manifest.json": {
    body: JSON.stringify({
      version: 1,
      entry: "boot.js",
      files: ["boot.js", CHUNK, "styles-def456.css"],
    }),
    type: "application/json",
  },
  "/_oa/react-v1/boot.js": { body: "/*boot*/", type: "text/plain" },
  [`/_oa/react-v1/${CHUNK}`]: { body: "/*core*/", type: "text/plain" },
  "/_oa/react-v1/styles-def456.css": { body: "/*css*/", type: "text/plain" },
  "/_oa/react-v1/orphan.js": { body: "/*orphan*/", type: "text/javascript" },
};
const ON = { FLAG_OVERRIDES: `${REACT_RUNTIME_FLAG}=1` };
const OFF = { FLAG_OVERRIDES: `${REACT_RUNTIME_FLAG}=0` };
const get = (path: string, over: object) =>
  contentCall(path, undefined, fakeAssets(files).fetcher, over);

describe("content host /_oa/react-v1/", () => {
  it("is a 404 for every path while the flag is off (and by default)", async () => {
    for (const over of [OFF, {}]) {
      for (const p of ["boot.js", CHUNK, "manifest.json"]) {
        const r = await get(`/_oa/react-v1/${p}`, over);
        expect(r.status, p).toBe(404);
        expect(r.headers.get("cache-control")).toBe("no-store");
      }
    }
  });

  it("flag off leaves the existing /_oa assets untouched", async () => {
    const r = await get("/_oa/assets/render-abc123.js", OFF);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("/*render*/");
  });

  it("serves the entry, chunks and manifest with one short cache, with JS types", async () => {
    const boot = await get("/_oa/react-v1/boot.js", ON);
    expect(boot.status).toBe(200);
    expect(await boot.text()).toBe("/*boot*/");
    expect(boot.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(boot.headers.get("cache-control")).toBe(
      "public, max-age=300, must-revalidate",
    );
    expect(boot.headers.get("x-content-type-options")).toBe("nosniff");
    // Cross-origin module fetch from the sandboxed (opaque-origin) frame.
    expect(boot.headers.get("access-control-allow-origin")).toBe("*");

    const chunk = await get(`/_oa/react-v1/${CHUNK}`, ON);
    expect(chunk.status).toBe(200);
    // v1 is frozen and unhashed: chunks revalidate like the entry, so a cached
    // boot.js never names a chunk a deploy removed (#4263).
    expect(chunk.headers.get("cache-control")).toBe(
      "public, max-age=300, must-revalidate",
    );
    expect(chunk.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    const manifest = await get("/_oa/react-v1/manifest.json", ON);
    expect(manifest.headers.get("cache-control")).toBe(
      "public, max-age=300, must-revalidate",
    );
    const css = await get("/_oa/react-v1/styles-def456.css", ON);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
  });

  it("serves only files the manifest lists; no traversal, no SPA fallback", async () => {
    for (const p of [
      "/_oa/react-v1/orphan.js",
      "/_oa/react-v1/nope.js",
      "/_oa/react-v1/",
      "/_oa/react-v1/..%2Fmanifest.json",
      "/_oa/react-v1/a/b.js",
    ]) {
      const r = await get(p, ON);
      expect(r.status, p).toBe(404);
      expect(r.headers.get("content-type")).not.toContain("text/html");
    }
  });

  it("404s when the bundle is not deployed", async () => {
    const r = await contentCall(
      "/_oa/react-v1/boot.js",
      undefined,
      fakeAssets().fetcher,
      ON,
    );
    expect(r.status).toBe(404);
  });
});

describe("custom-domain site /_oa/react-v1/", () => {
  const HOST = "react-site.example.com";
  const site = (path: string, over: object, method = "GET") =>
    callWorker(
      new Request(`https://${HOST}${path}`, { method }),
      E({ SITE_HOSTS: HOST, ASSETS: fakeAssets(files).fetcher, ...over }),
    );

  it("404s with the flag off", async () => {
    const r = await site("/_oa/react-v1/boot.js", OFF);
    expect(r.status).toBe(404);
  });

  it("serves the bundle with the flag on, without any cookie", async () => {
    const r = await site("/_oa/react-v1/boot.js", ON);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("/*boot*/");
    expect(r.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("set-cookie")).toBeNull();
    const chunk = await site(`/_oa/react-v1/${CHUNK}`, ON);
    // v1 is frozen and unhashed: chunks revalidate like the entry, so a cached
    // boot.js never names a chunk a deploy removed (#4263).
    expect(chunk.headers.get("cache-control")).toBe(
      "public, max-age=300, must-revalidate",
    );
  });

  it("does not serve unlisted files or other methods", async () => {
    expect((await site("/_oa/react-v1/orphan.js", ON)).status).toBe(404);
    expect((await site("/_oa/react-v1/boot.js", ON, "POST")).status).not.toBe(
      200,
    );
  });
});
