import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agyAnnotationTitle, agyRenamedNames } from "../src/agy-names.ts";
import { codexThreadNames } from "../src/codex-names.ts";
import { readConfig, StartError, savedToken } from "../src/config.ts";
import { readGlobalDirs } from "../src/global.ts";
import { addProblem, listInstances } from "../src/instances.ts";
import { readApprovals } from "../src/namespaces.ts";
import {
  createWinAclChecker,
  parseIcaclsOutput,
  parseWhoamiUserSid,
  parseWinSddlAcl,
  readOwnFile,
} from "../src/own-file.ts";

const dirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "oa-ownfile-4260-"));
  dirs.push(d);
  return d;
};

const CURRENT_USER_SID = "S-1-5-21-3623811015-3361044348-30300820-1001";
const OTHER_USER_SID = "S-1-5-21-3623811015-3361044348-30300820-1002";
const getCurrentSid = () => CURRENT_USER_SID;

const safeSddl = (target: string) =>
  [
    basename(target),
    `D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${CURRENT_USER_SID})`,
  ].join("\r\n");

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("readOwnFile win32 ACL & symlink hardening (#4260)", () => {
  it("POSIX rejects 0o666 files while win32 accepts owner/SYSTEM/Administrators SDDL ACLs", () => {
    const dir = mkTmp();
    const file = join(dir, "config.json");
    writeFileSync(file, '{"ok":true}');
    chmodSync(file, 0o666);

    expect(
      readOwnFile(file, process.getuid?.(), { platform: "linux" }),
    ).toEqual({ state: "unsafe", why: "is writable by others" });

    const safeChecker = createWinAclChecker((p) => safeSddl(p), getCurrentSid);
    expect(
      readOwnFile(file, process.getuid?.(), {
        platform: "win32",
        checkWinAcl: safeChecker,
      }),
    ).toEqual({ state: "ok", text: '{"ok":true}' });
  });

  it("win32 SDDL allowlist fails closed on WD/BU/AU/other-user write grants and unrestricted DACLs", () => {
    const dir = mkTmp();
    const file = join(dir, "global.json");
    writeFileSync(file, '{"dirs":["/safe"]}');

    const badSddls = [
      // Everyone (WD) with Full/Write/GenericWrite/GenericAll/Modify hex mask
      `D:AI(A;ID;FA;;;SY)(A;ID;FA;;;${CURRENT_USER_SID})(A;;FA;;;WD)`,
      `D:AI(A;ID;FA;;;${CURRENT_USER_SID})(A;;FW;;;WD)`,
      `D:AI(A;ID;FA;;;${CURRENT_USER_SID})(A;;GW;;;WD)`,
      `D:AI(A;ID;FA;;;${CURRENT_USER_SID})(A;;GA;;;WD)`,
      `D:AI(A;ID;FA;;;${CURRENT_USER_SID})(A;;0x1301bf;;;WD)`,
      `D:AI(A;ID;FA;;;${CURRENT_USER_SID})(A;;0x1201bf;;;S-1-1-0)`,
      // Built-in Users (BU) / Authenticated Users (AU) / another user SID
      `D:AI(A;ID;FA;;;${CURRENT_USER_SID})(A;ID;0x1301bf;;;BU)`,
      `D:AI(A;ID;FA;;;${CURRENT_USER_SID})(A;ID;FW;;;AU)`,
      `D:AI(A;ID;FA;;;${CURRENT_USER_SID})(A;;SD;;;BU)`,
      `D:AI(A;ID;FA;;;${CURRENT_USER_SID})(A;;WD;;;BU)`,
      `D:AI(A;ID;FA;;;${CURRENT_USER_SID})(A;;WO;;;BU)`,
      `D:AI(A;ID;FA;;;${CURRENT_USER_SID})(A;;FA;;;${OTHER_USER_SID})`,
    ];

    for (const sddl of badSddls) {
      const checker = createWinAclChecker(
        (p) => (p === file ? `${basename(p)}\r\n${sddl}` : safeSddl(p)),
        getCurrentSid,
      );
      const res = readOwnFile(file, undefined, {
        platform: "win32",
        checkWinAcl: checker,
      });
      expect(res.state, sddl).toBe("unsafe");
      if (res.state === "unsafe") {
        expect(res.why, sddl).toContain("writable by");
      }
    }

    // Unrestricted / missing / unparseable DACLs fail closed
    expect(parseWinSddlAcl("D:NO_ACCESS_CONTROL", CURRENT_USER_SID).ok).toBe(
      false,
    );
    expect(parseWinSddlAcl("D:AI", CURRENT_USER_SID)).toEqual({
      ok: false,
      why: "cannot verify Windows ACL",
    });
    expect(parseWinSddlAcl("", CURRENT_USER_SID)).toEqual({
      ok: false,
      why: "cannot verify Windows ACL",
    });
    expect(parseWinSddlAcl(safeSddl(file), "not-a-sid")).toEqual({
      ok: false,
      why: "cannot verify Windows ACL",
    });
  });

  it("win32 icacls strict SID allowlist fails closed on localized Everyone/Users (Todos, Usuarios) and raw SIDs", () => {
    const dir = mkTmp();
    const file = join(dir, "global.json");
    writeFileSync(file, '{"dirs":["/safe"]}');

    // Clean SID-only icacls output with SYSTEM + Administrators + current user SID passes
    const cleanSidIcacls = `${file} *S-1-5-18:(I)(F)\r\n  *S-1-5-32-544:(I)(F)\r\n  *${CURRENT_USER_SID}:(I)(F)\r\nSuccessfully processed 1 files; Failed processing 0 files`;
    expect(parseIcaclsOutput(cleanSidIcacls, file, CURRENT_USER_SID)).toEqual({
      ok: true,
    });

    const badAces = [
      "Todos:(M)",
      "Todos:(F)",
      "BUILTIN\\Usuarios:(I)(M)",
      "Jeder:(F)",
      "Tout le monde:(W)",
      "Everyone:(F)",
      "Everyone:(I)(M)",
      "S-1-1-0:(M)",
      "*S-1-1-0:(W)",
      "BUILTIN\\Users:(I)(M)",
      "S-1-5-32-545:(WD,AD)",
      "NT AUTHORITY\\Authenticated Users:(W)",
      "*S-1-5-11:(M)",
      `*${OTHER_USER_SID}:(W)`,
    ];

    for (const ace of badAces) {
      const checker = createWinAclChecker(
        (p) =>
          p === file
            ? `${p} *${CURRENT_USER_SID}:(F)\r\n  ${ace}\r\nSuccessfully processed 1 files; Failed processing 0 files`
            : safeSddl(p),
        getCurrentSid,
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

  it("win32 fails closed when parent directory is writable by non-allowlisted principals even if file ACL is safe", () => {
    const dir = mkTmp();
    const file = join(dir, "namespaces.json");
    writeFileSync(file, '{"approved":[]}');

    const checker = createWinAclChecker(
      (p) =>
        p === dir
          ? `${basename(p)}\r\nD:AI(A;OICI;FA;;;${CURRENT_USER_SID})(A;OICI;0x1301bf;;;BU)`
          : safeSddl(p),
      getCurrentSid,
    );
    const res = readOwnFile(file, undefined, {
      platform: "win32",
      checkWinAcl: checker,
    });
    expect(res).toEqual({
      state: "unsafe",
      why: "parent folder is writable by BU",
    });
  });

  it("win32 fails closed when file inode is swapped or replaced by a symlink between ACL check and read", () => {
    const dir = mkTmp();
    const file = join(dir, "global.json");
    writeFileSync(file, '{"dirs":["/old"]}');

    // Swap file with a brand-new inode during the ACL check
    const swapInodeChecker = (targetPath: string) => {
      if (targetPath === file) {
        const replacement = join(dir, "replacement.json");
        writeFileSync(replacement, '{"dirs":["/new"]}');
        renameSync(replacement, file);
      }
      return { ok: true as const };
    };
    expect(
      readOwnFile(file, undefined, {
        platform: "win32",
        checkWinAcl: swapInodeChecker,
      }),
    ).toEqual({
      state: "unsafe",
      why: "changed while it was being read",
    });

    // Replace file with a symlink during the ACL check
    const decoy = join(dir, "decoy.json");
    writeFileSync(decoy, '{"dirs":["/evil"]}');
    const swapSymlinkChecker = (targetPath: string) => {
      if (targetPath === file) {
        unlinkSync(file);
        symlinkSync(decoy, file);
      }
      return { ok: true as const };
    };
    expect(
      readOwnFile(file, undefined, {
        platform: "win32",
        checkWinAcl: swapSymlinkChecker,
      }),
    ).toEqual({
      state: "unsafe",
      why: "changed while it was being read",
    });
  });

  it("win32 allows read-only non-owner ACEs, OW/SY/BA full ACEs, and explicit DENY ACEs; fails closed on tool errors", () => {
    const p = "C:\\Users\\alice\\.oa-bus\\global.json";
    // SDDL with SY, BA, OW, currentUserSid write + BU read-only (0x1200a9 / FRFX) + WD explicit DENY + trailing SACL
    expect(
      parseWinSddlAcl(
        `O:${CURRENT_USER_SID}G:S-1-5-21-1-2-3-513D:AI(D;;FA;;;WD)(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;;FA;;;OW)(A;ID;FA;;;${CURRENT_USER_SID})(A;ID;0x1200a9;;;BU)(A;;FRFX;;;AU)S:AI(AU;SAFA;FA;;;WD)`,
        CURRENT_USER_SID,
      ),
    ).toEqual({ ok: true });

    expect(
      parseWhoamiUserSid(`"DESKTOP-ES\\alicia","${CURRENT_USER_SID}"\r\n`),
    ).toBe(CURRENT_USER_SID);
    expect(parseWhoamiUserSid("garbage")).toBeUndefined();

    expect(
      parseIcaclsOutput(
        `${p} *${CURRENT_USER_SID}:(F)\r\n  Todos:(I)(RX)\r\n  Todos:(DENY)(W)\r\n`,
        p,
        CURRENT_USER_SID,
      ),
    ).toEqual({ ok: true });

    expect(parseIcaclsOutput("", p, CURRENT_USER_SID)).toEqual({
      ok: false,
      why: "cannot verify Windows ACL",
    });

    const dir = mkTmp();
    const file = join(dir, "global.json");
    writeFileSync(file, '{"dirs":[]}');

    const failingChecker = createWinAclChecker(() => {
      throw new Error("icacls exited 5");
    }, getCurrentSid);
    expect(
      readOwnFile(file, undefined, {
        platform: "win32",
        checkWinAcl: failingChecker,
      }),
    ).toEqual({ state: "unsafe", why: "cannot verify Windows ACL" });

    const missingSidChecker = createWinAclChecker(
      (target) => safeSddl(target),
      () => undefined,
    );
    expect(
      readOwnFile(file, undefined, {
        platform: "win32",
        checkWinAcl: missingSidChecker,
      }),
    ).toEqual({ state: "unsafe", why: "cannot verify Windows ACL" });

    // On Linux without icacls.exe / whoami.exe, default win32 ACL verification also fails closed.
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

    const safe = createWinAclChecker((p) => safeSddl(p), getCurrentSid);
    const unsafe = createWinAclChecker(
      (p) => `${basename(p)}\r\nD:AI(A;;FA;;;WD)`,
      getCurrentSid,
    );

    expect(
      readGlobalDirs(gFile, { platform: "win32", checkWinAcl: safe }),
    ).toEqual({ dirs: [dir] });
    expect(
      readGlobalDirs(gFile, { platform: "win32", checkWinAcl: unsafe }),
    ).toEqual({ dirs: [], error: "is writable by WD" });

    expect(
      readApprovals(nFile, { platform: "win32", checkWinAcl: safe }),
    ).toEqual({ entries: [{ dir, namespace: "team" }] });
    expect(
      readApprovals(nFile, { platform: "win32", checkWinAcl: unsafe }),
    ).toEqual({ entries: [], error: "is writable by WD" });
  });

  it("win32 still rejects symlinks, directories, missing files, and oversized files", () => {
    const dir = mkTmp();
    const real = join(dir, "real.json");
    writeFileSync(real, "0123456789");
    chmodSync(real, 0o666);

    const safe = createWinAclChecker((p) => safeSddl(p), getCurrentSid);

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

  it("readConfig, savedToken, and mainAddress (listInstances/addProblem) all reject symlinked machine.json", () => {
    const targetDir = mkTmp();
    const target = join(targetDir, "real-machine.json");
    const token = `oa_machine_${"a".repeat(32)}`;
    writeFileSync(
      target,
      JSON.stringify({
        hub: "wss://bus.example.com",
        machine_id: "m1",
        label: "dev",
        machine_token: token,
      }),
      { mode: 0o600 },
    );
    const home = mkTmp();
    symlinkSync(target, join(home, "machine.json"));
    expect(() => readConfig(home)).toThrow(StartError);
    expect(() => readConfig(home)).toThrow(/regular file, not a link/);
    expect(savedToken(home)).toBeUndefined();
    expect(listInstances(home)).toEqual([
      { name: "main", hub: "", main: true },
    ]);
    expect(addProblem("work", "https://bus.example.com", home)).toBeUndefined();

    // Regular file works for both savedToken and listInstances
    const realHome = mkTmp();
    writeFileSync(
      join(realHome, "machine.json"),
      JSON.stringify({
        hub: "wss://bus.example.com",
        machine_id: "m1",
        label: "dev",
        machine_token: token,
      }),
      { mode: 0o600 },
    );
    expect(savedToken(realHome)).toBe(token);
    expect(listInstances(realHome)).toEqual([
      { name: "main", hub: "wss://bus.example.com", main: true },
    ]);
    expect(addProblem("work", "https://bus.example.com", realHome)).toMatch(
      /already this machine's main instance/,
    );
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
