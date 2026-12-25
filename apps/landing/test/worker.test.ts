import { describe, expect, it, vi } from "vitest";
import worker, {
  type LandingWorkerEnv,
  parseByteRange,
  parseVideoKey,
  type VideoR2Bucket,
} from "../src/worker";

function streamFromBytes(bytes: Uint8Array, onCancel?: () => void) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });
}

function createMemoryBucket(
  files: Record<string, { bytes: Uint8Array; etag?: string }>,
): { bucket: VideoR2Bucket; cancels: number; calls: string[] } {
  const state = { cancels: 0, calls: [] as string[] };
  const bucket: VideoR2Bucket = {
    async head(key) {
      state.calls.push(`head:${key}`);
      const entry = files[key];
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.byteLength,
        httpEtag: entry.etag ?? `"etag-${key}"`,
      };
    },
    async get(key, options) {
      state.calls.push(`get:${key}`);
      const entry = files[key];
      if (!entry) return null;
      const offset = options?.range?.offset ?? 0;
      const length = options?.range?.length ?? entry.bytes.byteLength - offset;
      const slice = entry.bytes.subarray(offset, offset + length);
      const etag = entry.etag ?? `"etag-${key}"`;
      const raw = etag.replace(/^W\//, "").replace(/^"|"$/g, "");
      if (
        options?.onlyIf?.etagMatches &&
        options.onlyIf.etagMatches !== raw &&
        options.onlyIf.etagMatches !== etag
      ) {
        return {
          key,
          size: entry.bytes.byteLength,
          etag: raw,
          httpEtag: etag,
        };
      }
      return {
        key,
        size: entry.bytes.byteLength,
        etag: raw,
        httpEtag: etag,
        body: streamFromBytes(slice, () => {
          state.cancels++;
        }),
      };
    },
  };
  return {
    bucket,
    ...state,
    get cancels() {
      return state.cancels;
    },
    get calls() {
      return state.calls;
    },
  };
}

const enc = (text: string) => new TextEncoder().encode(text);

describe("parseVideoKey", () => {
  it("accepts valid video, caption, poster, and manifest paths", () => {
    expect(parseVideoKey("/videos/v1/light/launch/video.mp4")).toBe(
      "v1/light/launch/video.mp4",
    );
    expect(parseVideoKey("/videos/v1/dark/setup/captions.en.vtt")).toBe(
      "v1/dark/setup/captions.en.vtt",
    );
    expect(parseVideoKey("/videos/v1/light/formats/poster.png")).toBe(
      "v1/light/formats/poster.png",
    );
    expect(parseVideoKey("/videos/v1/light/formats/poster.webp")).toBe(
      "v1/light/formats/poster.webp",
    );
    expect(parseVideoKey("/videos/v1/landing.json")).toBe("v1/landing.json");
  });

  it.each([
    "/videos",
    "/videos/",
    "/videos/../secret.mp4",
    "/videos/v1/../secret.mp4",
    "/videos/%2e%2e/secret.mp4",
    "/videos/v1%2fvideo.mp4",
    "/videos/v1/video.mp4%00.png",
    "/videos//v1/video.mp4",
    "/videos/v1/video.mp4/",
    "/videos/v1\\video.mp4",
    "/videos/.hidden.mp4",
    "/videos/v1/.env.json",
    "/videos/v1/foo..bar.mp4",
    "/videos/v1/UPPER.mp4",
    "/videos/v1/script.js",
    "/videos/v1/index.html",
    `/videos/${"a".repeat(260)}.mp4`,
  ])("rejects unsafe or non-allowlisted path %s", (path) => {
    expect(parseVideoKey(path)).toBeNull();
  });
});

describe("parseByteRange", () => {
  it("parses explicit, open-ended, clamped, and suffix byte ranges", () => {
    expect(parseByteRange("bytes=0-3", 10)).toEqual({
      ok: true,
      start: 0,
      end: 3,
    });
    expect(parseByteRange("bytes=4-", 10)).toEqual({
      ok: true,
      start: 4,
      end: 9,
    });
    expect(parseByteRange("bytes=4-999", 10)).toEqual({
      ok: true,
      start: 4,
      end: 9,
    });
    expect(parseByteRange("bytes=-4", 10)).toEqual({
      ok: true,
      start: 6,
      end: 9,
    });
    expect(parseByteRange("bytes=-50", 10)).toEqual({
      ok: true,
      start: 0,
      end: 9,
    });
  });

  it.each([
    ["bytes=10-12", 10],
    ["bytes=5-2", 10],
    ["bytes=0-1, 2-3", 10],
    ["items=0-3", 10],
    ["bytes=-0", 10],
    ["bytes=abc-def", 10],
    ["bytes=0-0", 0],
  ])("rejects invalid range %s for size %d", (header, size) => {
    expect(parseByteRange(header, size)).toEqual({ ok: false });
  });
});

