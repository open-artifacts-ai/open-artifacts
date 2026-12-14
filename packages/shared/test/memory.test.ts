import { describe, expect, it } from "vitest";
import {
  checkMemoryCaps,
  ERROR_CODES,
  ForgetMemoryInputSchema,
  isMemoryResource,
  LoadMemoryInputSchema,
  MCP_PATH,
  MEMORY_LIMITS,
  MEMORY_MCP_PATH,
  MemoryReadInputSchema,
  newId,
  normalizeProjectKey,
  ProjectKeySchema,
  resourceEndpointPath,
  SaveMemoryInputSchema,
  STATUS_FOR,
} from "../src/index.js";

describe("ProjectKeySchema", () => {
  const ok = (k: string) => ProjectKeySchema.safeParse(k).success;
  it("accepts host/owner/repo and up to 5 segments", () => {
    expect(ok("github.com/acme/widgets")).toBe(true);
    expect(ok("a/b/c/d/e")).toBe(true);
    expect(ok("x")).toBe(true);
  });
  it("refuses empty, long, 6 segments, upper case, dot segments, bad characters", () => {
    for (const k of [
      "",
      `a/${"b".repeat(200)}`,
      "a/b/c/d/e/f",
      "GitHub.com/a/b",
      "a/./b",
      "a/../b",
      "..",
      ".",
      "a//b",
      "/a",
      "a/",
      "a/~b",
      "a b",
    ])
      expect(ok(k), k).toBe(false);
  });
  it("accepts exactly 200 characters", () => {
    expect(ok("a".repeat(200))).toBe(true);
    expect(ok("a".repeat(201))).toBe(false);
  });
});

describe("normalizeProjectKey", () => {
  it("makes the same repo equal across forms, lower-casing the whole key", () => {
    const forms = [
      "git@github.com:Acme/Widgets.git",
      "https://github.com/acme/widgets",
      "https://github.com/acme/widgets.git",
      "ssh://git@github.com/acme/widgets.git",
      "https://user:tok@GitHub.com/acme/widgets/",
      "ssh://git@github.com:2222/Acme/Widgets.git",
      "git+ssh://git@github.com/acme/widgets.git",
      "git@github.com:acme/widgets.git/",
    ];
    expect(new Set(forms.map(normalizeProjectKey))).toEqual(
      new Set(["github.com/acme/widgets"]),
    );
  });
  it("scp and https agree on `.` segments", () => {
    expect(normalizeProjectKey("git@github.com:acme/./widgets")).toBe(
      "github.com/acme/widgets",
    );
    expect(normalizeProjectKey("https://github.com/acme/./widgets")).toBe(
      "github.com/acme/widgets",
    );
  });
  it("single-label, IP and localhost hosts normalize", () => {
    const want: Record<string, string> = {
      "git@gitserver:team/widgets.git": "gitserver/team/widgets",
      "ssh://git@10.0.0.5/team/widgets.git": "10.0.0.5/team/widgets",
      "https://localhost:3000/team/widgets": "localhost/team/widgets",
    };
    for (const [r, w] of Object.entries(want))
      expect(normalizeProjectKey(r), r).toBe(w);
  });
  it("returns null for local paths, junk and non-remotes", () => {
    for (const u of [
      "/Users/me/repo",
      "../x",
      "file:///tmp/x",
      "",
      "not a url",
      "foo:bar",
      "C:\\Users\\x",
      "C:/x/y",
    ])
      expect(normalizeProjectKey(u), u).toBeNull();
  });
  it("strips at most one .git so distinct bare repos stay distinct", () => {
    const a = normalizeProjectKey("https://h.com/team/widgets.git");
    const b = normalizeProjectKey("https://h.com/team/widgets.git.git");
    const c = normalizeProjectKey("git@h.com:team/widgets.git.git");
    expect(a).toBe("h.com/team/widgets");
    expect(b).toBe("h.com/team/widgets.git");
    expect(c).toBe(b);
    expect(b).not.toBe(a);
    expect(normalizeProjectKey("https://h.com/team/widgets.GIT")).toBe(a);
  });
  it("refuses every protocol outside the allow list, in any case", () => {
    for (const u of [
      "FILE://host/team/widgets",
      "File://host/team/widgets",
      "file://host/team/widgets",
      "file:///tmp/x",
      "FILE:///tmp/x",
      "FILE:/tmp/x",
      "ftp://host/team/widgets",
      "javascript://host/team/widgets",
      "data://host/team/widgets",
      "git+file://host/team/widgets",
    ])
      expect(normalizeProjectKey(u), u).toBeNull();
    for (const u of [
      "HTTPS://h.com/team/widgets",
      "HTTP://h.com/team/widgets",
      "SSH://git@h.com/team/widgets",
      "GIT://h.com/team/widgets",
      "GIT+SSH://git@h.com/team/widgets",
    ])
      expect(normalizeProjectKey(u), u).toBe("h.com/team/widgets");
  });
  it("refuses rather than rewrites: .. segments, host only, bad characters", () => {
    for (const u of [
      "https://github.com/acme/../widgets",
      "git@github.com:acme/../widgets",
      "https://github.com/",
      "https://github.com/acme/wid gets",
      "ssh://git@github.com/~alice/widgets.git",
      "https://github.com/acme/wid%gets",
      "https://github.com/o/%2e%2e/r",
      "https://github.com/o/%2E/r",
      "https://git\nhub.com/o/r",
      "https://github.com/o/r\tx",
      "https://github.com/o/re\u0000po",
    ])
      expect(normalizeProjectKey(u), u).toBeNull();
  });
  it("never truncates: more than 5 segments or over 200 characters is null", () => {
    expect(normalizeProjectKey("https://h.com/a/b/c/d/e")).toBeNull();
    expect(
      normalizeProjectKey(`https://github.com/acme/${"x".repeat(200)}`),
    ).toBeNull();
    expect(normalizeProjectKey("https://h.com/a/b/c/d")).toBe("h.com/a/b/c/d");
  });
  it("every non-null result passes ProjectKeySchema", () => {
    const k = normalizeProjectKey("git@GitHub.com:Acme/My_Repo.git");
    expect(k).toBe("github.com/acme/my_repo");
    expect(ProjectKeySchema.safeParse(k).success).toBe(true);
  });
});

