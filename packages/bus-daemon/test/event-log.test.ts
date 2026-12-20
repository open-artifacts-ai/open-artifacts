import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODEX_REFUSALS,
  createEventLog,
  formatEvent,
  refusalKey,
} from "../src/index.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "oa-evlog-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const at = new Date("2026-11-11T10:00:00.000Z");

describe("formatEvent", () => {
  it("is one line: time, event, fields", () => {
    expect(
      formatEvent(at, "agent_join", { kind: "codex", name: "a b", pid: 7 }),
    ).toBe('2026-11-11T10:00:00.000Z agent_join kind=codex name="a b" pid=7');
  });
  it("keeps the steer fallback step and code without raw RPC text", () => {
    expect(
      formatEvent(at, "codex_steer_fallback", {
        thread: "T",
        step: "resume",
        code: -32600,
        reason: "in_process_writer",
        message: "private",
      }),
    ).toBe(
      "2026-11-11T10:00:00.000Z codex_steer_fallback thread=T step=resume code=-32600 reason=in_process_writer",
    );
  });
  it("never writes a body, a token or a hash, nor a newline", () => {
    const line = formatEvent(at, "x", {
      body: "secret text",
      token: "tok",
      proof: "p",
      hash: "h",
      reason: "a\nb",
    });
    expect(line).not.toMatch(/secret|tok|proof|hash/);
    expect(line).toBe('2026-11-11T10:00:00.000Z x reason="a b"');
    expect(line).not.toContain("\n");
  });
  it("strips C1, bidi, format and line-separator characters", () => {
    const line = formatEvent(at, "x", {
      name: "a\u009bb\u202ec\u2028d\u2029e\u200bf",
    });
    // biome-ignore lint/suspicious/noMisleadingCharacterClass: the test is about these characters
    expect(line).not.toMatch(/[\p{Cc}\p{Cf}\u2028\u2029]/u);
    expect(line).toContain('name="a c d e f"');
  });
  it("truncates long values", () => {
    expect(formatEvent(at, "x", { name: "n".repeat(500) }).length).toBeLessThan(
      200,
    );
  });
});

describe("refusalKey", () => {
  it("names the CODEX_REFUSALS key, maps T3 Code refusals, else other", () => {
    expect(refusalKey(CODEX_REFUSALS.subagent)).toBe("subagent");
    expect(
      refusalKey(
        "T3 Code session token is missing. Run 'oa-bus install --t3code-oauth'",
      ),
    ).toBe("t3code_token_missing");
    expect(
      refusalKey(
        "T3 Code session token was rejected. Run 'oa-bus install --t3code-oauth'",
      ),
    ).toBe("t3code_token_rejected");
    expect(
      refusalKey("caller is not a descendant of the T3 Code server process"),
    ).toBe("t3code_not_descendant");
    expect(
      refusalKey(
        "could not verify T3 Code thread via t3_thread_read (http_error)",
      ),
    ).toBe("t3code_read_failed");
    expect(refusalKey("anything else")).toBe("other");
  });
});

