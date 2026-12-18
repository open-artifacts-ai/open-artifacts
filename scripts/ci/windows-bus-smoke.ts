/**
 * Native Windows CI smoke test for OA Bus (#2792, #4260).
 *
 * Runs against the real built CLI bundle (`packages/bus-cli/dist/index.js`) on
 * `windows-latest` and proves end-to-end:
 * 1. `daemonSocketPath(home)` persists `<home>/pipe-secret` and derives a secret-keyed
 *    `\\.\pipe\oa-bus-<24hex>` path.
 * 2. Starting the real daemon binds the Windows named pipe without `chmod`/`unlink`
 *    and signals readiness via `listening on <pipe>`.
 * 3. `daemonStatus` and `oa-bus status` ping the live daemon over the named pipe.
 * 4. `winProcessInfo(pid)` and `winProcessOwnerSid(pid)` inspect the live daemon via
 *    `Get-CimInstance Win32_Process`.
 * 5. A second daemon start on the same home exits cleanly non-zero with EADDRINUSE /
 *    "already listening" while the first daemon stays healthy.
 * 6. `oa-bus doctor` loads and runs cleanly on Windows with zero module errors.
 * 7. Stopping the daemon tears down the named pipe cleanly.
 * 8. `schtasks /Create` + `/Query` + `/Delete` validates our Task Scheduler v1.2 XML
 *    against real Windows Task Scheduler with clean teardown.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import {
  daemonSocketPath,
  readPipeSecret,
} from "../../packages/bus-adapter-claude-code/src/socket-path.ts";
import {
  encodeWindowsTaskXml,
  renderWindowsRunner,
  renderWindowsTaskXml,
  windowsTaskUserId,
} from "../../packages/bus-cli/src/steps/windows-service.ts";
import { daemonStatus } from "../../packages/bus-ipc/src/client.ts";
import { verifyPipeStatusProof } from "../../packages/bus-ipc/src/pipe-secret.ts";
import {
  winCurrentUserSid,
  winProcessInfo,
  winProcessOwnerSid,
} from "../../packages/bus-ipc/src/win-process.ts";

if (process.platform !== "win32") {
  console.error("windows-bus-smoke.ts must run on win32");
  process.exit(1);
}

const root = resolve(import.meta.dirname, "..", "..");
const cliEntry = join(root, "packages", "bus-cli", "dist", "index.js");
const busHome = realpathSync.native(
  mkdtempSync(join(tmpdir(), "oa-bus-win-smoke-")),
);

function fail(msg: string): never {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}

function waitForDaemonListening(
  proc: ChildProcess,
  onLog: (chunk: string) => void,
  deadlineMs = 20_000,
): Promise<string> {
  return new Promise<string>((resolveReady, rejectReady) => {
    let seen = "";
    const markerRe = /listening on (\\\\\.\\pipe\\oa-bus-[0-9a-f]{24})/;
    let settled = false;
    const finish = (err?: Error, pipePath?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.stdout?.off("data", onData);
      proc.stderr?.off("data", onData);
      proc.off("exit", onExit);
      proc.off("error", onError);
      if (err) rejectReady(err);
      else resolveReady(pipePath as string);
    };
    const onData = (d: Buffer | string) => {
      const s = String(d);
      onLog(s);
      seen += s;
      const m = markerRe.exec(seen);
      if (m?.[1]) finish(undefined, m[1]);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(
        new Error(
          `daemon exited before listening (code=${String(code)}, signal=${String(signal)})`,
        ),
      );
    };
    const onError = (err: Error) => finish(err);
    const timer = setTimeout(() => {
      finish(
        new Error(
          `daemon did not emit "listening on \\\\.\\pipe\\oa-bus-<24hex>" within ${deadlineMs}ms`,
        ),
      );
    }, deadlineMs);
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.once("exit", onExit);
    proc.once("error", onError);
  });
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
  // 1. Client read before daemon start must NOT create <busHome>/pipe-secret.
  if (readPipeSecret(busHome) !== null) {
    fail("expected readPipeSecret(busHome) to be null before daemon starts");
  }
  const missingPipe = daemonSocketPath(busHome);
  if (!/^\\\\\.\\pipe\\oa-bus-none-[0-9a-f]{24}$/.test(missingPipe)) {
    fail(`unexpected missing-daemon pipe path: ${missingPipe}`);
  }
  if (readPipeSecret(busHome) !== null) {
    fail("client daemonSocketPath() unexpectedly created pipe-secret");
  }
  console.log(
    "OK: read-only client check left pipe-secret absent before start",
  );

  // Write valid machine credentials for the local mock hub.
  writeFileSync(
    join(busHome, "machine.json"),
    JSON.stringify({
      hub: hubUrl,
      machine_id: "m_win_smoke_01",
      label: "win-ci-smoke",
      machine_token: `oa_machine_${"a".repeat(32)}`,
    }),
  );

  // 2. Start the real built daemon; it rotates pipe-secret and listens on the new pipe.
  daemonProc = spawn(process.execPath, [cliEntry, "daemon"], {
    env: { ...process.env, OA_BUS_HOME: busHome },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (!daemonProc.pid) fail("daemon process failed to spawn");
  const pipePath = await waitForDaemonListening(daemonProc, (chunk) => {
    daemonLogs += chunk;
  });
  const firstSecret = readPipeSecret(busHome);
  if (!firstSecret || !/^[0-9a-f]{64}$/.test(firstSecret)) {
    fail("daemon did not persist a valid 64-hex pipe-secret on start");
  }
  if (daemonSocketPath(busHome) !== pipePath) {
    fail(
      `daemonSocketPath mismatch after start: expected ${pipePath}, got ${daemonSocketPath(busHome)}`,
    );
  }
  console.log(`OK: named pipe path = ${pipePath}`);
  daemonProc.stdout?.on("data", (d) => {
    daemonLogs += String(d);
  });
  daemonProc.stderr?.on("data", (d) => {
    daemonLogs += String(d);
  });

  // 3. Ping over the live Windows named pipe and verify HMAC pipe-secret proof.
  const statusNonce = randomBytes(16).toString("hex");
  const st = await daemonStatus({
    path: pipePath,
    nonce: statusNonce,
    timeoutMs: 2000,
  });
  if (st.pid !== daemonProc.pid) {
    fail(`status pid mismatch: expected ${daemonProc.pid}, got ${st.pid}`);
  }
  if (!verifyPipeStatusProof(firstSecret, statusNonce, st.proof)) {
    fail("daemon status reply failed pipe-secret HMAC proof verification");
  }
  console.log(
    `OK: daemon answered over named pipe with valid HMAC proof (pid ${st.pid})`,
  );

  // 4. Verify CLI `oa-bus status` connects over the named pipe.
  // The local mock hub intentionally returns 503, so `oa-bus status` exits 1 ("down")
  // after fetching live daemon status (including our label `win-ci-smoke`) over the pipe.
  let statusOut = "";
  try {
    statusOut = execFileSync(process.execPath, [cliEntry, "status"], {
      env: { ...process.env, OA_BUS_HOME: busHome },
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    statusOut = `${err.stdout ?? ""}\n${err.stderr ?? ""}`;
  }
  if (!statusOut.includes("win-ci-smoke")) {
    fail(
      `oa-bus status did not reach the live daemon over the named pipe:\n${statusOut}`,
    );
  }
  console.log(
    `OK: oa-bus status reached daemon over named pipe (${statusOut.trim().split(/\r?\n/)[0] ?? ""})`,
  );

  // 5. Verify native Windows process inspection & same-user SID ownership.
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
  const currentSid = winCurrentUserSid();
  const ownerSid = winProcessOwnerSid(daemonProc.pid);
  if (!currentSid || ownerSid !== currentSid) {
    fail(
      `winProcessOwnerSid mismatch: expected ${String(currentSid)}, got ${String(ownerSid)}`,
    );
  }
  console.log(
    `OK: winProcessInfo + GetOwnerSid verified pid ${procInfo.pid} (started ${procInfo.creationDate})`,
  );

  // 6. Verify a second daemon exits non-zero (not timeout) with EADDRINUSE / already listening.
  let secondStatus: number | null | undefined;
  let secondOutput = "";
  try {
    execFileSync(process.execPath, [cliEntry, "daemon"], {
      env: { ...process.env, OA_BUS_HOME: busHome },
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    fail("second daemon on the same named pipe unexpectedly exited 0");
  } catch (e) {
    const err = e as {
      status?: number | null;
      stderr?: string;
      stdout?: string;
    };
    secondStatus = err.status;
    secondOutput = `${err.stderr ?? ""}\n${err.stdout ?? ""}`;
  }
  if (typeof secondStatus !== "number" || secondStatus === 0) {
    fail(
      `second daemon did not exit cleanly non-zero (status=${String(secondStatus)}):\n${secondOutput}`,
    );
  }
  if (!/EADDRINUSE|already listening/i.test(secondOutput)) {
    fail(
      `second daemon output missing EADDRINUSE / 'already listening':\n${secondOutput}`,
    );
  }
  const stAfter = await daemonStatus({ path: pipePath, timeoutMs: 2000 });
  if (stAfter.pid !== daemonProc.pid) {
    fail("first daemon was disrupted by second daemon start");
  }
  if (readPipeSecret(busHome) !== firstSecret) {
    fail("duplicate daemon start unexpectedly rotated pipe-secret");
  }
  console.log(
    `OK: duplicate daemon exited ${secondStatus} with EADDRINUSE/already listening; primary daemon unaffected`,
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

  // 8b. Restart daemon on the same busHome and verify pipe-secret rotates to a new pipe name.
  daemonProc = spawn(process.execPath, [cliEntry, "daemon"], {
    env: { ...process.env, OA_BUS_HOME: busHome },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (!daemonProc.pid) fail("restarted daemon process failed to spawn");
  const pipePath2 = await waitForDaemonListening(daemonProc, (chunk) => {
    daemonLogs += chunk;
  });
  if (pipePath2 === pipePath) {
    fail(`restarted daemon reused old named pipe ${pipePath}`);
  }
  if (daemonSocketPath(busHome) !== pipePath2) {
    fail(
      `daemonSocketPath did not follow rotated pipe: expected ${pipePath2}, got ${daemonSocketPath(busHome)}`,
    );
  }
  const st2 = await daemonStatus({ path: pipePath2, timeoutMs: 2000 });
  if (st2.pid !== daemonProc.pid) {
    fail(
      `restarted daemon pid mismatch: expected ${daemonProc.pid}, got ${st2.pid}`,
    );
  }
  console.log(
    `OK: daemon restart rotated pipe-secret to new pipe ${pipePath2}`,
  );
  const exited2 = new Promise<void>((resolveExit) => {
    daemonProc?.once("exit", () => resolveExit());
  });
  daemonProc.kill();
  await Promise.race([
    exited2,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error("restarted daemon did not exit after kill")),
        10_000,
      ),
    ),
  ]);
  daemonProc = undefined;

  // 9. Validate Windows Task Scheduler XML against real `schtasks` (create, query, delete).
  const taskName = `OpenArtifactsBusCISmoke-${process.pid}`;
  const runnerPath = join(busHome, "service-runner.mjs");
  const xmlPath = join(busHome, `${taskName}.xml`);
  const logFile = join(busHome, "logs", "daemon.log");
  writeFileSync(
    runnerPath,
    renderWindowsRunner({
      node: process.execPath,
      entry: cliEntry,
      env: { OA_BUS_HOME: busHome, OA_BUS_SERVICE: "1" },
      out: logFile,
      err: logFile,
    }),
  );
  writeFileSync(
    xmlPath,
    encodeWindowsTaskXml(
      renderWindowsTaskXml({
        node: process.execPath,
        runner: runnerPath,
        workDir: busHome,
        userId: windowsTaskUserId(userInfo().username, process.env),
      }),
    ),
  );
  try {
    execFileSync(
      "schtasks",
      ["/Create", "/TN", taskName, "/XML", xmlPath, "/F"],
      {
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      },
    );
    const queryOut = execFileSync(
      "schtasks",
      ["/Query", "/TN", taskName, "/FO", "LIST"],
      {
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      },
    );
    if (!queryOut.includes(taskName)) {
      fail(`schtasks /Query output did not contain ${taskName}:\n${queryOut}`);
    }
    console.log(`OK: schtasks /Create + /Query validated XML (${taskName})`);
  } finally {
    try {
      execFileSync("schtasks", ["/Delete", "/TN", taskName, "/F"], {
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {}
  }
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
