import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  claudeReturnPipePath,
  isAgy,
  rotatePipeSecret,
} from "@oa/bus-adapter-claude-code";
import { windowsPowerShellPath } from "@oa/bus-ipc";
import { afterEach, describe, expect, it } from "vitest";
import { codexAttestor, holdingFiles } from "../src/codex-attest.ts";
import { prepareSocketDir } from "../src/config.ts";
import {
  defaultFreehandCurrentUid,
  defaultFreehandProcUid,
  freehandUidMatches,
} from "../src/liveness/freehand.ts";
import { inspectT3CodeRuntime } from "../src/liveness/t3code.ts";
import {
  ClaudeTransport,
  returnName,
  unsafeClaudeSocket,
} from "../src/transports/claude.ts";
import {
  lockHoldersWindows,
  lockHoldersWindowsAsync,
  probeWindowsLocks,
} from "../src/win-locks.ts";
import { hello } from "./helpers.ts";

const tmpDirs: string[] = [];
const mkTmp = () => {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "oa-win-daemon-")));
  tmpDirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of tmpDirs.splice(0))
    rmSync(d, { recursive: true, force: true });
});

describe("Windows writer ownership (#5049)", () => {
  const files = ["C:\\one.lock", "C:\\two.lock"];
  const result = (...rows: unknown[]) => JSON.stringify({ self: 42, rows });
  const locked = { before: [123], after: [123] };
  it("requires the same sole external opener on both sides of exclusive contention", () => {
    for (const before of [[123], [42, 123], [123, 42]]) {
      expect(
        lockHoldersWindows(files, () => result(0, { before, after: [123] })),
      ).toEqual(new Map([[files[1], [123]]]));
    }
    for (const row of [
      { before: [123], after: null },
      { before: [42], after: [42] },
      { before: [], after: [123] },
      { before: [123], after: [124] },
      { before: [123, 124], after: [123] },
      { before: [123], after: [123, 124] },
    ]) {
      expect(lockHoldersWindows(files, () => result(row, 0))).toEqual(
        new Map(),
      );
    }
  });

  it("rejects partial, malformed and failed probe batches", () => {
    for (const output of [
      "",
      result(locked),
      result(locked, 0, 0),
      result(locked, { before: [123] }),
      ...[-1, 0, 1.5, 4294967296, "123"].map((id) =>
        result(locked, { before: [id], after: [id] }),
      ),
    ]) {
      expect(lockHoldersWindows(files, () => output)).toBeUndefined();
    }
    expect(
      lockHoldersWindows(files, () => {
        throw new Error("timeout");
      }),
    ).toBeUndefined();
  });

  it.runIf(process.platform === "win32")(
    "attests a real Windows process tree only for the unambiguous exclusive writer",
    async () => {
      const tmp = mkTmp();
      const exe = join(tmp, "CoDeX.exe");
      execFileSync(
        windowsPowerShellPath(),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$ErrorActionPreference = 'Stop'; Add-Type -Path $env:OA_TEST_SOURCE -OutputAssembly $env:OA_TEST_EXE -OutputType ConsoleApplication",
        ],
        {
          windowsHide: true,
          timeout: 15_000,
          env: {
            ...process.env,
            HOME: tmp,
            USERPROFILE: tmp,
            OA_TEST_SOURCE: join(
              import.meta.dirname,
              "fixtures",
              "windows-writer.cs",
            ),
            OA_TEST_EXE: exe,
          },
        },
      );
      const home = join(tmp, "Zoë's $home [test]");
      const thread = "01a18536-7f07-7680-b17c-199e3dadf886";
      const locks = join(home, "thread-writer-locks");
      mkdirSync(locks, { recursive: true });
      const [file, stale, reader, denied] = [
        thread,
        "stale",
        "reader",
        "denied",
      ].map((name) => {
        const path = join(locks, `${name}.lock`);
        writeFileSync(path, "");
        return path;
      });
      const writer = spawn(exe, [file, stale, reader, denied], {
        stdio: ["pipe", "pipe", "inherit"],
        windowsHide: true,
      });
      await once(writer, "spawn");
      const exit = once(writer, "exit");
      try {
        const pid = writer.pid as number;
        const lines = createInterface({ input: writer.stdout });
        const adapter = Number(
          (await lines[Symbol.asyncIterator]().next()).value,
        );
        expect(adapter).toBeGreaterThan(0);
        const idle = join(locks, "idle.lock");
        writeFileSync(idle, "");
        const batch = [idle, file, stale, reader, join(locks, "missing.lock")];
        const evidence = probeWindowsLocks(batch);
        expect(
          lockHoldersWindows(batch, () => evidence),
          evidence,
        ).toEqual(new Map([[file, [pid]]]));
        expect(
          holdingFiles([
            { pid, file },
            { pid: adapter, file },
            { pid, file: stale },
            { pid, file: reader },
          ]),
        ).toEqual([true, false, false, false]);
        expect(holdingFiles([{ pid, file: denied }])).toBeUndefined();
        expect(await lockHoldersWindowsAsync([denied])).toBeUndefined();
        const extra = openSync(file, "r");
        try {
          // One real writer plus an unrelated opener cannot be attributed safely.
          expect(await lockHoldersWindowsAsync([file])).toEqual(new Map());
          expect(
            holdingFiles([
              { pid, file },
              { pid: process.pid, file },
            ]),
          ).toEqual([false, false]);
        } finally {
          closeSync(extra);
        }
        const day = join(home, "sessions", "2026", "10", "29");
        mkdirSync(day, { recursive: true });
        const timestamp = new Date(Date.now() + 2000).toISOString();
        const line = (type: string, payload: object) =>
          `${JSON.stringify({ timestamp, type, payload })}\n`;
        writeFileSync(
          join(day, `rollout-test-${thread}.jsonl`),
          line("session_meta", {
            id: thread,
            cwd: home,
            source: "exec",
            thread_source: "user",
          }) +
            line("response_item", {
              type: "function_call",
              namespace: "mcp__oa_bus",
              name: "self",
              call_id: "call_1",
              arguments: "{}",
            }),
        );
        const check = () => codexAttestor({ home, retryMs: 0 });
        expect(
          await check().attest(
            hello({
              kind: "codex",
              agent_ref: thread,
              pid: adapter,
              codex: {
                ppid: pid,
                thread_id: thread,
                call_id: "call_1",
                thread_source: "user",
              },
            }),
          ),
        ).toEqual({ ok: true, pid, cwd: home });
        expect(check().discover(new Set())).toMatchObject([
          { thread, pid, cwd: home },
        ]);
      } finally {
        writer.stdin.end();
        await exit;
      }
      expect(lockHoldersWindows([file])).toEqual(new Map());
    },
    60_000,
  );
});

