import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonSocketPath } from "@oa/bus-adapter-claude-code";
import { rotatePipeSecret } from "@oa/bus-ipc";
import { afterEach, vi } from "vitest";
import type { Proc } from "../src/codex-attest.ts";
import { hello, stopAll } from "./helpers.ts";

export const thread = "01a18536-7f07-7680-b17c-199e3dadf886";
export const start = "2026-10-29T01:11:42.9876540Z";
export const identity = {
  ppid: 100,
  thread_id: thread,
  call_id: "call_1",
  thread_source: "user",
} as const;
export const codex = hello({
  kind: "codex",
  agent_ref: thread,
  pid: 200,
  codex: identity,
});
const homes: string[] = [];
export function windowsFixture() {
  const home = mkdtempSync(join(tmpdir(), "ob-win-"));
  homes.push(home);
  const locks = join(home, "thread-writer-locks");
  mkdirSync(locks);
  const lock = join(locks, `${thread}.lock`);
  writeFileSync(lock, "");
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  writeFileSync(
    join(day, `rollout-test-${thread}.jsonl`),
    readFileSync(
      join(import.meta.dirname, "fixtures", "codex-rollout-at-call.jsonl"),
      "utf8",
    ).replaceAll('"/work/project"', JSON.stringify(home)),
  );
  const rows = new Map<number, Proc>([
    [100, { ppid: 1, start, comm: "CoDeX.exe" }],
    [200, { ppid: 100, start, comm: "node.exe" }],
    [300, { ppid: 1, start, comm: "opencode.exe" }],
  ]);
  if (process.platform === "win32") rotatePipeSecret(home);
  return { home, lock, rows, path: daemonSocketPath(home) };
}
afterEach(async () => {
  vi.useRealTimers();
  await stopAll();
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true });
});
