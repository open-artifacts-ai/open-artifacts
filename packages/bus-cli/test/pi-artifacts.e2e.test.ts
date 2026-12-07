import { fork } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { daemonSocketPath, shortSocketDir } from "@oa/bus-adapter-claude-code";
import { BUS_CAPS } from "@oa/bus-protocol";
import { build } from "esbuild";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import extension from "../../bus-adapter-pi/assets/oa-bus.ts";
import { daemonHarness, stopAll } from "../../bus-daemon/test/helpers.ts";
import { launcherText } from "../src/steps/service.ts";

const tmp = mkdtempSync(join(tmpdir(), "oa-pi-proxy-"));
const script = join(tmp, "proxy.mjs");
beforeAll(async () => {
  // A real direct child: the native adapter checks its OS parent and its open fd.
  await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../", import.meta.url)),
      contents: `
      import {ArtifactsMcpProxy, SingleFlightTokenStore} from "@oa/bus-adapter-claude-code";
      import {LINK_PROOF_HEADER, LINK_KIND_HEADER} from "@oa/bus-ipc";
      import {createHash} from "node:crypto";
      const proxies = new Map();
      process.on("message", async ({origin}) => {
        let proxy = proxies.get(origin);
        if (!proxy) {
          proxy = new ArtifactsMcpProxy({
            instance: origin,
            tokens: new SingleFlightTokenStore({getToken: () => "machine"}),
            connect: () => { throw Error("a Pi proxy cannot own a second daemon link"); },
            fetch: async (_url, init) => {
              const headers = new Headers(init.headers);
              const proof = headers.get(LINK_PROOF_HEADER);
              const result = {kind: headers.get(LINK_KIND_HEADER), hash: proof && createHash("sha256").update(proof).digest("hex")};
              return Response.json({jsonrpc:"2.0", id:1, result});
            }
          });
          proxies.set(origin, proxy);
        }
        process.send(await proxy.call({name: "list_artifacts"}));
      });
    `,
    },
    outfile: script,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await stopAll();
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

it.each(["pi", "omp"] as const)(
  "links %s through its native daemon session and scopes refusals to the harness",
  async (kind) => {
    const h = await daemonHarness({ attest: undefined });
    const origin = `http://127.0.0.1:${(h.wss.address() as { port: number }).port}`;
    h.toDaemon({
      id: "welcome",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "test",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.linkArg],
    });
    const home = mkdtempSync(join(tmp, `bus-${"x".repeat(80)}-`));
    vi.stubEnv("OA_BUS_HOME", home);
    const sock = daemonSocketPath(home);
    if (dirname(sock) === shortSocketDir(home)) {
      mkdirSync(dirname(sock), { mode: 0o700 });
      onTestFinished(() =>
        rmSync(dirname(sock), { recursive: true, force: true }),
      );
    }
    symlinkSync(h.socketPath, sock);
    const handlers = new Map<
      string,
      ((event: unknown, ctx: Ctx) => unknown)[]
    >();
    type Ctx = {
      cwd: string;
      sessionManager: { getSessionId: () => string };
      agent?: { kind: string };
      mode?: string;
    };
    let self!: (ctx: Ctx) => Promise<unknown>;
    extension({
      registerTool(tool) {
        if (tool.name === "oabus_self")
          self = (ctx) => tool.execute("self", {}, undefined, undefined, ctx);
      },
      sendMessage() {},
      on(event, handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
    });
    let ref = `${kind}-first`;
    let mode = "tui";
    const context = (sub = false): Ctx => ({
      cwd: home,
      sessionManager: { getSessionId: () => (sub ? "sub" : ref) },
      ...(kind === "omp"
        ? { agent: { kind: sub ? "sub" : "main" }, mode }
        : {}),
    });
    const emit = async (event: string, sub = false) => {
      for (const handler of handlers.get(event) ?? [])
        await handler({}, context(sub));
    };
    await emit("session_start");
    const bin = join(home, "bin");
    mkdirSync(join(bin, "dist"), { recursive: true });
    const entry = join(bin, "dist", "index.js");
    copyFileSync(script, entry);
    writeFileSync(
      join(bin, "package.json"),
      JSON.stringify({ type: "module" }),
    );
    writeFileSync(join(bin, "node"), launcherText(process.execPath), {
      mode: 0o700,
    });
    const child = fork(entry, ["mcp-artifacts"], {
      execPath: join(bin, "node"),
      execArgv: [],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const call = async (target = origin) => {
      const reply = once(child, "message");
      child.send({ origin: target });
      return (await reply)[0] as { hash: string | null; kind: string | null };
    };
    try {
      // A sibling stdio tool has the right parent and can hold a hash marker.
      // Its executable entrypoint still has to be the installed bus proxy.
      const other = fork(script, ["mcp-artifacts"], {
        execArgv: [],
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      try {
        const response = once(other, "message");
        other.send({ origin });
        expect((await response)[0]).toEqual({ kind, hash: null });
      } finally {
        const exited = once(other, "exit");
        other.kill();
        await exited;
      }
      const first = await call();
      expect(first.kind).toBe(kind);
      expect(h.of("link_bind")).toContainEqual(
        expect.objectContaining({ agent_ref: ref, hash: first.hash }),
      );
      expect(await call()).toEqual(first);
      expect(await call("https://another.example")).toEqual({
        kind,
        hash: null,
      });
      if (kind === "omp") {
        await emit("session_start", true);
        expect(await call()).toEqual({ kind, hash: null });
        await emit("session_shutdown", true);
        await emit("session_before_switch");
        expect(await call()).toEqual({ kind, hash: null });
        ref = "omp-second";
        await emit("session_switch");
        // A self response fences the asynchronous switch on the native socket.
        await self(context());
        const second = await call();
        expect(second.kind).toBe(kind);
        expect(second.hash).not.toBe(first.hash);
        expect(h.of("link_bind")).toContainEqual(
          expect.objectContaining({ agent_ref: ref, hash: second.hash }),
        );
        await emit("session_shutdown");
        mode = "rpc"; // ACP also reports RPC.
        ref = "omp-rpc";
        await emit("session_start");
        expect(await call()).toEqual({ kind, hash: null });
      }
    } finally {
      const exited = once(child, "exit");
      child.kill();
      await exited;
      await emit("session_shutdown");
    }
  },
);
