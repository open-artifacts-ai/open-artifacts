import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agyAnnotationTitle, agyRenamedNames } from "../src/agy-names.ts";
import { codexThreadNames } from "../src/codex-names.ts";
import { readConfig, StartError } from "../src/config.ts";
import { readGlobalDirs } from "../src/global.ts";
import { readApprovals } from "../src/namespaces.ts";
import {
  createWinAclChecker,
  parseIcaclsOutput,
  readOwnFile,
} from "../src/own-file.ts";

const dirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "oa-ownfile-4260-"));
  dirs.push(d);
  return d;
};

const safeIcacls = (target: string) =>
  [
    `${target} NT AUTHORITY\\SYSTEM:(I)(F)`,
    "                BUILTIN\\Administrators:(I)(F)",
    "                DESKTOP-DEV\\alice:(I)(F)",
    "Successfully processed 1 files; Failed processing 0 files",
  ].join("\r\n");

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("readOwnFile win32 ACL & symlink hardening (#4260)", () => {
  it("POSIX rejects 0o666 files while win32 accepts owner-only ACLs", () => {
    const dir = mkTmp();
    const file = join(dir, "config.json");
    writeFileSync(file, '{"ok":true}');
    chmodSync(file, 0o666);

    expect(
      readOwnFile(file, process.getuid?.(), { platform: "linux" }),
    ).toEqual({ state: "unsafe", why: "is writable by others" });

    const safeChecker = createWinAclChecker((p) => safeIcacls(p));
    expect(
      readOwnFile(file, process.getuid?.(), {
        platform: "win32",
        checkWinAcl: safeChecker,
      }),
    ).toEqual({ state: "ok", text: '{"ok":true}' });
  });

  it("win32 fails closed when file grants Write/Modify/FullControl to Everyone, BUILTIN\\Users, or Authenticated Users", () => {
    const dir = mkTmp();
    const file = join(dir, "global.json");
    writeFileSync(file, '{"dirs":["/safe"]}');

    const badAces = [
      "Everyone:(F)",
      "Everyone:(I)(M)",
      "S-1-1-0:(W)",
      "BUILTIN\\Users:(I)(M)",
      "BUILTIN\\Users:(I)(F)",
      "S-1-5-32-545:(WD,AD)",
      "NT AUTHORITY\\Authenticated Users:(W)",
      "*S-1-5-11:(M)",
    ];

    for (const ace of badAces) {
      const checker = createWinAclChecker((p) =>
        p === file
          ? `${p} DESKTOP-DEV\\alice:(F)\r\n  ${ace}\r\nSuccessfully processed 1 files; Failed processing 0 files`
          : safeIcacls(p),
      );
      const res = readOwnFile(file, undefined, {
        platform: "win32",
        checkWinAcl: checker,
      });
      expect(res.state, ace).toBe("unsafe");
      if (res.state === "unsafe") {
        expect(res.why, ace).toContain("writable by");
      }
    }
  });

  it("win32 fails closed when parent directory is writable by Everyone/Users even if file ACL is owner-only", () => {
    const dir = mkTmp();
    const file = join(dir, "namespaces.json");
    writeFileSync(file, '{"approved":[]}');

    const checker = createWinAclChecker((p) =>
      p === dir
        ? `${p} DESKTOP-DEV\\alice:(OI)(CI)(F)\r\n  BUILTIN\\Users:(OI)(CI)(M)\r\nSuccessfully processed 1 files; Failed processing 0 files`
        : safeIcacls(p),
    );
    const res = readOwnFile(file, undefined, {
      platform: "win32",
      checkWinAcl: checker,
    });
    expect(res).toEqual({
      state: "unsafe",
      why: "parent folder is writable by BUILTIN\\Users",
    });
  });

  it("win32 allows read-only Users ACE and explicit DENY ACEs, and fails closed on ACL tool errors or unparseable output", () => {
    const p = "C:\\Users\\alice\\.oa-bus\\global.json";
    expect(
      parseIcaclsOutput(
        `${p} DESKTOP-DEV\\alice:(F)\r\n  BUILTIN\\Users:(I)(RX)\r\n  Everyone:(DENY)(W)\r\n`,
        p,
      ),
    ).toEqual({ ok: true });

    expect(parseIcaclsOutput("", p)).toEqual({
      ok: false,
      why: "cannot verify Windows ACL",
    });

    const dir = mkTmp();
    const file = join(dir, "global.json");
    writeFileSync(file, '{"dirs":[]}');

    const failingChecker = createWinAclChecker(() => {
      throw new Error("icacls exited 5");
    });
    expect(
      readOwnFile(file, undefined, {
        platform: "win32",
        checkWinAcl: failingChecker,
      }),
    ).toEqual({ state: "unsafe", why: "cannot verify Windows ACL" });

    // On Linux without icacls.exe, default win32 ACL verification also fails closed.
    if (process.platform !== "win32") {
      expect(readOwnFile(file, undefined, { platform: "win32" })).toEqual({
        state: "unsafe",
        why: "cannot verify Windows ACL",
      });
    }
  });

  it("global.ts and namespaces.ts inherit Windows ACL fail-closed verification", () => {
    const dir = mkTmp();
    const gFile = join(dir, "global.json");
    const nFile = join(dir, "namespaces.json");
    writeFileSync(gFile, JSON.stringify({ dirs: [dir] }));
    writeFileSync(
      nFile,
      JSON.stringify({ approved: [{ dir, namespace: "team" }] }),
    );

    const safe = createWinAclChecker((p) => safeIcacls(p));
    const unsafe = createWinAclChecker(
      (p) => `${p} Everyone:(F)\r\nSuccessfully processed 1 files`,
    );

    expect(
      readGlobalDirs(gFile, { platform: "win32", checkWinAcl: safe }),
    ).toEqual({ dirs: [dir] });
    expect(
      readGlobalDirs(gFile, { platform: "win32", checkWinAcl: unsafe }),
    ).toEqual({ dirs: [], error: "is writable by Everyone" });

    expect(
      readApprovals(nFile, { platform: "win32", checkWinAcl: safe }),
    ).toEqual({ entries: [{ dir, namespace: "team" }] });
    expect(
      readApprovals(nFile, { platform: "win32", checkWinAcl: unsafe }),
    ).toEqual({ entries: [], error: "is writable by Everyone" });
  });

  it("win32 still rejects symlinks, directories, missing files, and oversized files", () => {
    const dir = mkTmp();
    const real = join(dir, "real.json");
    writeFileSync(real, "0123456789");
    chmodSync(real, 0o666);

    const safe = createWinAclChecker((p) => safeIcacls(p));

    const link = join(dir, "link.json");
    symlinkSync(real, link);
    expect(
      readOwnFile(link, undefined, { platform: "win32", checkWinAcl: safe }),
    ).toEqual({
      state: "unsafe",
      why: "is a symlink",
    });

    const subdir = join(dir, "sub");
    mkdirSync(subdir);
    expect(
      readOwnFile(subdir, undefined, { platform: "win32", checkWinAcl: safe }),
    ).toEqual({
      state: "unsafe",
      why: "is not a regular file",
    });

    expect(
      readOwnFile(join(dir, "missing.json"), undefined, {
        platform: "win32",
        checkWinAcl: safe,
      }),
    ).toEqual({ state: "none" });

    expect(
      readOwnFile(real, undefined, {
        platform: "win32",
        maxBytes: 4,
        checkWinAcl: safe,
      }),
    ).toEqual({ state: "unsafe", why: "is too large" });
  });

  it("readConfig rejects symlinked machine.json", () => {
    const targetDir = mkTmp();
    const target = join(targetDir, "real-machine.json");
    writeFileSync(
      target,
      JSON.stringify({
        hub: "wss://bus.example.com",
        machine_id: "m1",
        label: "dev",
        machine_token: `oa_machine_${"a".repeat(32)}`,
      }),
      { mode: 0o600 },
    );
    const home = mkTmp();
    symlinkSync(target, join(home, "machine.json"));
    expect(() => readConfig(home)).toThrow(StartError);
    expect(() => readConfig(home)).toThrow(/regular file, not a link/);
  });

  it("codexThreadNames and agyRenamedNames guard POSIX mode bits on win32 while rejecting symlinks", () => {
    const codexHome = mkTmp();
    const idx = join(codexHome, "session_index.jsonl");
    writeFileSync(
      idx,
      `${JSON.stringify({ id: "t1", thread_name: "auto" })}\n${JSON.stringify({ id: "t1", thread_name: "chosen" })}\n`,
    );
    chmodSync(idx, 0o666);

    // POSIX rejects world-writable 0o666; win32 allows synthesized 0o666
    expect(codexThreadNames(codexHome, { platform: "linux" }).size).toBe(0);
    expect(
      codexThreadNames(codexHome, { platform: "win32" }).get("t1"),
    ).toEqual({ name: "chosen", chosen: true });
    // Both reject symlinks
    const symCodex = mkTmp();
    symlinkSync(idx, join(symCodex, "session_index.jsonl"));
    expect(codexThreadNames(symCodex, { platform: "win32" }).size).toBe(0);

    const agyHome = mkTmp();
    const hist = join(agyHome, "history.jsonl");
    writeFileSync(
      hist,
      `${JSON.stringify({ type: "slash_command", conversationId: "c1", display: "/rename Alpha" })}\n`,
    );
    chmodSync(hist, 0o666);
    const annDir = join(agyHome, "annotations");
    mkdirSync(annDir);
    chmodSync(annDir, 0o777);
    const ann = join(annDir, "c1.pbtxt");
    writeFileSync(ann, 'title: "Alpha"\n');
    chmodSync(ann, 0o666);

    expect(agyRenamedNames(agyHome, { platform: "linux" }).size).toBe(0);
    expect(agyRenamedNames(agyHome, { platform: "win32" }).get("c1")).toBe(
      "Alpha",
    );
    expect(
      agyAnnotationTitle(agyHome, "c1", { platform: "linux" }),
    ).toBeUndefined();
    expect(agyAnnotationTitle(agyHome, "c1", { platform: "win32" })).toBe(
      "Alpha",
    );

    const symAgy = mkTmp();
    symlinkSync(hist, join(symAgy, "history.jsonl"));
    expect(agyRenamedNames(symAgy, { platform: "win32" }).size).toBe(0);
  });
});
