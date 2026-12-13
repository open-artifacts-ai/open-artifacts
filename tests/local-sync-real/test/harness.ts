// What every scenario needs: an account on the real server, a client for "the
// web side" (the same REST API the dashboard and agents publish through), a
// temp folder with the real engine on it, and a way to wait on the engine's
// own signal instead of the clock.
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  type FSWatcher,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  watch,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";
import {
  createFolderSyncEngine,
  createHttpRemoteSyncClient,
  type FolderSyncEngine,
  type FolderSyncEngineOptions,
  type FolderSyncSnapshot,
  openSyncStateStore,
  type RemoteSyncClient,
  type SyncedFileRecord,
  type SyncStateStore,
  type WatchFn,
} from "@oa/local-sync";
import {
  type ArtifactSummary,
  AUTH,
  type Page,
  type PublishResult,
  R,
  type TokenCreated,
  type VersionInfo,
} from "@oa/shared";

/** The origin the suite runs against: the server global-setup booted, or OA_SYNC_REAL_ORIGIN. */
export function serverOrigin(): string {
  const origin = process.env.OA_SYNC_REAL_ORIGIN;
  if (!origin) throw new Error("harness: no server (global-setup did not run)");
  return origin;
}

/**
 * True when the suite was pointed at an install it did not boot (a staging
 * workspace): one account from OA_SYNC_REAL_TOKEN, every scenario bound to its
 * own server folder, and the scenarios that need to own the server skipped.
 */
export const EXTERNAL = Boolean(process.env.OA_SYNC_REAL_TOKEN);

export const sha256 = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex");

const uniq = () => randomBytes(6).toString("hex");

export interface Account {
  readonly origin: string;
  readonly token: string;
  /** The server folder this scenario is bound to, or null to test auto-creation. */
  readonly remoteFolderId: string | null;
}

/**
 * A place to sync into. On the booted server: a fresh user (AUTH.devLogin)
 * with a token and a dedicated folder to seed from the web. On an external install: the given token, and a fresh server
 * folder so the run never reads or touches the account's other pages.
 */
export async function newAccount(
  label: string,
  origin: string = serverOrigin(),
): Promise<Account> {
  if (EXTERNAL) {
    const token = process.env.OA_SYNC_REAL_TOKEN as string;
    const web = new Web({ origin, token, remoteFolderId: null });
    const folder = await web.createFolder(`sync proof ${label} ${uniq()}`);
    return { origin, token, remoteFolderId: folder.id };
  }
  const email = `${label}-${uniq()}@sync.test`;
  const q = new URLSearchParams({ email, role: "member", next: "/" });
  const login = await fetch(`${origin}${AUTH.devLogin}?${q}`, {
    redirect: "manual",
  });
  if (login.status !== 302)
    throw new Error(`harness: dev login ${login.status} ${await login.text()}`);
  const cookie = login.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const res = await fetch(`${origin}${R.tokens}`, {
    method: "POST",
    headers: {
      cookie,
      "X-OA-Request": "1",
      "content-type": "application/json",
    },
    body: JSON.stringify({ label: "local-sync" }),
  });
  if (!res.ok)
    throw new Error(`harness: token ${res.status} ${await res.text()}`);
  const { token } = (await res.json()) as TokenCreated;
  const web = new Web({ origin, token, remoteFolderId: null });
  return { origin, token, remoteFolderId: (await web.createFolder(label)).id };
}

/** The web side: plain REST calls as the same account, apart from the engine's client. */
export class Web {
  constructor(private readonly account: Account) {}

