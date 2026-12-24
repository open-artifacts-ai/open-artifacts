import {
  type ArtifactToShell,
  type ErrorCode,
  type Format,
  type RuntimeMethod,
  type RuntimeParams,
  type RuntimeResult,
  type ShellToArtifact,
  shellNonce,
} from "@oa/shared";

export const CALL_TIMEOUT_MS = 15_000;
/** Framed, before any shell message: a call waiting this long rejects with no_shell. */
export const HANDSHAKE_MS = 3_000;
export const RAW_VIEW_MESSAGE =
  "Open this artifact in Open Artifacts to use live data";
/** console.warn text, once per load, on the first data_editors_only (#681). */
export const DATA_EDITORS_ONLY_WARN =
  "this artifact only lets its editors change data";

/** API error codes, plus `no_shell`: no viewer shell to reach the server. */
export type RuntimeErrorCode = ErrorCode | "no_shell";

/** Rejection value of every runtime call: `{ code, message }` (an Error). */
export class RuntimeError extends Error {
  constructor(
    public code: RuntimeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RuntimeError";
  }
}

/** The lazily loaded validators (src/schemas.ts). */
export type Schemas = typeof import("./schemas.js");

type Pending = {
  method: RuntimeMethod;
  resolve: (v: unknown) => void;
  reject: (e: RuntimeError) => void;
  timer: ReturnType<typeof setTimeout>;
  /** The handshake bound, set while no shell message has arrived. */
  hs?: ReturnType<typeof setTimeout>;
};

export type Listener = (m: ShellToArtifact, origin?: string) => void;

export interface Bridge {
  /** True in the raw view (no parent shell): every call rejects with no_shell. */
  readonly raw: boolean;
  /** This load's nonce from the frame URL (`#oa=`), sent on every message. */
  readonly nonce: string | undefined;
  /** Trusted app origin injected by the content host for privileged commands (e.g. inlineEdit). */
  readonly appOrigin: string | undefined;
  /** #2408: the shell's own protocol, or 0 until it says (an older shell never does). */
  shellProtocol(): number;
  agentEnabled(): boolean;
  /**
   * #5710: tell a trusted shell this page tried `agent.request` while Agent
   * actions are off, so its owner can be asked. Nothing from the page goes
   * with it, and the page's own call still rejects. The empty params fail the
   * shell's check, so it can't open a proposal even if a grant just landed.
   */
  agentAttempt(): void;
  call<M extends RuntimeMethod>(
    method: M,
    params: RuntimeParams<M>,
  ): Promise<RuntimeResult<M>>;
  /** Shell messages other than `result` (welcome, event, theme, thumb.request). */
  on(l: Listener): () => void;
  /** Posts to the shell once the contract chunk is loaded (no-op in raw view). */
  send(msg: ArtifactToShell): void;
  hello(kind: Format): void;
  dispose(): void;
}

let counter = 0;
const newCallId = (): string => {
  try {
    return crypto.randomUUID();
  } catch {
    return `c${++counter}-${Date.now()}`;
  }
};

/**
 * postMessage link to the parent shell. Only messages whose source is
 * `window.parent` and that parse (parseShellMessage) are accepted, in arrival
 * order; params and results are validated with RUNTIME_PARAMS / RUNTIME_RESULTS.
 * Every message to the shell carries the per-load nonce read (and stripped) from
 * location.hash at boot. Framed without one, the shell drops our messages, so
 * calls go unanswered and fail with no_shell after HANDSHAKE_MS.
 */
