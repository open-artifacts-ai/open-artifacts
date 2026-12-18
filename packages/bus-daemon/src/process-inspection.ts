import { isValidPid, winProcessListAsync } from "@oa/bus-ipc";
import type { Proc } from "./codex-attest.ts";
import { PROC_START_TTL_MS } from "./liveness/claude.ts";
import { lockHoldersWindowsAsync } from "./win-locks.ts";

type Rows = Map<number, Proc>;
type Writers = Map<string, number[]>;

export type WindowsProbes = {
  processes: (pids: number[]) => Promise<Rows | undefined>;
  writers: (files: string[]) => Promise<Writers | undefined>;
};

/** Combine requests up to the start of the OS read. A later request always
 * gets a new observation, even if the previous one is still in flight. */
export function batchProbe<K, V>(
  read: (keys: K[]) => Promise<V | undefined>,
  serial = false,
) {
  let pending = new Set<K>();
  let waiting: ((value: V | undefined) => void)[] = [];
  let running = false;
  const flush = async () => {
    const keys = [...pending];
    const current = waiting;
    pending = new Set();
    waiting = [];
    running = serial;
    let value: V | undefined;
    try {
      value = await read(keys);
    } catch {
      // Unavailable evidence is unknown. Never reuse the previous result.
    }
    for (const resolve of current) resolve(value);
    if (serial) {
      if (waiting.length) setImmediate(flush);
      else running = false;
    }
  };
  return (keys: K[]) =>
    new Promise<V | undefined>((resolve) => {
      for (const key of keys) pending.add(key);
      waiting.push(resolve);
      if (!running) {
        running = true;
        setImmediate(flush);
      }
    });
}

async function windowsRows(pids: number[]): Promise<Rows | undefined> {
  const processes = await winProcessListAsync({ pids });
  if (!processes) return undefined;
  const rows: Rows = new Map();
  for (const p of processes) {
    if (!p.creationDate) continue;
    rows.set(p.pid, {
      ppid: p.ppid,
      start: p.creationDate,
      comm: p.executablePath ?? p.name,
    });
  }
  return rows;
}

export function windowsProbes(overrides: Partial<WindowsProbes> = {}) {
  const processes = batchProbe(overrides.processes ?? windowsRows);
  // Two simultaneous lock probes would see one another as extra openers.
  const writers = batchProbe(
    overrides.writers ?? lockHoldersWindowsAsync,
    true,
  );
  // Only for pruning persisted link hashes. Never authorizes a hello, a
  // reconnect or a link replay. Prime this from the same observation so
  // saving the proof does not start a second CIM query.
  const recent = new Map<number, { at: number; start: string | null }>();
  const remember = (pid: number, at: number, start: string | null) => {
    if ((recent.get(pid)?.at ?? -1) > at) return;
    recent.delete(pid);
    if (recent.size >= 1024)
      recent.delete(recent.keys().next().value as number);
    recent.set(pid, { at, start });
  };
  const read = async (ids: number[]) => {
    if (!ids.length) return new Map<number, Proc>();
    if (!ids.every(isValidPid)) return undefined;
    const at = performance.now();
    const rows = await processes(ids);
    for (const id of ids) remember(id, at, rows?.get(id)?.start ?? null);
    return rows;
  };
  return {
    processes: read,
    startForCleanup: (pid: number) => {
      const known = recent.get(pid);
      const at = performance.now();
      if (known && at - known.at < PROC_START_TTL_MS) return known.start;
      remember(pid, at, null);
      void read([pid]);
      return null;
    },
    writers: (files: string[]) =>
      files.length
        ? writers(files)
        : Promise.resolve(new Map<string, number[]>()),
  };
}
