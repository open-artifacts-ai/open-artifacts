import { connect } from "node:net";
import { isValidPid } from "@oa/bus-ipc";
import WebSocket from "ws";
import { codexControlSocket, managedCodexPid } from "../codex-control.ts";

/**
 * Outcome of delivering text to a Codex thread over `app-server-control.sock`:
 * - `started`: idle or unloaded thread resumed and started a fresh turn immediately.
 * - `steered`: active turn accepted the text via `turn/steer` (will process after current step).
 * - `uncertain`: request went out (`turn/steer` or `turn/start`) and the reply was lost/ambiguous;
 *   never fall back to `codex queue` so the message cannot be delivered twice.
 * - Structured fallback: socket unavailable or request cleanly rejected before delivery; fall back to `codex queue`.
 */
type Fallback = {
  reason: "no_socket" | "in_process_writer" | "rpc_error";
  step: Step | "writer" | "socket";
  code?: number;
};

export type SteerResult = Fallback | "steered" | "started" | "uncertain";

export type SteerOptions = {
  writerPid?: number;
  /** Overall RPC deadline in ms; default 5000 ms (enough for `thread/resume` + `turn/start`). */
  timeoutMs?: number;
};

const PRE_DELIVERY_ERRORS = new Set([-32600, -32601, -32602, -32001]);
const STEER_FINISHED_ERRORS = new Set([-32600, -32602]);
const CONTROL_MAX_PAYLOAD = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;

type Step =
  | "init"
  | "list"
  | "steer"
  | "resume"
  | "list_after_resume"
  | "start";

/**
 * Deliver to a Codex thread over the local app-server control socket (#2956, #3539):
 * - Active turn (`inProgress`): `turn/steer` -> `"steered"`.
 * - Idle or unloaded thread (or a turn that finished before `turn/steer` landed):
 *   `thread/resume { excludeTurns: true }` + `turn/start` -> `"started"`.
 * A stdio-only host has no control socket and returns `no_socket`.
 */
export async function steerCodex(
  home: string,
  thread: string,
  text: string,
  opts?: SteerOptions,
): Promise<SteerResult> {
  if (opts?.writerPid !== undefined && isValidPid(opts.writerPid)) {
    const managed = await managedCodexPid(home);
    if (managed !== undefined && managed !== opts.writerPid)
      return { reason: "in_process_writer", step: "writer" };
  }
  const path = await codexControlSocket(home);
  if (!path) return { reason: "no_socket", step: "socket" };
  return new Promise((resolve) => {
    const ws = new WebSocket("ws://localhost/", {
      createConnection: () => connect(path),
      maxPayload: CONTROL_MAX_PAYLOAD,
      perMessageDeflate: false,
    });
    let done = false;
    let nextId = 1;
    let reqId = 1;
    let step: Step = "init";
    let turn: string | undefined;
    let resumed = false;

    const finish = (result: SteerResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
      ws.terminate();
    };
    const sendReq = (
      nextStep: Step,
      method: string,
      params: Record<string, unknown>,
    ) => {
      step = nextStep;
      reqId = nextId++;
      try {
        ws.send(JSON.stringify({ id: reqId, method, params }));
      } catch {
        disconnected();
      }
    };
    const startResume = () => {
      resumed = true;
      sendReq("resume", "thread/resume", {
        threadId: thread,
        excludeTurns: true,
      });
    };
    const startTurn = () =>
      sendReq("start", "turn/start", {
        threadId: thread,
        input: [{ type: "text", text }],
      });
    const startSteer = (turnId: string) => {
      turn = turnId;
      sendReq("steer", "turn/steer", {
        threadId: thread,
        expectedTurnId: turnId,
        input: [{ type: "text", text }],
      });
    };
    const rpcError = (code?: number): Fallback => ({
      reason: "rpc_error",
      step,
      ...(code === undefined ? {} : { code }),
    });
    // A lost response after sending turn/steer or turn/start is ambiguous. A
    // queue fallback would deliver twice; the rollout watcher still confirms it.
    const disconnected = () =>
      finish(step === "steer" || step === "start" ? "uncertain" : rpcError());

    const timer = setTimeout(
      disconnected,
      opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    timer.unref();
    ws.once("close", disconnected);
    ws.on("error", disconnected);
    ws.once("open", () =>
      sendReq("init", "initialize", {
        clientInfo: { name: "oa-bus", version: "1" },
      }),
    );
    ws.on("message", (raw) => {
      let msg: {
        id?: number;
        error?: { code: number; message?: string };
        result?: {
          data?: { id?: string; status?: string }[];
          turnId?: string;
          turn?: { id?: string; status?: string };
          thread?: { status?: { type?: string } };
        };
      } | null;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return disconnected();
      }
      if (msg?.id !== reqId) return;

      if (msg.error) {
        const code = msg.error.code;
        if (
          /thread-store conflict|already has an active writer/i.test(
            msg.error.message ?? "",
          )
        )
          return finish({ reason: "in_process_writer", step, code });
        if (
          step === "init" ||
          step === "resume" ||
          step === "list_after_resume"
        )
          return finish(rpcError(code));
        if (step === "list") {
          // An unloaded thread (or older list method) can still be woken via thread/resume.
          if (code === -32001) return finish(rpcError(code));
          return startResume();
        }
        if (step === "steer") {
          // Turn finished between thread/turns/list and turn/steer: wake it directly on this socket.
          if (!resumed && STEER_FINISHED_ERRORS.has(code)) return startResume();
          if (PRE_DELIVERY_ERRORS.has(code)) return finish(rpcError(code));
          return finish("uncertain");
        }
        // step === "start"
        if (PRE_DELIVERY_ERRORS.has(code)) return finish(rpcError(code));
        return finish("uncertain");
      }

      if (step === "init") {
        try {
          ws.send(JSON.stringify({ method: "initialized" }));
        } catch {
          return disconnected();
        }
        sendReq("list", "thread/turns/list", {
          threadId: thread,
          limit: 1,
          sortDirection: "desc",
          itemsView: "notLoaded",
        });
      } else if (step === "list") {
        const latest = msg.result?.data?.[0];
        if (
          latest?.status === "inProgress" &&
          typeof latest.id === "string" &&
          latest.id
        ) {
          startSteer(latest.id);
        } else {
          startResume();
        }
      } else if (step === "steer") {
        finish(msg.result?.turnId === turn ? "steered" : "uncertain");
      } else if (step === "resume") {
        const statusType = msg.result?.thread?.status?.type;
        if (statusType === "systemError") return finish(rpcError());
        if (statusType === "active") {
          // A turn started concurrently before resume: list once and steer it cleanly.
          sendReq("list_after_resume", "thread/turns/list", {
            threadId: thread,
            limit: 1,
            sortDirection: "desc",
            itemsView: "notLoaded",
          });
        } else {
          startTurn();
        }
      } else if (step === "list_after_resume") {
        const latest = msg.result?.data?.[0];
        if (
          latest?.status === "inProgress" &&
          typeof latest.id === "string" &&
          latest.id
        ) {
          startSteer(latest.id);
        } else {
          startTurn();
        }
      } else {
        // step === "start"
        const id = msg.result?.turn?.id;
        finish(
          typeof id === "string" && id.length > 0 ? "started" : "uncertain",
        );
      }
    });
  });
}
