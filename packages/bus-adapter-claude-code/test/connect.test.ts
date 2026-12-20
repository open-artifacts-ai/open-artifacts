import {
  BUS_RECOVERY,
  HelloRefused,
  T3CODE_EXTRA_REFUSALS,
  T3CODE_REFUSALS,
} from "@oa/bus-ipc";
import { beforeEach, describe, expect, it } from "vitest";
import {
  BUSY_MESSAGE,
  type ConnectDeps,
  connectOutcome,
  daemonFailure,
  noSessionMessage,
  RESTARTING_MESSAGE,
  resetConnectedBefore,
  UNREACHABLE_MESSAGE,
} from "../src/connect.ts";
import {
  type ClaudeSession,
  type NoSessionReason,
  ProcStartUnknownError,
} from "../src/session.ts";

const session = { pid: 1, sessionId: "s", name: "n" } as ClaudeSession;
const deps = (o: Partial<ConnectDeps<string>> = {}): ConnectDeps<string> => ({
  findSession: () => ({ ok: true, session }),
  socketDirProblem: () => null,
  socketExists: () => true,
  connect: async () => "client",
  sleep: async () => {},
  ...o,
});

beforeEach(() => resetConnectedBefore());

describe("connectOutcome", () => {
  it("ok", async () => {
    expect(await connectOutcome(deps())).toEqual({
      kind: "ok",
      client: "client",
    });
  });
  it("no session", async () => {
    expect(
      (
        await connectOutcome(
          deps({ findSession: () => ({ ok: false, reason: "none" }) }),
        )
      ).kind,
    ).toBe("no-session");
  });
  it("no socket", async () => {
    expect(
      (await connectOutcome(deps({ socketExists: () => false }))).kind,
    ).toBe("no-socket");
  });
  it("hello failure is busy", async () => {
    const out = await connectOutcome(
      deps({
        connect: async () => {
          throw new Error("daemon did not answer hello");
        },
      }),
    );
    expect(out.kind).toBe("busy");
  });
  it("a ps timeout while finding the session is busy", async () => {
    const out = await connectOutcome(
      deps({
        findSession: () => {
          throw new ProcStartUnknownError(1);
        },
      }),
    );
    expect(out.kind).toBe("busy");
  });
});

const failing = (e: unknown) =>
  deps({
    connect: async () => {
      throw e;
    },
  });
const coded = (code: string) =>
  Object.assign(new Error(code), { code }) as Error;

describe("connect failure kinds", () => {
  it("ECONNREFUSED and ENOENT are no-socket", async () => {
    for (const c of ["ECONNREFUSED", "ENOENT"])
      expect((await connectOutcome(failing(coded(c)))).kind).toBe("no-socket");
  });
  it("ETIMEDOUT and ECONNRESET are busy", async () => {
    for (const c of ["ETIMEDOUT", "ECONNRESET"])
      expect((await connectOutcome(failing(coded(c)))).kind).toBe("busy");
  });
  it("a hello refusal hides untrusted diagnostics and explains session recovery", async () => {
    const out = await connectOutcome(
      failing(new HelloRefused({ type: "error", message: "nope" } as never)),
    );
    expect(out.kind).toBe("refused");
    expect(noSessionMessage(out as never, true)).toBe(
      "The bus daemon did not recognize this session. Run `oa-bus status`. If this session is still missing, ask the user to run `oa-bus install` and restart the session.",
    );
  });
});

describe("noSessionMessage", () => {
  it("distinguishes a busy daemon, a stopped daemon and a possible restart", () => {
    expect(noSessionMessage({ kind: "busy" }, true)).toBe(BUSY_MESSAGE);
    expect(noSessionMessage({ kind: "no-socket", seen: false }, true)).toBe(
      BUS_RECOVERY.stopped,
    );
    expect(noSessionMessage({ kind: "no-socket", seen: true }, true)).toBe(
      RESTARTING_MESSAGE,
    );
    expect(
      noSessionMessage({ kind: "no-session", reason: "none" }, false),
    ).toContain("Claude Code");
  });
});

