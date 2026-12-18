import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertContainedLocalFile,
  classifyLocalPath,
  LocalSafetyError,
  scanSyncedFolder,
} from "../src/safety.ts";

describe("local-sync path safety, denylist, and containment", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "oa-local-sync-safety-"));
    tempDirs.push(dir);
    return dir;
  }

  it("classifies supported desk-worker artifact formats and rejects sensitive/junk/traversal/reserved/backslash paths", () => {
    expect(classifyLocalPath("Q4 Board/Summary.md")).toEqual({
      allowed: true,
      kind: "doc",
    });
    expect(classifyLocalPath("dashboard.html")).toEqual({
      allowed: true,
      kind: "html",
    });
    expect(classifyLocalPath("contracts/Acme.pdf")).toEqual({
      allowed: true,
      kind: "pdf",
    });
    expect(classifyLocalPath("drafts/Proposal.docx")).toEqual({
      allowed: true,
      kind: "docx",
    });
    expect(classifyLocalPath("assets/chart.png")).toEqual({
      allowed: true,
      kind: "image",
    });
    expect(classifyLocalPath("notes/metrics.csv")).toEqual({
      allowed: true,
      kind: "text",
    });

    // Sensitive files (including Google/OAuth credential files)
    for (const sensitive of [
      ".env",
      ".env.local",
      "sub/.env.production",
      "keys/server.pem",
      "private.key",
      "cert.p12",
      "id_rsa",
      "id_ed25519.pub",
      "credentials.json",
      "secrets.json",
      "service-account.json",
      "service_account.json",
      "client_secret_12345.apps.googleusercontent.com.json",
      "token.json",
      "vault.kdbx",
      ".npmrc",
      ".netrc",
      "claude_desktop_config.json.oa-backup",
    ]) {
      const res = classifyLocalPath(sensitive);
      expect(res.allowed).toBe(false);
    }

    // Hidden / internal dirs
    for (const hidden of [
      ".git/config",
      ".ssh/config",
      "node_modules/pkg/README.md",
      ".oa-sync/state.db",
    ]) {
      expect(classifyLocalPath(hidden)).toEqual({
        allowed: false,
        reason: "hidden_dir",
      });
    }

    // OS junk and lockfiles
    expect(classifyLocalPath(".DS_Store")).toEqual({
      allowed: false,
      reason: "os_junk",
    });
    expect(classifyLocalPath("Thumbs.db")).toEqual({
      allowed: false,
      reason: "os_junk",
    });
    expect(classifyLocalPath("~$Budget.docx")).toEqual({
      allowed: false,
      reason: "lockfile",
    });
    expect(classifyLocalPath("draft.tmp")).toEqual({
      allowed: false,
      reason: "lockfile",
    });

    // Traversal, absolute paths, POSIX backslashes, ADS `:`, and trailing dot/space
    for (const bad of [
      "../outside.md",
      "/etc/passwd",
      "a/../../b.md",
      "a\0.md",
      "note.md:hidden",
      "doc.md.",
      "doc.md ",
    ]) {
      expect(classifyLocalPath(bad)).toEqual({
        allowed: false,
        reason: "path_traversal",
      });
    }

    // Backslash in POSIX names must be rejected (prevents `a\b.md` -> `a/b.md` confusion).
    expect(classifyLocalPath("a\\b.md", { platform: "darwin" })).toEqual({
      allowed: false,
      reason: "path_traversal",
    });
    expect(classifyLocalPath("a\\b.md", { platform: "linux" })).toEqual({
      allowed: false,
      reason: "path_traversal",
    });

    // Windows reserved device names rejected across all OSes.
    for (const reserved of [
      "CON",
      "NUL.txt",
      "COM1.md",
      "LPT9.pdf",
      "sub/aux.md",
      "prn/doc.md",
    ]) {
      expect(classifyLocalPath(reserved)).toEqual({
        allowed: false,
        reason: "reserved_name",
      });
    }

    // Unsupported binaries
    expect(classifyLocalPath("installer.exe")).toEqual({
      allowed: false,
      reason: "unsupported_ext",
    });
  });

  it("rejects file symlinks, intermediate directory symlinks, hard links, and oversized files with typed reasons", () => {
    const root = makeTempDir();
    const folder = join(root, "synced");
    const outside = join(root, "outside");
    mkdirSync(join(folder, "sub"), { recursive: true });
    mkdirSync(outside, { recursive: true });

    writeFileSync(join(folder, "ok.md"), "# Hello\n");
    writeFileSync(join(outside, "secret.md"), "# Secret\n");
    symlinkSync(join(outside, "secret.md"), join(folder, "link.md"));
    symlinkSync(outside, join(folder, "escape-dir"));
    linkSync(join(outside, "secret.md"), join(folder, "hardlink.md"));

    const ok = assertContainedLocalFile(folder, "ok.md");
    expect(ok.kind).toBe("doc");
    expect(ok.sizeBytes).toBe(8);

    for (const symRel of ["link.md", "escape-dir/secret.md"]) {
      try {
        assertContainedLocalFile(folder, symRel);
        expect.unreachable(`Expected symlink error for ${symRel}`);
      } catch (err) {
        expect(err).toBeInstanceOf(LocalSafetyError);
        expect((err as LocalSafetyError).reason).toBe("symlink");
      }
    }

    try {
      assertContainedLocalFile(folder, "hardlink.md");
      expect.unreachable("Expected hardlink error");
    } catch (err) {
      expect(err).toBeInstanceOf(LocalSafetyError);
      expect((err as LocalSafetyError).reason).toBe("hardlink");
    }

    expect(() =>
      assertContainedLocalFile(folder, "../outside/secret.md"),
    ).toThrow(LocalSafetyError);

    // Oversized doc rejected against maxDocBytes.
    writeFileSync(join(folder, "big.md"), "a".repeat(2048));
    expect(() =>
      assertContainedLocalFile(folder, "big.md", { maxDocBytes: 1024 }),
    ).toThrow(LocalSafetyError);

    // Oversized non-doc rejected against maxFileBytes.
    writeFileSync(join(folder, "big.pdf"), Buffer.alloc(4096, 1));
    expect(() =>
      assertContainedLocalFile(folder, "big.pdf", { maxFileBytes: 2048 }),
    ).toThrow(LocalSafetyError);
  });

  it("rescans a 2,501-file workspace without applying the per-version file limit", () => {
    const root = makeTempDir();
    for (let i = 0; i < 2501; i++)
      writeFileSync(join(root, `${String(i)}.txt`), String(i));
    const scan = scanSyncedFolder(root);
    expect(scan.files).toHaveLength(2501);
    expect(scan.truncated).toBe(false);
    expect(scan.skipped).toEqual([]);
  });

  it("scans a synced folder deterministically, skips denied/symlink/hardlink/oversized entries, and bounds depth/entries/skipped", () => {
    const root = makeTempDir();
    const folder = join(root, "Q4 Board");
    const outside = join(root, "outside");
    mkdirSync(join(folder, ".git"), { recursive: true });
    mkdirSync(join(folder, "node_modules"), { recursive: true });
    mkdirSync(join(folder, "nested", "deep", "too-deep"), { recursive: true });
    mkdirSync(outside, { recursive: true });

    writeFileSync(join(folder, "Summary.md"), "# Q4 Summary\n");
    writeFileSync(join(folder, "nested", "Deck.html"), "<h1>Deck</h1>\n");
    writeFileSync(
      join(folder, "nested", "deep", "too-deep", "buried.md"),
      "# Buried\n",
    );
    writeFileSync(join(folder, ".env"), "SECRET=123\n");
    writeFileSync(join(folder, "id_rsa"), "PRIVATE KEY\n");
    writeFileSync(join(folder, "service-account.json"), "{}\n");
    writeFileSync(join(folder, ".DS_Store"), "junk");
    writeFileSync(join(folder, "~$Summary.docx"), "lock");
    writeFileSync(join(folder, ".git", "config"), "[core]\n");
    writeFileSync(join(folder, "node_modules", "readme.md"), "# ignore\n");
    writeFileSync(join(outside, "escape.md"), "# escape\n");
    symlinkSync(join(outside, "escape.md"), join(folder, "symlink.md"));
    symlinkSync(outside, join(folder, "symlink-dir"));
    linkSync(join(outside, "escape.md"), join(folder, "hardlink.md"));
    writeFileSync(join(folder, "huge.md"), "x".repeat(2048));

    const scan = scanSyncedFolder(folder, { maxDocBytes: 1024, maxDepth: 2 });
    expect(scan.files.map((f) => f.relPath)).toEqual([
      "Summary.md",
      "nested/Deck.html",
    ]);
    expect(scan.truncated).toBe(true);
    expect(scan.files[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(scan.files[0]?.kind).toBe("doc");
    expect(scan.files[1]?.kind).toBe("html");

    const skippedByPath = new Map(
      scan.skipped.map((s) => [s.relPath, s.reason]),
    );
    expect(skippedByPath.get(".env")).toBe("sensitive_file");
    expect(skippedByPath.get("id_rsa")).toBe("sensitive_file");
    expect(skippedByPath.get("service-account.json")).toBe("sensitive_file");
    expect(skippedByPath.get(".DS_Store")).toBe("os_junk");
    expect(skippedByPath.get("~$Summary.docx")).toBe("lockfile");
    expect(skippedByPath.get(".git")).toBe("hidden_dir");
    expect(skippedByPath.get("node_modules")).toBe("hidden_dir");
    expect(skippedByPath.get("symlink.md")).toBe("symlink_escape");
    expect(skippedByPath.get("symlink-dir")).toBe("symlink_escape");
    expect(skippedByPath.get("hardlink.md")).toBe("hardlink");
    expect(skippedByPath.get("huge.md")).toBe("oversized");
    expect(skippedByPath.get("nested/deep/too-deep")).toBe("depth_limit");

    // Enforces maxFiles, maxEntries, and maxSkipped caps cleanly.
    const capped = scanSyncedFolder(folder, {
      maxDocBytes: 1024,
      maxFiles: 1,
      maxSkipped: 3,
    });
    expect(capped.files.length).toBe(1);
    expect(capped.skipped.length).toBeLessThanOrEqual(3);
    expect(capped.truncated).toBe(true);

    const entryCapped = scanSyncedFolder(folder, {
      maxDocBytes: 1024,
      maxEntries: 2,
    });
    expect(entryCapped.truncated).toBe(true);
    expect(
      entryCapped.files.length + entryCapped.skipped.length,
    ).toBeLessThanOrEqual(3);
  });
});
