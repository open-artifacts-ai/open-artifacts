import { execFile, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import {
  isValidPid,
  WIN_PROC_TIMEOUT_MS,
  windowsPowerShellPath,
} from "@oa/bus-ipc";
import { z } from "zod";

// Codex's File::try_lock uses an exclusive LockFileEx starting at byte zero,
// even on an empty file. Windows lists openers, not lock owners. Require the
// same sole other opener on both sides of a conflicting *shared* lock request,
// all on the same handle. An open file, shared lock or sharing violation alone
// never proves a writer. Query all PIDs before comparing with the claimed one.
const PROBE = `
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

public static class WriterLock {
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationFile(SafeFileHandle file, [Out] IntPtr[] status,
        [Out] IntPtr[] data, int bytes, int infoClass);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool LockFileEx(SafeFileHandle file, uint flags, uint reserved,
        uint lengthLow, uint lengthHigh, ref NativeOverlapped offset);

    // A server-side lock may belong to another machine whose processes
    // cannot appear in the local PID list. Check the actual opened handle.
    static void RequireLocalFile(SafeFileHandle file) {
        const int FileIsRemoteDeviceInformation = 51;
        var status = new IntPtr[2];
        var remote = new IntPtr[1];
        if (NtQueryInformationFile(file, status, remote, 1, FileIsRemoteDeviceInformation) != 0
                || status[1].ToInt64() != 1 || remote[0] != IntPtr.Zero)
            throw new IOException("Cannot verify a local file");
    }

    static long[] Openers(SafeFileHandle file) {
        const int FileProcessIdsUsingFileInformation = 47;
        // IO_STATUS_BLOCK is two native words. The result is a ULONG count
        // followed by a pointer-aligned array of ULONG_PTR process IDs.
        var status = new IntPtr[2];
        var data = new IntPtr[64];
        if (NtQueryInformationFile(file, status, data, data.Length * IntPtr.Size,
                FileProcessIdsUsingFileInformation) != 0)
            throw new IOException();
        uint count = (uint)data[0].ToInt64();
        if (count == 0) return new long[0];
        if (count >= data.Length || status[1].ToInt64() < (count + 1) * IntPtr.Size)
            throw new IOException("Incomplete process list");
        var ids = new long[count];
        for (int i = 0; i < count; ++i) ids[i] = data[i + 1].ToInt64();
        return ids;
    }

    public static object Inspect(string path, int self) {
        const uint LOCKFILE_FAIL_IMMEDIATELY = 1;
        const int ERROR_LOCK_VIOLATION = 33;
        try {
            using (var stream = File.Open(path, FileMode.Open, FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete)) {
                var file = stream.SafeFileHandle;
                RequireLocalFile(file);
                var before = Openers(file);
                // Leave idle files alone, so a starting writer can acquire its lock.
                if (before.Length == 0 || (before.Length == 1 && before[0] == self)) return 0;
                var offset = new NativeOverlapped();
                // Success means no writer. Closing the handle releases our lock.
                bool free = LockFileEx(file, LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, ref offset);
                if (!free && Marshal.GetLastWin32Error() != ERROR_LOCK_VIOLATION)
                    throw new IOException("Lock query failed");
                return new { before, after = free ? null : Openers(file) };
            }
        } catch (FileNotFoundException) { return 0; }
          catch (DirectoryNotFoundException) { return 0; }
    }

    public static string Report(int self, string input) {
        var json = new JavaScriptSerializer();
        var files = json.Deserialize<string[]>(input);
        var rows = new object[files.Length];
        for (int i = 0; i < files.Length; ++i) rows[i] = Inspect(files[i], self);
        return json.Serialize(new { self, rows });
    }
}
'@
# Desktop's restricted helper can stall loading Add-Type and ConvertFrom-Json.
# Compile the fixed probe with the framework provider. File names stay on stdin.
$web = [Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
$compiler = [Microsoft.CSharp.CSharpCodeProvider]::new()
$options = [System.CodeDom.Compiler.CompilerParameters]::new()
$options.GenerateInMemory = $true
$null = $options.ReferencedAssemblies.Add('System.dll')
$null = $options.ReferencedAssemblies.Add($web.Location)
$result = $compiler.CompileAssemblyFromSource($options, [string[]]@($source))
if ($result.Errors.HasErrors) { throw 'Windows writer probe compilation failed' }
$writer = $result.CompiledAssembly.GetType('WriterLock', $true)
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
[Console]::WriteLine($writer::Report($PID, $reader.ReadToEnd()))
`;

const args = ["-NoProfile", "-NonInteractive", "-Command", PROBE];
function options() {
  const temp = tmpdir();
  return {
    encoding: "utf8" as const,
    timeout: WIN_PROC_TIMEOUT_MS,
    windowsHide: true,
    // PowerShell 5.1 can create AppData in the caller's HOME even with -NoProfile.
    env: {
      ...process.env,
      HOME: undefined,
      USERPROFILE: temp,
      APPDATA: temp,
      LOCALAPPDATA: temp,
    },
  };
}

export function probeWindowsLocks(files: string[]): string {
  return execFileSync(windowsPowerShellPath(), args, {
    ...options(),
    input: JSON.stringify(files),
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** Same native probe and strict result validation, without blocking the IPC loop. */
export function lockHoldersWindowsAsync(
  files: string[],
): Promise<Map<string, number[]> | undefined> {
  if (!files.length) return Promise.resolve(new Map());
  return new Promise((resolve) => {
    const child = execFile(
      windowsPowerShellPath(),
      args,
      options(),
      (err, output) =>
        resolve(err ? undefined : lockHoldersWindows(files, () => output)),
    );
    // Paths are data on stdin, never PowerShell source or unbounded argv.
    child.stdin?.on("error", () => resolve(undefined));
    child.stdin?.end(JSON.stringify(files));
  });
}

const pid = z.number().refine(isValidPid);
const report = z.object({
  self: pid,
  rows: z.array(
    z.union([
      z.literal(0), // idle or disappeared
      z.object({ before: z.array(pid), after: z.array(pid).nullable() }),
    ]),
  ),
});

/** One result per input file, in order. Discard partial or malformed batches. */
export function lockHoldersWindows(
  files: string[],
  run = probeWindowsLocks,
): Map<string, number[]> | undefined {
  const writers = new Map<string, number[]>();
  if (!files.length) return writers;
  try {
    const { self, rows } = report.parse(JSON.parse(run(files)));
    if (rows.length !== files.length) return undefined;
    // The query may omit the querying handle. Count only external openers.
    const other = (ids: number[]) => {
      const users = ids.filter((id) => id !== self);
      return users.length === 1 ? users[0] : undefined;
    };
    for (const [i, row] of rows.entries()) {
      if (row === 0 || !row.after) continue;
      const writer = other(row.before);
      if (writer && writer === other(row.after))
        writers.set(files[i], [writer]);
    }
    return writers;
  } catch {
    return undefined;
  }
}
