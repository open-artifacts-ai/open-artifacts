import { describe, expect, it } from "vitest";
import {
  getLastFolderId,
  getUrlArtifactMapping,
  type StorageLike,
  setLastFolderId,
  setUrlArtifactMapping,
} from "../src/lib/storage.ts";
import {
  isSameOrigin,
  normalizePageUrl,
  urlArtifactKey,
  validateInstanceUrl,
} from "../src/lib/url.ts";

function createMemoryStorage(): StorageLike {
  const store = new Map<string, unknown>();
  return {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (store.has(k)) out[k] = store.get(k);
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        store.delete(k);
      }
    },
  };
}

describe("validateInstanceUrl", () => {
  it("accepts https:// URLs and strips paths/trailing slashes", () => {
    expect(validateInstanceUrl("https://artifacts.example.com/")).toBe(
      "https://artifacts.example.com",
    );
    expect(validateInstanceUrl("https://oa.internal:8443/some/path?x=1")).toBe(
      "https://oa.internal:8443",
    );
  });

  it("allows http:// only for localhost and 127.0.0.1", () => {
    expect(validateInstanceUrl("http://localhost:8787/")).toBe(
      "http://localhost:8787",
    );
    expect(validateInstanceUrl("http://127.0.0.1:3000")).toBe(
      "http://127.0.0.1:3000",
    );
  });

  it("rejects non-localhost http://, credentials, and non-http schemes", () => {
    expect(() => validateInstanceUrl("http://artifacts.example.com")).toThrow(
      /https:\/\//,
    );
    expect(() =>
      validateInstanceUrl("https://user:pass@artifacts.example.com"),
    ).toThrow(/credentials/);
    expect(() => validateInstanceUrl("javascript:alert(1)")).toThrow();
    expect(() => validateInstanceUrl("")).toThrow();
  });
});

describe("normalizePageUrl & v2 mapping", () => {
  it("strips fragments, tracking params, trailing slashes, and sorts remaining params", () => {
    const a = normalizePageUrl(
      "https://Example.COM:443/docs/intro/?utm_source=twitter&b=2&a=1&fbclid=xyz#section-1",
    );
    const b = normalizePageUrl("https://example.com/docs/intro?a=1&b=2");
    expect(a).toBe("https://example.com/docs/intro?a=1&b=2");
    expect(a).toBe(b);
  });

  it("scopes normalizedUrl -> artifactId mappings per instance origin", async () => {
    const storage = createMemoryStorage();
    await setUrlArtifactMapping(
      "https://work.oa.example",
      "https://docs.example.com/guide/?utm_medium=email#top",
      {
        artifactId: "art_work_1",
        lastVersion: 1,
        title: "Guide",
        url: "https://work.oa.example/a/art_work_1",
        updatedAt: "2026-12-06T00:00:00Z",
      },
      storage,
    );

    // Same normalized URL on same instance matches for v2 update
    const hit = await getUrlArtifactMapping(
      "https://work.oa.example",
      "https://docs.example.com/guide",
      storage,
    );
    expect(hit?.artifactId).toBe("art_work_1");
    expect(hit?.lastVersion).toBe(1);

    // Different instance does NOT collide
    const miss = await getUrlArtifactMapping(
      "https://personal.oa.example",
      "https://docs.example.com/guide",
      storage,
    );
    expect(miss).toBeNull();
    expect(
      urlArtifactKey(
        "https://work.oa.example",
        "https://docs.example.com/guide",
      ),
    ).not.toBe(
      urlArtifactKey(
        "https://personal.oa.example",
        "https://docs.example.com/guide",
      ),
    );
  });

  it("remembers last used folder per instance", async () => {
    const storage = createMemoryStorage();
    await setLastFolderId("https://work.oa.example", "fld_123", storage);
    await setLastFolderId("https://personal.oa.example", "fld_999", storage);
    expect(await getLastFolderId("https://work.oa.example", storage)).toBe(
      "fld_123",
    );
    expect(await getLastFolderId("https://personal.oa.example", storage)).toBe(
      "fld_999",
    );
    await setLastFolderId("https://work.oa.example", null, storage);
    expect(
      await getLastFolderId("https://work.oa.example", storage),
    ).toBeNull();
  });

  it("checks strict same-origin matching", () => {
    expect(
      isSameOrigin(
        "https://artifacts.example.com",
        "https://artifacts.example.com/api/v1/artifacts",
      ),
    ).toBe(true);
    expect(
      isSameOrigin(
        "https://artifacts.example.com",
        "https://evil.example.com/api/v1/artifacts",
      ),
    ).toBe(false);
  });
});
