import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deleteLocalFileSafe,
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

  it("writes nested files atomically, returns exact SHA-256, and leaves no temp files behind", () => {
    const root = makeRoot();
    const bytes = Buffer.from("# Roadmap\n\nShip D2.\n", "utf8");
    const expectedHash = createHash("sha256").update(bytes).digest("hex");

    const res = writeLocalFileAtomic(root, "notes/q4/roadmap.md", bytes);
    expect(res.sha256).toBe(expectedHash);
    expect(res.sizeBytes).toBe(bytes.byteLength);
    expect(readFileSync(res.absPath, "utf8")).toBe("# Roadmap\n\nShip D2.\n");

    const entries = readdirSync(join(root, "notes", "q4"));
    expect(entries).toEqual(["roadmap.md"]);

    // Overwrite atomically with updated content.
    const nextBytes = Buffer.from("# Roadmap\n\nShipped!\n", "utf8");
    const res2 = writeLocalFileAtomic(root, "notes/q4/roadmap.md", nextBytes);
    expect(res2.sha256).toBe(
      createHash("sha256").update(nextBytes).digest("hex"),
    );
    expect(readFileSync(res2.absPath, "utf8")).toBe("# Roadmap\n\nShipped!\n");
    expect(readdirSync(join(root, "notes", "q4"))).toEqual(["roadmap.md"]);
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

    // Symlink parent directory escape
    symlinkSync(outside, join(root, "linked-dir"));
    expect(() =>
      writeLocalFileAtomic(root, "linked-dir/pwn.md", Buffer.from("x")),
    ).toThrow(LocalSafetyError);

    // Symlink target file overwrite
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

    // Refuses when on-disk hash changed since expectedSha256.
    writeFileSync(written.absPath, "v2 unsynced local edit", "utf8");
    expect(deleteLocalFileSafe(root, "doc.md", written.sha256)).toEqual({
      deleted: false,
      reason: "modified_locally",
    });
    expect(readFileSync(written.absPath, "utf8")).toBe(
      "v2 unsynced local edit",
    );

    // Succeeds when expectedSha256 matches current disk bytes.
    const v2Hash = createHash("sha256")
      .update("v2 unsynced local edit")
      .digest("hex");
    expect(deleteLocalFileSafe(root, "doc.md", v2Hash)).toEqual({
      deleted: true,
    });

    // Missing file returns clean missing result.
    expect(deleteLocalFileSafe(root, "doc.md", v2Hash)).toEqual({
      deleted: false,
      reason: "missing",
    });

    // Symlink target is rejected (never deletes outside file).
    symlinkSync(outsideFile, join(root, "link.md"));
    expect(() => deleteLocalFileSafe(root, "link.md")).toThrow(
      LocalSafetyError,
    );
    expect(readFileSync(outsideFile, "utf8")).toBe("keep");
  });
});