describe("memory tool inputs", () => {
  it("load takes an optional project key and nothing else", () => {
    expect(LoadMemoryInputSchema.safeParse({}).success).toBe(true);
    expect(
      LoadMemoryInputSchema.safeParse({ project: "github.com/a/b" }).success,
    ).toBe(true);
    expect(LoadMemoryInputSchema.safeParse({ project: "A/B" }).success).toBe(
      false,
    );
    expect(LoadMemoryInputSchema.safeParse({ extra: 1 }).success).toBe(false);
  });
  it("forget needs an id and an expectedVersion >= 1; reason <= 200", () => {
    const id = newId();
    const parse = (v: object) => ForgetMemoryInputSchema.safeParse(v).success;
    expect(parse({ id: "not an id", expectedVersion: 1 })).toBe(false);
    expect(parse({ id, expectedVersion: 0 })).toBe(false);
    expect(parse({ id, expectedVersion: 1.5 })).toBe(false);
    expect(parse({ id, expectedVersion: 1 })).toBe(true);
    expect(parse({ id, expectedVersion: 1, reason: "x".repeat(201) })).toBe(
      false,
    );
  });
});

describe("memory error codes", () => {
  it("are registered with their statuses", () => {
    const want = {
      memory_folder: 403,
      similar_exists: 409,
      project_unbound: 400,
      memory_full: 409,
    } as const;
    for (const [c, s] of Object.entries(want)) {
      expect(ERROR_CODES).toContain(c);
      expect(STATUS_FOR[c as keyof typeof want]).toBe(s);
    }
    expect(ERROR_CODES).not.toContain("shared_folder");
    expect(ERROR_CODES).not.toContain("name_taken");
  });
});