export function createBridge(
  loadSchemas: () => Promise<Schemas>,
  appOrigin?: string,
): Bridge {
  const win = window;
  const raw = win.parent === win;
  // Read now, before any artifact script runs or the hash changes.
  const nonce = shellNonce();
  /** Set by the first shell message; a late shell is still accepted. */
  let shell = false;
  let shellProto = 0;
  let agentWelcome = false;
  let agentProtocol = false;
  /** The first data_editors_only refusal has been logged. */
  let editorsWarned = false;
  const noShell = () => new RuntimeError("no_shell", RAW_VIEW_MESSAGE);
  const pending = new Map<string, Pending>();
  const listeners = new Set<Listener>();
  const schemas: Promise<Schemas | null> = raw
    ? Promise.resolve(null)
    : loadSchemas().catch((e) => {
        console.error("openArtifacts: runtime failed to load", e);
        return null;
      });
  let inbox: Promise<unknown> = schemas;
  const settle = (id: string): Pending | undefined => {
    const p = pending.get(id);
    if (p) {
      pending.delete(id);
      clearTimeout(p.timer);
      clearTimeout(p.hs);
    }
    return p;
  };

  const handle = (s: Schemas | null, data: unknown, origin: string) => {
    const m = s?.parseShellMessage(data);
    if (!s || !m) return;
    // Privileged inline-edit commands must strictly come from the trusted app origin,
    // never an allowed third-party embedder parent (#4143).
    if (
      (m.type === "inlineEdit.mode" || m.type === "inlineEdit.flush") &&
      (!appOrigin || origin !== appOrigin)
    ) {
      return;
    }
    shell = true;
    const trusted = !!appOrigin && origin === appOrigin && !!nonce;
    if (m.type === "shell.protocol") {
      shellProto = m.protocol;
      agentProtocol = trusted && shellProto >= s.PROTOCOL_AGENT_ACTIONS;
    }
    if (m.type === "welcome")
      agentWelcome = trusted && m.capabilities.agent === true;
    if (
      m.type === "result" &&
      pending.get(m.id)?.method.startsWith("agent.") &&
      !trusted
    )
      return;
    if (m.type !== "result") {
      for (const l of [...listeners]) {
        try {
          l(m, origin);
        } catch (err) {
          console.error(err);
        }
      }
      return;
    }
    const p = settle(m.id);
    if (!p) return;
    if (!m.ok) {
      // #681: tell the page's author once per load, not on every refusal.
      if (m.error.code === "data_editors_only" && !editorsWarned) {
        editorsWarned = true;
        console.warn(`openArtifacts: ${DATA_EDITORS_ONLY_WARN}`);
      }
      return p.reject(new RuntimeError(m.error.code, m.error.message));
    }
    const r = s.RUNTIME_RESULTS[p.method].safeParse(m.value);
    if (r.success) p.resolve(r.data);
    else p.reject(new RuntimeError("internal", "invalid response from shell"));
  };

  const onMessage = (e: MessageEvent) => {
    if (raw || e.source !== win.parent) return;
    const data: unknown = e.data;
    const origin = e.origin;
    inbox = inbox.then(() => schemas).then((s) => handle(s, data, origin));
  };
  win.addEventListener("message", onMessage);

  const post = (s: Schemas, msg: ArtifactToShell) =>
    s.sendToShell(nonce ? { ...msg, nonce } : msg);
  const send = (msg: ArtifactToShell) => {
    void schemas.then((s) => s && post(s, msg));
  };

  return {
    raw,
    nonce,
    appOrigin,
    shellProtocol: () => shellProto,
    agentEnabled: () => agentWelcome && agentProtocol,
    agentAttempt() {
      if (raw || !appOrigin || !agentProtocol || agentWelcome) return;
      void schemas.then((s) => {
        if (!s) return;
        try {
          win.parent.postMessage(
            {
              oa: 1,
              type: "call",
              id: newCallId(),
              method: "agent.request",
              params: {},
              nonce,
            },
            appOrigin,
          );
        } catch {
          // The page can't be told anything more than the rejection it gets.
        }
      });
    },
    call(method, params) {
      if (raw) return Promise.reject(noShell());
      const id = newCallId();
      return new Promise((resolve, reject) => {
        // The person may need time to read and edit the full proposal.
        const timer = setTimeout(
          () => {
            pending.delete(id);
            reject(new RuntimeError("internal", "shell did not respond"));
          },
          method === "agent.request" ? 5 * 60_000 : CALL_TIMEOUT_MS,
        );
        pending.set(id, {
          method,
          resolve: resolve as (v: unknown) => void,
          reject,
          timer,
          hs: shell
            ? undefined
            : setTimeout(() => {
                if (!shell) settle(id)?.reject(noShell());
              }, HANDSHAKE_MS),
        });
        const fail = (code: ErrorCode, message: string) =>
          settle(id)?.reject(new RuntimeError(code, message));
        void schemas.then((s) => {
          if (!pending.has(id)) return;
          if (!s) return fail("internal", "runtime failed to load");
          const parsed = s.RUNTIME_PARAMS[method].safeParse(params);
          if (!parsed.success)
            return fail("bad_request", `invalid params for ${method}`);
          try {
            const call = {
              oa: 1,
              type: "call",
              id,
              method,
              params: parsed.data,
            } as const;
            if (method.startsWith("agent.")) {
              if (!appOrigin || !agentProtocol || !agentWelcome)
                return fail("capability_denied", "Agent actions unavailable");
              win.parent.postMessage({ ...call, nonce }, appOrigin);
            } else post(s, call);
          } catch {
            // DataCloneError: params that postMessage cannot copy.
            fail("bad_request", "params are not cloneable");
          }
        });
      });
    },
    on(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    send,
    hello(kind) {
      void schemas.then(
        (s) =>
          s &&
          post(s, { oa: 1, type: "hello", protocol: s.PROTOCOL_VERSION, kind }),
      );
    },
    dispose() {
      win.removeEventListener("message", onMessage);
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        clearTimeout(p.hs);
      }
      pending.clear();
      listeners.clear();
    },
  };
}
