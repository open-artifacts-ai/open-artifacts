// Test helpers for the bus (#1291), ported from OpenBus 0.63.0's
// apps/server/test/helpers.ts. A machine is a D1 bus_machines row of a test
// member (OpenBus seeded it in its hub); a daemon connects through the real
// Worker entry at GET /bus/connect with the machine token, as the local
// client does.
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  BUS_CAPS,
  type ClientFrame,
  decodeServerFrame,
  encodeFrame,
  newId,
  newMachineToken,
  PONG,
  type ServerFrame,
} from "@oa/bus-protocol";
import { afterAll, expect, vi } from "vitest";
import { BusHub, busHubName } from "../../src/bus/hub.js";
import type { Env } from "../../src/env.js";
import worker from "../../src/index.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { login } from "../helpers.js";
import { withDeadline } from "./with-deadline.js";

export const e = env as unknown as Env;

/** A member with a session cookie. */
export type Member = { userId: string; cookie: string };

let memberSeq = 0;
/** A new active member (role "member" unless given). */
export async function member(
  role: "member" | "admin" | "owner" | "guest" = "member",
): Promise<Member> {
  const m = await login(
    `bus-${++memberSeq}-${newId().slice(0, 8)}@x.com`,
    role,
  );
  touchedUsers.add(m.userId);
  return m;
}

let owner: Promise<Member> | null = null;
/** The one member whose hub most ported tests drive (OpenBus's single owner). */
export const theOwner = (): Promise<Member> => {
  owner ??= member();
  return owner;
};

/** Seeds a minimal D1 artifact row owned by `ownerId` (default: theOwner) with comments enabled so BusHub queued-notice replay authz (#4201) authorizes it. */
export async function seedNoticeArtifact(
  artifactId: string,
  ownerId?: string,
): Promise<void> {
  const uid = ownerId ?? (await theOwner()).userId;
  const now = Date.now();
  await e.DB.prepare(
    `insert or replace into artifacts
       (id, owner_id, space_id, title, format, visibility, current_version, capabilities, data_writers, allow_anonymous_writes, comments, comment_access, doc, created_at, updated_at)
     values (?, ?, ?, 'test', 'html', 'private', 1, '{}', 'viewers', 0, 1, 'everyone', 0, ?, ?)`,
  )
    .bind(artifactId, uid, uid, now, now)
    .run();
}

/** Seeds an approved machine for `userId` (default: theOwner) in D1; returns its id and token. */
export async function machine(
  label = "MacBook",
  userId?: string,
): Promise<{ id: string; token: string; userId: string }> {
  const uid = userId ?? (await theOwner()).userId;
  touchedUsers.add(uid);
  const id = newId();
  const token = newMachineToken();
  await e.DB.prepare(
    "insert into bus_machines (id, user_id, label, token_hash, created_at) values (?, ?, ?, ?, ?)",
  )
    .bind(id, uid, label, await sha256Hex(token), Date.now())
    .run();
  return { id, token, userId: uid };
}

/** The hub stub of `userId` (default: theOwner). */
export async function hubOf(
  userId?: string,
): Promise<DurableObjectStub<BusHub>> {
  const uid = userId ?? (await theOwner()).userId;
  const ns = e.BUS_HUB;
  if (!ns) throw new Error("BUS_HUB unbound in the test pool");
  return ns.get(
    ns.idFromName(busHubName(uid)),
  ) as unknown as DurableObjectStub<BusHub>;
}

/** Runs `fn` inside the owner's hub (SQL seeding, revokes). */
export const inOwnerHub = async <R>(fn: (s: DurableObjectState) => R) =>
  runInDurableObject(await hubOf(), (_: BusHub, s: DurableObjectState) =>
    fn(s),
  );

/** Calls the Worker entry (index.ts) with a real ExecutionContext. */
export async function workerFetch(
  req: Request,
  ev: unknown = env,
): Promise<Response> {
  const ctx = createExecutionContext();
  const r = await worker.fetch(req as never, ev as never, ctx as never);
  await waitOnExecutionContext(ctx);
  return r;
}

/**
 * How long `next` waits for a frame before failing the test: a ceiling for
 * a missing frame, never a delay (OpenBus's 2 s timed out under full-suite
 * load on the flood tests).
 */
const FRAME_WAIT_MS = 15_000;