describe("bus-daemon Windows named-pipe & process guards (#2792, #4260)", () => {
  it("prepareSocketDir accepts Windows named pipes without unix length or short-dir errors", () => {
    const pipe = "\\\\.\\pipe\\oa-bus-0123456789abcdef01234567";
    expect(() =>
      prepareSocketDir(
        pipe,
        `C:\\Users\\alice\\${"x".repeat(120)}\\claude-return`,
        `C:\\Users\\alice\\${"x".repeat(120)}`,
      ),
    ).not.toThrow();
  });

  it("unsafeClaudeSocket accepts Windows named pipe targets", () => {
    expect(unsafeClaudeSocket("\\\\.\\pipe\\claude-session-1234")).toBeNull();
  });

  it("returnName detects collisions on Windows named-pipe paths as well as POSIX .sock paths", () => {
    const key = "ses-1\u0000ns\u0000peer\u0000";
    const expectedBase = createHash("sha256")
      .update(key)
      .digest("hex")
      .slice(0, 8);
    const secret = "f".repeat(64);
    const socketsDir = "C:\\Users\\alice\\.oa-bus\\claude-return";
    const pathFor = (name: string) =>
      claudeReturnPipePath(socketsDir, name, secret);

    const pipeTaken = new Set([pathFor(expectedBase)]);
    const collided = returnName(key, pipeTaken, pathFor);
    expect(collided).not.toBe(expectedBase);
    expect(collided).toHaveLength(8);

    // Without collision it keeps the deterministic base name.
    expect(returnName(key, new Set(), pathFor)).toBe(expectedBase);
  });

  it("isAgy matches Windows agy.exe and Desktop language_server_windows executables", () => {
    expect(isAgy("agy.exe")).toBe(true);
    expect(isAgy("C:\\Users\\alice\\.local\\bin\\agy.exe")).toBe(true);
    expect(
      isAgy(
        "C:\\Program Files\\Antigravity\\resources\\language_server_windows_x64.exe",
      ),
    ).toBe(true);
    expect(isAgy("language_server_windows_x64.exe")).toBe(false);
    expect(isAgy("C:\\Windows\\System32\\cmd.exe")).toBe(false);
  });

  it("enforces Windows same-user process ownership via Win32_Process.GetOwnerSid()", () => {
    const mySid = "S-1-5-21-1000-2000-3000-1001";
    const otherSid = "S-1-5-21-1000-2000-3000-1002";

    const expectedUid = defaultFreehandCurrentUid({
      platform: "win32",
      currentWinSid: mySid,
    });
    expect(typeof expectedUid).toBe("number");

    const sameOwner = defaultFreehandProcUid(4242, {
      platform: "win32",
      currentWinSid: mySid,
      winProcessOwnerSid: () => mySid.toLowerCase(),
    });
    expect(freehandUidMatches(sameOwner, expectedUid as number)).toBe(true);

    const diffOwner = defaultFreehandProcUid(4243, {
      platform: "win32",
      currentWinSid: mySid,
      winProcessOwnerSid: () => otherSid,
    });
    expect(diffOwner).not.toBeNull();
    expect(freehandUidMatches(diffOwner, expectedUid as number)).toBe(false);

    const missingOwner = defaultFreehandProcUid(4244, {
      platform: "win32",
      currentWinSid: mySid,
      winProcessOwnerSid: () => null,
    });
    expect(missingOwner).toBeNull();

    const missingCurrent = defaultFreehandProcUid(4245, {
      platform: "win32",
      currentWinSid: null,
      winProcessOwnerSid: () => mySid,
    });
    expect(missingCurrent).toBeNull();
  });

  it("inspectT3CodeRuntime fails closed on win32 when owner SID or procUid is unreadable (#4274)", () => {
    const t3Home = mkTmp();
    const userdata = join(t3Home, "userdata");
    mkdirSync(userdata, { recursive: true });
    writeFileSync(
      join(userdata, "server-runtime.json"),
      JSON.stringify({
        version: 1,
        pid: 4242,
        port: 3773,
        origin: "http://127.0.0.1:3773",
        startedAt: "2026-12-08T20:00:00Z",
      }),
    );

    const mySid = "S-1-5-21-1000-2000-3000-1001";
    const otherSid = "S-1-5-21-1000-2000-3000-1002";
    const baseDeps = {
      platform: "win32" as const,
      isRunning: (p: number) => p === 4242,
      isListeningOnPort: (p: number, port: number) =>
        p === 4242 && port === 3773,
      procStart: () => "2026-12-08T20:00:00.000Z",
    };

    // Unreadable procUid (null) MUST fail closed on win32.
    const nullProcUid = inspectT3CodeRuntime(t3Home, {
      ...baseDeps,
      uid: 1000,
      procUid: () => null,
    });
    expect(nullProcUid.state).toBe("invalid");

    // Unreadable GetOwnerSid (winProcessOwnerSid -> null) MUST fail closed on win32.
    const nullOwnerSid = inspectT3CodeRuntime(t3Home, {
      ...baseDeps,
      currentWinSid: mySid,
      winProcessOwnerSid: () => null,
    });
    expect(nullOwnerSid.state).toBe("invalid");

    // Unreadable current user SID MUST fail closed on win32.
    const nullCurrentSid = inspectT3CodeRuntime(t3Home, {
      ...baseDeps,
      currentWinSid: null,
      winProcessOwnerSid: () => mySid,
    });
    expect(nullCurrentSid.state).toBe("invalid");

    // Different owner SID MUST fail closed on win32.
    const foreignSid = inspectT3CodeRuntime(t3Home, {
      ...baseDeps,
      currentWinSid: mySid,
      winProcessOwnerSid: () => otherSid,
    });
    expect(foreignSid.state).toBe("invalid");

    // Matching owner SID (case-insensitive) succeeds.
    const sameSid = inspectT3CodeRuntime(t3Home, {
      ...baseDeps,
      currentWinSid: mySid,
      winProcessOwnerSid: () => mySid.toLowerCase(),
    });
    expect(sameSid.state).toBe("ok");
  });

  it("claudeReturnPipePath rotates whenever the daemon rotates pipe-secret (#4274)", () => {
    const busHome = mkTmp();
    const socketsDir = join(busHome, "claude-return");
    const sec1 = rotatePipeSecret(busHome);
    const sec2 = rotatePipeSecret(busHome);
    expect(sec2).not.toBe(sec1);
    const ret1 = claudeReturnPipePath(socketsDir, "deadbeef", sec1);
    const ret2 = claudeReturnPipePath(socketsDir, "deadbeef", sec2);
    expect(ret1).toMatch(/^\\\\\.\\pipe\\oa-bus-ret-[0-9a-f]{24}$/);
    expect(ret2).toMatch(/^\\\\\.\\pipe\\oa-bus-ret-[0-9a-f]{24}$/);
    expect(ret2).not.toBe(ret1);
  });

  it("ClaudeTransport.revive skips return-pipe revival on win32 (#4274)", async () => {
    const dir = mkTmp();
    const indexFile = join(dir, "claude-return.json");
    const key = "s1\u0000ns\u0000peer\u0000";
    writeFileSync(
      indexFile,
      JSON.stringify({
        [key]: {
          agentRef: "s1",
          namespace: "ns",
          peerName: "peer",
          at: Date.now(),
        },
      }),
    );

    let secretLookedUp = false;
    const transport = new ClaudeTransport({
      socketsDir: join(dir, "claude-return"),
      busHome: dir,
      platform: "win32",
      returnIndexFile: indexFile,
      pipeSecret: () => {
        secretLookedUp = true;
        return "a".repeat(64);
      },
      target: () => null,
    });
    try {
      await transport.revive("s1");
      expect(secretLookedUp).toBe(false);
    } finally {
      await transport.close();
    }
  });
});
