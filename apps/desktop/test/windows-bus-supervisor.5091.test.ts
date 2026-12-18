// Exercise the real Desktop supervisor against the bus daemon across IPC.
import "../../../packages/bus-ipc/test-setup/home-sentinel.ts";
import { execFile } from "node:child_process";
import {
  connectDaemon,
  daemonHabits,
  daemonStatus,
  helloTimeoutMs,
  winProcessListAsync,
} from "@oa/bus-ipc";
import { sanitizeBusEnv } from "@oa/desktop-core";
import { expect, it, vi } from "vitest";
import {
  daemonHarness,
  eventCounter,
} from "../../../packages/bus-daemon/test/helpers.ts";
import {
  codex,
  windowsFixture,
} from "../../../packages/bus-daemon/test/windows-fixture.ts";
import { createWorkspaceBus } from "../src/main/workspace-bus.ts";

it.skipIf(process.platform !== "win32")(
  "reads a live Windows process pair with only Desktop's restricted helper environment",
  async () => {
    const { home } = windowsFixture();
    const env = sanitizeBusEnv(process.env, {
      busHome: home,
      platform: "win32",
    });
    const rows = await winProcessListAsync({
      env,
      pids: [process.pid, process.ppid],
    });
    if (!rows) {
      // Only record timing, phase names and exit codes. Never print the
      // environment, command output, usernames, or file paths.
      const plain = { ...env };
      delete plain.ELECTRON_RUN_AS_NODE;
      const variants: Record<string, [NodeJS.ProcessEnv | undefined, string]> =
        {
          cli: [undefined, ""],
          helper: [env, ""],
          plain: [plain, ""],
          cache: [{ ...env, PSModuleAnalysisCachePath: "NUL" }, ""],
          modules: [
            env,
            "Import-Module -Name CimCmdlets,Microsoft.PowerShell.Utility -ErrorAction Stop",
          ],
          add: [env, "Add-Type -AssemblyName System -ErrorAction Stop"],
          qualified: [
            env,
            "CimCmdlets\\Get-CimInstance Win32_Process -Filter 'ProcessId=4' -ErrorAction Stop | Out-Null",
          ],
        };
      console.warn(
        "CLI policy supplied",
        Object.keys(process.env).some(
          (k) => k.toLowerCase() === "psexecutionpolicypreference",
        ),
      );
      await Promise.all(
        Object.entries(variants).map(async ([label, [probe, command]]) => {
          const t = performance.now();
          await winProcessListAsync({
            env: probe,
            pids: [process.pid, process.ppid],
            timeoutMs: 16_000,
            exec: (file, args, opts) =>
              new Promise((resolve) => {
                const script = args.pop();
                args.push(
                  `$ErrorActionPreference='Stop'
[Console]::Error.WriteLine('oa:start')
$p = [System.Diagnostics.Process]::GetCurrentProcess()
[Console]::Error.WriteLine('oa:native')
$s = [System.Management.ManagementObjectSearcher]::new("SELECT ProcessId,ParentProcessId,CreationDate,Name,ExecutablePath FROM Win32_Process WHERE ProcessId=$PID")
$r = $s.Get().Count
[Console]::Error.WriteLine('oa:wmi')
$null = [Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
$j = [System.Web.Script.Serialization.JavaScriptSerializer]::new()
[Console]::Error.WriteLine('oa:json')
${command}
[Console]::Error.WriteLine('oa:command')
${script}
[Console]::Error.WriteLine('oa:done')`,
                );
                const child = execFile(
                  file,
                  args,
                  opts,
                  (err, stdout, stderr) => {
                    console.warn(
                      "Lookup sample",
                      label,
                      Math.round(performance.now() - t),
                      err?.code,
                      err?.signal,
                      stderr.match(/oa:[a-z]+/g)?.join(","),
                      stdout.length,
                    );
                    resolve(stdout);
                  },
                );
                child.stdin?.end();
              }),
          });
        }),
      );
    }
    expect(rows?.find((row) => row.pid === process.pid)).toMatchObject({
      ppid: process.ppid,
      name: expect.stringMatching(/^node\.exe$/i),
      creationDate: expect.stringMatching(/Z$/),
    });
  },
  50_000,
);

