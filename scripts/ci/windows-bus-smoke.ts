/**
 * Native Windows CI smoke test for OA Bus (#2792, #4260).
 *
 * Runs against the real built CLI bundle (`packages/bus-cli/dist/index.js`) on
 * `windows-latest` and proves end-to-end:
 * 1. `daemonSocketPath(home)` derives a deterministic `\\.\pipe\oa-bus-<24hex>` path.
 * 2. Starting the real daemon binds the Windows named pipe without `chmod`/`unlink`.
 * 3. `daemonStatus` and `oa-bus status` ping the live daemon over the named pipe.
 * 4. `winProcessInfo(pid)` inspects the live daemon via `Get-CimInstance Win32_Process`.
 * 5. A second daemon start on the same home fails cleanly (EADDRINUSE) while the
 *    first daemon stays healthy.
 * 6. Stopping the daemon tears down the named pipe cleanly.
 * 7. `oa-bus doctor` loads and runs cleanly on Windows with zero module errors.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { daemonSocketPath } from "../../packages/bus-adapter-claude-code/src/socket-path.ts";
import { daemonStatus } from "../../packages/bus-ipc/src/client.ts";
import { winProcessInfo } from "../../packages/bus-ipc/src/win-process.ts";

if (process.platform !== "win32") {
  console.error("windows-bus-smoke.ts must run on win32");
  process.exit(1);
}

const root = resolve(import.meta.dirname, "..", "..");
const cliEntry = join(root, "packages", "bus-cli", "dist", "index.js");
const busHome = mkdtempSync(join(tmpdir(), "oa-bus-win-smoke-"));

function fail(msg: string): never {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}

async function waitForStatus(pipePath: string, deadlineMs = 20_000) {
  const start = Date.now();
  let lastErr: unknown;
  while (Date.now() - start < deadlineMs) {
    try {
      return await daemonStatus({ path: pipePath, timeoutMs: 1000 });
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error(
    `daemon did not answer on ${pipePath} within ${deadlineMs}ms: ${String(lastErr)}`,
  );
}

// Local loopback server so the daemon never touches external networks.
const mockHub = createServer((_req, res) => {
  res.writeHead(503);
  res.end();
});
await new Promise<void>((r) => mockHub.listen(0, "127.0.0.1", () => r()));
const addr = mockHub.address();
if (!addr || typeof addr === "string") fail("mock hub failed to bind");
const hubUrl = `http://127.0.0.1:${addr.port}`;

let daemonProc: ReturnType<typeof spawn> | undefined;
let daemonLogs = "";

try {
  // 1. Named pipe path derivation
  const pipePath = daemonSocketPath(busHome);
  if (!/^\\\\\.\\pipe\\oa-bus-[0-9a-f]{24}$/.test(pipePath)) {
    fail(`unexpected Windows pipe path: ${pipePath}`);
  }
  console.log(`OK: named pipe path = ${pipePath}`);

  // Write valid machine credentials for the local mock hub.
  writeFileSync(
    join(busHome, "machine.json"),
    JSON.stringify({
      hub: hubUrl,
      machine_id: "m_win_smoke_01",
      label: "win-ci-smoke",
      machine_token: `oa_machine_${"a".repeat(64)}`,
    }),
  );

  // 2. Start the real built daemon on the named pipe.
  daemonProc = spawn(process.execPath, [cliEntry, "daemon"], {
    env: { ...process.env, OA_BUS_HOME: busHome },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  daemonProc.stdout?.on("data", (d) => {
    daemonLogs += String(d);
  });
  daemonProc.stderr?.on("data", (d) => {
    daemonLogs += String(d);
  });
  if (!daemonProc.pid) fail("daemon process failed to spawn");

  // 3. Ping over the live Windows named pipe.
  const st = await waitForStatus(pipePath);
  if (st.pid !== daemonProc.pid) {
    fail(`status pid mismatch: expected ${daemonProc.pid}, got ${st.pid}`);
  }
  console.log(`OK: daemon answered over named pipe (pid ${st.pid})`);

  // 4. Verify CLI `oa-bus status` connects over the named pipe.
  const statusOut = execFileSync(process.execPath, [cliEntry, "status"], {
    env: { ...process.env, OA_BUS_HOME: busHome },
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  console.log(
    `OK: oa-bus status succeeded (${statusOut.trim().split(/\r?\n/)[0] ?? ""})`,
  );

  // 5. Verify native Windows process inspection (`Get-CimInstance Win32_Process`).
  const procInfo = winProcessInfo(daemonProc.pid);
  if (!procInfo) fail(`winProcessInfo(${daemonProc.pid}) returned null`);
  if (procInfo.pid !== daemonProc.pid) {
    fail(`winProcessInfo pid mismatch: ${procInfo.pid} !== ${daemonProc.pid}`);
  }
  if (!procInfo.commandLine?.includes("daemon")) {
    fail(
      `winProcessInfo commandLine missing 'daemon': ${procInfo.commandLine}`,
    );
  }
  if (!procInfo.creationDate) {
    fail("winProcessInfo creationDate is empty");
  }
  console.log(
    `OK: winProcessInfo inspected pid ${procInfo.pid} (started ${procInfo.creationDate})`,
  );

  // 6. Verify a second daemon refuses EADDRINUSE without disrupting the first.
  let secondExitedNonZero = false;
  try {
    execFileSync(process.execPath, [cliEntry, "daemon"], {
      env: { ...process.env, OA_BUS_HOME: busHome },
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (e) {
    const status = (e as { status?: number | null }).status;
    secondExitedNonZero = status !== 0;
  }
  if (!secondExitedNonZero) {
    fail(
      "second daemon on the same named pipe should have failed with EADDRINUSE",
    );
  }
  const stAfter = await daemonStatus({ path: pipePath, timeoutMs: 2000 });
  if (stAfter.pid !== daemonProc.pid) {
    fail("first daemon was disrupted by second daemon start");
  }
  console.log(
    "OK: duplicate daemon rejected cleanly; primary daemon unaffected",
  );

  // 7. Verify `oa-bus doctor` runs cleanly without missing modules.
  let doctorOut = "";
  try {
    doctorOut = execFileSync(process.execPath, [cliEntry, "doctor"], {
      env: { ...process.env, OA_BUS_HOME: busHome },
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    doctorOut = `${err.stdout ?? ""}\n${err.stderr ?? ""}`;
  }
  if (/ERR_MODULE_NOT_FOUND|Cannot find (module|package)/i.test(doctorOut)) {
    fail(`oa-bus doctor reported missing module:\n${doctorOut}`);
  }
  console.log("OK: oa-bus doctor loaded cleanly");

  // 8. Stop the daemon and verify the named pipe closes cleanly.
  const exited = new Promise<void>((resolveExit) => {
    daemonProc?.once("exit", () => resolveExit());
  });
  daemonProc.kill();
  await Promise.race([
    exited,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error("daemon did not exit after kill")),
        10_000,
      ),
    ),
  ]);
  daemonProc = undefined;

  let stillListening = true;
  try {
    await daemonStatus({ path: pipePath, timeoutMs: 1000 });
  } catch {
    stillListening = false;
  }
  if (stillListening) {
    fail("named pipe still answered after daemon stopped");
  }
  console.log("OK: daemon stopped and named pipe closed cleanly");
} catch (err) {
  console.error("Daemon logs:\n", daemonLogs);
  throw err;
} finally {
  if (daemonProc && daemonProc.exitCode === null) {
    try {
      daemonProc.kill();
    } catch {}
  }
  await new Promise<void>((r) => mockHub.close(() => r()));
  try {
    rmSync(busHome, { recursive: true, force: true });
  } catch {}
}
