import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import extension, {
  childHoldsMarker,
  proofStatus,
  socketPath,
} from "../assets/oa-bus.ts";

const dirs: string[] = [];
function tmp() {
  const dir = mkdtempSync(join(tmpdir(), "oa-px-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

it.each(["pi", "omp"])(
  "keeps the %s listener across session starts while an HTTP request is open",
  async (kind) => {
    vi.stubEnv("OA_BUS_HOME", join(tmp(), "bus"));
    const events = new Map<string, (e: object, c: typeof ctx) => unknown>();
    const ctx = {
      cwd: "/",
      sessionManager: { getSessionId: () => ref },
      ...(kind === "omp" && { agent: { kind: "main" }, mode: "tui" }),
    };
    let ref = "first";
    extension({
      registerTool() {},
      sendMessage() {},
      on(event, handler) {
        events.set(event, handler);
      },
    });
    const emit = (event: string) => events.get(event)?.({}, ctx);
    const socket = join(
      dirname(socketPath()),
      `${kind === "pi" ? "p" : "o"}${process.pid.toString(16)}.s`,
    );
    await emit("session_start");
    try {
      const original = lstatSync(socket);
      const pending = connect(socket);
      try {
        await once(pending, "connect");
        pending.write("GET / HTTP/1.1\r\n");
        ref = "second";
        await emit("session_start");
        expect(lstatSync(socket).ino).toBe(original.ino);
      } finally {
        pending.destroy();
      }
      const next = connect(socket);
      try {
        await once(next, "connect");
      } finally {
        next.destroy();
      }
    } finally {
      await emit("session_shutdown");
    }
    expect(existsSync(socket)).toBe(false);
  },
);

it.each([null, "SIGTERM"] as const)(
  "removes its socket on host exit (%s)",
  async (signal) => {
    const home = tmp();
    vi.stubEnv("OA_BUS_HOME", home);
    const asset = new URL("../assets/oa-bus.ts", import.meta.url).href;
    const host = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import extension from ${JSON.stringify(asset)};
    const events = new Map();
    extension({registerTool(){},sendMessage(){},on(e,h){events.set(e,h)}});
    await events.get("session_start")({}, {cwd:"/", sessionManager:{getSessionId:()=>"root"}});
    process.on("message", () => process.exit(0));
    process.send("ready");
  `,
      ],
      {
        env: { ...process.env, OA_BUS_HOME: home },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    const exited = once(host, "exit");
    try {
      await Promise.race([
        once(host, "message"),
        exited.then(() => {
          throw Error("host exited before startup");
        }),
      ]);
      const socket = join(
        dirname(socketPath()),
        `p${host.pid?.toString(16)}.s`,
      );
      expect(lstatSync(socket).isSocket()).toBe(true);
      if (signal) host.kill(signal);
      else host.send("exit");
      expect(await exited).toEqual(signal ? [null, signal] : [0, null]);
      expect(existsSync(socket)).toBe(false);
    } finally {
      host.kill();
      await exited;
    }
  },
);

it("verifies the child's exact open marker through a symlinked directory", async () => {
  const home = tmp();
  vi.stubEnv("OA_BUS_HOME", home);
  mkdirSync(join(home, "bin"));
  mkdirSync(join(home, "real"));
  symlinkSync(join(home, "real"), join(home, "alias"));
  const marker = join(home, "alias", "claim");
  writeFileSync(marker, "");
  const entry = join(home, "bin", "oa-bus.js");
  writeFileSync(
    entry,
    `const fs = require("node:fs"); process.send(fs.openSync(process.env.TEST_MARKER,"r")); process.on("message",()=>process.exit(0));`,
  );
  const child = fork(entry, ["mcp-artifacts"], {
    execArgv: [],
    env: { ...process.env, TEST_MARKER: marker },
  });
  const exited = once(child, "exit");
  try {
    const [fd] = await once(child, "message");
    const pid = child.pid;
    if (!pid) throw new Error("marker child has no PID");
    const runtime = async () => ({
      raw: process.execPath,
      canonical: realpathSync(process.execPath),
    });
    expect(
      await childHoldsMarker(
        runtime,
        "https://instance.example",
        pid,
        fd,
        marker,
      ),
    ).toBe(true);
    const other = join(home, "real", "other");
    symlinkSync(marker, other);
    expect(
      await childHoldsMarker(
        runtime,
        "https://instance.example",
        pid,
        fd,
        other,
      ),
    ).toBe(false);
  } finally {
    child.kill();
    await exited;
  }
});

it("answers 503 when the daemon gives no answer, 409 when it refuses (#4463)", async () => {
  const yes = () => true;
  expect(await proofStatus(async () => true, yes)).toBe(200);
  expect(await proofStatus(async () => false, yes)).toBe(409);
  expect(
    await proofStatus(
      async () => true,
      () => false,
    ),
  ).toBe(409);
  expect(
    await proofStatus(async () => {
      throw new Error("the daemon did not answer link_proof");
    }, yes),
  ).toBe(503);
});
