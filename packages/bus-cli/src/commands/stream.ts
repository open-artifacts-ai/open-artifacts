import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { StreamNameSchema } from "@oa/shared/streams";
import WebSocket from "ws";
import { type Ctx, sayErr } from "../context.ts";
import { originOf, readMachine } from "../machine.ts";
import {
  type AllowedAction,
  buildAllowlist,
  loadAllowConfig,
  parseAllowSpec,
} from "../stream/allow.ts";
import {
  type Child,
  type Conn,
  type ConnHandlers,
  runProducer,
  type StreamIo,
} from "../stream/producer.ts";

export const STREAM_KEY_ENV = "OA_STREAM_KEY";

/** The hub's origin as a WebSocket origin. */
const wsOrigin = (hub: string): string =>
  originOf(hub).replace(/^http(s?):/, "ws$1:");

/** The producer socket URL of one stream, with the declared allowlist (the hub reads `actions`). */
export function producerUrl(
  hub: string,
  stream: string,
  actions: string[],
): string {
  const u = new URL(
    `/api/v1/streams/${encodeURIComponent(stream)}/producer`,
    wsOrigin(hub),
  );
  if (actions.length) u.searchParams.set("actions", actions.join(","));
  return u.href;
}

type StreamCmd = {
  name: string;
  run: string;
  hub?: string;
  keyFile?: string;
  allowActions: string[];
  allowConfig?: string;
};

/** The child's environment without the stream key: nothing it runs needs it. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  delete env[STREAM_KEY_ENV];
  return env;
}

function wrapChild(c: ReturnType<typeof spawn>): Child {
  let exited = false;
  return {
    onStdout: (cb) => {
      c.stdout?.setEncoding("utf8");
      c.stdout?.on("data", (d: string) => cb(d));
    },
    onExit: (cb) => {
      const done = (code: number | null) => {
        if (exited) return;
        exited = true;
        cb(code);
      };
      c.on("exit", (code) => done(code));
      c.on("error", () => done(127));
    },
    kill: () => {
      try {
        c.kill("SIGTERM");
      } catch {
        // already gone
      }
    },
  };
}

function realConn(url: string, key: string, h: ConnHandlers): Conn {
  const ws = new WebSocket(url, {
    headers: { authorization: `Bearer ${key}` },
  });
  ws.on("open", () => h.open());
  ws.on("message", (d) => h.message(d.toString()));
  ws.on("close", (code) => h.close(code));
  ws.on("error", (e) => h.error(e.message));
  ws.on("unexpected-response", (_req, res) => {
    res.resume();
    h.rejected(res.statusCode ?? 0);
    ws.terminate();
  });
  return {
    send: (t) => ws.send(t),
    close: () => {
      try {
        ws.close(1000);
        // Do not wait on a peer that never answers the close.
        setTimeout(() => ws.terminate(), 1000).unref();
      } catch {
        ws.terminate();
      }
    },
  };
}

/** `oa-bus stream <name> --run "<cmd>"`. */
export async function stream(cmd: StreamCmd, ctx: Ctx): Promise<number> {
  if (!StreamNameSchema.safeParse(cmd.name).success) {
    sayErr(
      ctx,
      "That stream name won't work: use lowercase letters, digits, dots, dashes and underscores (1-64 characters, starting with a letter or digit).",
    );
    return 1;
  }
  let key = ctx.env[STREAM_KEY_ENV] ?? "";
  if (cmd.keyFile) {
    try {
      key = readFileSync(resolve(ctx.cwd, cmd.keyFile), "utf8").trim();
    } catch {
      sayErr(ctx, `Can't read the key file ${cmd.keyFile}.`);
      return 1;
    }
  }
  if (!key) {
    sayErr(
      ctx,
      `No stream key. Create one from a browser session (POST /api/v1/tokens with scope "stream" and streamName "${cmd.name}") and pass it via ${STREAM_KEY_ENV} or --key-file <path>. It is never read from the command line.`,
    );
    return 1;
  }
  let hub = cmd.hub;
  if (!hub) {
    const m = readMachine(ctx.home);
    if (m.state !== "ok") {
      sayErr(
        ctx,
        `No instance to connect to. Run ${ctx.busCmd} login, or pass --instance <url>.`,
      );
      return 1;
    }
    hub = m.hub;
  }
  let allow: Map<string, AllowedAction>;
  try {
    const entries = cmd.allowActions.map(parseAllowSpec);
    if (cmd.allowConfig)
      entries.push(...loadAllowConfig(resolve(ctx.cwd, cmd.allowConfig)));
    allow = buildAllowlist(entries);
  } catch (e) {
    sayErr(ctx, e instanceof Error ? e.message : String(e));
    return 1;
  }
  const url = producerUrl(hub, cmd.name, [...allow.keys()]);
  const io: StreamIo = {
    connect: (h) => realConn(url, key, h),
    spawnRun: () =>
      wrapChild(
        spawn(cmd.run, {
          shell: true,
          stdio: ["inherit", "pipe", "inherit"],
          env: cleanEnv(),
        }),
      ),
    spawnAction: ({ argv, stdin, env }) => {
      const [program, ...args] = argv as [string, ...string[]];
      const c = spawn(program, args, {
        shell: false,
        stdio: ["pipe", "ignore", "inherit"],
        env: cleanEnv(env),
      });
      c.stdin?.on("error", () => {});
      c.stdin?.end(stdin);
      return wrapChild(c);
    },
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (t) => clearTimeout(t as NodeJS.Timeout),
    now: () => Date.now(),
    random: () => Math.random(),
    warn: (m) => sayErr(ctx, m),
    info: (m) => sayErr(ctx, m),
    onTerminate: (cb) => {
      process.once("SIGINT", cb);
      process.once("SIGTERM", cb);
    },
  };
  return runProducer({ stream: cmd.name, allow }, io);
}
