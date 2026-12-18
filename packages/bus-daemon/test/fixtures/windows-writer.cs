// Built as CoDeX.exe under the test's temporary home. The parent owns the
// handles and prints its adapter child's PID only when all locks are ready.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

class WindowsWriter {
    [DllImport("kernel32.dll")]
    static extern bool LockFileEx(SafeFileHandle file, uint flags, uint reserved,
        uint lengthLow, uint lengthHigh, ref NativeOverlapped offset);

    static void Main(string[] paths) {
        if (paths.Length == 0) {
            Console.ReadLine();
            return;
        }
        var share = FileShare.ReadWrite | FileShare.Delete;
        using (var writer = File.Open(paths[0], FileMode.Open, FileAccess.ReadWrite, share))
        using (var stale = File.Open(paths[1], FileMode.Open, FileAccess.ReadWrite, share))
        using (var reader = File.Open(paths[2], FileMode.Open, FileAccess.Read, share))
        using (var denied = File.Open(paths[3], FileMode.Open, FileAccess.Read, FileShare.None)) {
            var offset = new NativeOverlapped();
            // Match Rust File::try_lock, plus a shared lock over the same range.
            if (!LockFileEx(writer.SafeFileHandle, 3, 0, uint.MaxValue, uint.MaxValue, ref offset)
                || !LockFileEx(reader.SafeFileHandle, 1, 0, uint.MaxValue, uint.MaxValue, ref offset))
                throw new IOException("Failed to prepare Windows test locks");
            stale.Lock(0, 1);
            stale.Unlock(0, 1);
            using (var child = Process.Start(new ProcessStartInfo {
                FileName = Environment.GetCommandLineArgs()[0],
                UseShellExecute = false, RedirectStandardInput = true, CreateNoWindow = true
            })) {
                Console.WriteLine(child.Id);
                Console.ReadLine();
                child.StandardInput.Close();
                child.WaitForExit();
            }
        }
    }
}
