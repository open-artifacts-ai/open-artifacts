import { lstat, readFile, realpath } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { isValidPid } from "@oa/bus-ipc";
import { CodexThreadIdSchema } from "@oa/bus-protocol";
import WebSocket from "ws";

/** #3027: metadata read from Codex's local app-server control socket for a loaded thread. */
export type CodexControlThread = {
  id: string;
  cwd: string;
  /** Planned rollout path (may not exist on disk yet for a fresh untouched TUI). */
  path?: string;
  source?: unknown;
  threadSource?: unknown;
  parentThreadId?: string | null;
  attachedToThreadId?: string | null;
  ephemeral?: boolean;
  status?: string;
};

export type ReadControlThreadsOpts = {
  known?: ReadonlySet<string>;
  only?: readonly string[];
  timeoutMs?: number;
};

const CONTROL_TIMEOUT_MS = 2_000;
const CONTROL_MAX_PAYLOAD = 256 * 1024;
const MAX_LOADED_PAGES = 4;
export const MAX_CONTROL_READS = 64;

/**
 * A private leaf is renameable if another user controls a parent. Sticky /tmp
 * is safe because every child on this canonical path must belong to root or
 * this user.
 */
async function trustedParents(path: string, uid: number): Promise<boolean> {
  const parent = dirname(path);
  if (parent !== path && !(await trustedParents(parent, uid))) return false;
  const s = await lstat(path);
  return (
    s.isDirectory() &&
    (s.uid === uid || s.uid === 0) &&
    ((s.mode & 0o022) === 0 || (s.mode & 0o1000) !== 0)
  );
}

/**
 * Resolves and validates Codex's local `app-server-control.sock` under `home`.
 * Returns undefined when absent, not a socket, or reachable through any
 * untrusted directory/parent.
 */
export async function codexControlSocket(
  home: string,
): Promise<string | undefined> {
  const dir = join(home, "app-server-control");
  try {
    // Recent Codex versions publish a symlink to a short Unix socket path.
    const path = await realpath(join(dir, "app-server-control.sock"));
    const [directory, targetDir, socket] = await Promise.all([
      lstat(dir),
      lstat(dirname(path)),
      lstat(path),
    ]);
    const uid = process.getuid?.();
    if (
      uid === undefined ||
      !directory.isDirectory() ||
      directory.uid !== uid ||
      (directory.mode & 0o022) !== 0 ||
      !targetDir.isDirectory() ||
      targetDir.uid !== uid ||
      (targetDir.mode & 0o022) !== 0 ||
      !socket.isSocket() ||
      socket.uid !== uid ||
      !(await trustedParents(dirname(path), uid))
    )
      return undefined;
    return path;
  } catch {
    return undefined;
  }
}

const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