  private async call(
    path: string,
    init: { method?: string; body?: unknown; accept?: string } = {},
  ): Promise<Response> {
    const res = await fetch(new URL(path, this.account.origin), {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${this.account.token}`,
        accept: init.accept ?? "application/json",
        ...(init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    if (!res.ok) {
      throw new Error(
        `web: ${init.method ?? "GET"} ${path} ${res.status} ${await res.text()}`,
      );
    }
    return res;
  }

  /** Every live artifact this scenario can see: the bound folder's, or the account's own. */
  async list(): Promise<ArtifactSummary[]> {
    const out: ArtifactSummary[] = [];
    let cursor: string | null = null;
    do {
      const q = new URLSearchParams({ limit: "100" });
      if (this.account.remoteFolderId)
        q.set("folderId", this.account.remoteFolderId);
      else q.set("scope", "mine");
      if (cursor) q.set("cursor", cursor);
      const page = (await (
        await this.call(`${R.artifacts}?${q}`)
      ).json()) as Page<ArtifactSummary>;
      out.push(...page.items);
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return out;
  }

  /** The live artifact titled `title`, or a failure naming what is there. */
  async byTitle(title: string): Promise<ArtifactSummary> {
    const all = await this.list();
    const hits = all.filter((a) => a.title === title);
    if (hits.length !== 1) {
      throw new Error(
        `web: ${hits.length} artifacts titled ${title}; have ${all.map((a) => a.title).join(", ")}`,
      );
    }
    return hits[0] as ArtifactSummary;
  }

  async get(id: string): Promise<ArtifactSummary> {
    return (await (await this.call(R.artifact(id))).json()) as ArtifactSummary;
  }

  /** Version history, newest first. */
  async versions(id: string): Promise<VersionInfo[]> {
    return (await (await this.call(R.versions(id))).json()) as VersionInfo[];
  }

  /** The bytes the server stores for a version's entry file. */
  async bytes(id: string, version?: number): Promise<Uint8Array> {
    const all = await this.versions(id);
    const info = version ? all.find((v) => v.version === version) : all[0];
    if (!info) throw new Error(`web: ${id} has no version ${version}`);
    const res = await this.call(R.versionFile(id, info.version, info.entry), {
      accept: "*/*",
    });
    return new Uint8Array(await res.arrayBuffer());
  }

  async text(id: string, version?: number): Promise<string> {
    return Buffer.from(await this.bytes(id, version)).toString("utf8");
  }

  /** A new artifact published from the web side. */
  async create(input: {
    title: string;
    format: string;
    content: string;
  }): Promise<PublishResult> {
    return (await (
      await this.call(R.artifacts, {
        method: "POST",
        body: {
          ...input,
          ...(this.account.remoteFolderId
            ? { folderId: this.account.remoteFolderId }
            : {}),
        },
      })
    ).json()) as PublishResult;
  }

  /** A new version published from the web side (the edit a person or agent makes there). */
  async saveDoc(id: string) {
    await this.call(R.docSaveVersion(id), { method: "POST", body: {} });
  }

  async editDoc(id: string, quote: string, replacement: string) {
    await this.call(R.docOps(id), {
      method: "POST",
      body: { ops: [{ op: "replace", quote, with: replacement }] },
    });
  }

  async publishVersion(
    id: string,
    input: { title: string; format: string; content: string },
  ): Promise<PublishResult> {
    return (await (
      await this.call(R.versions(id), { method: "POST", body: input })
    ).json()) as PublishResult;
  }

  /** Moves an artifact to Trash from the web side. */
  async remove(id: string): Promise<void> {
    await this.call(R.artifact(id), { method: "DELETE" });
  }

  /** The ids in the account's Trash. */
  async trashedIds(): Promise<string[]> {
    const page = (await (
      await this.call(`${R.trash}?limit=100`)
    ).json()) as Page<{ id: string }>;
    return page.items.map((item) => item.id);
  }

  async comment(id: string, body: string) {
    return (await (
      await this.call(R.comments(id), {
        method: "POST",
        body: { anchor: { kind: "note" }, body },
      })
    ).json()) as { id: string };
  }

  async comments(id: string) {
    return (await (await this.call(R.comments(id))).json()) as {
      threads: { id: string; comments: { body: string }[] }[];
    };
  }

  async createFolder(name: string): Promise<{ id: string; name: string }> {
    return (await (
      await this.call(R.folders, { method: "POST", body: { name } })
    ).json()) as { id: string; name: string };
  }
}

/** A deadline that turns a wait that never ends into a failure that says what it waited for. */
function withDeadline<T>(
  label: string,
  ms: number,
  detail: () => string,
  run: (settle: {
    resolve: (value: T) => void;
    reject: (err: unknown) => void;
  }) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const deadline = setTimeout(() => {
      reject(
        new Error(`timed out after ${ms} ms waiting for ${label}${detail()}`),
      );
    }, ms);
    run({
      resolve: (value) => {
        clearTimeout(deadline);
        resolve(value);
      },
      reject: (err) => {
        clearTimeout(deadline);
        reject(err);
      },
    });
  });
}

const DEFAULT_WAIT_MS = 45_000;

export interface SyncedFolder {
  readonly account: Account;
  /** The origin the engine was given (the server's, or a proxy's in front of it). */
  readonly origin: string;
  readonly root: string;
  readonly dbPath: string;
  readonly folderId: string;
  readonly store: SyncStateStore;
  readonly engine: FolderSyncEngine;
  /** Every snapshot the engine has emitted, oldest first. */
  readonly snapshots: FolderSyncSnapshot[];
  /** Watchers the engine holds open and timers it has pending: what could still make it act. */
  readonly live: { watchers: number; timers: number };
  /**
   * Resolves once `check` holds. It is asked now and again after every
   * snapshot the engine emits: the engine's own signal, never the clock.
   */
  until(label: string, check: () => boolean | Promise<boolean>): Promise<void>;
  /** Resolves with the first snapshot emitted from now on that matches. */
  nextSnapshot(
    label: string,
    match: (snap: FolderSyncSnapshot) => boolean,
  ): Promise<FolderSyncSnapshot>;
  file(relPath: string): SyncedFileRecord | null;
  write(relPath: string, content: string | Uint8Array): void;
  read(relPath: string): string;
  exists(relPath: string): boolean;
  /** Every file under the root, as sorted relative paths. */
  tree(): string[];
  /** Stops the engine and closes the state DB, as quitting the app does. */
  shutdown(): void;
}

export interface OpenFolderOptions {
  readonly account: Account;
  /** An existing folder and state DB to reopen (a restart); a fresh temp pair when absent. */
  readonly reopen?: { root: string; dbPath: string; folderId: string };
  /** The origin handed to the engine when it is not the account's (a proxy in front of the server). */
  readonly origin?: string;
  /** Wraps the real client, to place a web-side action between two of its calls. */
  readonly wrapRemote?: (remote: RemoteSyncClient) => RemoteSyncClient;
  /** Engine timings. The defaults are the app's, shortened so a test does not wait 30 s for a poll. */
  readonly engine?: Pick<
    FolderSyncEngineOptions,
    "debounceMs" | "remotePollIntervalMs" | "baseRetryMs" | "maxRetryMs"
  >;
}

const walk = (root: string, prefix = ""): string[] =>
  readdirSync(join(root, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      return entry.isDirectory() ? walk(root, rel) : [rel];
    })
    .sort();

/**
 * The real engine on a folder: the real state store on disk, the real HTTP
 * client with the global fetch, the real fs watcher and the real timers. The
 * watcher and timers are only counted on their way through.
 */
export function openFolder(opts: OpenFolderOptions): SyncedFolder {
  const origin = opts.origin ?? opts.account.origin;
  const base = opts.reopen
    ? null
    : mkdtempSync(join(tmpdir(), "oa-sync-folder-"));
  const root = opts.reopen?.root ?? join(base as string, "Synced");
  const dbPath = opts.reopen?.dbPath ?? join(base as string, "state/sync.db");
  const folderId = opts.reopen?.folderId ?? `fld_${uniq()}`;
  if (!opts.reopen) mkdirSync(root);

  const store = openSyncStateStore(dbPath);
  if (!opts.reopen) {
    store.addFolder({
      folderId,
      instanceOrigin: origin,
      remoteFolderId: opts.account.remoteFolderId,
      rootPath: root,
      displayName: "Synced",
    });
  }

  const client = createHttpRemoteSyncClient({
    getToken: () => opts.account.token,
    // Plain http is only ever the loopback server this suite booted.
    allowDevHttp: origin.startsWith("http://"),
  });
  const remote = opts.wrapRemote ? opts.wrapRemote(client) : client;

  const snapshots: FolderSyncSnapshot[] = [];
  const listeners = new Set<(snap: FolderSyncSnapshot) => void>();
  const live = { watchers: 0, timers: 0 };

  const watchFn: WatchFn = (path, watchOpts, listener) => {
    const watcher: FSWatcher = watch(path, watchOpts, listener);
    live.watchers += 1;
    let open = true;
    return {
      close: () => {
        if (open) live.watchers -= 1;
        open = false;
        watcher.close();
      },
      on: (event, cb) => {
        watcher.on(event, cb);
      },
    };
  };
  const pending = new Set<unknown>();
  const count = () => {
    live.timers = pending.size;
  };
  const scheduleTimer = (fn: () => void, ms: number): unknown => {
    const handle = setTimeout(() => {
      pending.delete(handle);
      count();
      fn();
    }, ms);
    pending.add(handle);
    count();
    return handle;
  };
  const clearTimer = (handle: unknown): void => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
    pending.delete(handle);
    count();
  };
  // Only the watcher's polling fallback uses an interval.
  const scheduleInterval = (fn: () => void, ms: number): unknown => {
    const handle = setInterval(fn, ms);
    pending.add(handle);
    count();
    return handle;
  };
  const clearIntervalFn = (handle: unknown): void => {
    clearInterval(handle as ReturnType<typeof setInterval>);
    pending.delete(handle);
    count();
  };

  const engine = createFolderSyncEngine({
    store,
    remote,
    instanceOrigin: origin,
    debounceMs: 50,
    remotePollIntervalMs: 300,
    baseRetryMs: 200,
    maxRetryMs: 1_000,
    ...opts.engine,
    watchFn,
    scheduleTimer,
    clearTimer,
    scheduleInterval,
    clearIntervalFn,
    onSnapshot: (snap) => {
      snapshots.push(snap);
      for (const listener of [...listeners]) listener(snap);
    },
  });

  const lastSnapshot = () => {
    const last = snapshots[snapshots.length - 1];
    return last ? `; last snapshot ${JSON.stringify(last)}` : "; no snapshot";
  };

  const until: SyncedFolder["until"] = (label, check) =>
    withDeadline<void>(label, DEFAULT_WAIT_MS, lastSnapshot, (settle) => {
      let running = false;
      let again = false;
      let done = false;
      const run = async (): Promise<void> => {
        if (done) return;
        if (running) {
          again = true;
          return;
        }
        running = true;
        try {
          do {
            again = false;
            if (await check()) {
              done = true;
              listeners.delete(run);
              settle.resolve();
              return;
            }
          } while (again);
        } catch (err) {
          done = true;
          listeners.delete(run);
          settle.reject(err);
        } finally {
          running = false;
        }
      };
      listeners.add(run);
      void run();
    });

  const nextSnapshot: SyncedFolder["nextSnapshot"] = (label, match) =>
    withDeadline<FolderSyncSnapshot>(
      label,
      DEFAULT_WAIT_MS,
      lastSnapshot,
      (settle) => {
        const listener = (snap: FolderSyncSnapshot) => {
          if (!match(snap)) return;
          listeners.delete(listener);
          settle.resolve(snap);
        };
        listeners.add(listener);
      },
    );

  return {
    account: opts.account,
    origin,
    root,
    dbPath,
    folderId,
    store,
    engine,
    snapshots,
    live,
    until,
    nextSnapshot,
    file: (relPath) => store.getFile(origin, folderId, relPath),
    write: (relPath, content) => {
      const full = join(root, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    },
    read: (relPath) => readFileSync(join(root, relPath), "utf8"),
    exists: (relPath) => existsSync(join(root, relPath)),
    tree: () => walk(root),
    shutdown: () => {
      engine.stopAll();
      store.close();
    },
  };
}

export interface FaultProxy {
  /** A loopback origin that forwards every request to the real server. */
  readonly origin: string;
  /** While true, every request is answered 503 here and never reaches the server. */
  failing: boolean;
  /** Requests answered 503 by the proxy. */
  refused: number;
  /** Requests passed on to the real server. */
  forwarded: number;
  close(): Promise<void>;
}

/**
 * A loopback reverse proxy in front of the real server. It forwards requests
 * and responses untouched, and can answer 503 itself to play a server that is
 * temporarily unavailable. It is the one fault in this suite that the server
 * does not produce: nothing on the artifact routes returns 503 on demand.
 */
export async function startFaultProxy(upstream: string): Promise<FaultProxy> {
  const target = new URL(upstream);
  // An install that is not this suite's own loopback server is on https.
  const send = target.protocol === "https:" ? httpsRequest : httpRequest;
  const state = { failing: false, refused: 0, forwarded: 0 };
  const server: Server = createServer((req, res) => {
    if (state.failing) {
      state.refused += 1;
      req.resume();
      res.writeHead(503, { "content-type": "text/plain", "retry-after": "1" });
      res.end("Service Unavailable");
      return;
    }
    state.forwarded += 1;
    const forward = send(
      {
        host: target.hostname,
        port: target.port || undefined,
        method: req.method,
        path: req.url,
        // The server routes by host: it must see its own.
        headers: { ...req.headers, host: target.host },
      },
      (upstreamRes: IncomingMessage) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    forward.on("error", () => {
      res.destroy();
    });
    req.pipe(forward);
  });
  server.on("upgrade", (req, socket, head) => {
    if (state.failing) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      return;
    }
    const forward = send({
      host: target.hostname,
      port: target.port || undefined,
      path: req.url,
      headers: { ...req.headers, host: target.host },
    });
    forward.on("upgrade", (res, room, rest) => {
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          ...Object.entries(res.headers).map(([k, v]) => `${k}: ${v}`),
          "",
          "",
        ].join("\r\n"),
      );
      if (head.length) room.write(head);
      if (rest.length) socket.write(rest);
      room.on("error", () => socket.destroy());
      socket.on("error", () => room.destroy());
      room.pipe(socket).pipe(room);
    });
    forward.on("error", () => socket.destroy());
    forward.on("response", (res) => {
      res.resume();
      socket.destroy();
    });
    forward.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    get failing() {
      return state.failing;
    },
    set failing(value: boolean) {
      state.failing = value;
    },
    get refused() {
      return state.refused;
    },
    get forwarded() {
      return state.forwarded;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  } as FaultProxy;
}

/** A PDF of exactly `size` bytes: a real header and trailer around incompressible filler. */
export function pdfBytes(size: number): Uint8Array {
  const head = Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1");
  const tail = Buffer.from("\n%%EOF\n", "latin1");
  const filler = randomBytes(size - head.length - tail.length);
  return new Uint8Array(Buffer.concat([head, filler, tail]));
}

/** A valid 1x1 PNG. */
export function pngBytes(): Uint8Array {
  return new Uint8Array(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
}

/** A minimal .docx: a valid ZIP with one stored entry, `[Content_Types].xml`. */
export function docxBytes(): Uint8Array {
  const name = Buffer.from("[Content_Types].xml");
  const data = Buffer.from(
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
  );
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return new Uint8Array(Buffer.concat([local, name, data, central, name, end]));
}