describe("checkMemoryCaps", () => {
  const item = (id: string, bytes: number) => ({ id, title: id, bytes });
  const cand = (bytes: number, scope: "project" | "global" = "project") => ({
    title: "t",
    bytes,
    scope,
  });
  const ITEM = MEMORY_LIMITS.itemBytes;
  const SCOPE = MEMORY_LIMITS.projectBytes;
  it("limits are the agreed numbers (Leo's 2026-12-11 directive: 100,000 chars always-on)", () => {
    expect(MEMORY_LIMITS).toEqual({
      alwaysOnChars: 100_000,
      itemBytes: 16_384,
      projectBytes: 262_144,
      globalBytes: 262_144,
      scopeItems: 100,
      titleMax: 80,
      summaryMax: 200,
    });
    // 100,000 chars (~25,000 tokens at 4 chars per token); 16 KB per item;
    // 256 KB per scope.
    expect(MEMORY_LIMITS.alwaysOnChars).toBe(25_000 * 4);
    expect(MEMORY_LIMITS.itemBytes).toBe(16 * 1024);
    expect(MEMORY_LIMITS.globalBytes).toBe(256 * 1024);
    expect(MEMORY_LIMITS.projectBytes).toBe(MEMORY_LIMITS.globalBytes);
    // A scope holds exactly 16 full-size items.
    expect(SCOPE / ITEM).toBe(16);
  });
  it("ok at the boundaries", () => {
    expect(checkMemoryCaps([], cand(ITEM))).toEqual({
      ok: true,
      totalBytes: ITEM,
    });
    expect(checkMemoryCaps([item("a", SCOPE - 10)], cand(10)).ok).toBe(true);
    expect(
      checkMemoryCaps([item("a", SCOPE - 10)], cand(10, "global")).ok,
    ).toBe(true);
  });
  it("too_large past one item, even when the scope is empty", () => {
    expect(checkMemoryCaps([], cand(ITEM + 1))).toEqual({
      ok: false,
      code: "too_large",
      bytes: ITEM + 1,
      limit: 16_384,
    });
    // The old 4 KB cap no longer refuses a 4,097-byte item.
    expect(checkMemoryCaps([], cand(4097)).ok).toBe(true);
  });
  it("memory_full names the largest items, biggest first, and truncates nothing", () => {
    const existing = [
      item("a", 16_000),
      ...Array.from({ length: 15 }, (_, i) => item(`f${i}`, ITEM - 1)),
      item("b", ITEM),
      item("c", 100),
    ];
    const total = existing.reduce((n, i) => n + i.bytes, 0) + 100;
    const r = checkMemoryCaps(existing, cand(100));
    expect(r).toMatchObject({
      ok: false,
      code: "memory_full",
      totalBytes: total,
    });
    if (r.ok || r.code !== "memory_full") throw new Error("expected full");
    expect(r.largest.map((i) => i.id)).toEqual(["b", "f0", "f1"]);
    expect(r.limit).toBe(262_144);
  });
  it("an update counts the new size in place of the old", () => {
    // 16 full items: exactly the 262,144-byte scope cap.
    const full = Array.from({ length: 16 }, (_, i) =>
      item(i === 0 ? "a" : `x${String(i).padStart(2, "0")}`, ITEM),
    );
    expect(full.reduce((n, i) => n + i.bytes, 0)).toBe(SCOPE);
    // Replacing "a" with the same size still fits.
    expect(checkMemoryCaps(full, cand(ITEM), "a").ok).toBe(true);
    // A new item does not fit.
    expect(checkMemoryCaps(full, cand(1)).ok).toBe(false);
    // Shrinking "a" makes room.
    expect(checkMemoryCaps(full, cand(1), "a").ok).toBe(true);
    // 10 bytes short of the cap: "g" may grow by 10, not by 11.
    const nearly = [...full.slice(0, -1), item("g", ITEM - 10)];
    expect(checkMemoryCaps(nearly, cand(ITEM), "g").ok).toBe(true);
    expect(checkMemoryCaps(nearly, cand(11)).ok).toBe(false);
    // The replaced item is never named as one to merge.
    const r = checkMemoryCaps([...nearly, item("h", 20)], cand(ITEM), "g");
    if (r.ok || r.code !== "memory_full") throw new Error("expected full");
    expect(r.largest.map((i) => i.id)).not.toContain("g");
  });
  it("global scope uses the global cap", () => {
    expect(
      checkMemoryCaps([item("a", MEMORY_LIMITS.globalBytes)], cand(1, "global"))
        .ok,
    ).toBe(false);
    expect(
      checkMemoryCaps(
        [item("a", MEMORY_LIMITS.globalBytes - 1)],
        cand(1, "global"),
      ),
    ).toEqual({ ok: true, totalBytes: MEMORY_LIMITS.globalBytes });
  });
  it("enforces the 100-item per-scope limit alongside the byte cap", () => {
    const ninetyNine = Array.from({ length: 99 }, (_, i) =>
      item(`m${String(i).padStart(3, "0")}`, 10),
    );
    // 100th item fits cleanly
    expect(checkMemoryCaps(ninetyNine, cand(10, "global"))).toEqual({
      ok: true,
      totalBytes: 1000,
    });
    const hundred = [...ninetyNine, item("m099", 10)];
    // 101st new item is rejected cleanly with memory_full even when bytes are well below the byte cap
    const over = checkMemoryCaps(hundred, cand(10, "global"));
    expect(over).toMatchObject({
      ok: false,
      code: "memory_full",
      totalBytes: 1010,
      limit: MEMORY_LIMITS.globalBytes,
      totalItems: 101,
      itemLimit: MEMORY_LIMITS.scopeItems,
    });
    // Updating an existing item at 100 items still fits
    expect(checkMemoryCaps(hundred, cand(20, "global"), "m050")).toEqual({
      ok: true,
      totalBytes: 1010,
    });
  });
});

