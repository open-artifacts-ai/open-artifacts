import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS } from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ATOMIC_MAX_FILE_BYTES,
  deleteLocalFileSafe,
  LocalConcurrentEditError,
  writeLocalFileAtomic,
} from "../src/atomic-write.ts";
import { LocalSafetyError } from "../src/safety.ts";

describe("atomic local file write & safe deletion", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "oa-atomic-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes nested files atomically, preserves file modes, fsyncs parent dir, and leaves no temp files", () => {
    const root = makeRoot();
    const fsyncDirFn = vi.fn();
    const bytes = Buffer.from("# Roadmap\n\nShip D2.\n", "utf8");
    const expectedHash = createHash("sha256").update(bytes).digest("hex");

    const res = writeLocalFileAtomic(root, "notes/q4/roadmap.md", bytes, {
      fsyncDirFn,
    });
    expect(res.sha256).toBe(expectedHash);
    expect(res.sizeBytes).toBe(bytes.byteLength);
    expect(readFileSync(res.absPath, "utf8")).toBe("# Roadmap\n\nShip D2.\n");
    expect(fsyncDirFn).toHaveBeenCalledTimes(1);

    const entries = readdirSync(join(root, "notes", "q4"));
    expect(entries).toEqual(["roadmap.md"]);

    if (process.platform !== "win32") {
      expect(statSync(res.absPath).mode & 0o777).toBe(0o644);
      chmodSync(res.absPath, 0o755);
    }

    // Overwrite atomically preserving existing mode.
    const nextBytes = Buffer.from("# Roadmap\n\nShipped!\n", "utf8");
    const res2 = writeLocalFileAtomic(root, "notes/q4/roadmap.md", nextBytes, {
      expectedPreWriteSha256: expectedHash,
    });
    expect(res2.sha256).toBe(
      createHash("sha256").update(nextBytes).digest("hex"),
    );
    expect(readFileSync(res2.absPath, "utf8")).toBe("# Roadmap\n\nShipped!\n");
    expect(readdirSync(join(root, "notes", "q4"))).toEqual(["roadmap.md"]);
    if (process.platform !== "win32") {
      expect(statSync(res2.absPath).mode & 0o777).toBe(0o755);
    }
  });

  it("aborts atomic write on TOCTOU concurrent local edits without leaving temp files and retries Windows EBUSY rename", () => {
    const root = makeRoot();
    const v1 = Buffer.from("v1", "utf8");
    const v1Hash = createHash("sha256").update(v1).digest("hex");
    writeLocalFileAtomic(root, "doc.md", v1, { expectedPreWriteSha256: null });

    // Refuses pull-new when target already exists.
    expect(() =>
      writeLocalFileAtomic(root, "doc.md", Buffer.from("remote", "utf8"), {
        expectedPreWriteSha256: null,
      }),
    ).toThrow(LocalConcurrentEditError);
    expect(readdirSync(root)).toEqual(["doc.md"]);

    // Refuses overwrite when local bytes changed since scan.
    writeFileSync(join(root, "doc.md"), "user concurrent edit", "utf8");
    expect(() =>
      writeLocalFileAtomic(root, "doc.md", Buffer.from("remote v2", "utf8"), {
        expectedPreWriteSha256: v1Hash,
      }),
    ).toThrow(LocalConcurrentEditError);
    expect(readFileSync(join(root, "doc.md"), "utf8")).toBe(
      "user concurrent edit",
    );
    expect(readdirSync(root)).toEqual(["doc.md"]);

    // Default atomic file cap matches LIMITS.fileBytes (25 MB).
    expect(DEFAULT_ATOMIC_MAX_FILE_BYTES).toBe(LIMITS.fileBytes);

    // Retries transient Windows EBUSY/EPERM rename errors with bounded backoff.
    let attempts = 0;
    const waitDelays: number[] = [];
    const flakyRename = vi.fn((oldPath: string, newPath: string) => {
      attempts += 1;
      if (attempts < 3) {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      renameSync(oldPath, newPath);
    });
    writeLocalFileAtomic(root, "win.md", Buffer.from("ok", "utf8"), {
      renameFn: flakyRename,
      waitMsFn: (ms) => waitDelays.push(ms),
    });
    expect(flakyRename).toHaveBeenCalledTimes(3);
    expect(waitDelays).toEqual([25, 75]);
    expect(readFileSync(join(root, "win.md"), "utf8")).toBe("ok");
  });

  it("rejects traversal, denylisted files, Windows reserved names, oversized payloads, and symlink escapes", () => {
    const root = makeRoot();
    const outside = makeRoot();
    writeFileSync(join(outside, "secret.md"), "outside", "utf8");

    expect(() =>
      writeLocalFileAtomic(root, "../escape.md", Buffer.from("x")),
    ).toThrow(LocalSafetyError);

    expect(() =>
      writeLocalFileAtomic(root, ".env", Buffer.from("SECRET=1")),
    ).toThrow(LocalSafetyError);

    expect(() =>
      writeLocalFileAtomic(root, "docs/CON.md", Buffer.from("x"), {
        platform: "win32",
      }),
    ).toThrow(LocalSafetyError);

    expect(() =>
      writeLocalFileAtomic(root, "huge.md", Buffer.alloc(1024), {
        maxFileBytes: 128,
      }),
    ).toThrow(LocalSafetyError);

    symlinkSync(outside, join(root, "linked-dir"));
    expect(() =>
      writeLocalFileAtomic(root, "linked-dir/pwn.md", Buffer.from("x")),
    ).toThrow(LocalSafetyError);

    mkdirSync(join(root, "sub"));
    symlinkSync(join(outside, "secret.md"), join(root, "sub", "target.md"));
    expect(() =>
      writeLocalFileAtomic(root, "sub/target.md", Buffer.from("overwrite")),
    ).toThrow(LocalSafetyError);
    expect(readFileSync(join(outside, "secret.md"), "utf8")).toBe("outside");
  });

  it("deletes unmodified local files safely and refuses to delete locally modified or symlink files", () => {
    const root = makeRoot();
    const outside = makeRoot();
    const outsideFile = join(outside, "keep.md");
    writeFileSync(outsideFile, "keep", "utf8");

    const written = writeLocalFileAtomic(
      root,
      "doc.md",
      Buffer.from("v1 content", "utf8"),
    );

    writeFileSync(written.absPath, "v2 unsynced local edit", "utf8");
    expect(deleteLocalFileSafe(root, "doc.md", written.sha256)).toEqual({
      deleted: false,
      reason: "modified_locally",
    });
    expect(readFileSync(written.absPath, "utf8")).toBe(
      "v2 unsynced local edit",
    );

    const v2Hash = createHash("sha256")
      .update("v2 unsynced local edit")
      .digest("hex");
    expect(deleteLocalFileSafe(root, "doc.md", v2Hash)).toEqual({
      deleted: true,
    });

    expect(deleteLocalFileSafe(root, "doc.md", v2Hash)).toEqual({
      deleted: false,
      reason: "missing",
    });

    symlinkSync(outsideFile, join(root, "link.md"));
    expect(() => deleteLocalFileSafe(root, "link.md")).toThrow(
      LocalSafetyError,
    );
    expect(readFileSync(outsideFile, "utf8")).toBe("keep");
  });
});