describe("daemon restart (#2364)", () => {
  it("re-attaches when the old socket refuses and the new daemon is up", async () => {
    let calls = 0;
    const out = await connectOutcome(
      deps({
        connect: async () => {
          calls += 1;
          if (calls < 3) throw coded("ECONNREFUSED");
          return "new-daemon";
        },
      }),
    );
    expect(out).toEqual({ kind: "ok", client: "new-daemon" });
    expect(calls).toBe(3);
  });
  it("finds a socket that is missing briefly", async () => {
    let looks = 0;
    const out = await connectOutcome(
      deps({
        socketExists: () => {
          looks += 1;
          return looks > 2;
        },
      }),
    );
    expect(out.kind).toBe("ok");
  });
  it("looks the session up again on every attempt", async () => {
    let finds = 0;
    let calls = 0;
    await connectOutcome(
      deps({
        findSession: () => {
          finds += 1;
          return { ok: true, session };
        },
        connect: async () => {
          calls += 1;
          if (calls < 2) throw coded("ECONNREFUSED");
          return "c";
        },
      }),
    );
    expect(finds).toBe(2);
  });
  it("a socket that only refuses ends as restarting, not install", async () => {
    const out = await connectOutcome(failing(coded("ECONNREFUSED")));
    expect(out).toEqual({ kind: "no-socket", seen: true });
    expect(noSessionMessage(out as never, true)).toBe(RESTARTING_MESSAGE);
  });
  it("no daemon at all gives the start command after a bounded wait", async () => {
    const sleeps: number[] = [];
    const out = await connectOutcome(
      deps({
        socketExists: () => false,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    );
    expect(out).toEqual({ kind: "no-socket", seen: false });
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2000);
    expect(noSessionMessage(out as never, true)).toBe(BUS_RECOVERY.stopped);
  });
  it("no session does not wait", async () => {
    let slept = 0;
    await connectOutcome(
      deps({
        findSession: () => ({ ok: false, reason: "none" }),
        sleep: async () => {
          slept += 1;
        },
      }),
    );
    expect(slept).toBe(0);
  });
});

describe("no-session reasons (#2364)", () => {
  const reasons: NoSessionReason[] = [
    "none",
    "unreadable",
    "not_session",
    "no_proc_start",
    "proc_start_mismatch",
    "proc_start_unknown",
    "socket_dir",
  ];
  it("each reason is named in the message under Claude, never the install hint", () => {
    for (const reason of reasons) {
      if (reason === "none" || reason === "socket_dir") continue;
      const m = noSessionMessage({ kind: "no-session", reason }, true);
      expect(m).toContain(`(${reason})`);
      expect(m).toContain("/mcp");
      expect(m).not.toContain("install");
    }
  });
  it("socket_dir has its own doctor message", () => {
    const m = noSessionMessage(
      { kind: "no-session", reason: "socket_dir" },
      true,
    );
    expect(m).toContain("socket folder isn't safe");
    expect(m).toContain("doctor");
  });
  it("never connected: none says to tell the user, exact string", () => {
    expect(noSessionMessage({ kind: "no-session", reason: "none" }, true)).toBe(
      "The bus couldn't identify this Claude session. Run `oa-bus status`. If this session is still missing, ask the user to run `oa-bus install` and restart the session.",
    );
  });
  it("prior success + one miss then a hit is ok", async () => {
    await connectOutcome(deps());
    let looks = 0;
    const out = await connectOutcome(
      deps({
        findSession: () => {
          looks += 1;
          return looks < 2
            ? { ok: false, reason: "none" }
            : { ok: true, session };
        },
        sleep: async () => {},
      }),
    );
    expect(out.kind).toBe("ok");
  });
  it("prior success + persistent miss retries ~2s then says wait, exact string", async () => {
    await connectOutcome(deps());
    let slept = 0;
    const out = await connectOutcome(
      deps({
        findSession: () => ({ ok: false, reason: "none" }),
        sleep: async (ms) => {
          slept += ms;
        },
      }),
    );
    expect(slept).toBeGreaterThanOrEqual(2000);
    expect(slept).toBeLessThanOrEqual(2200);
    expect(noSessionMessage(out as never, true)).toBe(
      "The bus lost track of this session. Retry in a few seconds, then run `oa-bus status` if it is still missing.",
    );
    expect(UNREACHABLE_MESSAGE).not.toContain("npx");
  });
  it("a socket that vanishes after it was seen is restarting, not install", async () => {
    const out = await connectOutcome(failing(coded("ENOENT")));
    expect(out).toEqual({ kind: "no-socket", seen: true });
  });
  it("an unreadable file that becomes readable recovers within the wait", async () => {
    let looks = 0;
    const out = await connectOutcome(
      deps({
        findSession: () => {
          looks += 1;
          return looks < 3
            ? { ok: false, reason: "unreadable" }
            : { ok: true, session };
        },
      }),
    );
    expect(out.kind).toBe("ok");
  });
  it("a stable reason does not wait; a recoverable one waits, then reports", async () => {
    for (const [reason, sleeps] of [
      ["none", 0],
      ["not_session", 0],
      ["no_proc_start", 0],
      ["unreadable", 10],
      ["proc_start_mismatch", 10],
    ] as const) {
      let slept = 0;
      const out = await connectOutcome(
        deps({
          findSession: () => ({ ok: false, reason }),
          sleep: async () => {
            slept += 1;
          },
        }),
      );
      expect(out).toEqual({ kind: "no-session", reason });
      expect(slept).toBe(sleeps);
    }
  });
});

describe("daemonFailure T3 Code refusals", () => {
  it("keeps the Windows listener remedy", () => {
    const message = T3CODE_REFUSALS.t3code_windows_listener;
    expect(
      daemonFailure(
        new HelloRefused({
          v: 1,
          id: "0",
          type: "error",
          code: "unauthorized",
          message,
        }),
      ),
    ).toContain("Run T3 Code and oa-bus together on Linux or macOS.");
  });
  it("surfaces actionable T3CODE_REFUSALS and T3CODE_EXTRA_REFUSALS without swallowing --t3code-oauth", () => {
    for (const reason of [
      ...Object.values(T3CODE_REFUSALS),
      ...T3CODE_EXTRA_REFUSALS,
    ]) {
      const msg = daemonFailure(
        new HelloRefused({
          v: 1,
          id: "0",
          type: "error",
          code: "unauthorized",
          message: reason,
        }),
      );
      expect(msg).toBe(
        `Open Artifacts bus did not accept this thread: ${reason}`,
      );
    }
    expect(
      daemonFailure(
        new HelloRefused({
          v: 1,
          id: "0",
          type: "error",
          code: "unauthorized",
          message: T3CODE_REFUSALS.t3code_token_missing,
        }),
      ),
    ).toContain("oa-bus install --t3code-oauth");
    expect(
      daemonFailure(
        new HelloRefused({
          v: 1,
          id: "0",
          type: "error",
          code: "unauthorized",
          message: T3CODE_REFUSALS.t3code_token_rejected,
        }),
      ),
    ).toContain("oa-bus install --t3code-oauth");
    // Unrecognized daemon refusals are still never echoed.
    const unknown = daemonFailure(
      new HelloRefused({
        v: 1,
        id: "0",
        type: "error",
        code: "unauthorized",
        message: "secret diagnostic token=abc123",
      }),
    );
    expect(unknown).not.toContain("abc123");
    expect(unknown).toContain("did not recognize this session");
  });
});
