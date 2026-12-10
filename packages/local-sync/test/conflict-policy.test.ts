import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildConflictCopyName,
  decideSyncAction,
  writeConflictCopySafe,
} from "../src/conflict-policy.ts";
import { LocalSafetyError } from "../src/safety.ts";

describe("zero-diff-UI sync policy (Q5 yjs_plus_versions_no_diff_ui)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "oa-local-sync-conflict-"));
    tempDirs.push(dir);
    return dir;
  }

  it("routes Docs to Yjs CRDT merge, pulls brand-new remote files, and surfaces edit/delete conflicts", () => {
    // Unchanged -> noop
    expect(
      decideSyncAction({
        kind: "doc",
        baseHash: "h1",
        localHash: "h1",
        remoteHash: "h1",
        baseVersion: 2,
        remoteVersion: 2,
      }),
    ).toBe("noop");

    // Brand-new remote file (no base, no local) -> pull-new (never local-deleted!)
    expect(
      decideSyncAction({
        kind: "doc",
        baseHash: null,
        localHash: null,
        remoteHash: "h3",
        baseVersion: null,
        remoteVersion: 1,
      }),
    ).toBe("pull-new");

    // Brand-new local file (no base, no remote) -> upload-new-version
    expect(
      decideSyncAction({
        kind: "pdf",
        baseHash: null,
        localHash: "h2",
        remoteHash: null,
        baseVersion: null,
        remoteVersion: null,
      }),
    ).toBe("upload-new-version");

    // Doc changed on both sides -> automatic Yjs merge (never manual diff UI)
    expect(
      decideSyncAction({
        kind: "doc",
        baseHash: "h1",
        localHash: "h2",
        remoteHash: "h3",
        baseVersion: 2,
        remoteVersion: 3,
      }),
    ).toBe("yjs-merge");

    // Non-Yjs local-only edit -> upload new version to Version history
    expect(
      decideSyncAction({
        kind: "pdf",
        baseHash: "h1",
        localHash: "h2",
        remoteHash: "h1",
        baseVersion: 2,
        remoteVersion: 2,
      }),
    ).toBe("upload-new-version");

    // Non-Yjs remote-only edit -> pull remote version
    expect(
      decideSyncAction({
        kind: "html",
        baseHash: "h1",
        localHash: "h1",
        remoteHash: "h3",
        baseVersion: 2,
        remoteVersion: 3,
      }),
    ).toBe("pull-remote");

    // Non-Yjs simultaneous offline collision -> quiet sibling copy (zero manual diff UI)
    expect(
      decideSyncAction({
        kind: "pdf",
        baseHash: "h1",
        localHash: "h2",
        remoteHash: "h3",
        baseVersion: 2,
        remoteVersion: 3,
      }),
    ).toBe("quiet-sibling-copy");

    // Converged identical hashes on both sides -> noop
    expect(
      decideSyncAction({
        kind: "pdf",
        baseHash: "h1",
        localHash: "h2",
        remoteHash: "h2",
        baseVersion: 2,
        remoteVersion: 3,
      }),
    ).toBe("noop");

    // Clean deletions (other side unchanged from base)
    expect(
      decideSyncAction({
        kind: "html",
        baseHash: "h1",
        localHash: null,
        remoteHash: "h1",
        baseVersion: 2,
        remoteVersion: 2,
      }),
    ).toBe("local-deleted");

    expect(
      decideSyncAction({
        kind: "html",
        baseHash: "h1",
        localHash: "h1",
        remoteHash: null,
        baseVersion: 2,
        remoteVersion: null,
      }),
    ).toBe("remote-deleted");

    // Edit/delete conflicts must never silently collapse into deletes.
    expect(
      decideSyncAction({
        kind: "doc",
        baseHash: "h1",
        localHash: null,
        remoteHash: "h3",
        baseVersion: 2,
        remoteVersion: 3,
      }),
    ).toBe("edit-delete-conflict");

    expect(
      decideSyncAction({
        kind: "pdf",
        baseHash: "h1",
        localHash: "h2",
        remoteHash: null,
        baseVersion: 2,
        remoteVersion: null,
      }),
    ).toBe("edit-delete-conflict");
  });

  it("formats model-agnostic UTC conflict copy names preserving directories and clamping <= 255 UTF-8 bytes even with long extensions", () => {
    const at = new Date("2026-12-10T18:30:00.000Z");
    expect(buildConflictCopyName("finance/2027 Budget.pdf", at)).toBe(
      "finance/2027 Budget (conflict 2026-12-10 18-30).pdf",
    );
    expect(buildConflictCopyName("README", at)).toBe(
      "README (conflict 2026-12-10 18-30)",
    );
    expect(buildConflictCopyName("report.final.docx", at)).toBe(
      "report.final (conflict 2026-12-10 18-30).docx",
    );
    expect(() => buildConflictCopyName("../escape.pdf", at)).toThrow();
    expect(() => buildConflictCopyName("CON.pdf", at)).toThrow(
      LocalSafetyError,
    );

    // Long ASCII and multibyte UTF-8 stems are clamped to <= 255 UTF-8 bytes preserving extension.
    const longAscii = buildConflictCopyName(`${"A".repeat(240)}.pdf`, at, 99);
    expect(Buffer.byteLength(longAscii, "utf8")).toBeLessThanOrEqual(255);
    expect(longAscii.endsWith(" (99).pdf")).toBe(true);

    const longUtf8 = buildConflictCopyName(`${"日".repeat(100)}.pdf`, at, 2);
    expect(Buffer.byteLength(longUtf8, "utf8")).toBeLessThanOrEqual(255);
    expect(longUtf8.endsWith(" (2).pdf")).toBe(true);

    // Pathologically long extension still stays <= 255 UTF-8 bytes.
    const longExt = buildConflictCopyName(`a.${"x".repeat(260)}`, at, 99);
    expect(Buffer.byteLength(longExt, "utf8")).toBeLessThanOrEqual(255);
  });

  it("writes conflict copies atomically with deduplication and refuses parent and target symlinks", () => {
    const root = makeTempDir();
    const folder = join(root, "synced");
    const outside = join(root, "outside");
    mkdirSync(join(folder, "finance"), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const at = new Date("2026-12-10T18:30:00.000Z");
    const first = writeConflictCopySafe(
      folder,
      "finance/Budget.pdf",
      Buffer.from("version-a"),
      at,
    );
    expect(first).toBe("finance/Budget (conflict 2026-12-10 18-30).pdf");
    expect(readFileSync(join(folder, first), "utf8")).toBe("version-a");

    // Same-minute second collision gets (2) without overwriting the first.
    const second = writeConflictCopySafe(
      folder,
      "finance/Budget.pdf",
      Buffer.from("version-b"),
      at,
    );
    expect(second).toBe("finance/Budget (conflict 2026-12-10 18-30) (2).pdf");
    expect(readFileSync(join(folder, first), "utf8")).toBe("version-a");
    expect(readFileSync(join(folder, second), "utf8")).toBe("version-b");
    if (process.platform !== "win32") {
      expect(statSync(join(folder, first)).mode & 0o777).toBe(0o600);
    }

    // Very long stem writes and deduplicates cleanly without ENAMETOOLONG.
    const longRel = `finance/${"L".repeat(235)}.pdf`;
    const longCopy1 = writeConflictCopySafe(
      folder,
      longRel,
      Buffer.from("long-1"),
      at,
    );
    const longCopy2 = writeConflictCopySafe(
      folder,
      longRel,
      Buffer.from("long-2"),
      at,
    );
    expect(longCopy1).not.toBe(longCopy2);
    expect(readFileSync(join(folder, longCopy1), "utf8")).toBe("long-1");
    expect(readFileSync(join(folder, longCopy2), "utf8")).toBe("long-2");

    // Planted symlink at exact conflict-copy target throws typed symlink error & leaves no tmp files.
    const victim = join(outside, "victim.txt");
    writeFileSync(victim, "do-not-overwrite");
    const targetName = buildConflictCopyName("finance/Trapped.pdf", at);
    symlinkSync(victim, join(folder, targetName));
    try {
      writeConflictCopySafe(
        folder,
        "finance/Trapped.pdf",
        Buffer.from("payload"),
        at,
      );
      expect.unreachable(
        "Expected LocalSafetyError for planted target symlink",
      );
    } catch (err) {
      expect(err).toBeInstanceOf(LocalSafetyError);
      expect((err as LocalSafetyError).reason).toBe("symlink");
    }
    expect(readFileSync(victim, "utf8")).toBe("do-not-overwrite");
    const leftovers = readdirSync(join(folder, "finance")).filter((n) =>
      n.startsWith(".oa-conflict-"),
    );
    expect(leftovers).toEqual([]);

    // Symlinked directory escape must be refused with typed reason "symlink".
    symlinkSync(outside, join(folder, "linked-dir"));
    try {
      writeConflictCopySafe(
        folder,
        "linked-dir/Budget.pdf",
        Buffer.from("evil"),
        at,
      );
      expect.unreachable("Expected LocalSafetyError for symlink parent");
    } catch (err) {
      expect(err).toBeInstanceOf(LocalSafetyError);
      expect((err as LocalSafetyError).reason).toBe("symlink");
    }
  });
});
