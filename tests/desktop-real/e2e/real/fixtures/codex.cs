// A native Codex host for the disposable Desktop walk. It owns the actual
// thread writer lock and parents each saved MCP command. A separate "queue"
// invocation records what the daemon really delivered for the next turn.
using System;
using System.Diagnostics;
using System.IO;
using System.Text;

class Codex {
    static void Main(string[] args) {
        if (args[0] == "queue") {
            if (!args[1].StartsWith("--thread=") || !args[2].StartsWith("--message="))
                throw new ArgumentException();
            var inbox = Path.Combine(Environment.GetEnvironmentVariable("CODEX_HOME"), "inbox");
            File.WriteAllText(Path.Combine(inbox, Guid.NewGuid().ToString()),
                args[1].Substring(9) + "\n" + args[2].Substring(10));
            return;
        }
        var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        using (var file = File.Open(args[0], FileMode.Open, FileAccess.ReadWrite,
                FileShare.ReadWrite | FileShare.Delete)) {
            file.Lock(0, 1);
            string line;
            while ((line = input.ReadLine()) != null) {
                var argv = line.Split('\t');
                var command = new ProcessStartInfo(argv[0]) {
                    UseShellExecute = false, RedirectStandardInput = true
                };
                for (int i = 1; i < argv.Length; i++)
                    command.Arguments += " \"" + argv[i] + "\"";
                while (!String.IsNullOrEmpty(line = input.ReadLine())) {
                    int eq = line.IndexOf('=');
                    command.EnvironmentVariables[line.Substring(0, eq)] = line.Substring(eq + 1);
                }
                using (var child = Process.Start(command)) {
                    child.StandardInput.AutoFlush = true;
                    while (!String.IsNullOrEmpty(line = input.ReadLine()))
                        child.StandardInput.WriteLine(line);
                    child.StandardInput.Close();
                    child.WaitForExit();
                    if (child.ExitCode != 0) throw new IOException("MCP exited with " + child.ExitCode);
                }
            }
        }
    }
}
