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
        var utf8 = new UTF8Encoding(false);
        var input = new StreamReader(Console.OpenStandardInput(), utf8);
        var output = Console.OpenStandardOutput();
        // Process creates and flushes its stdin writer at launch. A console
        // code page with a BOM would corrupt the first JSON-RPC frame.
        if (Console.InputEncoding.GetPreamble().Length != 0)
            Console.InputEncoding = utf8;
        using (var file = File.Open(args[0], FileMode.Open, FileAccess.ReadWrite,
                FileShare.ReadWrite | FileShare.Delete)) {
            file.Lock(0, 1);
            string line;
            while ((line = input.ReadLine()) != null) {
                var argv = line.Split('\t');
                var command = new ProcessStartInfo(argv[0]) {
                    UseShellExecute = false, CreateNoWindow = true,
                    RedirectStandardInput = true, RedirectStandardOutput = true
                };
                for (int i = 1; i < argv.Length; i++)
                    command.Arguments += " \"" + argv[i] + "\"";
                while (!String.IsNullOrEmpty(line = input.ReadLine())) {
                    int eq = line.IndexOf('=');
                    command.EnvironmentVariables[line.Substring(0, eq)] = line.Substring(eq + 1);
                }
                using (var child = Process.Start(command)) {
                    // Give node its own pipes. The Playwright parent's
                    // stdout handle cannot be assumed to survive another exec.
                    var pump = child.StandardOutput.BaseStream.CopyToAsync(output);
                    var writer = new StreamWriter(child.StandardInput.BaseStream, utf8) {
                        AutoFlush = true, NewLine = "\n"
                    };
                    Console.Error.WriteLine("Codex fixture started MCP pid " + child.Id);
                    while (!String.IsNullOrEmpty(line = input.ReadLine())) {
                        writer.WriteLine(line);
                        Console.Error.WriteLine("Codex fixture forwarded a frame to " + child.Id);
                    }
                    child.StandardInput.Close();
                    if (!child.WaitForExit(10000)) {
                        child.Kill();
                        throw new IOException("MCP did not exit on EOF");
                    }
                    pump.GetAwaiter().GetResult();
                    if (child.ExitCode != 0) throw new IOException("MCP exited with " + child.ExitCode);
                }
            }
        }
    }
}
