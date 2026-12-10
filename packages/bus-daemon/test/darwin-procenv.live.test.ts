import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { darwinProcEnv } from "../src/attest.ts";

// Runs the real JXA script through /usr/bin/osascript, with no mocked runner.
// The mocked tests in t3code-transport.test.ts never execute the script, which
// let a JXA bridging bug ship: NSData.length came back as a string, so a strict
// `!== 12` check refused every caller with t3code_env_unreadable.
describe.runIf(process.platform === "darwin")(
  "darwinProcEnv on real macOS",
  () => {
    it("reads T3CODE_THREAD_ID from a live child process", async () => {
      const threadId = "thr-live-darwin-procenv";
      const child = spawn(
        process.execPath,
        ["-e", "process.stdin.resume()"],
        {
          env: { ...process.env, T3CODE_THREAD_ID: threadId },
          stdio: ["pipe", "ignore", "ignore"],
        },
      );
      try {
        await once(child, "spawn");
        const env = darwinProcEnv(child.pid!);
        expect(env).not.toBeNull();
        expect(env?.T3CODE_THREAD_ID).toBe(threadId);
      } finally {
        child.kill();
      }
    });

    it("returns no thread id for a process without one", async () => {
      const env = { ...process.env };
      delete env.T3CODE_THREAD_ID;
      const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
        env,
        stdio: ["pipe", "ignore", "ignore"],
      });
      try {
        await once(child, "spawn");
        const read = darwinProcEnv(child.pid!);
        expect(read).not.toBeNull();
        expect(read?.T3CODE_THREAD_ID).toBeUndefined();
      } finally {
        child.kill();
      }
    });
  },
);