export type Daemon = {
  ws: WebSocket;
  /** Every raw text message received, in order (frames and PONGs). */
  raw: string[];
  /** Fails by name after FRAME_WAIT_MS with no frame (withDeadline). */
  next: () => Promise<ServerFrame>;
  send: (f: ClientFrame) => void;
  close: () => void;
  closed: Promise<{ code: number; reason: string }>;
};

let connectIpSeq = 0;
/** A fresh client IP per connect, so the per-IP /bus/connect limit (#2359) never trips a suite. */
const nextConnectIp = () => {
  const n = ++connectIpSeq;
  return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
};

/** Upgrades GET /bus/connect through the Worker entry point, as the local client does. */
export function upgrade(
  token: string | null,
  extra: Record<string, string> = {},
  ev: unknown = env,
): Promise<Response> {
  const headers: Record<string, string> = {
    Upgrade: "websocket",
    "cf-connecting-ip": nextConnectIp(),
    ...extra,
  };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  return workerFetch(
    new Request("http://app.localhost/bus/connect", { headers }),
    ev,
  );
}

/** Room for the index to settle when the whole suite loads the worker pool. */
const INDEX_SETTLE_MS = 20_000;
const CLOSE_WAIT_MS = 10_000;
const HOOK_MS = CLOSE_WAIT_MS + 2 * INDEX_SETTLE_MS + 5_000;

const opened = new Set<Daemon>();
/** Users whose hub this file may have opened a socket on. */
const touchedUsers = new Set<string>();
const rawSockets = new Map<WebSocket, Promise<unknown>>();

/**
 * Registers a socket a test opened without `daemon()` (a raw upgrade, a hub
 * stub forward). The file's afterAll closes it and waits for the close, so the
 * hub's last-socket work does not run at worker teardown.
 */
export function trackSocket<T extends WebSocket>(ws: T): T {
  rawSockets.set(
    ws,
    new Promise((r) => ws.addEventListener("close", r, { once: true })),
  );
  return ws;
}

// #1299: a hub removes its install-index row (`gone`) when its last socket
// closes. A file that ends with sockets still closing would tear the worker
// down with that RPC in flight (vitest: "Closing rpc while resolve was
// pending"), so close every socket the file opened and wait for the index to
// hold no bus rows.
afterAll(async () => {
  const closes: Promise<unknown>[] = [...opened].map((d) => d.closed);
  for (const d of opened)
    try {
      d.close();
    } catch {
      // Already closed.
    }
  for (const [ws, closed] of rawSockets) {
    closes.push(closed);
    try {
      ws.close(1000, "bye");
    } catch {
      // Already closed or never accepted.
    }
  }
  // A socket the hub already tore down reported its close earlier. A close
  // that never arrives fails the file at the hook's own timeout: the hook ends
  // only once every socket is closed, so the worker cannot tear down with the
  // hub's `gone` RPC still in flight.
  // A close that never arrives fails the file with a clear message, inside the
  // hook's own timeout (giving up silently is what let the worker tear down
  // with the hub's `gone` RPC still in flight).
  await withDeadline(
    Promise.all(closes),
    CLOSE_WAIT_MS,
    `bus sockets still open ${CLOSE_WAIT_MS} ms after the file's afterAll closed them`,
  );
  opened.clear();
  rawSockets.clear();
  const ns = e.USER_PRESENCE;
  if (!ns) return;
  const idx = ns.get(ns.idFromName("~install"));
  const rows = (): Promise<number> =>
    runInDurableObject(idx, (_i, s: DurableObjectState) => {
      // The index creates its tables on first use; a file that never opened a
      // socket has none, and no rows to wait for.
      const has = s.storage.sql
        .exec<{ n: number }>(
          "select count(*) as n from sqlite_master where name = 'seen'",
        )
        .one().n;
      if (!has) return 0;
      return s.storage.sql
        .exec<{ n: number }>(
          "select count(*) as n from seen where substr(artifact_id, 1, 4) = 'bus:'",
        )
        .one().n;
    });
  // A client close is only the echo of the hub's: the hub's work after it
  // (the `gone` it sends) runs later. Wait until every hub this file touched
  // holds no OPEN daemon socket, then until its close/error handlers and index
  // calls are done (indexInFlight 0), so the worker is not torn down with one
  // pending. A CLOSING socket whose peer never echoes never fires
  // webSocketClose, so it cannot be waited on; the window left is an echo
  // still in flight, which this does not gate.
  for (const uid of touchedUsers) {
    const ns = e.BUS_HUB;
    if (!ns) break;
    const hub = ns.get(ns.idFromName(busHubName(uid)));
    await vi.waitFor(
      async () =>
        expect(
          await runInDurableObject(
            hub,
            (_i, s: DurableObjectState) =>
              s.getWebSockets("daemon").filter((w) => w.readyState === 1)
                .length,
          ),
        ).toBe(0),
      { timeout: INDEX_SETTLE_MS },
    );
    await vi.waitFor(
      async () =>
        expect(
          await runInDurableObject(hub, (i: BusHub) => i.indexInFlight),
        ).toBe(0),
      { timeout: INDEX_SETTLE_MS },
    );
  }
  touchedUsers.clear();
  // The close events above are the client's; the hub's `gone` report lands
  // after them. Wait for the index to show it, and fail the file (not warn) if
  // a row stays: that is a hub that never reported its last socket gone.
  await vi.waitFor(async () => expect(await rows()).toBe(0), {
    timeout: INDEX_SETTLE_MS,
  });
}, HOOK_MS);