describe("SaveMemoryInputSchema", () => {
  const ok = { title: "t", summary: "s", body: "b" };
  const id = "a".repeat(16);
  it("takes a new item, update with version, alwaysOn (global only), sources and ttl", () => {
    expect(SaveMemoryInputSchema.safeParse(ok).success).toBe(true);
    expect(
      SaveMemoryInputSchema.safeParse({ ...ok, id, expectedVersion: 1 })
        .success,
    ).toBe(true);
    expect(
      SaveMemoryInputSchema.safeParse({ ...ok, alwaysOn: true }).success,
    ).toBe(true);
    expect(
      SaveMemoryInputSchema.safeParse({
        ...ok,
        ttl: 3600,
        sources: [
          { kind: "artifact", id, version: 2, label: "design doc" },
          { kind: "thread", artifactId: id, threadId: "t1" },
          { kind: "decision", artifactId: id, threadId: "t1", commentId: "c1" },
          { kind: "url", url: "https://example.com/pr/1", label: "PR #1" },
        ],
      }).success,
    ).toBe(true);
    expect(SaveMemoryInputSchema.safeParse({ ...ok, ttl: null }).success).toBe(
      true,
    );
  });
  it("#4446: accepts alwaysOn with a project", () => {
    for (const alwaysOn of [true, false])
      expect(
        SaveMemoryInputSchema.safeParse({
          ...ok,
          project: "github.com/o/r",
          alwaysOn,
        }).success,
      ).toBe(true);
  });

  it("refuses invalid sources/ttl, id without version, version without id, and multi-line summary", () => {
    for (const bad of [
      { ...ok, ttl: 0 },
      { ...ok, ttl: -5 },
      { ...ok, sources: [{ kind: "url", url: "javascript:alert(1)" }] },
      { ...ok, id },
      { ...ok, expectedVersion: 1 },
      { ...ok, summary: "a\nb" },
    ])
      expect(SaveMemoryInputSchema.safeParse(bad).success).toBe(false);
  });
});

describe("MemoryReadInputSchema pointer alignment", () => {
  const id = newId();
  it("accepts exact memory_search pointer shapes (id and artifactId) and refuses missing or mismatched ids", () => {
    for (const good of [
      { kind: "memory", id, version: 1 },
      { kind: "artifact", id, version: 2 },
      { kind: "artifact", artifactId: id, version: 2 },
      { kind: "thread", artifactId: id, threadId: "t1", commentId: "c1" },
      { kind: "decision", artifactId: id, threadId: "t1", commentId: "c1" },
      { kind: "decision", id, threadId: "t1", commentId: "c1" },
      { kind: "artifact", id, artifactId: id, version: 1 },
    ]) {
      expect(MemoryReadInputSchema.safeParse(good).success).toBe(true);
    }
    for (const bad of [
      { kind: "artifact" },
      { kind: "artifact", id, artifactId: newId() },
      { kind: "decision", artifactId: id },
      { kind: "thread", artifactId: id },
    ]) {
      expect(MemoryReadInputSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("OAuth memory resource helpers (#3846)", () => {
  it("distinguishes /memory/mcp from /mcp across paths, full URLs, arrays, and legacy grants", () => {
    expect(isMemoryResource(undefined)).toBe(false);
    expect(isMemoryResource(MCP_PATH)).toBe(false);
    expect(isMemoryResource("https://artifacts.leourbina.com/mcp")).toBe(false);
    expect(isMemoryResource(MEMORY_MCP_PATH)).toBe(true);
    expect(isMemoryResource("https://artifacts.leourbina.com/memory/mcp")).toBe(
      true,
    );
    expect(
      isMemoryResource(["https://artifacts.leourbina.com/memory/mcp/"]),
    ).toBe(true);
    expect(resourceEndpointPath(undefined)).toBe(MCP_PATH);
    expect(resourceEndpointPath("https://artifacts.leourbina.com/mcp")).toBe(
      MCP_PATH,
    );
    expect(
      resourceEndpointPath("https://artifacts.leourbina.com/memory/mcp"),
    ).toBe(MEMORY_MCP_PATH);
  });
});