function parseControlThread(
  expectedId: string,
  raw: unknown,
): CodexControlThread | undefined {
  const t = rec(raw);
  if (!t || t.id !== expectedId) return undefined;
  if (typeof t.cwd !== "string" || !isAbsolute(t.cwd)) return undefined;
  const statusObj = rec(t.status);
  const status =
    typeof statusObj?.type === "string" ? statusObj.type : undefined;
  if (status === "notLoaded") return undefined;
  return {
    id: expectedId,
    cwd: t.cwd,
    ...(typeof t.path === "string" && isAbsolute(t.path)
      ? { path: t.path }
      : {}),
    ...(t.source !== undefined ? { source: t.source } : {}),
    ...(t.threadSource !== undefined ? { threadSource: t.threadSource } : {}),
    parentThreadId:
      typeof t.parentThreadId === "string" ? t.parentThreadId : null,
    attachedToThreadId:
      typeof t.attachedToThreadId === "string" ? t.attachedToThreadId : null,
    ...(typeof t.ephemeral === "boolean" ? { ephemeral: t.ephemeral } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

/**
 * #3027: queries Codex's local `app-server-control.sock` over a single
 * short-lived WebSocket for metadata of loaded threads that may not yet have a
 * rollout file on disk. Returns undefined when no trusted control socket is
 * available or the query fails/times out.
 */
export async function readCodexControlThreads(
  home: string,
  opts: ReadControlThreadsOpts = {},
): Promise<Map<string, CodexControlThread> | undefined> {
  const sockPath = await codexControlSocket(home);
  if (!sockPath) return undefined;

  const known = opts.known;
  const explicitIds =
    opts.only !== undefined
      ? (() => {
          const seen = new Set<string>();
          const ids: string[] = [];
          for (const raw of opts.only) {
            const parsed = CodexThreadIdSchema.safeParse(raw);
            if (
              !parsed.success ||
              known?.has(parsed.data) ||
              seen.has(parsed.data)
            )
              continue;
            seen.add(parsed.data);
            ids.push(parsed.data);
            if (ids.length >= MAX_CONTROL_READS) break;
          }
          return ids;
        })()
      : undefined;
  if (explicitIds !== undefined && explicitIds.length === 0) return new Map();

  return new Promise((resolve) => {
    const ws = new WebSocket("ws://localhost/", {
      createConnection: () => connect(sockPath),
      maxPayload: CONTROL_MAX_PAYLOAD,
      perMessageDeflate: false,
    });
    let done = false;
    let nextId = 1;
    const pending = new Map<
      number,
      (msg: { result?: unknown; error?: unknown } | undefined) => void
    >();

    const finish = (out: Map<string, CodexControlThread> | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const cb of pending.values()) cb(undefined);
      pending.clear();
      ws.terminate();
      resolve(out);
    };

    const timer = setTimeout(
      () => finish(undefined),
      opts.timeoutMs ?? CONTROL_TIMEOUT_MS,
    );
    timer.unref?.();

    const rpc = (method: string, params: Record<string, unknown>) =>
      new Promise<{ result?: unknown; error?: unknown } | undefined>((res) => {
        if (done) return res(undefined);
        const id = nextId++;
        pending.set(id, res);
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch {
          pending.delete(id);
          res(undefined);
        }
      });

    ws.once("close", () => finish(undefined));
    ws.on("error", () => finish(undefined));
    ws.on("message", (raw) => {
      let msg: { id?: unknown; result?: unknown; error?: unknown } | undefined;
      try {
        msg = rec(JSON.parse(raw.toString()));
      } catch {
        return finish(undefined);
      }
      if (!msg || typeof msg.id !== "number") return;
      const cb = pending.get(msg.id);
      if (!cb) return;
      pending.delete(msg.id);
      cb(msg);
    });

    ws.once("open", () => {
      void (async () => {
        const init = await rpc("initialize", {
          clientInfo: { name: "oa-bus", version: "1" },
        });
        if (done || !init || init.error) return finish(undefined);
        try {
          ws.send(JSON.stringify({ method: "initialized" }));
        } catch {
          return finish(undefined);
        }

        let targetIds = explicitIds;
        if (targetIds === undefined) {
          const seen = new Set<string>();
          const ids: string[] = [];
          let cursor: string | null = null;
          for (let page = 0; page < MAX_LOADED_PAGES; page++) {
            const resp = await rpc(
              "thread/loaded/list",
              cursor ? { cursor } : {},
            );
            if (done || !resp || resp.error) return finish(undefined);
            const r = rec(resp.result);
            const data = Array.isArray(r?.data) ? r.data : [];
            for (const raw of data) {
              const parsed = CodexThreadIdSchema.safeParse(raw);
              if (
                !parsed.success ||
                known?.has(parsed.data) ||
                seen.has(parsed.data)
              )
                continue;
              seen.add(parsed.data);
              ids.push(parsed.data);
              if (ids.length >= MAX_CONTROL_READS) break;
            }
            if (
              ids.length >= MAX_CONTROL_READS ||
              typeof r?.nextCursor !== "string" ||
              r.nextCursor === ""
            )
              break;
            cursor = r.nextCursor;
          }
          targetIds = ids;
        }

        const out = new Map<string, CodexControlThread>();
        for (const id of targetIds) {
          const resp = await rpc("thread/read", {
            threadId: id,
            includeTurns: false,
          });
          if (done) return;
          if (!resp) return finish(undefined);
          if (resp.error) continue;
          const parsed = parseControlThread(id, rec(resp.result)?.thread);
          if (parsed) out.set(id, parsed);
        }
        finish(out);
      })();
    });
  });
}

/** Codex 0.179 writes JSON here. Missing or stale metadata leaves steering to the socket probe. */
export async function managedCodexPid(
  home: string,
): Promise<number | undefined> {
  try {
    const file = join(home, "app-server-daemon", "daemon.pid");
    const stat = await lstat(file);
    const uid = process.getuid?.();
    if (
      !stat.isFile() ||
      stat.size > 4096 ||
      (uid !== undefined && stat.uid !== uid)
    )
      return;
    const { pid } = JSON.parse(await readFile(file, "utf8"));
    if (typeof pid !== "number" || !isValidPid(pid)) return;
    process.kill(pid, 0);
    return pid;
  } catch {
    return undefined;
  }
}