describe("landing worker /videos/* route", () => {
  it("serves 200 full responses with exact MIME types and cache headers", async () => {
    const mp4 = enc("0123456789abcdef");
    const vtt = enc("WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nHello.\n");
    const png = new Uint8Array([137, 80, 78, 71]);
    const webp = enc("RIFFWEBP");
    const manifest = enc('{"launch":{"title":"Picnic"}}');

    const { bucket } = createMemoryBucket({
      "v1/light/launch/video.mp4": { bytes: mp4 },
      "v1/light/launch/captions.en.vtt": { bytes: vtt },
      "v1/light/launch/poster.png": { bytes: png },
      "v1/light/launch/poster.webp": { bytes: webp },
      "v1/landing.json": { bytes: manifest },
    });
    const env: LandingWorkerEnv = { VIDEOS_BUCKET: bucket };

    const cases = [
      [
        "/videos/v1/light/launch/video.mp4",
        "video/mp4",
        "public, max-age=31536000, immutable",
        mp4.byteLength,
      ],
      [
        "/videos/v1/light/launch/captions.en.vtt",
        "text/vtt; charset=utf-8",
        "public, max-age=31536000, immutable",
        vtt.byteLength,
      ],
      [
        "/videos/v1/light/launch/poster.png",
        "image/png",
        "public, max-age=31536000, immutable",
        png.byteLength,
      ],
      [
        "/videos/v1/light/launch/poster.webp",
        "image/webp",
        "public, max-age=31536000, immutable",
        webp.byteLength,
      ],
      [
        "/videos/v1/landing.json",
        "application/json",
        "public, max-age=300",
        manifest.byteLength,
      ],
    ] as const;

    for (const [path, mime, cache, size] of cases) {
      const res = await worker.fetch(
        new Request(`https://open-artifacts.com${path}`),
        env,
      );
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type"), path).toBe(mime);
      expect(res.headers.get("cache-control"), path).toBe(cache);
      expect(res.headers.get("accept-ranges"), path).toBe("bytes");
      expect(res.headers.get("content-length"), path).toBe(String(size));
      expect(res.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(res.headers.get("cross-origin-resource-policy"), path).toBe(
        "same-site",
      );
      expect(res.headers.get("vary"), path).toBe("Origin");
      expect(res.headers.get("access-control-allow-origin"), path).toBeNull();
      expect((await res.arrayBuffer()).byteLength, path).toBe(size);
    }
  });

  it("supports HEAD, 206 Partial Content ranges, and 416 invalid ranges for MP4", async () => {
    const mp4 = enc("0123456789abcdef");
    const { bucket } = createMemoryBucket({
      "v1/dark/launch/video.mp4": { bytes: mp4, etag: '"mp4-v1"' },
    });
    const env: LandingWorkerEnv = { VIDEOS_BUCKET: bucket };
    const url = "https://open-artifacts.com/videos/v1/dark/launch/video.mp4";

    const head = await worker.fetch(new Request(url, { method: "HEAD" }), env);
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("video/mp4");
    expect(head.headers.get("content-length")).toBe("16");
    expect(head.headers.get("accept-ranges")).toBe("bytes");
    expect(await head.text()).toBe("");

    const partial = await worker.fetch(
      new Request(url, { headers: { Range: "bytes=2-5" } }),
      env,
    );
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-type")).toBe("video/mp4");
    expect(partial.headers.get("accept-ranges")).toBe("bytes");
    expect(partial.headers.get("content-range")).toBe("bytes 2-5/16");
    expect(partial.headers.get("content-length")).toBe("4");
    expect(await partial.text()).toBe("2345");

    const suffix = await worker.fetch(
      new Request(url, { headers: { Range: "bytes=-4" } }),
      env,
    );
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe("bytes 12-15/16");
    expect(await suffix.text()).toBe("cdef");

    const invalid = await worker.fetch(
      new Request(url, { headers: { Range: "bytes=99-120" } }),
      env,
    );
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("content-range")).toBe("bytes */16");
    expect(invalid.headers.get("accept-ranges")).toBe("bytes");
  });

  it("returns 304 Not Modified on matching ETag and cancels the R2 body stream", async () => {
    const store = createMemoryBucket({
      "v1/light/launch/captions.en.vtt": {
        bytes: enc("WEBVTT\n"),
        etag: '"vtt-1"',
      },
    });
    const res = await worker.fetch(
      new Request(
        "https://open-artifacts.com/videos/v1/light/launch/captions.en.vtt",
        { headers: { "If-None-Match": '"vtt-1"' } },
      ),
      { VIDEOS_BUCKET: store.bucket },
    );
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe('"vtt-1"');
    expect(store.cancels).toBe(1);
  });

  it("fails closed with 404 when VIDEOS_BUCKET binding is absent or object is missing", async () => {
    const noBucket = await worker.fetch(
      new Request(
        "https://open-artifacts.com/videos/v1/light/launch/video.mp4",
      ),
      {},
    );
    expect(noBucket.status).toBe(404);
    expect(noBucket.headers.get("cache-control")).toBe("no-store");

    const { bucket } = createMemoryBucket({});
    const missing = await worker.fetch(
      new Request(
        "https://open-artifacts.com/videos/v1/light/launch/video.mp4",
      ),
      { VIDEOS_BUCKET: bucket },
    );
    expect(missing.status).toBe(404);
  });

  it("rejects path traversal and non-GET/HEAD methods without touching R2", async () => {
    const store = createMemoryBucket({
      "v1/light/launch/video.mp4": { bytes: enc("ok") },
    });
    const env: LandingWorkerEnv = { VIDEOS_BUCKET: store.bucket };

    for (const badPath of [
      "/videos/..%2fsecret.mp4",
      "/videos/v1/../../../etc/passwd.mp4",
      "/videos/v1/evil.js",
      "/videos",
    ]) {
      const res = await worker.fetch(
        new Request(`https://open-artifacts.com${badPath}`),
        env,
      );
      expect(res.status, badPath).toBe(404);
    }
    expect(store.calls).toEqual([]);

    const post = await worker.fetch(
      new Request(
        "https://open-artifacts.com/videos/v1/light/launch/video.mp4",
        {
          method: "POST",
        },
      ),
      env,
    );
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
    expect(store.calls).toEqual([]);
  });

  it("allows CORS only for docs.open-artifacts.com and delegates non-video paths to ASSETS", async () => {
    const { bucket } = createMemoryBucket({
      "v1/light/setup/captions.en.vtt": { bytes: enc("WEBVTT\n") },
    });
    const assetFetch = vi.fn(async () => new Response("home", { status: 200 }));
    const env: LandingWorkerEnv = {
      VIDEOS_BUCKET: bucket,
      ASSETS: { fetch: assetFetch },
    };

    const docsOrigin = await worker.fetch(
      new Request(
        "https://open-artifacts.com/videos/v1/light/setup/captions.en.vtt",
        { headers: { Origin: "https://docs.open-artifacts.com" } },
      ),
      env,
    );
    expect(docsOrigin.headers.get("access-control-allow-origin")).toBe(
      "https://docs.open-artifacts.com",
    );
    expect(docsOrigin.headers.get("vary")).toBe("Origin");

    const otherOrigin = await worker.fetch(
      new Request(
        "https://open-artifacts.com/videos/v1/light/setup/captions.en.vtt",
        { headers: { Origin: "https://evil.example" } },
      ),
      env,
    );
    expect(otherOrigin.headers.get("access-control-allow-origin")).toBeNull();
    expect(otherOrigin.headers.get("vary")).toBe("Origin");

    const noOrigin = await worker.fetch(
      new Request(
        "https://open-artifacts.com/videos/v1/light/setup/captions.en.vtt",
      ),
      env,
    );
    expect(noOrigin.headers.get("access-control-allow-origin")).toBeNull();
    expect(noOrigin.headers.get("vary")).toBe("Origin");

    const home = await worker.fetch(
      new Request("https://open-artifacts.com/"),
      env,
    );
    expect(home.status).toBe(200);
    expect(await home.text()).toBe("home");
    expect(assetFetch).toHaveBeenCalledTimes(1);
  });

  it("evaluates If-None-Match on HEAD and If-Range on 206 range requests", async () => {
    const mp4 = enc("0123456789abcdef");
    const { bucket } = createMemoryBucket({
      "v1/light/launch/video.mp4": { bytes: mp4, etag: '"mp4-v1"' },
    });
    const env: LandingWorkerEnv = { VIDEOS_BUCKET: bucket };
    const url = "https://open-artifacts.com/videos/v1/light/launch/video.mp4";

    const headNotModified = await worker.fetch(
      new Request(url, {
        method: "HEAD",
        headers: { "If-None-Match": '"mp4-v1"' },
      }),
      env,
    );
    expect(headNotModified.status).toBe(304);
    expect(headNotModified.headers.get("etag")).toBe('"mp4-v1"');
    expect(headNotModified.headers.get("vary")).toBe("Origin");

    const headChanged = await worker.fetch(
      new Request(url, {
        method: "HEAD",
        headers: { "If-None-Match": '"mp4-old"' },
      }),
      env,
    );
    expect(headChanged.status).toBe(200);
    expect(headChanged.headers.get("content-length")).toBe("16");

    const matchingIfRange = await worker.fetch(
      new Request(url, {
        headers: { Range: "bytes=0-3", "If-Range": '"mp4-v1"' },
      }),
      env,
    );
    expect(matchingIfRange.status).toBe(206);
    expect(matchingIfRange.headers.get("content-range")).toBe("bytes 0-3/16");
    expect(await matchingIfRange.text()).toBe("0123");

    const mismatchedIfRange = await worker.fetch(
      new Request(url, {
        headers: { Range: "bytes=0-3", "If-Range": '"mp4-old"' },
      }),
      env,
    );
    expect(mismatchedIfRange.status).toBe(200);
    expect(mismatchedIfRange.headers.get("content-range")).toBeNull();
    expect(await mismatchedIfRange.text()).toBe("0123456789abcdef");

    const weakIfRange = await worker.fetch(
      new Request(url, {
        headers: { Range: "bytes=0-3", "If-Range": 'W/"mp4-v1"' },
      }),
      env,
    );
    expect(weakIfRange.status).toBe(200);
    expect(await weakIfRange.text()).toBe("0123456789abcdef");
  });

  it("guards 206 against ETag/size TOCTOU drift and cancels drifted streams", async () => {
    const v1 = enc("0123456789abcdef");
    const v2 = enc("ABCDEFGHIJKLMNOPQRST");
    let driftedCancels = 0;
    const seenOnlyIf: Array<string | undefined> = [];

    // Case 1: real R2 returns no body when onlyIf.etagMatches fails after overwrite.
    let calls = 0;
    const onlyIfBucket: VideoR2Bucket = {
      async head(key) {
        return { key, size: v1.byteLength, etag: "v1", httpEtag: '"v1"' };
      },
      async get(key, options) {
        calls++;
        seenOnlyIf.push(options?.onlyIf?.etagMatches);
        if (options?.range) {
          return { key, size: v2.byteLength, etag: "v2", httpEtag: '"v2"' };
        }
        return {
          key,
          size: v2.byteLength,
          etag: "v2",
          httpEtag: '"v2"',
          body: streamFromBytes(v2),
        };
      },
    };
    const res1 = await worker.fetch(
      new Request(
        "https://open-artifacts.com/videos/v1/light/launch/video.mp4",
        { headers: { Range: "bytes=0-3" } },
      ),
      { VIDEOS_BUCKET: onlyIfBucket },
    );
    expect(seenOnlyIf[0]).toBe("v1");
    expect(calls).toBe(2);
    expect(res1.status).toBe(200);
    expect(res1.headers.get("etag")).toBe('"v2"');
    expect(res1.headers.get("content-length")).toBe(String(v2.byteLength));
    expect(await res1.text()).toBe("ABCDEFGHIJKLMNOPQRST");

    // Case 2: provider ignores onlyIf and returns a drifted body -> cancel & fallback to 200.
    const driftBucket: VideoR2Bucket = {
      async head(key) {
        return { key, size: v1.byteLength, etag: "v1", httpEtag: '"v1"' };
      },
      async get(key, options) {
        if (options?.range) {
          return {
            key,
            size: v2.byteLength,
            etag: "v2",
            httpEtag: '"v2"',
            body: streamFromBytes(v2.subarray(0, 4), () => {
              driftedCancels++;
            }),
          };
        }
        return {
          key,
          size: v2.byteLength,
          etag: "v2",
          httpEtag: '"v2"',
          body: streamFromBytes(v2),
        };
      },
    };
    const res2 = await worker.fetch(
      new Request(
        "https://open-artifacts.com/videos/v1/light/launch/video.mp4",
        { headers: { Range: "bytes=0-3" } },
      ),
      { VIDEOS_BUCKET: driftBucket },
    );
    expect(driftedCancels).toBe(1);
    expect(res2.status).toBe(200);
    expect(res2.headers.get("etag")).toBe('"v2"');
    expect(await res2.text()).toBe("ABCDEFGHIJKLMNOPQRST");
  });

  it("converts R2 (10039) range errors into 416 Range Not Satisfiable", async () => {
    let headCount = 0;
    const shrunkBucket: VideoR2Bucket = {
      async head(key) {
        headCount++;
        // First head sees 16 bytes; second head after 10039 sees shrunk 4-byte object.
        return {
          key,
          size: headCount === 1 ? 16 : 4,
          etag: headCount === 1 ? "v1" : "v2",
          httpEtag: headCount === 1 ? '"v1"' : '"v2"',
        };
      },
      async get() {
        throw new Error("The requested range is not satisfiable (10039)");
      },
    };

    const res = await worker.fetch(
      new Request(
        "https://open-artifacts.com/videos/v1/light/launch/video.mp4",
        { headers: { Range: "bytes=8-15" } },
      ),
      { VIDEOS_BUCKET: shrunkBucket },
    );
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */4");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
  });
});