it.each([9000, 19_000])(
  "keeps Desktop and unrelated sockets responsive across a %i ms Windows process read and a slow writer check",
  async (snapshotMs) => {
    const { home, lock, rows, path } = windowsFixture();
    vi.useFakeTimers({
      toFake: [
        "Date",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
      ],
    });
    const started = eventCounter();
    const release = eventCounter();
    const processes = vi.fn(async (ids: number[]) => {
      if (ids.includes(200)) {
        started.hook();
        await release.reach(1);
      }
      return rows;
    });
    const writers = vi.fn(async () => {
      started.hook();
      await release.reach(2);
      return new Map([[lock, [100]]]);
    });
    const machine = {
      hub: "https://team.example",
      machine_id: "1".repeat(16),
      label: "laptop",
      machine_token: `oa_machine_${"B".repeat(32)}`,
    };
    const h = await daemonHarness(
      {
        socketPath: path,
        attest: undefined,
        windows: { processes, writers },
        codex: { home, retryMs: 0 },
        habitsOff: () => true,
      },
      { machineId: machine.machine_id },
    );
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: machine.machine_id,
      machine_label: "laptop",
      server_version: "1",
    });
    await h.quiet();
    h.onFrame((f) => {
      if (f.type === "list")
        h.toDaemon({ id: f.id, type: "roster", agents: [] });
    });
    let owned = false;
    const supervisor = {
      start: () => {
        owned = true;
      },
      stop: vi.fn(() => {
        owned = false;
      }),
      getStatus: () => ({
        state: owned ? ("running" as const) : ("stopped" as const),
        pid: owned ? process.pid : null,
        restarts: 0,
        lastExitCode: null,
        lastError: null,
      }),
    };
    const inspect = vi.fn(async () =>
      owned ? daemonStatus({ path, timeoutMs: 5000 }) : null,
    );
    const bus = createWorkspaceBus(home, supervisor, inspect);
    const ready = eventCounter();
    bus.subscribe?.(() => {
      if (bus.getStatus().state !== "starting") ready.hook();
    });
    try {
      bus.start(machine.hub, machine);
      await ready.reach(1);
      expect(bus.getStatus().state).toBe("running");
      const client = connectDaemon({
        path,
        hello: codex,
        timeoutMs: helloTimeoutMs("codex", "win32"),
      });
      await started.reach(1);
      // The bad caller receives the refusal while the unrelated CIM read is still pending.
      await expect(
        h.adapter("invalid", {
          kind: "opencode",
          pid: 300,
          attest: { proc_start: "2026-10-29T01:11:42.9876541Z" },
        }),
      ).rejects.toMatchObject({ reason: "opencode process start time moved" });
      inspect.mockClear();
      for (const [phase, duration] of [
        [1, snapshotMs],
        [2, 9000],
      ] as const) {
        await started.reach(phase);
        for (let elapsed = 0; elapsed < duration; elapsed += 5000) {
          await vi.advanceTimersByTimeAsync(Math.min(5000, duration - elapsed));
          await bus.recheck?.();
          await expect(daemonHabits({ path })).resolves.toBeNull();
        }
        expect(bus.getStatus()).toMatchObject({
          state: "running",
          hubConnected: true,
          pid: process.pid,
        });
        expect(supervisor.stop).not.toHaveBeenCalled();
        release.hook();
      }
      (await client).close();
      expect(inspect.mock.calls.length).toBeGreaterThanOrEqual(
        Math.ceil(snapshotMs / 5000) + 2,
      );
      expect(processes.mock.calls).toEqual([[[200, 100]], [[300]]]);
      expect(writers).toHaveBeenCalledExactlyOnceWith([lock]);
    } finally {
      await bus.stop();
    }
  },
);
