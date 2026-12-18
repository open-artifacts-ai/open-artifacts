import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import {
  isValidPid,
  WIN_PROC_TIMEOUT_MS,
  windowsPowerShellPath,
} from "@oa/bus-ipc";

// Codex's File::try_lock uses an exclusive LockFileEx starting at byte zero,
// even on an empty file. Windows lists openers, not lock owners. Require the
// same sole other opener on both sides of a conflicting *shared* lock request,
// all on the same handle. An open file, shared lock or sharing violation alone
// never proves a writer. Query all PIDs before comparing with the claimed one.
const PROBE = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class WriterLock {
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationFile(SafeFileHandle file, [Out] IntPtr[] status,
        [Out] IntPtr[] data, int bytes, int infoClass);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool LockFileEx(SafeFileHandle file, uint flags, uint reserved,
        uint lengthLow, uint lengthHigh, ref NativeOverlapped offset);

    static long OtherPid(SafeFileHandle file, int self) {
        const int FileProcessIdsUsingFileInformation = 47;
        // IO_STATUS_BLOCK is two native words. The result is a ULONG count
        // followed by a pointer-aligned array of ULONG_PTR process IDs.
        var status = new IntPtr[2];
        var data = new IntPtr[64];
        if (NtQueryInformationFile(file, status, data, data.Length * IntPtr.Size,
                FileProcessIdsUsingFileInformation) != 0)
            throw new IOException();
        if ((uint)data[0].ToInt64() != 2) return 0;
        if (status[1].ToInt64() < 3 * IntPtr.Size) throw new IOException();
        long a = data[1].ToInt64(), b = data[2].ToInt64();
        if (a == self && b != self) return b;
        if (b == self && a != self) return a;
        return 0;
    }

    public static long Writer(string path, int self) {
        const uint LOCKFILE_FAIL_IMMEDIATELY = 1;
        const int ERROR_LOCK_VIOLATION = 33;
        try {
            using (var stream = File.Open(path, FileMode.Open, FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete)) {
                var file = stream.SafeFileHandle;
                long pid = OtherPid(file, self);
                if (pid == 0) return 0;
                var offset = new NativeOverlapped();
                // Success means no writer. Closing the handle releases our lock.
                if (LockFileEx(file, LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, ref offset)) return 0;
                if (Marshal.GetLastWin32Error() != ERROR_LOCK_VIOLATION) throw new IOException();
                return OtherPid(file, self) == pid ? pid : 0;
            }
        } catch (FileNotFoundException) { return 0; }
          catch (DirectoryNotFoundException) { return 0; }
    }
}
'@
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
foreach ($file in (ConvertFrom-Json -InputObject $reader.ReadToEnd())) {
    [Console]::WriteLine([WriterLock]::Writer($file, $PID))
}
`;

function probe(files: string[]): string {
  // Paths are data on stdin, never PowerShell source or unbounded argv.
  const temp = tmpdir();
  return execFileSync(
    windowsPowerShellPath(),
    ["-NoProfile", "-NonInteractive", "-Command", PROBE],
    {
      input: JSON.stringify(files),
      encoding: "utf8",
      timeout: WIN_PROC_TIMEOUT_MS,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      // PowerShell 5.1 can create AppData in the caller's HOME even with -NoProfile.
      env: {
        ...process.env,
        HOME: undefined,
        USERPROFILE: temp,
        APPDATA: temp,
        LOCALAPPDATA: temp,
      },
    },
  );
}

/** One result per input file, in order. Discard partial or malformed batches. */
export function lockHoldersWindows(
  files: string[],
  run = probe,
): Map<string, number[]> | undefined {
  const writers = new Map<string, number[]>();
  if (!files.length) return writers;
  try {
    const rows = run(files).trim().split(/\r?\n/);
    if (rows.length !== files.length) return undefined;
    for (const [i, row] of rows.entries()) {
      if (row === "0") continue;
      const pid = Number(row);
      if (!isValidPid(pid) || String(pid) !== row) return undefined;
      writers.set(files[i], [pid]);
    }
    return writers;
  } catch {
    return undefined;
  }
}