/** A daemon socket. Every frame it receives must parse with decodeServerFrame. */
export async function daemon(
  token: string,
  extra: Record<string, string> = {},
  /** Opens the upgrade another way (e.g. a hosted env with ctx.props). */
  open: (token: string, extra: Record<string, string>) => Promise<Response> = (
    t,
    x,
  ) => upgrade(t, x),
): Promise<Daemon> {
  const res = await open(token, extra);
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  const raw: string[] = [];
  const queue: ServerFrame[] = [];
  const waiting: ((f: ServerFrame) => void)[] = [];
  ws.addEventListener("message", (ev) => {
    const text = String(ev.data);
    raw.push(text);
    if (text === PONG) return;
    const r = decodeServerFrame(text);
    // Recorded, then failed loudly in the test that reads it.
    expect(r.ok, `not a server frame: ${text}`).toBe(true);
    if (!r.ok) return;
    // A fence's own reply is for `fence` alone (it listens on the socket): it
    // never reaches a test's queue, where a later wait could take it for its own.
    if (isFenceReply(r.frame)) return;
    const w = waiting.shift();
    if (w) w(r.frame);
    else queue.push(r.frame);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.addEventListener("close", (ev) =>
      resolve({ code: ev.code, reason: ev.reason }),
    ),
  );
  const next = () => {
    const f = queue.shift();
    if (f) return Promise.resolve(f);
    return withDeadline(
      new Promise<ServerFrame>((resolve) => waiting.push(resolve)),
      FRAME_WAIT_MS,
      "a frame from the hub",
    );
  };
  const d: Daemon = {
    ws,
    raw,
    next,
    send: (f) => ws.send(encodeFrame(f)),
    close: () => ws.close(1000, "bye"),
    closed,
  };
  opened.add(d);
  return d;
}

/** Consumes frames until one matches `type` (roster broadcasts may interleave). */
/**
 * `vi.waitFor` with this suite's budget: 10 s, not its 1 s default. A loaded CI
 * runner takes seconds to let the hub's Durable Object run a frame or a write,
 * and the loops these replaced waited 10 s, 2 s or forever.
 */
export const eventually = <T>(
  fn: () => T | Promise<T>,
  o: { timeout?: number; interval?: number } = {},
) => vi.waitFor(fn, { timeout: 10_000, interval: 10, ...o });

/** The frame of `type` answering request `id`: another frame of that type (an earlier reply) is not it. */
export async function waitForId<T extends ServerFrame["type"]>(
  conn: { next: () => Promise<ServerFrame> },
  type: T,
  id: string,
): Promise<Extract<ServerFrame, { type: T }>> {
  for (let i = 0; i < 5000; i++) {
    const f = await conn.next();
    if (f.type === type && (f as { id?: unknown }).id === id)
      return f as Extract<ServerFrame, { type: T }>;
  }
  throw new Error(`no ${type} frame answering ${id}`);
}

export async function waitFor<T extends ServerFrame["type"]>(
  conn: { next: () => Promise<ServerFrame> },
  type: T,
): Promise<Extract<ServerFrame, { type: T }>> {
  for (let i = 0; i < 5000; i++) {
    const f = await conn.next();
    if (f.type === type) return f as Extract<ServerFrame, { type: T }>;
  }
  throw new Error(`no ${type} frame`);
}

/** Every server frame received so far, parsed (PONGs skipped). */
export const framesSeen = (d: Daemon): ServerFrame[] =>
  d.raw
    .filter((t) => t !== PONG)
    .map((t) => {
      const r = decodeServerFrame(t);
      if (!r.ok) throw new Error(`not a server frame: ${t}`);
      return r.frame;
    });

let seq = 0;
/** A namespace no other test uses, so names never collide across tests. */
export const ns = (tag = "ns") => `test.local/${tag}-${++seq}-${Date.now()}`;

/** Resolves once the hub's started close handlers, index calls and recorded writes have settled (no clock). */
export const idleOf = (h: DurableObjectStub<BusHub>) =>
  runInDurableObject(h, (i: BusHub) => BusHub.whenIdle(i));
/** `idleOf` for a member's hub (the owner's by default). */
export const hubIdle = async (userId?: string) => idleOf(await hubOf(userId));

/**
 * Runs `act` (a close the hub will handle once: a client close, a replacement,
 * a closeAll) and resolves when the hub's close handler for it has finished:
 * counted inside the hub, woken by the handler itself.
 */
export async function closing(
  h: DurableObjectStub<BusHub>,
  act: () => unknown,
): Promise<void> {
  const before = await runInDurableObject(h, (i: BusHub) =>
    BusHub.closesDone(i),
  );
  await act();
  await runInDurableObject(h, (i: BusHub) =>
    BusHub.whenClosesDone(i, before + 1),
  );
}

const FENCE_PREFIX = "fence-";
export const isFenceReply = (f: ServerFrame) =>
  (f as { id?: unknown }).id !== undefined &&
  String((f as { id?: unknown }).id).startsWith(FENCE_PREFIX);

let fenceSeq = 0;
/**
 * Fences the hub's reaction to everything these daemons sent before: the hub
 * handles a socket's frames in order and its sync reactions (roster fan-out,
 * writes) happen inside that handling, so once the hello_ok for this hello is
 * back, every frame the hub emitted to the daemon for earlier work is in
 * `raw`. Only for a reaction that is synchronous in the handler; a timer or an
 * alarm is awaited on its own end event.
 */
export async function fence(
  ...ds: Pick<Daemon, "ws" | "send">[]
): Promise<void> {
  await Promise.all(
    ds.map((d) => {
      const id = `${FENCE_PREFIX}${++fenceSeq}`;
      const back = new Promise<void>((resolve) => {
        const on = (ev: MessageEvent) => {
          const text = String(ev.data);
          if (
            text.includes('"type":"hello_ok"') &&
            text.includes(`"id":"${id}"`)
          ) {
            d.ws.removeEventListener("message", on);
            resolve();
          }
        };
        d.ws.addEventListener("message", on);
      });
      d.send(hello(id));
      return back;
    }),
  );
}

export const hello = (id = "h1"): ClientFrame => ({
  v: 1,
  id,
  type: "hello",
  machine_label: "MacBook",
  client_version: "0.1.0",
});

export const up = (
  id: string,
  ref: string,
  name: string,
  namespace: string,
  global = false,
): ClientFrame => ({
  v: 1,
  id,
  type: "agent_up",
  agent_ref: ref,
  kind: "opencode",
  proposed_name: name,
  namespace,
  global,
});

/** Opens a daemon, says hello and waits for hello_ok; returns the socket. */
export async function ready(token: string): Promise<Daemon> {
  const d = await daemon(token);
  d.send(hello());
  await waitFor(d, "hello_ok");
  return d;
}

/**
 * Connects a real daemon for `userId`, registers each agent (live on the real
 * BusHub), and binds its exact `identityId`. Closed automatically by afterAll.
 */
export async function connectBusAgents(
  userId: string,
  agents: ReadonlyArray<{
    identityId: string;
    namespace: string;
    name: string;
  }>,
): Promise<Daemon> {
  const mach = await machine("TestMachine", userId);
  const d = await daemon(mach.token);
  d.send({ ...hello(`h-${newId()}`), caps: [BUS_CAPS.link] } as never);
  await waitFor(d, "hello_ok");
  for (const a of agents) {
    d.send(up(`u-${newId()}`, `ref-${a.identityId}`, a.name, a.namespace));
    await waitFor(d, "agent_ok");
  }
  const hub = await hubOf(userId);
  await runInDurableObject(hub, (_, state) => {
    for (const a of agents) {
      state.storage.sql.exec(
        "update agents set identity_id = ?, name_chosen = 1 where native_ref = ?",
        a.identityId,
        `ref-${a.identityId}`,
      );
    }
  });
  return d;
}
