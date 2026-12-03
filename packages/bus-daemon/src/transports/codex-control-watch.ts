import { connect } from "node:net";
import WebSocket from "ws";
import { codexControlSocket } from "../codex-control.ts";

const WATCH_MAX_PAYLOAD = 256 * 1024;
const WATCH_METHODS = new Set([
  "thread/status/changed",
  "turn/completed",
  "turn/started",
]);

export type CodexControlWatchOptions = {
  home: string;
  /** True while at least one queued Codex message still awaits a turn take. */
  hasPending: () => boolean;
  /** Called immediately when Codex pushes a turn/status event for `threadId`. */
  onEvent: (threadId: string) => void;
  /** Override for tests; defaults to `codexControlSocket`. */
  socketOf?: (home: string) => Promise<string | undefined>;
};

/**
 * #3539: lightweight, event-driven watcher on Codex's `app-server-control.sock`.
 * Connects only while queued Codex mail is pending (`hasPending()`), listens
 * for unsubscribed server push notifications (`thread/status/changed`,
 * `turn/completed`, `turn/started`) without calling `thread/resume` (so idle
 * threads stay unloadable), and closes cleanly once nothing is pending.
 */
export class CodexControlWatch {
  #ws: WebSocket | undefined;
  #connecting = false;
  #stopped = false;

  constructor(private readonly opts: CodexControlWatchOptions) {}

  sync(): void {
    if (this.#stopped) return;
    if (!this.opts.hasPending()) {
      this.#close();
      return;
    }
    if (this.#ws || this.#connecting) return;
    this.#connecting = true;
    void this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    this.#close();
  }

  #close(): void {
    const ws = this.#ws;
    this.#ws = undefined;
    if (ws) {
      ws.removeAllListeners();
      // Keep an error sink so terminate() during handshake never emits unhandled error.
      ws.on("error", () => {});
      ws.terminate();
    }
  }

  async #connect(): Promise<void> {
    let sockPath: string | undefined;
    try {
      sockPath = await (this.opts.socketOf ?? codexControlSocket)(
        this.opts.home,
      );
    } catch {
      sockPath = undefined;
    }
    this.#connecting = false;
    if (this.#stopped || !sockPath || !this.opts.hasPending() || this.#ws)
      return;

    const ws = new WebSocket("ws://localhost/", {
      createConnection: () => connect(sockPath),
      maxPayload: WATCH_MAX_PAYLOAD,
      perMessageDeflate: false,
    });
    this.#ws = ws;
    const drop = () => {
      if (this.#ws === ws) this.#ws = undefined;
      ws.terminate();
    };
    ws.once("close", drop);
    ws.on("error", drop);
    ws.once("open", () => {
      if (this.#ws !== ws) return drop();
      try {
        ws.send(
          JSON.stringify({
            id: 1,
            method: "initialize",
            params: { clientInfo: { name: "oa-bus-watch", version: "1" } },
          }),
        );
      } catch {
        drop();
      }
    });
    ws.on("message", (raw) => {
      if (this.#ws !== ws) return;
      let msg: {
        id?: unknown;
        error?: unknown;
        method?: unknown;
        params?: { threadId?: unknown };
      } | null;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return drop();
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.id === 1) {
        if (msg.error) return drop();
        try {
          ws.send(JSON.stringify({ method: "initialized" }));
        } catch {
          drop();
        }
        return;
      }
      if (
        msg.id === undefined &&
        typeof msg.method === "string" &&
        WATCH_METHODS.has(msg.method) &&
        typeof msg.params?.threadId === "string" &&
        msg.params.threadId.length > 0
      ) {
        this.opts.onEvent(msg.params.threadId);
      }
    });
  }
}