describe("createEventLog", () => {
  it("appends lines, creating the folder", async () => {
    const f = join(tmp(), "logs", "daemon.log");
    const log = createEventLog(f, { now: () => at });
    log("daemon_start", { version: "1.2.3", pid: 1 });
    log("hub_connect");
    await log.flush();
    expect(readFileSync(f, "utf8").split("\n")).toEqual([
      "2026-11-11T10:00:00.000Z daemon_start version=1.2.3 pid=1",
      "2026-11-11T10:00:00.000Z hub_connect",
      "",
    ]);
  });
  it("rotates to .1 past the limit and keeps one old file", async () => {
    const f = join(tmp(), "daemon.log");
    const log = createEventLog(f, { maxBytes: 200, now: () => at });
    for (let i = 0; i < 20; i++) log("e", { id: String(i) });
    await log.flush();
    expect(existsSync(`${f}.1`)).toBe(true);
    expect(existsSync(`${f}.2`)).toBe(false);
    expect(readFileSync(f, "utf8").length).toBeLessThanOrEqual(200);
    expect(readFileSync(f, "utf8")).toContain("id=19");
  });
  it("rotates by bytes, not characters", async () => {
    const f = join(tmp(), "daemon.log");
    const log = createEventLog(f, { maxBytes: 300, now: () => at });
    for (let i = 0; i < 6; i++) log("e", { name: "é".repeat(40) });
    await log.flush();
    expect(existsSync(`${f}.1`)).toBe(true);
    expect(statSync(f).size).toBeLessThanOrEqual(300);
  });
  it("makes an existing loose file and folder owner-only", async () => {
    const d = tmp();
    const f = join(d, "logs", "events.log");
    mkdirSync(join(d, "logs"), { mode: 0o755 });
    writeFileSync(f, "old\n", { mode: 0o644 });
    const log = createEventLog(f, { now: () => at });
    log("e");
    await log.flush();
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(statSync(join(d, "logs")).mode & 0o777).toBe(0o700);
    expect(readFileSync(f, "utf8")).toContain("old\n");
  });
  it("does not write through a symlinked events.log", async () => {
    const d = tmp();
    const target = join(d, "target");
    writeFileSync(target, "keep\n");
    const f = join(d, "events.log");
    symlinkSync(target, f);
    const log = createEventLog(f, { now: () => at });
    log("e");
    await log.flush();
    expect(readFileSync(target, "utf8")).toBe("keep\n");
  });
  it("writes nothing into a symlinked log folder", async () => {
    const d = tmp();
    const real = join(d, "real");
    mkdirSync(real, { mode: 0o755 });
    symlinkSync(real, join(d, "logs"));
    const log = createEventLog(join(d, "logs", "events.log"), {
      now: () => at,
    });
    log("e");
    await log.flush();
    expect(existsSync(join(real, "events.log"))).toBe(false);
    expect(statSync(real).mode & 0o777).toBe(0o755);
  });
  it("refuses a folder swapped for a symlink after the first write", async () => {
    const d = tmp();
    const logs = join(d, "logs");
    const real = join(d, "real");
    mkdirSync(real, { mode: 0o700 });
    const log = createEventLog(join(logs, "events.log"), { now: () => at });
    log("first");
    await log.flush();
    renameSync(logs, join(d, "moved"));
    symlinkSync(real, logs);
    log("later");
    await log.flush();
    expect(existsSync(join(real, "events.log"))).toBe(false);
    expect(readFileSync(join(d, "moved", "events.log"), "utf8")).not.toContain(
      "later",
    );
  });
  it("sets modes through the descriptor and leaves a symlink target's mode alone", async () => {
    const d = tmp();
    const target = join(d, "target");
    writeFileSync(target, "keep\n", { mode: 0o644 });
    chmodSync(target, 0o644);
    const f = join(d, "events.log");
    symlinkSync(target, f);
    symlinkSync(target, `${f}.1`);
    const log = createEventLog(f, { now: () => at });
    log("e");
    await log.flush();
    expect(statSync(target).mode & 0o777).toBe(0o644);
    expect(readFileSync(target, "utf8")).toBe("keep\n");
  });
  it("does not hang on, or write to, a FIFO events.log", async () => {
    const d = tmp();
    const f = join(d, "events.log");
    execFileSync("mkfifo", [f]);
    const log = createEventLog(f, { now: () => at });
    log("e");
    await log.flush();
    expect(statSync(f).isFIFO()).toBe(true);
  });
  it("starts from the file's existing size", async () => {
    const f = join(tmp(), "daemon.log");
    writeFileSync(f, "x".repeat(190));
    const log = createEventLog(f, { maxBytes: 200, now: () => at });
    log("e");
    await log.flush();
    expect(readFileSync(`${f}.1`, "utf8")).toBe("x".repeat(190));
  });
  it("bounds the queue, counts drops and says so once drained", async () => {
    const f = join(tmp(), "events.log");
    const log = createEventLog(f, { maxPending: 3, now: () => at });
    for (let i = 0; i < 10; i++) log("e", { id: String(i) });
    await log.flush();
    const lines = readFileSync(f, "utf8").trim().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines.at(-1)).toBe("2026-11-11T10:00:00.000Z events_dropped n=7");
  });
  it("swallows an fs error and never throws", async () => {
    const d = tmp();
    writeFileSync(join(d, "file"), "");
    const log = createEventLog(join(d, "file", "sub", "daemon.log"));
    expect(() => log("e")).not.toThrow();
    await expect(log.flush()).resolves.toBeUndefined();
  });
});
